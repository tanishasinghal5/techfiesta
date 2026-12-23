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
    label_source: str
    training_data: str
    score_weights: dict[str, float]
    note: str
    methods: dict[str, dict[str, float | int | str]]


class EvaluationOut(BaseModel):
    """GET /api/sessions/{sid}/evaluation: metrics against generator labels, when present."""

    model_config = _RESPONSE

    labelled: bool
    source_id: str | None
    reason: str
    metrics: dict[str, float | int | None] | None
