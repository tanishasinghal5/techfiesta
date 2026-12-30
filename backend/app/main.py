"""FastAPI application factory: CORS, request timing, error envelope and health endpoint."""

from __future__ import annotations

import logging
import time
from collections.abc import AsyncIterator, Awaitable, Callable
from contextlib import asynccontextmanager
from typing import Any

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from pydantic import BaseModel, ConfigDict
from starlette.exceptions import HTTPException as StarletteHTTPException
from starlette.responses import Response

from app.api.routes import ApiError, router
from app.config import Settings, load_settings
from app.services.case_store import CaseStore
from app.services.gnn import get_gnn
from app.services.graph_db import GraphDb
from app.services.learning import LearningService
from app.services.live import LiveStore
from app.services.ml_scorer import get_model
from app.services.session_store import SessionStore

logger = logging.getLogger("muletrace")

MAX_VALIDATION_DETAILS = 20

_HTTP_ERROR_CODES: dict[int, str] = {
    400: "BAD_REQUEST",
    401: "UNAUTHORIZED",
    403: "FORBIDDEN",
    404: "NOT_FOUND",
    405: "METHOD_NOT_ALLOWED",
    409: "CONFLICT",
    413: "PAYLOAD_TOO_LARGE",
    415: "UNSUPPORTED_MEDIA_TYPE",
    422: "VALIDATION_ERROR",
    429: "TOO_MANY_REQUESTS",
}


class HealthResponse(BaseModel):
    """Body of GET /api/health (Section 2.6)."""

    model_config = ConfigDict(extra="forbid")

    status: str
    version: str
    uptime_s: float


def error_envelope(
    status_code: int,
    code: str,
    message: str,
    details: list[Any] | None = None,
    headers: dict[str, str] | None = None,
) -> JSONResponse:
    """Build the single error envelope used by every non-2xx response (NFR-03)."""
    body = {"error": {"code": code, "message": message, "details": details or []}}
    return JSONResponse(status_code=status_code, content=body, headers=headers)


def _validation_details(exc: RequestValidationError) -> list[dict[str, Any]]:
    details: list[dict[str, Any]] = []
    for err in exc.errors()[:MAX_VALIDATION_DETAILS]:
        details.append(
            {
                "loc": [str(part) for part in err.get("loc", ())],
                "msg": str(err.get("msg", "")),
                "type": str(err.get("type", "")),
            }
        )
    return details


async def _http_exception_handler(request: Request, exc: StarletteHTTPException) -> Response:
    code = _HTTP_ERROR_CODES.get(exc.status_code, "HTTP_ERROR")
    message = exc.detail if isinstance(exc.detail, str) else code.replace("_", " ").capitalize()
    headers = dict(exc.headers) if exc.headers else None
    return error_envelope(exc.status_code, code, message, headers=headers)


async def _validation_exception_handler(request: Request, exc: RequestValidationError) -> Response:
    return error_envelope(
        422, "VALIDATION_ERROR", "Request validation failed", _validation_details(exc)
    )


async def _api_error_handler(request: Request, exc: Exception) -> Response:
    if not isinstance(exc, ApiError):  # registered for ApiError only
        return await _unhandled_exception_handler(request, exc)
    return error_envelope(exc.status_code, exc.code, exc.message, exc.details)


async def _unhandled_exception_handler(request: Request, exc: Exception) -> Response:
    # The traceback stays in the server log; clients only ever see the envelope.
    logger.exception("Unhandled error on %s %s", request.method, request.url.path)
    return error_envelope(500, "INTERNAL_ERROR", "An unexpected error occurred")


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    """Load the trained model once at start-up; a missing or mismatched model fails loudly."""
    model = get_model()
    get_gnn()
    app.state.model_version = model.version  # as shipped; app.state.learning.active may differ
    app.state.learning = LearningService(app.state.cases, model)
    logger.info("Loaded model %s", app.state.learning.active.version)
    yield
    app.state.graph_db.close()
    app.state.cases.close()


def create_app(settings: Settings | None = None) -> FastAPI:
    """Create the MuleTrace AI API. Pass ``settings`` to override the environment (tests)."""
    cfg = settings or load_settings()
    logging.basicConfig(level=cfg.log_level)
    logger.setLevel(cfg.log_level)

    app = FastAPI(title=cfg.app_name, version=cfg.version, lifespan=lifespan)
    app.state.settings = cfg
    app.state.started_at = time.monotonic()
    app.state.sessions = SessionStore(cfg.session_lru_size)
    app.state.live_runs = LiveStore()
    app.state.cases = CaseStore(cfg.db_path)
    app.state.graph_db = GraphDb(cfg)  # connects on first use

    @app.middleware("http")
    async def request_timing(
        request: Request, call_next: Callable[[Request], Awaitable[Response]]
    ) -> Response:
        start = time.perf_counter()
        response = await call_next(request)
        elapsed_ms = (time.perf_counter() - start) * 1000.0
        response.headers["X-Process-Time-Ms"] = f"{elapsed_ms:.2f}"
        logger.info(
            "%s %s -> %d in %.2f ms",
            request.method,
            request.url.path,
            response.status_code,
            elapsed_ms,
        )
        return response

    # Added after the timing middleware so it is the outermost layer and CORS headers
    # are present on every response, errors included.
    app.add_middleware(
        CORSMiddleware,
        allow_origins=list(cfg.allowed_origins),
        allow_credentials=False,
        allow_methods=["GET", "POST", "OPTIONS"],
        allow_headers=["Content-Type"],
        expose_headers=["X-Process-Time-Ms"],
    )

    app.add_exception_handler(StarletteHTTPException, _http_exception_handler)
    app.add_exception_handler(RequestValidationError, _validation_exception_handler)
    app.add_exception_handler(ApiError, _api_error_handler)
    app.add_exception_handler(Exception, _unhandled_exception_handler)

    @app.get("/api/health", response_model=HealthResponse, tags=["system"])
    async def health() -> HealthResponse:
        uptime = time.monotonic() - app.state.started_at
        return HealthResponse(status="ok", version=cfg.version, uptime_s=round(uptime, 3))

    app.include_router(router)
    return app


app = create_app()
