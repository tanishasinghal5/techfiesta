"""Shared pytest fixtures."""

from __future__ import annotations

from collections.abc import Iterator

import pytest
from fastapi import FastAPI
from fastapi.testclient import TestClient

from app.config import DEFAULT_ALLOWED_ORIGINS, Limits, Settings
from app.main import create_app


@pytest.fixture(autouse=True)
def _no_real_database(monkeypatch: pytest.MonkeyPatch) -> None:
    """create_app() without settings must never open the developer's saved cases."""
    monkeypatch.setenv("MULETRACE_DB", ":memory:")


@pytest.fixture
def test_settings() -> Settings:
    return Settings(allowed_origins=DEFAULT_ALLOWED_ORIGINS, log_level="WARNING", limits=Limits())


@pytest.fixture
def app(test_settings: Settings) -> FastAPI:
    return create_app(test_settings)


@pytest.fixture
def client(app: FastAPI) -> Iterator[TestClient]:
    # raise_server_exceptions=False lets tests observe the 500 envelope a real client gets.
    with TestClient(app, raise_server_exceptions=False) as test_client:
        yield test_client
