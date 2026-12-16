"""The ASGI entry point for `guarded-reply`.

This file is hand-written, not generated: the generator owns the routes, and an
application decides what to mount and how to run it. Every route it mounts comes
from the generated tree, so `uvicorn app.main:app` serves the spec.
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
from app.generated.routes.answer_message import answer_message_router

# The calls the generator cannot write: this file is the application's, so the exporters
# are installed from here. `start_observability` returns a status per signal rather than
# raising, so a collector address that is missing at startup leaves the service serving
# instead of crash-looping. The middleware gives each request a server span and the
# lifespan flushes buffered telemetry on shutdown.
start_observability("guarded-reply")


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    yield
    shutdown_observability()


app = FastAPI(title="guarded-reply", version="0.1.0", lifespan=lifespan)
"""The application the spec describes, wired to the router the generator emitted."""
install_tracing(app)

app.include_router(answer_message_router)
