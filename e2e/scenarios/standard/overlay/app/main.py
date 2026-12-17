"""The application entry point for the standard E2E scenario.

`app/main.py` is deliberately application-owned: the generator emits routers and leaves
the ASGI assembly to the project. This file mounts the generated router, adds the health
endpoint the container module probes, and wires the generated observability lifecycle.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.generated.observability import (
    install_tracing,
    shutdown_observability,
    start_observability,
)
from app.generated.routes.handle_request import handle_request_router

start_observability("standard")


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    yield
    shutdown_observability()


app = FastAPI(title="standard", version="0.1.0", lifespan=lifespan)
install_tracing(app)


@app.get("/healthz")
async def healthz() -> dict[str, str]:
    return {"status": "ok"}


app.include_router(handle_request_router)
