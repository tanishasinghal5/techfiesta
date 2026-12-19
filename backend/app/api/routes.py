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
from app.models.schemas import (
    AnalysisResult,
    AnalyzeRequest,
    ErrorEnvelope,
    FeedbackRequest,
    FeedbackResponse,
    FreezeRequest,
    FreezeResponse,
    PresetInfo,
    ThresholdsIn,
    TrailOut,
    TrailResponse,
)
from app.services import pipeline
from app.services.csv_loader import CSVValidationError
from app.services.freeze_simulator import FreezeValidationError, UnknownAccountError
from app.services.session_store import SessionState, SessionStore

router = APIRouter(prefix="/api", tags=["analysis"])

_ERRORS: dict[int | str, dict[str, Any]] = {
    404: {"model": ErrorEnvelope, "description": "Unknown preset or session"},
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


def _json(result: AnalysisResult) -> Response:
    return Response(content=result.model_dump_json(), media_type="application/json")


def _csv_error(exc: CSVValidationError) -> ApiError:
    return ApiError(exc.status_code, exc.code, exc.message, list(exc.details))


def _save(request: Request, state: SessionState) -> Response:
    _store(request).put(state)
    return _json(pipeline.to_result(state))


@router.get("/presets", response_model=list[PresetInfo])
def get_presets() -> list[PresetInfo]:
    """The 4 bundled demo datasets."""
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
    state = pipeline.run_analysis(loaded.df, thresholds, warnings=loaded.warnings, load_ms=load_ms)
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
    state = pipeline.run_analysis(loaded.df, thresholds, warnings=loaded.warnings, load_ms=load_ms)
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
    _store(request).put(state)
    return FeedbackResponse(
        updated_nodes=pipeline.nodes_for(state, changed), summary=pipeline.summary_for(state)
    )
