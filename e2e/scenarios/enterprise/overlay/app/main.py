"""The application entry point for the enterprise E2E scenario.

The generated router already carries the OIDC verifier (`identity.verifiedBy: aid`), the
HITL and checkpoint routes, and the guardrails. The application mounts both routers and
the health endpoint; it does not override `current_principal`.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.generated.agents import agent_router
from app.generated.observability import (
    install_tracing,
    shutdown_observability,
    start_observability,
)
from app.generated.routes.handle_request import handle_request_router

start_observability("enterprise")


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    yield
    shutdown_observability()


app = FastAPI(title="enterprise", version="0.1.0", lifespan=lifespan)
install_tracing(app)


@app.get("/healthz")
async def healthz() -> dict[str, str]:
    return {"status": "ok"}


app.include_router(handle_request_router)
app.include_router(agent_router)
