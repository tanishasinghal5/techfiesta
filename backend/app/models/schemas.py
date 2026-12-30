"""Pydantic v2 request and response models for the API contract (Section 2.6).

Requests forbid unknown fields and are strict. Responses forbid unknown fields and reject NaN and
Infinity at construction (``allow_inf_nan=False``), so a non-finite value can never reach JSON.
"""

from __future__ import annotations

from enum import StrEnum
from typing import Annotated, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from app.config import settings

_RISK = settings.thresholds.risk_threshold_range
_DWELL = settings.thresholds.dwell_threshold_range
_PASS = settings.thresholds.pass_through_range


class RiskTier(StrEnum):
    HIGH = "HIGH"
    MEDIUM = "MEDIUM"
    LOW = "LOW"


class Role(StrEnum):
    ORIGINATOR = "ORIGINATOR"
    MULE = "MULE"
    CASH_OUT = "CASH_OUT"
    BRIDGE = "BRIDGE"
    NORMAL = "NORMAL"


class AnalystStatus(StrEnum):
    UNREVIEWED = "UNREVIEWED"
    CONFIRMED_FRAUD = "CONFIRMED_FRAUD"
    FALSE_POSITIVE = "FALSE_POSITIVE"


class Verdict(StrEnum):
    CONFIRMED_FRAUD = "CONFIRMED_FRAUD"
    FALSE_POSITIVE = "FALSE_POSITIVE"


class PatternType(StrEnum):
    SMURFING = "SMURFING"
    CIRCULAR_LAYERING = "CIRCULAR_LAYERING"
    SHARED_DEVICE_SYNDICATE = "SHARED_DEVICE_SYNDICATE"
    MIXED = "MIXED"


class SharedType(StrEnum):
    DEVICE = "DEVICE"
    IP = "IP"


class EdgeType(StrEnum):
    """CYCLE: on a detected cycle (k >= 3). RING: both ends in the same ring. TRANSFER: other."""

    CYCLE = "CYCLE"
    RING = "RING"
    TRANSFER = "TRANSFER"


_REQUEST = ConfigDict(extra="forbid", strict=True)
_RESPONSE = ConfigDict(extra="forbid", allow_inf_nan=False)

NonNegative = Annotated[float, Field(ge=0.0)]
Percent = Annotated[float, Field(ge=0.0, le=100.0)]
Probability = Annotated[float, Field(ge=0.0, le=1.0)]


# --------------------------------------------------------------------------- requests


class ThresholdsIn(BaseModel):
    """Optional threshold overrides; omitted fields keep the current (or default) value."""

    model_config = _REQUEST

    risk_threshold: Annotated[float, Field(ge=_RISK[0], le=_RISK[1])] | None = None
    dwell_threshold_mins: Annotated[float, Field(ge=_DWELL[0], le=_DWELL[1])] | None = None
    pass_through_threshold: Annotated[float, Field(ge=_PASS[0], le=_PASS[1])] | None = None


class AnalyzeRequest(BaseModel):
    """POST /api/analyze. Exactly one of ``preset_id`` or ``session_id``."""

    model_config = _REQUEST

    preset_id: Annotated[str, Field(min_length=1, max_length=64)] | None = None
    session_id: Annotated[str, Field(min_length=1, max_length=64)] | None = None
    thresholds: ThresholdsIn | None = None

    @model_validator(mode="after")
    def _exactly_one_source(self) -> Self:
        if (self.preset_id is None) == (self.session_id is None):
            raise ValueError("Provide exactly one of preset_id or session_id")
        return self


_FREEZE_MIN = settings.rings.freeze_min_ids
_FREEZE_MAX = settings.rings.freeze_max_ids
AccountId = Annotated[str, Field(min_length=1, max_length=settings.limits.max_id_length)]


class FreezeRequest(BaseModel):
    """POST /api/sessions/{sid}/simulate-freeze. Exactly one of ``account_ids`` or ``auto_k``."""

    model_config = _REQUEST

    account_ids: (
        Annotated[list[AccountId], Field(min_length=_FREEZE_MIN, max_length=_FREEZE_MAX)] | None
    ) = None
    auto_k: Annotated[int, Field(ge=_FREEZE_MIN, le=_FREEZE_MAX)] | None = None

    @model_validator(mode="after")
    def _exactly_one_mode(self) -> Self:
        if (self.account_ids is None) == (self.auto_k is None):
            raise ValueError("Provide exactly one of account_ids or auto_k")
        return self


class FeedbackRequest(BaseModel):
    """POST /api/sessions/{sid}/feedback."""

    model_config = _REQUEST

    account_id: AccountId
    # Lax for this field only: strict mode would reject the JSON string form of the enum.
    verdict: Annotated[Verdict, Field(strict=False)]


class CaseStatus(StrEnum):
    NEW = "NEW"
    UNDER_REVIEW = "UNDER_REVIEW"
    ESCALATED = "ESCALATED"
    STR_FILED = "STR_FILED"


class CaseUpdate(BaseModel):
    """POST /api/sessions/{sid}/rings/{ring_id}/case. Omitted fields are kept."""

    model_config = _REQUEST

    status: Annotated[CaseStatus | None, Field(strict=False)] = None
    notes: Annotated[str | None, Field(max_length=20_000)] = None


# --------------------------------------------------------------------------- responses


class PresetInfo(BaseModel):
    model_config = _RESPONSE

    id: str
    name: str
    description: str
    transaction_count: int


class ThresholdsOut(BaseModel):
    model_config = _RESPONSE

    risk_threshold: float
    dwell_threshold_mins: float
    pass_through_threshold: float


class TimeBounds(BaseModel):
    model_config = _RESPONSE

    min_epoch: int
    max_epoch: int


class DataQuality(BaseModel):
    """Row counts from CSV validation: what arrived, what was kept, and why rows were dropped."""

    model_config = _RESPONSE

    rows_received: int
    rows_kept: int
    self_transfers_dropped: int
    duplicates_dropped: int
    unknown_channel_remapped: int


class Summary(BaseModel):
    model_config = _RESPONSE

    total_transactions: int
    total_accounts: int
    flagged_accounts: int
    detected_rings: int
    detected_cycles: int
    total_tainted_volume: NonNegative
    processing_time_ms: NonNegative
    stage_timings_ms: dict[str, NonNegative]
    time_bounds: TimeBounds
    thresholds: ThresholdsOut
    warnings: list[str]
    model_version: str
    data_quality: DataQuality
    # Bundled preset id, or null for an uploaded CSV.
    source_id: str | None = None


class Metrics(BaseModel):
    model_config = _RESPONSE

    in_degree: NonNegative
    out_degree: NonNegative
    fan_ratio: NonNegative
    avg_dwell_mins: NonNegative
    pass_through_ratio: NonNegative
    pagerank: NonNegative
    betweenness: NonNegative
    shared_device_cluster: NonNegative
    cycle_count: NonNegative
    max_chain_depth: NonNegative
    community_density: NonNegative
    propagated_risk: NonNegative
    isolation_anomaly_score: NonNegative
    # Added with the 12th model feature (logged decision, Step 2.4 fix).
    downstream_relay_ratio: NonNegative


class ShapReason(BaseModel):
    model_config = _RESPONSE

    feature: str
    impact: float
    label: str


class Node(BaseModel):
    model_config = _RESPONSE

    id: str
    risk_score: Percent
    # Composite score before risk propagation (XGBoost + Isolation Forest + rule boost).
    base_score: Percent
    risk_tier: RiskTier
    ring_id: str | None
    role: Role
    is_choke_point: bool
    analyst_status: AnalystStatus
    metrics: Metrics
    shap_reasons: Annotated[list[ShapReason], Field(min_length=1, max_length=3)]


class Edge(BaseModel):
    model_config = _RESPONSE

    id: str
    source: str
    target: str
    amount: Annotated[float, Field(gt=0.0)]
    timestamp: str
    epoch: int
    channel: str
    edge_type: EdgeType
    is_suspicious: bool


class DeviceLinkOut(BaseModel):
    model_config = _RESPONSE

    source: str
    target: str
    shared_type: SharedType
    shared_value: str


class RingOut(BaseModel):
    model_config = _RESPONSE

    ring_id: str
    label: str
    pattern_type: PatternType
    account_ids: list[str]
    choke_point_ids: list[str]
    avg_risk_score: Percent
    total_volume: NonNegative
    cycle_paths: list[list[str]]


class AnalysisResult(BaseModel):
    """Body of POST /api/analyze and POST /api/upload."""

    model_config = _RESPONSE

    session_id: str
    summary: Summary
    nodes: list[Node]
    edges: list[Edge]
    device_links: list[DeviceLinkOut]
    rings: list[RingOut]


class TrailOut(BaseModel):
    """One chronological path in money-flow order: ``accounts`` has ``depth + 1`` entries."""

    model_config = _RESPONSE

    accounts: list[str]
    transaction_ids: list[str]
    epochs: list[int]
    amounts: list[float]
    depth: int
    volume: NonNegative


class TrailResponse(BaseModel):
    model_config = _RESPONSE

    account_id: str
    upstream: list[TrailOut]
    downstream: list[TrailOut]


class RingFreezeOut(BaseModel):
    model_config = _RESPONSE

    ring_id: str
    label: str
    frozen_member_ids: list[str]
    flow_blocked_pct: Percent
    blocked_volume: NonNegative
    total_volume: NonNegative


class FreezeResponse(BaseModel):
    model_config = _RESPONSE

    frozen_ids: list[str]
    flow_blocked_pct: Percent
    blocked_volume: NonNegative
    total_volume: NonNegative
    severed_edge_ids: list[str]
    starved_edge_ids: list[str]
    per_ring: list[RingFreezeOut]


class FeedbackResponse(BaseModel):
    """Only the nodes that changed, plus the refreshed summary (the client patches its state)."""

    model_config = _RESPONSE

    updated_nodes: list[Node]
    summary: Summary


class ErrorBody(BaseModel):
    model_config = _RESPONSE

    code: str
    message: str
    details: list[object]


class ErrorEnvelope(BaseModel):
    """Every non-2xx response (documented in OpenAPI for the error status codes)."""

    model_config = _RESPONSE

    error: ErrorBody


# ----------------------------------------------------------------- investigation (redesign)


class NeighbourOut(BaseModel):
    model_config = _RESPONSE

    account_id: str
    amount: NonNegative
    count: int
    first_seen: str
    last_seen: str
    median_dwell_mins: NonNegative | None
    risk_score: Percent
    risk_tier: RiskTier
    role: Role
    ring_id: str | None


class AccountDetail(BaseModel):
    """GET /api/sessions/{sid}/accounts/{account_id}."""

    model_config = _RESPONSE

    account_id: str
    base_score: Percent
    risk_score: Percent
    propagated_risk: NonNegative
    propagation_weight: float
    inbound_total: NonNegative
    outbound_total: NonNegative
    inbound_count: int
    outbound_count: int
    upstream: list[NeighbourOut]
    downstream: list[NeighbourOut]
    # Second opinion of the graph neural network. It never changes the scores above.
    gnn_probability: Probability
    gnn_flagged: bool


class SignalChange(BaseModel):
    """One behaviour, and the score the account would have if it looked typical."""

    model_config = _RESPONSE

    id: str
    label: str
    current: str
    typical: str
    score_if_typical: Percent
    drop: float
    tier_if_typical: RiskTier
    clears: bool


class ClearanceOut(BaseModel):
    """GET /api/sessions/{sid}/accounts/{account_id}/clearance."""

    model_config = _RESPONSE

    account_id: str
    # The model's own score, without any analyst verdict.
    model_score: Percent
    model_tier: RiskTier
    flag_line: Percent
    flagged: bool
    signals: list[SignalChange]
    clears_with: list[str]
    cleared_score: Percent | None
    tipping_point: str | None
    summary: str


class RingClearanceOut(BaseModel):
    """GET /api/sessions/{sid}/rings/{ring_id}/clearance."""

    model_config = _RESPONSE

    ring_id: str
    accounts: list[ClearanceOut]


class PathHop(BaseModel):
    model_config = _RESPONSE

    source: str
    target: str
    transaction_id: str
    amount: NonNegative
    timestamp: str
    delta_secs: int
    retained_pct: Percent


class PathOut(BaseModel):
    model_config = _RESPONSE

    accounts: list[str]
    hops: list[PathHop]
    hop_count: int
    elapsed_secs: int
    start_amount: NonNegative
    end_amount: NonNegative
    retained_pct: Percent


class PathsResponse(BaseModel):
    """GET /api/sessions/{sid}/paths."""

    model_config = _RESPONSE

    source: str
    targets: list[str]
    max_hops: int
    paths: list[PathOut]
    total_found: int
    truncated: bool


class TaintRow(BaseModel):
    model_config = _RESPONSE

    account_id: str
    hops_from_originator: int
    base_score: Percent
    propagated_score: Percent
    delta: float
    inbound_taint: NonNegative
    taint_share: Annotated[float, Field(ge=0.0, le=1.0)]
    in_scope: bool
    risk_tier: RiskTier
    role: Role


class TaintColumn(BaseModel):
    model_config = _RESPONSE

    hop: int
    taint: NonNegative
    accounts: int


class ScorePropagationParams(BaseModel):
    model_config = _RESPONSE

    decay: float
    max_hops: int
    weight: float
    seed_threshold: float


class TaintFlowResponse(BaseModel):
    """GET /api/sessions/{sid}/propagation."""

    model_config = _RESPONSE

    ring_id: str | None
    decay: float
    max_hops: int
    seed_rule: str
    seeds: list[str]
    rows: list[TaintRow]
    total_rows: int
    columns: list[TaintColumn]
    total_decayed_taint: NonNegative
    kpi_tainted_volume: NonNegative
    score_propagation: ScorePropagationParams


# --------------------------------------------------------------------------- victim complaint


class HeldGroup(StrEnum):
    """Where the victim's money is: see ``services/complaint.py``."""

    WITHIN_REACH = "within_reach"
    CASH_OUT = "cash_out"
    UNFLAGGED = "unflagged"
    RETURNED = "returned"


class ComplaintHolder(BaseModel):
    """An account holding some of the victim's money when the complaint arrives."""

    model_config = _RESPONSE

    account_id: str
    group: HeldGroup
    held: NonNegative
    # Share of the reported amount covered by this account and the ones listed before it.
    cumulative_pct: Percent
    hop: int
    risk_score: Percent
    risk_tier: RiskTier
    role: Role
    ring_id: str | None
    arrived_after_secs: int
    # Hindsight: when the money left this account after the report. None if it stayed.
    leaves_after_secs: int | None


class ComplaintMove(BaseModel):
    model_config = _RESPONSE

    transaction_id: str
    source: str
    target: str
    # The victim's money in this transfer, and the whole transfer.
    carried: NonNegative
    amount: NonNegative
    secs_after: int
    hop: int


class ComplaintPoint(BaseModel):
    """Where the money is from this moment until the next point."""

    model_config = _RESPONSE

    secs_after: int
    within_reach: NonNegative
    cash_out: NonNegative
    unflagged: NonNegative
    returned: NonNegative


class ComplaintTrace(BaseModel):
    """GET /api/sessions/{sid}/complaint."""

    model_config = _RESPONSE

    transaction_id: str
    victim_id: str
    victim_flagged: bool
    first_account_id: str
    ring_id: str | None
    amount: NonNegative
    epoch: int
    channel: str
    reported_after_mins: int | None
    report_epoch: int
    beyond_data: bool
    within_reach: NonNegative
    cash_out: NonNegative
    unflagged: NonNegative
    returned: NonNegative
    # First moment with less than half of the amount within reach; None if that never happens.
    half_gone_after_secs: int | None
    holders: list[ComplaintHolder]
    moves: list[ComplaintMove]
    total_moves: int
    timeline: list[ComplaintPoint]
    timeline_truncated: bool


# --------------------------------------------------------------------------- live detection


class LiveStartRequest(BaseModel):
    """POST /api/live: replay the transactions of an analysed session."""

    model_config = _REQUEST

    session_id: Annotated[str, Field(min_length=1, max_length=64)]


class LiveStepRequest(BaseModel):
    """POST /api/live/{run_id}/step. ``step`` is the 1-based check to run; repeating the last one
    is safe and returns the same result."""

    model_config = _REQUEST

    step: Annotated[int, Field(ge=1)]


class LiveStart(BaseModel):
    model_config = _RESPONSE

    run_id: str
    steps_total: int
    total_transactions: int
    warmup_transactions: int
    batch_size: int
    burst_size: int
    burst_window_secs: int
    time_bounds: TimeBounds


class AlertLevel(StrEnum):
    EARLY_WARNING = "EARLY_WARNING"
    ALERT = "ALERT"


class LiveSnapshot(BaseModel):
    model_config = _RESPONSE

    accounts: int
    transfers: int
    moved: NonNegative
    # Money a freeze could still catch, of which held_outside sits in accounts the ring paid.
    held: NonNegative
    held_outside: NonNegative


class LiveAccount(BaseModel):
    model_config = _RESPONSE

    id: str
    role: Role
    risk_score: Percent


class LiveRingTransfer(BaseModel):
    model_config = _RESPONSE

    source: str
    target: str
    amount: NonNegative
    epoch: int


class LiveTransfer(LiveRingTransfer):
    id: str
    flagged: bool


class LiveAlert(BaseModel):
    model_config = _RESPONSE

    alert_id: str
    level: AlertLevel
    pattern_type: PatternType
    avg_risk_score: Percent
    active: bool
    fired_step: int
    fired_epoch: int
    first_transfer_epoch: int | None
    at_alert: LiveSnapshot
    now: LiveSnapshot
    accounts: list[LiveAccount]
    transfers: list[LiveRingTransfer]
    cycle_paths: list[list[str]]


class LiveRingScore(BaseModel):
    model_config = _RESPONSE

    ring_id: str
    label: str
    pattern_type: PatternType
    alert_id: str | None
    transfers_total: int
    transfers_before_alert: int
    total_volume: NonNegative
    moved_after_alert: NonNegative
    moved_after_pct: Percent
    held_at_alert: NonNegative


class LiveScorecard(BaseModel):
    """Hindsight, once every transfer is in: rings of the complete analysis against the alerts."""

    model_config = _RESPONSE

    rings: list[LiveRingScore]
    alerts_fired: int
    alerts_not_confirmed: int


class LiveTick(BaseModel):
    model_config = _RESPONSE

    run_id: str
    step: int
    steps_total: int
    processed: int
    total_transactions: int
    clock_epoch: int
    done: bool
    flagged_accounts: int
    new_transfers: list[LiveTransfer]
    alerts: list[LiveAlert]
    scorecard: LiveScorecard | None


class FeatureImportance(BaseModel):
    model_config = _RESPONSE

    feature: str
    importance: NonNegative


class ModelInfo(BaseModel):
    """GET /api/model."""

    model_config = _RESPONSE

    model_version: str
    algorithm: str
    feature_order: list[str]
    feature_importances: list[FeatureImportance]
    importance_type: str
    training_corpus: dict[str, int]
    training_seeds: list[int]
    held_out_seeds: list[int]
    held_out_metrics: dict[str, dict[str, float | int | None]]
    stealth_training_seeds: dict[str, list[int]]
    difficulty_seeds: list[int]
    gnn_version: str
    # difficulty level -> "rules_only" | "previous_model" | "model" | "gnn" -> pooled metrics
    difficulty_metrics: dict[str, dict[str, dict[str, float | int | None]]]
    label_source: str
    training_data: str
    score_weights: dict[str, float]
    note: str
    # Analyst verdicts the active model was retrained on (0 for the shipped model).
    learned_from_verdicts: int
    methods: dict[str, dict[str, float | int | str]]


class EvaluationOut(BaseModel):
    """GET /api/sessions/{sid}/evaluation: metrics against generator labels, when present."""

    model_config = _RESPONSE

    labelled: bool
    # False when the model was trained on analyst verdicts about this very dataset.
    held_out: bool
    source_id: str | None
    reason: str
    metrics: dict[str, float | int | None] | None


# --------------------------------------------------------------------------- cases and learning


class CaseOut(BaseModel):
    """A saved case. ``ring_label`` is the ring's label when the case was opened."""

    model_config = _RESPONSE

    case_id: int
    dataset: str
    dataset_name: str
    source_id: str | None
    ring_label: str
    pattern_type: PatternType
    account_ids: list[str]
    total_volume: float
    status: CaseStatus
    notes: str
    created_at: str
    updated_at: str


class SessionCases(BaseModel):
    """GET /api/sessions/{sid}/cases: ring id -> its saved case (rings without one are absent)."""

    model_config = _RESPONSE

    cases: dict[str, CaseOut]


class AuditEntry(BaseModel):
    model_config = _RESPONSE

    entry_id: int
    at: str
    actor: str
    action: str
    case_id: int | None
    subject: str
    detail: dict[str, str | int | float | None]


class FreshStart(BaseModel):
    """What POST /api/sessions/{sid}/start-fresh put away."""

    model_config = _RESPONSE

    cases: int
    verdicts: int


class LearningReport(BaseModel):
    """How a candidate compared with the model that was active at the time."""

    model_config = _RESPONSE

    verdicts: int
    confirmed_fraud: int
    groups: int
    compared_with: str
    # "current" | "candidate" -> mean log loss on verdicts held out of training (lower is better)
    verdict_loss: dict[str, float]
    # "current" | "candidate" -> pooled metrics on the gate datasets
    gate: dict[str, dict[str, float | int]]
    gate_seeds: list[int]
    reason: str


class ModelRun(BaseModel):
    model_config = _RESPONSE

    run_id: int
    version: str
    created_at: str
    promoted: bool
    report: LearningReport


class LearningStatus(BaseModel):
    """GET /api/learning."""

    model_config = _RESPONSE

    active_version: str
    shipped_version: str
    confirmed_fraud: int
    false_positives: int
    min_verdicts: int
    running: bool
    stage: str | None
    error: str | None
    # Why retraining cannot start now; null when it can.
    blocked_reason: str | None
    runs: list[ModelRun]


# --------------------------------------------------------------------------- SHAP breakdown


class ShapContribution(BaseModel):
    model_config = _RESPONSE

    feature: str
    value: float
    # Log-odds added to (or taken from) the model output.
    impact: float
    label: str


class ScoreStep(BaseModel):
    model_config = _RESPONSE

    label: str
    points: float


class ExplanationOut(BaseModel):
    """GET /api/sessions/{sid}/accounts/{account_id}/shap. ``base_value`` plus every impact is
    ``output``; the ``score_steps`` add up to ``risk_score``."""

    model_config = _RESPONSE

    account_id: str
    model_version: str
    base_value: float
    base_probability: Probability
    output: float
    probability: Probability
    contributions: list[ShapContribution]
    score_steps: list[ScoreStep]
    risk_score: Percent


class ShapFeatureMean(BaseModel):
    model_config = _RESPONSE

    feature: str
    all_accounts: NonNegative
    flagged: NonNegative


class ShapSummary(BaseModel):
    """GET /api/sessions/{sid}/shap: mean absolute SHAP value per feature."""

    model_config = _RESPONSE

    accounts: int
    flagged_accounts: int
    features: list[ShapFeatureMean]


# --------------------------------------------------------------------------- second opinion


class FlaggedBy(StrEnum):
    GNN = "GNN"
    SCORE = "SCORE"


class Disagreement(BaseModel):
    model_config = _RESPONSE

    account_id: str
    flagged_by: FlaggedBy
    gnn_probability: Probability
    risk_score: Percent
    risk_tier: RiskTier
    ring_id: str | None
    analyst_status: AnalystStatus
    # Generator label; null for uploaded data.
    is_mule: bool | None


class FoundCounts(BaseModel):
    model_config = _RESPONSE

    mules_found: int
    mules_missed: int
    innocent_flagged: int


class LabelledComparison(BaseModel):
    model_config = _RESPONSE

    mules: int
    score: FoundCounts
    gnn: FoundCounts


class SecondOpinion(BaseModel):
    """GET /api/sessions/{sid}/second-opinion."""

    model_config = _RESPONSE

    model_version: str
    algorithm: str
    threshold: Probability
    layers: int
    parameters: int
    both: int
    score_only: int
    gnn_only: int
    neither: int
    disagreements: list[Disagreement]
    total_disagreements: int
    labels: LabelledComparison | None


# --------------------------------------------------------------------------- local services


class CaseWriterStatus(BaseModel):
    model_config = _RESPONSE

    ready: bool
    model: str
    problem: str | None
    fix: str | None


class GraphDbStatus(BaseModel):
    model_config = _RESPONSE

    ready: bool
    problem: str | None
    fix: str | None


class GraphQueryInfo(BaseModel):
    model_config = _RESPONSE

    id: str
    title: str
    question: str
    cypher: str


class Integrations(BaseModel):
    """GET /api/integrations: the optional services on this machine."""

    model_config = _RESPONSE

    case_writer: CaseWriterStatus
    graph_db: GraphDbStatus
    graph_queries: list[GraphQueryInfo]


class DraftSentence(BaseModel):
    model_config = _RESPONSE

    heading: str
    text: str
    facts: list[str]


class RemovedSentence(BaseModel):
    model_config = _RESPONSE

    heading: str
    text: str
    reason: str


class CaseFact(BaseModel):
    model_config = _RESPONSE

    id: str
    text: str


class CaseDraft(BaseModel):
    """POST /api/sessions/{sid}/rings/{ring_id}/draft."""

    model_config = _RESPONSE

    ring_id: str
    label: str
    model: str
    seconds: NonNegative
    sentences: list[DraftSentence]
    removed: list[RemovedSentence]
    facts: list[CaseFact]


class GraphQueryRequest(BaseModel):
    """POST /api/sessions/{sid}/graph-query. ``hours`` is the longest wait between two hops."""

    model_config = _REQUEST

    query_id: Annotated[str, Field(min_length=1, max_length=32)]
    hours: Annotated[float, Field(gt=0.0, le=168.0)] = 24.0


class GraphPathAccount(BaseModel):
    model_config = _RESPONSE

    account_id: str
    flagged: bool


class GraphQueryRow(BaseModel):
    model_config = _RESPONSE

    path: list[GraphPathAccount]
    values: list[float]


class GraphQueryResult(BaseModel):
    model_config = _RESPONSE

    query_id: str
    hours: float
    # True when the network had to be copied into Neo4j first.
    loaded_now: bool
    load_ms: NonNegative
    query_ms: NonNegative
    columns: list[str]
    rows: list[GraphQueryRow]
    more: bool
