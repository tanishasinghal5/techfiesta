"""Single source of truth for every cap, threshold, weight and seed (spec Sections 0.2, 2.4, 2.9).

Services and tests import values from here; nothing is hard-coded twice. Only deployment
concerns (CORS origins, upload caps, log level) are read from the environment.
"""

from __future__ import annotations

import os
from dataclasses import dataclass, field
from pathlib import Path
from typing import Final

APP_NAME: Final[str] = "MuleTrace AI"
APP_VERSION: Final[str] = "0.1.0"


# Shown when Neo4j refuses the login.
SET_NEO4J_PASSWORD: Final[str] = "export NEO4J_PASSWORD='your password'"  # noqa: S105


class ConfigError(ValueError):
    """Raised when an environment variable holds an invalid value."""


def _env_int(name: str, default: int, minimum: int = 1) -> int:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    try:
        value = int(raw.strip())
    except ValueError as exc:
        raise ConfigError(f"{name} must be an integer, got {raw!r}") from exc
    if value < minimum:
        raise ConfigError(f"{name} must be >= {minimum}, got {value}")
    return value


def _env_origins(name: str, default: tuple[str, ...]) -> tuple[str, ...]:
    raw = os.environ.get(name)
    if raw is None or raw.strip() == "":
        return default
    origins = tuple(o.strip().rstrip("/") for o in raw.split(",") if o.strip())
    if "*" in origins:
        raise ConfigError(f"{name} must list explicit origins; '*' is not allowed")
    return origins


def _env_log_level(name: str, default: str) -> str:
    raw = (os.environ.get(name) or default).strip().upper()
    if raw not in {"CRITICAL", "ERROR", "WARNING", "INFO", "DEBUG"}:
        raise ConfigError(f"{name} must be a standard logging level, got {raw!r}")
    return raw


def _env_url(name: str, default: str, schemes: tuple[str, ...]) -> str:
    raw = (os.environ.get(name) or default).strip().rstrip("/")
    if raw.split("://")[0] not in schemes or "://" not in raw:
        raise ConfigError(f"{name} must start with {' or '.join(s + '://' for s in schemes)}")
    return raw


@dataclass(frozen=True, slots=True)
class Limits:
    """Input caps (NFR-02, Section 2.4 identifiers and units)."""

    max_upload_bytes: int = 10 * 1024 * 1024
    max_rows: int = 50_000
    min_rows: int = 10
    max_id_length: int = 64
    max_amount: float = 10_000_000_000.0
    max_error_details: int = 20
    # Channel values kept as-is; anything else (or blank) becomes OTHER.
    allowed_channels: tuple[str, ...] = ("UPI", "IMPS", "NEFT", "RTGS", "CARD", "WALLET", "OTHER")
    # Leading characters stripped from string cells to neutralise spreadsheet formula injection.
    formula_prefixes: str = "=+-@\t\r"


@dataclass(frozen=True, slots=True)
class Thresholds:
    """Analyst-tunable defaults and their allowed ranges (Sections 2.4, 3.1)."""

    risk_threshold: float = 75.0
    medium_threshold: float = 40.0
    dwell_threshold_mins: float = 10.0
    pass_through_threshold: float = 0.85
    risk_threshold_range: tuple[float, float] = (40.0, 95.0)
    dwell_threshold_range: tuple[float, float] = (1.0, 60.0)
    pass_through_range: tuple[float, float] = (0.5, 1.0)


@dataclass(frozen=True, slots=True)
class FeatureParams:
    """Parameters of the 8 base and 3 pattern features (Section 2.4)."""

    dwell_cap_mins: float = 10_080.0  # 7 days, used when no inbound is matched
    denominator_epsilon: float = 1e-6
    pagerank_alpha: float = 0.85
    betweenness_exact_max_nodes: int = 1000
    betweenness_sample_k: int = 200
    device_link_min_accounts: int = 2
    device_link_max_accounts: int = 25  # above this a value is treated as public NAT / shared Wi-Fi
    two_cycle_max_gap_hours: float = 24.0
    two_cycle_amount_tolerance: float = 0.10
    # downstream_relay_ratio (12th feature, Step 2.4 fix): an outbound transfer counts as relayed
    # when its recipient sends money onward within this many minutes.
    relay_window_mins: float = 60.0
    # Amount and channel signals (v1.6). Amounts are in INR.
    round_amount_step: float = 1_000.0
    # "Just below 50,000": the PAN reporting line that structured payments stay under.
    structuring_range: tuple[float, float] = (45_000.0, 50_000.0)
    large_transfer: float = 100_000.0
    feature_order: tuple[str, ...] = (
        "in_degree",
        "out_degree",
        "fan_ratio",
        "avg_dwell_mins",
        "pass_through_ratio",
        "pagerank",
        "betweenness",
        "shared_device_cluster",
        "cycle_count",
        "max_chain_depth",
        "community_density",
        "downstream_relay_ratio",
        "median_amount",
        "largest_amount",
        "round_amount_share",
        "just_below_50k_share",
        "large_transfer_share",
        "upi_share",
        "imps_share",
        "neft_share",
        "card_share",
    )


@dataclass(frozen=True, slots=True)
class PatternParams:
    """Bounds of the pattern detectors (FR-02, FR-03, FR-06)."""

    cycle_length_bound: int = 6
    max_cycles_per_scc: int = 100
    trail_max_depth: int = 5
    trail_window_hours: float = 48.0
    trail_max_paths: int = 25
    propagation_decay: float = 0.5
    propagation_max_hops: int = 3
    min_nodes_for_louvain: int = 5
    # DFS node-expansion budget per trail query, so hub accounts cannot blow the 250 ms budget.
    trail_max_expansions: int = 20_000
    # Louvain edge weight: transactions between the pair (both directions) + this per device link.
    device_link_weight: float = 1.0


@dataclass(frozen=True, slots=True)
class ScoringParams:
    """Composite risk score weights and model settings (Sections 2.4, 2.9)."""

    xgb_weight: float = 0.70
    iso_weight: float = 0.30
    rule_boost: float = 15.0
    propagation_weight: float = 0.25
    min_nodes_for_isolation_forest: int = 5
    iso_n_estimators: int = 100
    # Chosen on the stealth validation seeds (401-406); 80 trees of depth 4 up to v1.2.
    # Checked again in v1.6 with the RBI validation accounts: nothing better was fast enough.
    xgb_n_estimators: int = 150
    xgb_max_depth: int = 5
    xgb_learning_rate: float = 0.1
    xgb_tree_method: str = "hist"
    n_jobs: int = 1
    max_reasons: int = 3
    feedback_confirm_bump: float = 20.0
    feedback_confirm_floor: float = 95.0
    feedback_fp_drop: float = 40.0
    feedback_fp_ceiling: float = 25.0
    # Largest permitted tuning of any weight to meet AC-2 (must be logged in status.md).
    max_weight_adjustment: float = 0.1


@dataclass(frozen=True, slots=True)
class RingParams:
    """Fraud-ring and freeze-simulation parameters (Section 2.4, Step 2.4)."""

    min_ring_size: int = 3
    min_ring_avg_risk: float = 50.0
    shared_device_syndicate_min: int = 3
    # Louvain resolution for the flagged-subgraph (ring) pass only. At the default 1.0 Louvain
    # split single planted rings in two (measured on the single-pattern presets); 0.2 keeps every
    # planted ring whole on all presets and seeds checked, and still never merges disconnected
    # groups. The full-graph pass feeding community_density keeps resolution 1.0.
    ring_louvain_resolution: float = 0.2
    choke_points_per_ring: int = 2
    max_choke_candidates: int = 40
    freeze_min_ids: int = 1
    freeze_max_ids: int = 5


@dataclass(frozen=True, slots=True)
class Seeds:
    """Random seeds and dataset seed partitions (NFR-04, Section 2.9)."""

    global_seed: int = 42
    training: tuple[int, ...] = tuple(range(101, 113))
    held_out: tuple[int, ...] = (7, 8, 9)
    # Harder data (v1.3). Each set has one job: train, choose settings, or report. Never mix them.
    stealth_training_medium: tuple[int, ...] = tuple(range(201, 213))
    stealth_training_hard: tuple[int, ...] = tuple(range(213, 231))
    # More rings to learn from (v1.6), so that they are not drowned out by the RBI dataset.
    extra_training_easy: tuple[int, ...] = tuple(range(601, 637))
    extra_training_medium: tuple[int, ...] = tuple(range(637, 673))
    extra_training_hard: tuple[int, ...] = tuple(range(673, 727))
    stealth_validation: tuple[int, ...] = tuple(range(401, 407))
    difficulty_eval: tuple[int, ...] = tuple(range(301, 311))
    # Decides whether a model retrained on analyst verdicts may replace the current one.
    learning_gate: tuple[int, ...] = tuple(range(501, 507))
    demo: int = 42
    benchmark: int = 7777


@dataclass(frozen=True, slots=True)
class LearningParams:
    """Retraining on analyst verdicts (v1.3)."""

    min_verdicts: int = 5
    # Accounts of one ring behave alike, so the cross-check always holds out whole groups.
    min_groups: int = 2
    max_folds: int = 5
    # One verdict counts as this many synthetic accounts (chosen on seeds 401-406 in v1.3).
    verdict_weight: float = 3.0


@dataclass(frozen=True, slots=True)
class Settings:
    """Frozen application settings. Build with :func:`load_settings`."""

    allowed_origins: tuple[str, ...]
    log_level: str
    limits: Limits
    thresholds: Thresholds = field(default_factory=Thresholds)
    features: FeatureParams = field(default_factory=FeatureParams)
    patterns: PatternParams = field(default_factory=PatternParams)
    scoring: ScoringParams = field(default_factory=ScoringParams)
    rings: RingParams = field(default_factory=RingParams)
    seeds: Seeds = field(default_factory=Seeds)
    learning: LearningParams = field(default_factory=LearningParams)
    session_lru_size: int = 5
    # SQLite file for cases, verdicts, the audit trail and retrained models.
    db_path: str = ":memory:"
    # Optional local services. The app works without them and says what is missing.
    ollama_url: str = "http://127.0.0.1:11434"
    ollama_model: str = "llama3.2:3b"
    neo4j_uri: str = "bolt://127.0.0.1:7687"
    neo4j_user: str = "neo4j"
    neo4j_password: str = field(default="", repr=False)
    app_name: str = APP_NAME
    version: str = APP_VERSION


DEFAULT_DB_PATH: Final[str] = str(Path(__file__).resolve().parents[1] / "var" / "muletrace.db")
DEFAULT_ALLOWED_ORIGINS: Final[tuple[str, ...]] = (
    "http://localhost:5173",
    "http://127.0.0.1:5173",
)


def load_settings() -> Settings:
    """Build settings from defaults plus the deployment environment variables."""
    defaults = Limits()
    limits = Limits(
        max_upload_bytes=_env_int("MAX_UPLOAD_BYTES", defaults.max_upload_bytes),
        max_rows=_env_int("MAX_ROWS", defaults.max_rows),
    )
    return Settings(
        allowed_origins=_env_origins("ALLOWED_ORIGINS", DEFAULT_ALLOWED_ORIGINS),
        log_level=_env_log_level("LOG_LEVEL", "INFO"),
        limits=limits,
        db_path=os.environ.get("MULETRACE_DB", "").strip() or DEFAULT_DB_PATH,
        ollama_url=_env_url("OLLAMA_URL", "http://127.0.0.1:11434", ("http", "https")),
        ollama_model=os.environ.get("OLLAMA_MODEL", "").strip() or "llama3.2:3b",
        neo4j_uri=_env_url("NEO4J_URI", "bolt://127.0.0.1:7687", ("bolt", "neo4j")),
        neo4j_user=os.environ.get("NEO4J_USER", "").strip() or "neo4j",
        neo4j_password=os.environ.get("NEO4J_PASSWORD", ""),
    )


settings: Final[Settings] = load_settings()
