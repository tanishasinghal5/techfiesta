"""Core REST endpoints (Section 2.6): presets, analyze and upload.

Handlers are sync ``def`` so the CPU-bound pipeline runs in the thread pool, not on the event
loop. Responses are serialised by Pydantic's Rust serialiser (``model_dump_json``) after the
models have rejected any NaN or Infinity.
"""

from __future__ import annotations

from typing import Annotated, Any

from fastapi import APIRouter, File, Form, Path, Query, Request, UploadFile
from fastapi.responses import Response
from pydantic import ValidationError

from app.config import Settings
from app.data.generator import PRESETS
from app.models.schemas import (
    AccountDetail,
    AnalysisResult,
    AnalyzeRequest,
    AuditEntry,
    CaseDraft,
    CaseOut,
    CaseUpdate,
    ClearanceOut,
    ComplaintTrace,
    ErrorEnvelope,
    EvaluationOut,
    ExplanationOut,
    FeedbackRequest,
    FeedbackResponse,
    FreezeRequest,
    FreezeResponse,
    FreshStart,
    GraphQueryInfo,
    GraphQueryRequest,
    GraphQueryResult,
    Integrations,
    LearningStatus,
    LiveStart,
    LiveStartRequest,
    LiveStepRequest,
    LiveTick,
    ModelInfo,
    PathsResponse,
    PresetInfo,
    RingClearanceOut,
    Role,
    SecondOpinion,
    SessionCases,
    ShapSummary,
    TaintFlowResponse,
    ThresholdsIn,
    TimeBounds,
    TrailOut,
    TrailResponse,
)
from app.services import (
    case_writer,
    complaint,
    counterfactual,
    investigate,
    live,
    pipeline,
    second_opinion,
    shap_view,
)
from app.services.case_store import CaseStore, dataset_fingerprint
from app.services.csv_loader import CSVValidationError
from app.services.freeze_simulator import FreezeValidationError, UnknownAccountError
from app.services.graph_db import QUERIES, GraphDb, GraphDbError, UnknownQueryError
from app.services.learning import LearningError, LearningService
from app.services.session_store import SessionState, SessionStore

router = APIRouter(prefix="/api", tags=["analysis"])

_ERRORS: dict[int | str, dict[str, Any]] = {
    404: {"model": ErrorEnvelope, "description": "Unknown preset or session"},
    409: {"model": ErrorEnvelope, "description": "Out-of-order request"},
    413: {"model": ErrorEnvelope, "description": "Upload over the size cap"},
    422: {"model": ErrorEnvelope, "description": "Invalid body or CSV"},
}


class ApiError(Exception):
    """An error rendered with the standard envelope by the handler registered in main.py."""

    def __init__(
        self, status_code: int, code: str, message: str, details: list[Any] | None = None
    ) -> None:
        super().__init__(message)
        self.status_code = status_code
        self.code = code
        self.message = message
        self.details = details or []


def _store(request: Request) -> SessionStore:
    store: SessionStore = request.app.state.sessions
    return store


def _settings(request: Request) -> Settings:
    cfg: Settings = request.app.state.settings
    return cfg


def _cases(request: Request) -> CaseStore:
    store: CaseStore = request.app.state.cases
    return store


def _learning(request: Request) -> LearningService:
    service: LearningService = request.app.state.learning
    return service


def _json(result: AnalysisResult) -> Response:
    return Response(content=result.model_dump_json(), media_type="application/json")


def _csv_error(exc: CSVValidationError) -> ApiError:
    return ApiError(exc.status_code, exc.code, exc.message, list(exc.details))


def _save(request: Request, state: SessionState) -> Response:
    _store(request).put(state)
    return _json(pipeline.to_result(state))


@router.get("/presets", response_model=list[PresetInfo])
def get_presets() -> list[PresetInfo]:
    """The bundled demo datasets."""
    return pipeline.list_presets()


@router.post("/analyze", response_model=AnalysisResult, responses=_ERRORS)
def analyze(body: AnalyzeRequest, request: Request) -> Response:
    """Analyse a preset, or re-score an existing session with new thresholds (no rebuild)."""
    cfg = _settings(request)
    if body.session_id is not None:
        session = _store(request).get(body.session_id)
        if session is None:
            raise ApiError(
                404, "SESSION_NOT_FOUND", f"Unknown or expired session: {body.session_id}"
            )
        thresholds = pipeline.resolve_thresholds(session.thresholds, body.thresholds)
        return _save(request, pipeline.rescore(session, thresholds))
    preset_id = body.preset_id or ""
    try:
        loaded, load_ms = pipeline.load_preset(preset_id)
    except pipeline.UnknownPresetError:
        raise ApiError(404, "PRESET_NOT_FOUND", f"Unknown preset: {preset_id}") from None
    thresholds = pipeline.resolve_thresholds(cfg.thresholds, body.thresholds)
    dataset = dataset_fingerprint(loaded.df)
    state = pipeline.run_analysis(
        loaded.df,
        thresholds,
        warnings=loaded.warnings,
        load_ms=load_ms,
        model=_learning(request).active,
        source_id=preset_id,
        quality=loaded.quality,
        pins=_cases(request).verdicts_for(dataset),
        dataset=dataset,
        dataset_name=PRESETS[preset_id]["name"],
    )
    return _save(request, state)


@router.post("/upload", response_model=AnalysisResult, responses=_ERRORS)
def upload(
    request: Request,
    file: Annotated[UploadFile, File(description="Transaction CSV (8 columns)")],
    risk_threshold: Annotated[float | None, Form()] = None,
    dwell_threshold_mins: Annotated[float | None, Form()] = None,
    pass_through_threshold: Annotated[float | None, Form()] = None,
) -> Response:
    """Validate and analyse an uploaded CSV. 413 over the size cap, 422 for an invalid file."""
    cfg = _settings(request)
    try:
        overrides = ThresholdsIn(
            risk_threshold=risk_threshold,
            dwell_threshold_mins=dwell_threshold_mins,
            pass_through_threshold=pass_through_threshold,
        )
    except ValidationError as exc:
        details = [
            {"loc": [str(p) for p in e["loc"]], "msg": e["msg"], "type": e["type"]}
            for e in exc.errors()
        ]
        raise ApiError(422, "VALIDATION_ERROR", "Invalid thresholds", details) from None
    max_bytes = cfg.limits.max_upload_bytes
    # Read at most max + 1 bytes so an oversized file never reaches pandas.
    data = file.file.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise ApiError(
            413,
            "CSV_TOO_LARGE",
            f"File is larger than {max_bytes} bytes",
            [{"max_bytes": max_bytes}],
        )
    try:
        loaded, load_ms = pipeline.load_upload(data, cfg.limits)
    except CSVValidationError as exc:
        raise _csv_error(exc) from None
    thresholds = pipeline.resolve_thresholds(cfg.thresholds, overrides)
    dataset = dataset_fingerprint(loaded.df)
    state = pipeline.run_analysis(
        loaded.df,
        thresholds,
        warnings=loaded.warnings,
        load_ms=load_ms,
        model=_learning(request).active,
        quality=loaded.quality,
        pins=_cases(request).verdicts_for(dataset),
        dataset=dataset,
        dataset_name=(file.filename or "Uploaded file")[:120],
    )
    return _save(request, state)


# --------------------------------------------------------------------------- interactive

SessionId = Annotated[str, Path(min_length=1, max_length=64)]
AccountPath = Annotated[str, Path(min_length=1, max_length=64)]


def _session(request: Request, session_id: str) -> SessionState:
    session = _store(request).get(session_id)
    if session is None:
        raise ApiError(404, "SESSION_NOT_FOUND", f"Unknown or expired session: {session_id}")
    return session


def _no_account(account_id: str) -> ApiError:
    return ApiError(404, "ACCOUNT_NOT_FOUND", f"Unknown account in this session: {account_id}")


@router.get(
    "/sessions/{session_id}/nodes/{account_id}/trail",
    response_model=TrailResponse,
    responses=_ERRORS,
)
def get_trail(
    request: Request,
    session_id: SessionId,
    account_id: AccountPath,
    max_depth: Annotated[int, Query(ge=1, le=5)] = 5,
) -> TrailResponse:
    """Chronological upstream and downstream money trails (<= 25 each, 48 h window)."""
    session = _session(request, session_id)
    try:
        up, down = pipeline.trails(session, account_id, max_depth)
    except pipeline.UnknownAccountInSessionError:
        raise _no_account(account_id) from None

    def out(trail: Any) -> TrailOut:
        return TrailOut(
            accounts=list(trail.accounts),
            transaction_ids=list(trail.transaction_ids),
            epochs=[int(e) for e in trail.epochs],
            amounts=[float(a) for a in trail.amounts],
            depth=trail.depth,
            volume=trail.volume,
        )

    return TrailResponse(
        account_id=account_id,
        upstream=[out(t) for t in up],
        downstream=[out(t) for t in down],
    )


@router.post(
    "/sessions/{session_id}/simulate-freeze", response_model=FreezeResponse, responses=_ERRORS
)
def simulate_freeze(request: Request, session_id: SessionId, body: FreezeRequest) -> FreezeResponse:
    """Share of each ring's flow blocked by freezing 1-5 accounts (or the best ``auto_k``)."""
    session = _session(request, session_id)
    try:
        result = pipeline.freeze(session, body.account_ids, body.auto_k)
    except FreezeValidationError as exc:
        raise ApiError(422, "VALIDATION_ERROR", str(exc)) from None
    except UnknownAccountError as exc:
        missing = list(exc.account_ids)
        raise ApiError(
            404,
            "ACCOUNT_NOT_FOUND",
            "Unknown account(s) in this session",
            [{"account_id": a} for a in missing],
        ) from None
    return FreezeResponse(
        frozen_ids=list(result.frozen_ids),
        flow_blocked_pct=result.flow_blocked_pct,
        blocked_volume=result.blocked_volume,
        total_volume=result.total_volume,
        severed_edge_ids=list(result.severed_edge_ids),
        starved_edge_ids=list(result.starved_edge_ids),
        per_ring=[
            {
                "ring_id": r.ring_id,
                "label": r.label,
                "frozen_member_ids": list(r.frozen_member_ids),
                "flow_blocked_pct": r.flow_blocked_pct,
                "blocked_volume": r.blocked_volume,
                "total_volume": r.total_volume,
            }
            for r in result.per_ring
        ],
    )


@router.post("/sessions/{session_id}/feedback", response_model=FeedbackResponse, responses=_ERRORS)
def feedback(request: Request, session_id: SessionId, body: FeedbackRequest) -> FeedbackResponse:
    """Pin an analyst verdict (or reverse it with the opposite verdict) and re-score the session."""
    session = _session(request, session_id)
    try:
        state, changed = pipeline.apply_feedback(session, body.account_id, body.verdict.value)
    except pipeline.UnknownAccountInSessionError:
        raise _no_account(body.account_id) from None
    before = session.scored.nodes.loc[body.account_id]
    ring_id = before["ring_id"]
    ring = next((r for r in session.scored.rings if r.ring_id == ring_id), None)
    _cases(request).set_verdict(
        state.dataset,
        state.dataset_name,
        body.account_id,
        state.feedback.get(body.account_id),
        features=session.patterns.artifacts.node_features.loc[body.account_id].to_dict(),
        risk_score=float(before["risk_score"]),
        model_version=session.scored.model_version,
        # Named after a member, not the letter: letters move with the thresholds.
        grouping=f"ring:{ring.account_ids[0]}" if ring else f"account:{body.account_id}",
    )
    _store(request).put(state)
    return FeedbackResponse(
        updated_nodes=pipeline.nodes_for(state, changed), summary=pipeline.summary_for(state)
    )


# --------------------------------------------------------------------------- investigation


def _unknown_ring(ring_id: str) -> ApiError:
    return ApiError(404, "RING_NOT_FOUND", f"Unknown ring in this session: {ring_id}")


@router.get(
    "/sessions/{session_id}/accounts/{account_id}",
    response_model=AccountDetail,
    responses=_ERRORS,
)
def get_account(request: Request, session_id: SessionId, account_id: AccountPath) -> AccountDetail:
    """Base vs propagated score and upstream / downstream neighbours with amounts and dwell."""
    session = _session(request, session_id)
    try:
        detail = investigate.account_detail(session, account_id)
    except investigate.UnknownAccountError:
        raise _no_account(account_id) from None
    return AccountDetail.model_validate(detail | second_opinion.opinion_for(session, account_id))


@router.get(
    "/sessions/{session_id}/accounts/{account_id}/shap",
    response_model=ExplanationOut,
    responses=_ERRORS,
)
def get_shap(request: Request, session_id: SessionId, account_id: AccountPath) -> ExplanationOut:
    """Every SHAP value behind one account's score, from the average account to its own score."""
    session = _session(request, session_id)
    try:
        return ExplanationOut.model_validate(shap_view.explain_account(session, account_id))
    except shap_view.UnknownAccountError:
        raise _no_account(account_id) from None


@router.get("/sessions/{session_id}/shap", response_model=ShapSummary, responses=_ERRORS)
def get_shap_summary(request: Request, session_id: SessionId) -> ShapSummary:
    """Which signals moved the scores most in this dataset (mean absolute SHAP value)."""
    return ShapSummary.model_validate(shap_view.dataset_summary(_session(request, session_id)))


@router.get(
    "/sessions/{session_id}/second-opinion", response_model=SecondOpinion, responses=_ERRORS
)
def get_second_opinion(request: Request, session_id: SessionId) -> SecondOpinion:
    """The graph neural network's flags against the app's own, account by account."""
    return SecondOpinion.model_validate(second_opinion.compare(_session(request, session_id)))


@router.get(
    "/sessions/{session_id}/accounts/{account_id}/clearance",
    response_model=ClearanceOut,
    responses=_ERRORS,
)
def get_clearance(request: Request, session_id: SessionId, account_id: AccountPath) -> ClearanceOut:
    """What would clear this account: its score with one behaviour changed at a time."""
    session = _session(request, session_id)
    try:
        return ClearanceOut.model_validate(counterfactual.explain_clearance(session, account_id))
    except counterfactual.UnknownAccountError:
        raise _no_account(account_id) from None


@router.get(
    "/sessions/{session_id}/rings/{ring_id}/clearance",
    response_model=RingClearanceOut,
    responses=_ERRORS,
)
def get_ring_clearance(
    request: Request, session_id: SessionId, ring_id: AccountPath
) -> RingClearanceOut:
    """``clearance`` for every account of a ring, riskiest first (used by the STR PDF)."""
    accounts = counterfactual.explain_ring(_session(request, session_id), ring_id)
    if accounts is None:
        raise _unknown_ring(ring_id)
    return RingClearanceOut.model_validate({"ring_id": ring_id, "accounts": accounts})


@router.get("/sessions/{session_id}/paths", response_model=PathsResponse, responses=_ERRORS)
def get_paths(
    request: Request,
    session_id: SessionId,
    source: Annotated[str, Query(min_length=1, max_length=64)],
    target: Annotated[str | None, Query(min_length=1, max_length=64)] = None,
    target_role: Annotated[Role | None, Query()] = None,
    max_hops: Annotated[int, Query(ge=1, le=8)] = 6,
) -> PathsResponse:
    """Time-consistent multi-hop paths from ``source`` to ``target`` (or to a role)."""
    session = _session(request, session_id)
    if target is None and target_role is None:
        target_role = Role.CASH_OUT
    try:
        data = investigate.find_paths(
            session, source, target, target_role.value if target_role else None, max_hops
        )
    except investigate.UnknownAccountError as exc:
        raise _no_account(str(exc.args[0])) from None
    return PathsResponse.model_validate(data)


@router.get("/sessions/{session_id}/complaint", response_model=ComplaintTrace, responses=_ERRORS)
def get_complaint(
    request: Request,
    session_id: SessionId,
    transaction_id: Annotated[str, Query(min_length=1, max_length=64)],
    reported_after_mins: Annotated[int | None, Query(ge=0, le=43_200)] = None,
) -> ComplaintTrace:
    """Follow a reported transfer forward: where the money is now and which accounts to hold."""
    session = _session(request, session_id)
    try:
        data = complaint.trace_complaint(session, transaction_id, reported_after_mins)
    except complaint.UnknownTransactionError:
        raise ApiError(
            404, "TRANSACTION_NOT_FOUND", f"Unknown transaction in this session: {transaction_id}"
        ) from None
    return ComplaintTrace.model_validate(data)


@router.get(
    "/sessions/{session_id}/propagation", response_model=TaintFlowResponse, responses=_ERRORS
)
def get_propagation(
    request: Request,
    session_id: SessionId,
    ring_id: Annotated[str | None, Query(min_length=1, max_length=64)] = None,
    decay: Annotated[float, Query(gt=0.0, le=1.0)] = 0.5,
    max_hops: Annotated[int, Query(ge=1, le=8)] = 4,
) -> TaintFlowResponse:
    """Hop-by-hop taint flow from originators, plus the KPI tainted volume for reconciliation."""
    session = _session(request, session_id)
    try:
        data = investigate.taint_flow(session, ring_id, decay, max_hops)
    except investigate.UnknownRingError:
        raise _unknown_ring(str(ring_id)) from None
    return TaintFlowResponse.model_validate(data)


@router.get("/sessions/{session_id}/evaluation", response_model=EvaluationOut, responses=_ERRORS)
def get_evaluation(request: Request, session_id: SessionId) -> EvaluationOut:
    """Precision / recall / F1 and confusion matrix against generator labels (presets only)."""
    session = _session(request, session_id)
    learned = _learning(request)
    # A session keeps the model it was scored with, which may no longer be the active one.
    same_model = session.scored.model_version == learned.active.version
    here = learned.learned_from(session.dataset) if same_model else 0
    return EvaluationOut.model_validate(investigate.evaluation(session, here))


# --------------------------------------------------------------------------- saved cases


def _ring_members(session: SessionState) -> list[tuple[str, tuple[str, ...]]]:
    return [(r.ring_id, r.account_ids) for r in session.scored.rings]


@router.get("/sessions/{session_id}/cases", response_model=SessionCases, responses=_ERRORS)
def get_session_cases(request: Request, session_id: SessionId) -> SessionCases:
    """The saved case of each ring in this analysis."""
    session = _session(request, session_id)
    matched = _cases(request).match_cases(session.dataset, _ring_members(session))
    return SessionCases(cases={k: CaseOut.model_validate(v) for k, v in matched.items()})


@router.post(
    "/sessions/{session_id}/rings/{ring_id}/case", response_model=CaseOut, responses=_ERRORS
)
def save_case(
    request: Request, session_id: SessionId, ring_id: AccountPath, body: CaseUpdate
) -> CaseOut:
    """Open the ring's case or update its status and notes. Every change is audited."""
    session = _session(request, session_id)
    ring = next((r for r in session.scored.rings if r.ring_id == ring_id), None)
    if ring is None:
        raise _unknown_ring(ring_id)
    saved = _cases(request).save_case(
        session.dataset,
        session.dataset_name,
        session.source_id,
        {
            "ring_id": ring.ring_id,
            "label": ring.label,
            "pattern_type": ring.pattern_type,
            "account_ids": ring.account_ids,
            "total_volume": ring.total_volume,
        },
        _ring_members(session),
        body.status.value if body.status else None,
        body.notes,
    )
    return CaseOut.model_validate(saved)


@router.post("/sessions/{session_id}/start-fresh", response_model=FreshStart, responses=_ERRORS)
def start_fresh(request: Request, session_id: SessionId) -> FreshStart:
    """Archive this dataset's cases and withdraw its verdicts. Analyse again to see the effect."""
    session = _session(request, session_id)
    counts = _cases(request).start_fresh(session.dataset, session.dataset_name)
    return FreshStart.model_validate(counts)


@router.get("/cases", response_model=list[CaseOut])
def get_cases(request: Request) -> list[CaseOut]:
    """Saved cases of every dataset, most recently changed first."""
    return [CaseOut.model_validate(c) for c in _cases(request).list_cases()]


@router.get("/audit", response_model=list[AuditEntry], responses=_ERRORS)
def get_audit(
    request: Request,
    case_id: Annotated[int | None, Query(ge=1)] = None,
    limit: Annotated[int, Query(ge=1, le=500)] = 100,
) -> list[AuditEntry]:
    """The append-only audit trail, newest first."""
    return [AuditEntry.model_validate(e) for e in _cases(request).audit(case_id, limit)]


# --------------------------------------------------------------------------- learning


@router.get("/learning", response_model=LearningStatus)
def get_learning(request: Request) -> LearningStatus:
    """The active model, the saved verdicts and every retraining so far."""
    return LearningStatus.model_validate(_learning(request).status())


@router.post("/learning/train", response_model=LearningStatus, status_code=202, responses=_ERRORS)
def start_training(request: Request) -> LearningStatus:
    """Train and test a candidate in the background; poll GET /api/learning for the outcome."""
    service = _learning(request)
    try:
        service.start()
    except LearningError as exc:
        raise ApiError(409, "LEARNING_NOT_AVAILABLE", str(exc)) from None
    return LearningStatus.model_validate(service.status())


@router.post("/learning/revert", response_model=LearningStatus, responses=_ERRORS)
def revert_model(request: Request) -> LearningStatus:
    """Return to the shipped model. New analyses use it from now on."""
    service = _learning(request)
    try:
        service.revert()
    except LearningError as exc:
        raise ApiError(409, "LEARNING_NOT_AVAILABLE", str(exc)) from None
    return LearningStatus.model_validate(service.status())


# --------------------------------------------------------------------------- local services


@router.get("/integrations", response_model=Integrations)
def get_integrations(request: Request) -> Integrations:
    """Whether Ollama and Neo4j are ready on this machine, and what to run if not."""
    graph_db: GraphDb = request.app.state.graph_db
    return Integrations.model_validate(
        {
            "case_writer": case_writer.status(_settings(request)),
            "graph_db": graph_db.status(),
            "graph_queries": [
                GraphQueryInfo(id=q.id, title=q.title, question=q.question, cypher=q.cypher)
                for q in QUERIES.values()
            ],
        }
    )


_UNAVAILABLE: dict[int | str, dict[str, Any]] = {
    **_ERRORS,
    503: {"model": ErrorEnvelope, "description": "The local service is not ready"},
}


@router.post(
    "/sessions/{session_id}/rings/{ring_id}/draft",
    response_model=CaseDraft,
    responses=_UNAVAILABLE,
)
def draft_case(request: Request, session_id: SessionId, ring_id: AccountPath) -> CaseDraft:
    """Draft the ring's case summary with the local language model, checked against the facts."""
    session = _session(request, session_id)
    ring = next((r for r in session.scored.rings if r.ring_id == ring_id), None)
    if ring is None:
        raise _unknown_ring(ring_id)
    try:
        return CaseDraft.model_validate(case_writer.draft(_settings(request), session, ring))
    except case_writer.CaseWriterError as exc:
        raise ApiError(503, "CASE_WRITER_UNAVAILABLE", str(exc)) from None


@router.post(
    "/sessions/{session_id}/graph-query", response_model=GraphQueryResult, responses=_UNAVAILABLE
)
def graph_query(
    request: Request, session_id: SessionId, body: GraphQueryRequest
) -> GraphQueryResult:
    """Run one of the listed Cypher queries in Neo4j, copying the network there if needed."""
    session = _session(request, session_id)
    graph_db: GraphDb = request.app.state.graph_db
    try:
        return GraphQueryResult.model_validate(graph_db.run(session, body.query_id, body.hours))
    except UnknownQueryError:
        raise ApiError(404, "QUERY_NOT_FOUND", f"Unknown graph query: {body.query_id}") from None
    except GraphDbError as exc:
        raise ApiError(503, "GRAPH_DB_UNAVAILABLE", str(exc)) from None


# --------------------------------------------------------------------------- live detection


@router.post("/live", response_model=LiveStart, responses=_ERRORS)
def start_live(request: Request, body: LiveStartRequest) -> LiveStart:
    """Start replaying a session's transactions; no check has run yet."""
    session = _session(request, body.session_id)
    try:
        run = live.start_run(session)
    except live.LiveError as exc:
        raise ApiError(422, "LIVE_NOT_AVAILABLE", str(exc)) from None
    request.app.state.live_runs.put(run)
    return LiveStart(
        run_id=run.run_id,
        steps_total=len(run.ends),
        total_transactions=len(run.df),
        warmup_transactions=live.WARMUP_TRANSACTIONS,
        batch_size=run.batch_size,
        burst_size=live.BURST_SIZE,
        burst_window_secs=live.BURST_WINDOW_SECS,
        time_bounds=TimeBounds(
            min_epoch=int(run.df["epoch"].iloc[0]), max_epoch=int(run.df["epoch"].iloc[-1])
        ),
    )


@router.post("/live/{run_id}/step", response_model=LiveTick, responses=_ERRORS)
def step_live(request: Request, run_id: SessionId, body: LiveStepRequest) -> LiveTick:
    """Let the next batch of transfers arrive and re-run the analysis on everything so far."""
    run = request.app.state.live_runs.get(run_id)
    if run is None:
        raise ApiError(404, "LIVE_RUN_NOT_FOUND", f"Unknown or expired live run: {run_id}")
    try:
        return LiveTick.model_validate(live.advance(run, body.step))
    except live.StepConflictError as exc:
        raise ApiError(409, "STEP_CONFLICT", str(exc)) from None


@router.get("/model", response_model=ModelInfo)
def get_model_info(request: Request) -> ModelInfo:
    """Model card: version, features, importances, held-out metrics and method parameters."""
    return ModelInfo.model_validate(investigate.model_info(_learning(request).active))
