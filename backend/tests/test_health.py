"""Step 1.1 tests: health endpoint, error envelope, CORS and config (NFR-02, NFR-03, NFR-04)."""

from __future__ import annotations

import dataclasses
import re
from pathlib import Path

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app import config
from app.config import ConfigError, load_settings

ALLOWED_ORIGIN = config.DEFAULT_ALLOWED_ORIGINS[0]
APP_DIR = Path(__file__).resolve().parents[1] / "app"


def _assert_envelope(body: dict[str, object], code: str) -> None:
    assert set(body) == {"error"}
    error = body["error"]
    assert isinstance(error, dict)
    assert set(error) == {"code", "message", "details"}
    assert error["code"] == code
    assert isinstance(error["message"], str) and error["message"]
    assert isinstance(error["details"], list)


def test_nfr03_health_returns_ok(client: TestClient) -> None:
    response = client.get("/api/health")
    assert response.status_code == 200
    body = response.json()
    assert body["status"] == "ok"
    assert body["version"] == config.APP_VERSION
    assert isinstance(body["uptime_s"], float) and body["uptime_s"] >= 0
    assert "X-Process-Time-Ms" in response.headers


def test_nfr03_unknown_route_returns_404_envelope(client: TestClient) -> None:
    response = client.get("/api/does-not-exist")
    assert response.status_code == 404
    _assert_envelope(response.json(), "NOT_FOUND")


def test_nfr03_wrong_method_returns_405_envelope(client: TestClient) -> None:
    response = client.post("/api/health")
    assert response.status_code == 405
    _assert_envelope(response.json(), "METHOD_NOT_ALLOWED")


def test_nfr03_validation_error_returns_422_envelope(app: FastAPI, client: TestClient) -> None:
    @app.get("/api/_test/needs-int")
    async def needs_int(value: int) -> dict[str, int]:
        return {"value": value}

    response = client.get("/api/_test/needs-int", params={"value": "abc"})
    assert response.status_code == 422
    body = response.json()
    _assert_envelope(body, "VALIDATION_ERROR")
    assert body["error"]["details"][0]["loc"] == ["query", "value"]


def test_nfr02_unhandled_error_returns_500_without_traceback(
    app: FastAPI, client: TestClient, caplog: pytest.LogCaptureFixture
) -> None:
    marker = "sensitive-internal-detail-xyz"

    @app.get("/api/_test/boom")
    async def boom() -> None:
        raise RuntimeError(marker)

    with caplog.at_level("ERROR", logger="muletrace"):
        response = client.get("/api/_test/boom")
    assert response.status_code == 500
    _assert_envelope(response.json(), "INTERNAL_ERROR")
    text = response.text
    assert "Traceback" not in text
    assert marker not in text
    assert "RuntimeError" not in text
    # The traceback is kept server-side.
    assert any(marker in (r.exc_text or "") for r in caplog.records)


def test_nfr02_cors_preflight_allowed_origin(client: TestClient) -> None:
    response = client.options(
        "/api/health",
        headers={"Origin": ALLOWED_ORIGIN, "Access-Control-Request-Method": "GET"},
    )
    assert response.status_code == 200
    assert response.headers.get("access-control-allow-origin") == ALLOWED_ORIGIN


def test_nfr02_cors_preflight_disallowed_origin(client: TestClient) -> None:
    response = client.options(
        "/api/health",
        headers={"Origin": "https://evil.example", "Access-Control-Request-Method": "GET"},
    )
    assert "access-control-allow-origin" not in response.headers


def test_nfr02_cors_simple_request_headers(client: TestClient) -> None:
    allowed = client.get("/api/health", headers={"Origin": ALLOWED_ORIGIN})
    assert allowed.headers.get("access-control-allow-origin") == ALLOWED_ORIGIN
    denied = client.get("/api/health", headers={"Origin": "https://evil.example"})
    assert "access-control-allow-origin" not in denied.headers


def test_nfr02_origins_from_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("ALLOWED_ORIGINS", "https://a.example, https://b.example/")
    assert load_settings().allowed_origins == ("https://a.example", "https://b.example")
    monkeypatch.setenv("ALLOWED_ORIGINS", "*")
    with pytest.raises(ConfigError):
        load_settings()


def test_nfr02_bad_env_values_rejected(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("MAX_UPLOAD_BYTES", "ten")
    with pytest.raises(ConfigError):
        load_settings()
    monkeypatch.setenv("MAX_UPLOAD_BYTES", "0")
    with pytest.raises(ConfigError):
        load_settings()
    monkeypatch.delenv("MAX_UPLOAD_BYTES")
    monkeypatch.setenv("LOG_LEVEL", "LOUD")
    with pytest.raises(ConfigError):
        load_settings()


def test_nfr04_config_holds_spec_values() -> None:
    s = load_settings()
    assert dataclasses.is_dataclass(s)
    with pytest.raises(dataclasses.FrozenInstanceError):
        s.log_level = "DEBUG"  # type: ignore[misc]
    assert s.limits.max_upload_bytes == 10 * 1024 * 1024
    assert s.limits.max_rows == 50_000
    assert s.thresholds.risk_threshold == 75.0
    assert s.thresholds.medium_threshold == 40.0
    assert s.thresholds.dwell_threshold_mins == 10.0
    assert s.thresholds.pass_through_threshold == 0.85
    assert s.patterns.propagation_decay == 0.5
    assert s.patterns.propagation_max_hops == 3
    assert s.patterns.cycle_length_bound == 6
    assert s.patterns.max_cycles_per_scc == 100
    assert s.patterns.trail_max_depth == 5
    assert s.patterns.trail_window_hours == 48.0
    assert s.session_lru_size == 5
    assert s.seeds.global_seed == 42
    assert (
        len(s.features.feature_order) == 21
    )  # 11 spec + downstream_relay_ratio + 9 payment (v1.6)
    assert set(s.seeds.training).isdisjoint(s.seeds.held_out)


def test_nfr04_no_hardcoded_origins_or_secrets_outside_config() -> None:
    pattern = re.compile(r"https?://|(api[_-]?key|secret|password)\s*=", re.IGNORECASE)
    offenders = [
        str(path.relative_to(APP_DIR))
        for path in APP_DIR.rglob("*.py")
        if path.name != "config.py" and pattern.search(path.read_text(encoding="utf-8"))
    ]
    assert offenders == []
