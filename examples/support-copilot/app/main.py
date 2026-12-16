"""The ASGI entry point for `support-copilot`.

This file is hand-written, not generated: the generator owns the routes, and an
application decides what to mount and how to run it. Every route it mounts comes
from the generated tree, so `uvicorn app.main:app` serves the spec.
"""

from __future__ import annotations

from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.generated.agents import agent_router
from app.generated.agents import current_principal as unverified_principal
from app.generated.observability import (
    install_tracing,
    shutdown_observability,
    start_observability,
)
from app.generated.routes.answer_ticket import answer_ticket_router
from app.principal_demo import current_principal

# The calls the generator cannot write: this file is the application's, so the exporters
# are installed from here. `start_observability` returns a status per signal rather than
# raising, so a collector address missing at startup leaves the service serving instead of
# crash-looping -- log the statuses, do not guard them. The middleware makes every request
# one server span sharing W3C trace ids with the local JSONL sink, and the lifespan flushes
# buffered telemetry on shutdown.
start_observability("support-copilot")


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    yield
    shutdown_observability()


app = FastAPI(title="support-copilot", version="0.1.0", lifespan=lifespan)
"""The application the spec describes, wired to the routers the generator emitted."""
install_tracing(app)

# The one line that makes an agent's `auth` policy mean something. The generated route
# resolves the caller through `current_principal`, which returns an *unauthenticated*
# principal because nothing generated verifies a token; this app replaces that dependency
# with its own verifier (`app/principal_demo.py`). Without the override every
# `isAuthenticated()` policy is false and a write tool is refused, which is the fail-closed
# default rather than a broken one.
app.dependency_overrides[unverified_principal] = current_principal

app.include_router(answer_ticket_router)
app.include_router(agent_router)
