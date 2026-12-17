# Created once by AID Framework "@aid-framework/generator-py-fastapi". Edit freely.
# The generator never overwrites this file: it is yours. See aid.manifest.json.

"""The `apply_change` tool implementation for the enterprise E2E scenario.

The generated runtime enforces the OIDC principal, the `app:write` scope policy,
confirmation, and the checkpoint signature before this body runs. Here the approved
change is recorded in the operator-supplied Postgres database named by `DATABASE_URL`,
which gives the test an observable side effect to assert without adding another network
dependency.
"""

from __future__ import annotations

import asyncio
import os

import psycopg

from ...generated.contracts import ToolContext
from ...generated.contracts.apply_change import ApplyChangeTool
from ...generated.schemas import ChangeRequest

_TABLE = (
    "CREATE TABLE IF NOT EXISTS applied_changes ("
    "id BIGSERIAL PRIMARY KEY, "
    "summary TEXT NOT NULL, "
    "approved BOOLEAN NOT NULL, "
    "created_at TIMESTAMPTZ NOT NULL DEFAULT now())"
)


class ApplyChange(ApplyChangeTool):
    """Record one human-approved change in Postgres."""

    async def __call__(self, ctx: ToolContext, req: ChangeRequest) -> ChangeRequest:
        """The validated arguments are in `req`; `ctx` carries the wire name and arguments."""

        await asyncio.to_thread(self._record, req)
        return req

    @staticmethod
    def _record(req: ChangeRequest) -> None:
        dsn = os.environ.get("DATABASE_URL", "")
        if not dsn:
            raise RuntimeError(
                "DATABASE_URL is not set; the enterprise app declares postgres state"
            )
        with psycopg.connect(dsn) as connection:
            connection.execute(_TABLE)
            connection.execute(
                "INSERT INTO applied_changes (summary, approved) VALUES (%s, %s)",
                (req.summary, req.approved),
            )
