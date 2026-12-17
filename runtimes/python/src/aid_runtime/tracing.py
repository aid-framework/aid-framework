"""OpenTelemetry tracing using the GenAI semantic conventions.

Attribute names come from the OpenTelemetry GenAI conventions (``gen_ai.*``) so
spans land in any OTLP backend already understood as model telemetry. Attributes
the conventions do not cover -- which pinned alias produced the call, and what it
cost -- are namespaced under ``aid.*`` rather than smuggled into a ``gen_ai.*``
key with the wrong meaning.

Only the OpenTelemetry *API* is a runtime dependency, so every call here is a no-op in a
process that installed no provider. That is deliberate: a library must not decide a host
application's telemetry destination. Installing an exporter is the application's decision
and happens through :func:`aid_runtime.telemetry.configure_export`, which is what makes the
spans written here leave the process.

The canonical span set has one root per request or run and children for pipeline steps,
agents, model calls, tool calls and retrieval. Every span goes through
:func:`runtime_span`, which keeps the OTel context and the local JSONL sink's ids in
step -- the JSONL record uses the OTel span's ids when a provider is installed, and
generates W3C-shaped ids once at the root when none is.
"""

from __future__ import annotations

import contextlib
import os
import threading
from collections.abc import Iterator, Sequence
from typing import Any, Protocol

from opentelemetry import trace
from opentelemetry.context import Context
from opentelemetry.trace import Span, SpanKind, Status, StatusCode
from opentelemetry.trace.propagation.tracecontext import TraceContextTextMapPropagator

from aid_runtime.local_trace import current_trace_ids, finish_span, wrap_span
from aid_runtime.types import TokenUsage

__all__ = [
    "ATTRIBUTES",
    "CONTENT_ENV",
    "CONTENT_MODES",
    "DEFAULT_CONTENT_MAX_CHARS",
    "GEN_AI_OPERATION_CHAT",
    "GEN_AI_OPERATION_EXECUTE_TOOL",
    "GEN_AI_OPERATION_INVOKE_AGENT",
    "GEN_AI_OPERATION_INVOKE_PIPELINE",
    "GEN_AI_OPERATION_RETRIEVE",
    "MAX_CONTENT_CHARS",
    "MAX_CONTENT_MAX_CHARS",
    "GuardrailEvent",
    "TracingMiddleware",
    "agent_span",
    "aid_attributes",
    "configure_content_policy",
    "content_capture_enabled",
    "get_tracer",
    "llm_span",
    "outgoing_trace_headers",
    "pipeline_span",
    "record_attributes",
    "record_content",
    "record_cost",
    "record_exception",
    "record_guardrail",
    "record_usage",
    "retrieval_span",
    "runtime_span",
    "server_span",
    "tool_span",
]

GEN_AI_OPERATION_CHAT = "chat"
GEN_AI_OPERATION_INVOKE_AGENT = "invoke_agent"
GEN_AI_OPERATION_EXECUTE_TOOL = "execute_tool"
GEN_AI_OPERATION_RETRIEVE = "retrieve"
GEN_AI_OPERATION_INVOKE_PIPELINE = "invoke_pipeline"

_TRACE_PARENT_FLAGS_SAMPLED = "01"

#: The GenAI semantic-convention attribute keys this runtime writes.
ATTRIBUTES: dict[str, str] = {
    "system": "gen_ai.system",
    "operation": "gen_ai.operation.name",
    "request_model": "gen_ai.request.model",
    "request_temperature": "gen_ai.request.temperature",
    "request_max_tokens": "gen_ai.request.max_tokens",
    "response_model": "gen_ai.response.model",
    "response_finish_reasons": "gen_ai.response.finish_reasons",
    "input_tokens": "gen_ai.usage.input_tokens",
    "output_tokens": "gen_ai.usage.output_tokens",
    "agent_name": "gen_ai.agent.name",
    "agent_standard_id": "gen_ai.agent.id",
    "tool_name": "gen_ai.tool.name",
    "tool_call_id": "gen_ai.tool.call.id",
    "input_messages": "gen_ai.input.messages",
    "output_messages": "gen_ai.output.messages",
    # HTTP semantic conventions for the server span.
    "http_method": "http.request.method",
    "http_route": "http.route",
    "http_status": "http.response.status_code",
    # Framework-specific, deliberately outside the gen_ai namespace.
    "alias": "aid.model.alias",
    "cost_usd": "aid.cost.usd",
    "attempts": "aid.gateway.attempts",
    "tool_names": "aid.tool.names",
    "tool_status": "aid.tool.status",
    "pipeline_id": "aid.pipeline.id",
    "pipeline_step": "aid.pipeline.step",
    "pipeline_stop_reason": "aid.pipeline.stop_reason",
    "pipeline_status": "aid.pipeline.status",
    "retriever_id": "aid.retriever.id",
    "retrieval_top_k": "aid.retrieval.top_k",
    "retrieval_items": "aid.retrieval.items",
    "retrieval_doc_ids": "aid.retrieval.doc_ids",
    # Agent loop. ``agent_status`` is the run's terminal state, recorded on the
    # agent span so a paused run is distinguishable from a completed one without
    # reading the loop's return value.
    "agent_id": "aid.agent.id",
    "agent_engine": "aid.agent.engine",
    "agent_steps": "aid.agent.steps",
    "agent_status": "aid.agent.status",
    "agent_transfer_to": "aid.agent.transfer.to",
    "agent_delegate_to": "aid.agent.delegate.to",
    "agent_budget_degraded": "aid.agent.budget.degraded",
    "agent_budget_from": "aid.agent.budget.from",
    "agent_budget_to": "aid.agent.budget.to",
    # Human-in-the-loop: who was asked, on what channel, at which step, and what
    # they decided. A pause is an ordinary outcome, not an error.
    "hitl_channel": "aid.hitl.channel",
    "hitl_when": "aid.hitl.when",
    "hitl_decision": "aid.hitl.decision",
    "hitl_step": "aid.hitl.step",
    "hitl_phase": "aid.hitl.phase",
    "memory_scope": "aid.memory.scope",
    "memory_entries": "aid.memory.entries",
    "memory_tokens": "aid.memory.tokens",
    # Guardrails. An event per hit rather than one attribute, for the same reason
    # HITL uses events: several guardrails can fire at one stage, and a single
    # attribute would keep only the last one while still looking complete.
    "guardrail_id": "aid.guardrail.id",
    "guardrail_stage": "aid.guardrail.stage",
    "guardrail_action": "aid.guardrail.action",
    "guardrail_policies": "aid.guardrail.policies",
    # Payload text. Written only when ``AID_TRACE_CONTENT`` asks for it; see
    # :func:`record_content` for why the default is off.
    "input_text": "aid.input.text",
    "output_text": "aid.output.text",
    "content_truncated": "aid.content.truncated",
    "content_truncated_fields": "aid.content.truncated.fields",
}

#: The environment variable that opts in to recording prompt and completion text.
CONTENT_ENV = "AID_TRACE_CONTENT"

#: Longest payload fragment a span records. A dataset needs enough of the input to
#: name the case, not a full transcript, and an unbounded attribute would put a
#: megabyte into one JSONL line.
MAX_CONTENT_CHARS = 4000

#: The content policies a spec (0.41+) may declare. There is deliberately no raw mode.
CONTENT_MODES = ("none", "redacted")

#: Compatibility default and hard cap for `observability.contentMaxChars`.
DEFAULT_CONTENT_MAX_CHARS = MAX_CONTENT_CHARS
MAX_CONTENT_MAX_CHARS = 64000

#: Spec-declared content policy. `None` preserves pre-0.41 environment behavior
#: (`AID_TRACE_CONTENT`); `none` and `redacted` are authoritative and the environment
#: cannot widen them.
_CONTENT_POLICY: str | None = None
_CONTENT_MAX_CHARS = MAX_CONTENT_CHARS
_CONTENT_LOCK = threading.Lock()

_TRACER_NAME = "aid_runtime"
_PROPAGATOR = TraceContextTextMapPropagator()


def get_tracer(name: str = _TRACER_NAME) -> trace.Tracer:
    return trace.get_tracer(name)


def _current_parent_ids() -> tuple[str, str] | None:
    """The active OTel span's ``(trace_id, span_id)`` when a real span context exists."""
    context = trace.get_current_span().get_span_context()
    if not getattr(context, "is_valid", False):
        return None
    return f"{context.trace_id:032x}", f"{context.span_id:016x}"


def _parent_context(
    traceparent: str | None, tracestate: str | None
) -> tuple[Context | None, tuple[str, str] | None]:
    """Extract a W3C remote parent, or fall back to the active OTel/local span.

    ``traceparent`` is untrusted request input: extraction failure is ignored, and the
    span starts from the current context (or as a root) rather than failing the request.
    """
    if traceparent:
        carrier = {"traceparent": traceparent}
        if tracestate:
            carrier["tracestate"] = tracestate
        extracted = _PROPAGATOR.extract(carrier)
        remote = trace.get_current_span(extracted).get_span_context()
        if getattr(remote, "is_valid", False):
            return extracted, (f"{remote.trace_id:032x}", f"{remote.span_id:016x}")
    return None, _current_parent_ids()


@contextlib.contextmanager
def runtime_span(
    name: str,
    *,
    kind: SpanKind = SpanKind.INTERNAL,
    attributes: dict[str, Any] | None = None,
    tracer: trace.Tracer | None = None,
    traceparent: str | None = None,
    tracestate: str | None = None,
    record_exceptions: bool = True,
) -> Iterator[Span]:
    """Open a span in both the OTel context and the local JSONL sink.

    The span is active for the body, records an exception exactly once, and gives the local
    sink the same trace/span ids when a real OTel provider is installed. Without a
    provider it generates W3C-compatible ids once at the root and inherits them through
    the context variable, so a nested pipeline, agent and model call share one trace.
    """
    active = tracer or get_tracer()
    initial = dict(attributes or {})
    parent_context, parent_ids = _parent_context(traceparent, tracestate)
    options: dict[str, Any] = {
        "kind": kind,
        "attributes": initial,
        # The exception is recorded once, explicitly, below.
        "record_exception": False,
        "set_status_on_exception": False,
    }
    if parent_context is not None:
        options["context"] = parent_context
    with active.start_as_current_span(name, **options) as span:
        recorded = wrap_span(
            span,
            name=name,
            kind=kind.name,
            attributes=initial,
            parent_trace_id=parent_ids[0] if parent_ids is not None else None,
            parent_span_id=parent_ids[1] if parent_ids is not None else None,
        )
        try:
            yield recorded
        except BaseException as exc:
            if record_exceptions:
                record_exception(recorded, exc)
            raise
        finally:
            finish_span(recorded)


@contextlib.contextmanager
def llm_span(
    *,
    model: str,
    provider: str,
    operation: str = GEN_AI_OPERATION_CHAT,
    alias: str | None = None,
    temperature: float | None = None,
    max_tokens: int | None = None,
    tracer: trace.Tracer | None = None,
) -> Iterator[Span]:
    """Open a CLIENT span for one model call and close it with an error status."""
    attributes: dict[str, Any] = {
        ATTRIBUTES["system"]: provider,
        ATTRIBUTES["operation"]: operation,
        ATTRIBUTES["request_model"]: model,
    }
    if temperature is not None:
        attributes[ATTRIBUTES["request_temperature"]] = temperature
    if max_tokens is not None:
        attributes[ATTRIBUTES["request_max_tokens"]] = max_tokens
    if alias is not None:
        attributes[ATTRIBUTES["alias"]] = alias
    with runtime_span(
        f"{operation} {model}",
        kind=SpanKind.CLIENT,
        attributes=attributes,
        tracer=tracer,
    ) as span:
        yield span


def record_usage(span: Span, usage: TokenUsage) -> None:
    span.set_attribute(ATTRIBUTES["input_tokens"], usage.input_tokens)
    span.set_attribute(ATTRIBUTES["output_tokens"], usage.output_tokens)


def record_attributes(span: Span, **values: Any) -> None:
    """Attach ``aid.*`` attributes by short name, skipping ``None`` values.

    A recorded ``None`` would look like a decided empty value, so an attribute
    that does not apply is omitted rather than nulled.
    """
    for key, value in aid_attributes(**values).items():
        if value is not None:
            span.set_attribute(key, value)


def configure_content_policy(*, content: str | None = None, max_chars: int | None = None) -> None:
    """Apply the document's ``observability.content`` policy to every capture path.

    ``content=None`` restores the pre-0.41 behavior where ``AID_TRACE_CONTENT`` decides
    capture and the limit is :data:`MAX_CONTENT_CHARS`. A declared ``none`` or
    ``redacted`` is authoritative: the environment switch cannot widen a document that
    recorded metadata only, and a document that asked for redacted content does not need
    the switch. ``max_chars`` is bounded by :data:`MAX_CONTENT_MAX_CHARS`.
    """
    global _CONTENT_POLICY, _CONTENT_MAX_CHARS
    if content is not None and content not in CONTENT_MODES:
        raise ValueError(f"observability.content must be one of {CONTENT_MODES}")
    limit = DEFAULT_CONTENT_MAX_CHARS if content == "redacted" else MAX_CONTENT_CHARS
    if max_chars is not None:
        if (
            isinstance(max_chars, bool)
            or not isinstance(max_chars, int)
            or max_chars < 1
            or max_chars > MAX_CONTENT_MAX_CHARS
        ):
            raise ValueError(
                "observability.contentMaxChars must be an integer between 1 and "
                f"{MAX_CONTENT_MAX_CHARS}"
            )
        limit = max_chars
    with _CONTENT_LOCK:
        _CONTENT_POLICY = content
        _CONTENT_MAX_CHARS = limit


def _content_limit() -> int:
    with _CONTENT_LOCK:
        return _CONTENT_MAX_CHARS


def content_capture_enabled() -> bool:
    """Whether prompt and completion text should be attached to spans.

    A declared ``observability.content`` wins over the environment: ``none`` never
    captures, ``redacted`` always captures (the redaction boundary has already run),
    and only an undeclared pre-0.41 policy consults ``AID_TRACE_CONTENT``.
    """
    with _CONTENT_LOCK:
        policy = _CONTENT_POLICY
    if policy == "none":
        return False
    if policy == "redacted":
        return True
    return os.environ.get(CONTENT_ENV, "").strip().lower() in {"1", "true", "yes", "on"}


def _message_parts(text: str, role: str) -> list[dict[str, Any]]:
    """A standard GenAI message: role plus text part, as an OTLP array value."""
    return [{"role": role, "parts": [{"type": "text", "content": text}]}]


def record_content(span: Span, *, input_text: str | None, output_text: str | None) -> None:
    """Attach the prompt and the completion to a span **only** when asked to.

    Everything else this runtime records is a fact about a call -- a model, a token
    count, a price. Payloads are what a user said and what a model answered, so they
    stay out of the trace unless the operator names :data:`CONTENT_ENV`. Three
    reasons the default matters:

    - The sink writes to a local directory that a repository may commit and a CI log
      may echo, so text that is off by default cannot leak by accident.
    - Redaction happens before this call, in the caller that rendered the prompt: the
      gateway replaces every value the spec withholds with ``[redacted:<name>]`` in the
      text it hands to this function, so what arrives here is already the recordable
      form. This function does not redact, and must not: it receives prose, not the
      field bindings a value could be recognised by.
    - ``aid trace export --dataset`` is the one reader that wants the text, and it
      can only build a case from a run that recorded one.

    Empty and whitespace-only text is skipped, so a span that carried nothing does
    not look like a decided empty answer. The pre-0.41 ``aid.input.text`` and
    ``aid.output.text`` attributes stay for the CLI, while the standard
    ``gen_ai.input.messages``/``gen_ai.output.messages`` attributes (and the indexed
    ``gen_ai.prompt.0.*``/``gen_ai.completion.0.*`` pairs) let OTLP backends such as
    LangSmith display the payload as messages. Truncation is explicit via
    ``aid.content.truncated`` and ``aid.content.truncated.fields``.
    """
    if not content_capture_enabled():
        return
    limit = _content_limit()
    truncated_fields: list[str] = []
    fields = (
        ("input", input_text, "user", "input_text", "input_messages", "prompt"),
        ("output", output_text, "assistant", "output_text", "output_messages", "completion"),
    )
    for field, value, role, text_key, messages_key, legacy in fields:
        if value is None or value.strip() == "":
            continue
        bounded = value[:limit]
        if len(value) > limit:
            truncated_fields.append(field)
        span.set_attribute(ATTRIBUTES[text_key], bounded)
        span.set_attribute(ATTRIBUTES[messages_key], _message_parts(bounded, role))
        # LangSmith also maps the indexed legacy attributes explicitly; emitting both
        # makes the display independent of how a backend interprets message arrays.
        span.set_attribute(f"gen_ai.{legacy}.0.role", role)
        span.set_attribute(f"gen_ai.{legacy}.0.content", bounded)
    if truncated_fields:
        span.set_attribute(ATTRIBUTES["content_truncated"], True)
        span.set_attribute(ATTRIBUTES["content_truncated_fields"], truncated_fields)


@contextlib.contextmanager
def agent_span(
    *,
    agent_id: str,
    engine: str,
    tracer: trace.Tracer | None = None,
) -> Iterator[Span]:
    """Open an INTERNAL span for one agent's turn.

    INTERNAL, not CLIENT: an agent is not a remote service, and the model calls it
    makes open their own CLIENT child spans. The standard ``gen_ai.operation.name`` and
    ``gen_ai.agent.*`` attributes sit beside the existing ``aid.agent.*`` keys so
    OTLP backends recognise the span as an agent invocation.
    """
    attributes = aid_attributes(agent_id=agent_id, agent_engine=engine)
    attributes.update(
        {
            ATTRIBUTES["operation"]: GEN_AI_OPERATION_INVOKE_AGENT,
            ATTRIBUTES["agent_name"]: agent_id,
            ATTRIBUTES["agent_standard_id"]: agent_id,
        }
    )
    with runtime_span(
        f"invoke_agent {agent_id}",
        kind=SpanKind.INTERNAL,
        attributes=attributes,
        tracer=tracer,
    ) as span:
        yield span


@contextlib.contextmanager
def pipeline_span(pipeline_id: str, *, tracer: trace.Tracer | None = None) -> Iterator[Span]:
    """Open the INTERNAL root span for one pipeline run."""
    attributes = {
        ATTRIBUTES["operation"]: GEN_AI_OPERATION_INVOKE_PIPELINE,
        ATTRIBUTES["pipeline_id"]: pipeline_id,
    }
    with runtime_span(
        f"invoke_pipeline {pipeline_id}",
        kind=SpanKind.INTERNAL,
        attributes=attributes,
        tracer=tracer,
    ) as span:
        yield span


@contextlib.contextmanager
def tool_span(
    tool_name: str,
    *,
    call_id: str | None = None,
    tracer: trace.Tracer | None = None,
) -> Iterator[Span]:
    """Open a CLIENT span for one tool execution."""
    attributes: dict[str, Any] = {
        ATTRIBUTES["operation"]: GEN_AI_OPERATION_EXECUTE_TOOL,
        ATTRIBUTES["tool_name"]: tool_name,
    }
    if call_id is not None:
        attributes[ATTRIBUTES["tool_call_id"]] = call_id
    with runtime_span(
        f"execute_tool {tool_name}",
        kind=SpanKind.CLIENT,
        attributes=attributes,
        tracer=tracer,
    ) as span:
        yield span


@contextlib.contextmanager
def retrieval_span(
    retriever_id: str,
    *,
    top_k: int | None = None,
    tracer: trace.Tracer | None = None,
) -> Iterator[Span]:
    """Open a CLIENT span for one retriever call."""
    attributes: dict[str, Any] = {
        ATTRIBUTES["operation"]: GEN_AI_OPERATION_RETRIEVE,
        ATTRIBUTES["retriever_id"]: retriever_id,
    }
    if top_k is not None:
        attributes[ATTRIBUTES["retrieval_top_k"]] = top_k
    with runtime_span(
        f"retrieve {retriever_id}",
        kind=SpanKind.CLIENT,
        attributes=attributes,
        tracer=tracer,
    ) as span:
        yield span


@contextlib.contextmanager
def server_span(
    method: str,
    route: str,
    *,
    traceparent: str | None = None,
    tracestate: str | None = None,
    tracer: trace.Tracer | None = None,
) -> Iterator[Span]:
    """Open the SERVER span for one inbound HTTP request."""
    attributes = {
        ATTRIBUTES["http_method"]: method.upper(),
        ATTRIBUTES["http_route"]: route,
    }
    with runtime_span(
        f"{method.upper()} {route}",
        kind=SpanKind.SERVER,
        attributes=attributes,
        tracer=tracer,
        traceparent=traceparent,
        tracestate=tracestate,
    ) as span:
        yield span


class TracingMiddleware:
    """ASGI middleware that makes every HTTP request one complete trace.

    The span wraps the whole response, including a streaming body, captures the status
    from ``http.response.start`` and uses the matched route template when the router
    provides one. A valid incoming W3C ``traceparent`` becomes the parent so a request
    through a gateway or another service stays in one trace. It accepts the constructor
    shape Starlette's ``add_middleware`` passes and has no Starlette import of its own.
    """

    def __init__(self, app: Any, *, tracer_name: str = _TRACER_NAME) -> None:
        self.app = app
        self._tracer_name = tracer_name

    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> None:
        if scope.get("type") != "http":
            await self.app(scope, receive, send)
            return
        headers: dict[str, str] = {}
        for raw_key, raw_value in scope.get("headers", ()):
            headers[raw_key.decode("latin-1").lower()] = raw_value.decode("latin-1")
        method = str(scope.get("method", "GET")).upper()
        fallback_route = str(scope.get("path", "/"))
        status_holder: dict[str, int | None] = {"status": None}

        async def send_wrapper(message: dict[str, Any]) -> None:
            if message.get("type") == "http.response.start":
                status_holder["status"] = int(message.get("status", 0))
            await send(message)

        with server_span(
            method,
            fallback_route,
            traceparent=headers.get("traceparent"),
            tracestate=headers.get("tracestate"),
            tracer=get_tracer(self._tracer_name),
        ) as span:
            try:
                await self.app(scope, receive, send_wrapper)
            finally:
                route_object = scope.get("route")
                matched = getattr(route_object, "path", None)
                route = matched if isinstance(matched, str) and matched else fallback_route
                span.set_attribute(ATTRIBUTES["http_route"], route)
                span.update_name(f"{method} {route}")
                status = status_holder["status"]
                if status is not None:
                    span.set_attribute(ATTRIBUTES["http_status"], status)


def outgoing_trace_headers() -> dict[str, str]:
    """W3C propagation headers for an outbound request made inside an active span.

    Uses the active OpenTelemetry context when one exists and falls back to the local
    JSONL span stack when no provider is installed, so locally traced calls still carry
    a ``traceparent``.
    """
    carrier: dict[str, str] = {}
    _PROPAGATOR.inject(carrier)
    if "traceparent" in carrier:
        return carrier
    active = current_trace_ids()
    if active is None:
        return carrier
    span_id, trace_id = active
    carrier["traceparent"] = f"00-{trace_id}-{span_id}-{_TRACE_PARENT_FLAGS_SAMPLED}"
    return carrier


def record_hitl(
    span: Span,
    *,
    phase: str,
    channel: str = "",
    decision: str | None = None,
    when: str | None = None,
    step: int | None = None,
) -> None:
    """Record one pause or resume of a human-in-the-loop gate.

    An event, not only attributes: a run can pause and resume more than once, and a
    span attribute would silently keep the last decision while the span still looked
    like it paused exactly once. ``phase`` is ``pause`` or ``resume``.
    """
    attributes: dict[str, Any] = {
        ATTRIBUTES["hitl_phase"]: phase,
        ATTRIBUTES["hitl_channel"]: channel,
    }
    if when is not None:
        attributes[ATTRIBUTES["hitl_when"]] = when
    if decision is not None:
        attributes[ATTRIBUTES["hitl_decision"]] = decision
    if step is not None:
        attributes[ATTRIBUTES["hitl_step"]] = step
    span.add_event("aid.hitl", attributes)


class GuardrailEvent(Protocol):
    """The fields :func:`record_guardrail` reads from a fired guardrail.

    Structural on purpose. Importing ``GuardrailRecord`` would close a module cycle --
    ``guardrails`` imports the decision client, which imports this module, which would
    import ``guardrails`` again -- and a protocol keeps the annotation honest without
    the import.
    """

    @property
    def guardrail(self) -> str:
        raise NotImplementedError

    @property
    def stage(self) -> str:
        raise NotImplementedError

    @property
    def action(self) -> str:
        raise NotImplementedError

    @property
    def policies(self) -> Sequence[str]:
        raise NotImplementedError


def record_guardrail(span: Span, record: GuardrailEvent) -> None:
    """Record one guardrail hit as an ``aid.guardrail`` span event."""
    span.add_event(
        "aid.guardrail",
        {
            ATTRIBUTES["guardrail_id"]: record.guardrail,
            ATTRIBUTES["guardrail_stage"]: record.stage,
            ATTRIBUTES["guardrail_action"]: record.action,
            ATTRIBUTES["guardrail_policies"]: ",".join(record.policies),
        },
    )


def record_cost(span: Span, cost_usd: float, *, alias: str | None = None) -> None:
    span.set_attribute(ATTRIBUTES["cost_usd"], cost_usd)
    if alias is not None:
        span.set_attribute(ATTRIBUTES["alias"], alias)


def record_exception(span: Span, exc: BaseException) -> None:
    span.record_exception(exc)
    span.set_status(Status(StatusCode.ERROR, str(exc)))


def aid_attributes(**values: Any) -> dict[str, Any]:
    """Map short names from :data:`ATTRIBUTES` to their namespaced keys.

    Unmapped names pass through, so a caller can attach a bespoke ``aid.*``
    attribute without editing this module.
    """
    return {ATTRIBUTES.get(key, key): value for key, value in values.items()}
