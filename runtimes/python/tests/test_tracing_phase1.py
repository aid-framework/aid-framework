"""Phase 1 tracing: canonical spans, W3C context, shared ids and content attributes."""

from __future__ import annotations

import json
import logging
from collections.abc import Mapping
from pathlib import Path
from typing import Any

import pytest
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import SpanKind, StatusCode, Tracer

from aid_runtime import (
    ATTRIBUTES,
    CONTENT_ENV,
    MAX_CONTENT_CHARS,
    TRACE_DIR_ENV,
    Capability,
    CompletionRequest,
    CostProfile,
    FakeProvider,
    ModelGateway,
    ModelSpec,
    Pipeline,
    PipelineContext,
    RetrievalResult,
    StopPipeline,
    Tool,
    ToolCall,
    ToolExecutor,
    TracingMiddleware,
    agent_span,
    outgoing_trace_headers,
    pipeline_span,
    record_content,
    retrieval_span,
    runtime_span,
    server_span,
    tool_span,
)
from aid_runtime.retrieval.citations import RetrievedItem, cite
from retrieval_support import binding, chunk


class BoomError(Exception):
    """A failure with an unmistakable message."""


def _recording_tracer() -> tuple[Tracer, InMemorySpanExporter]:
    exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(exporter))
    return provider.get_tracer("aid-runtime-phase1-tests"), exporter


def _lines(directory: Path) -> list[dict[str, Any]]:
    (path,) = directory.glob("trace-*.jsonl")
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines()]


def _normalize(value: Any) -> Any:
    if isinstance(value, Mapping):
        return {str(key): _normalize(item) for key, item in value.items()}
    if isinstance(value, (list, tuple)):
        return [_normalize(item) for item in value]
    return value


def test_runtime_span_shares_ids_with_the_otel_provider(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(TRACE_DIR_ENV, str(tmp_path))
    tracer, exporter = _recording_tracer()

    with runtime_span("root", tracer=tracer), runtime_span("child", tracer=tracer):
        pass

    spans = {span.name: span for span in exporter.get_finished_spans()}
    lines = {line["name"]: line for line in _lines(tmp_path)}
    root, child = spans["root"], spans["child"]
    assert lines["root"]["trace_id"] == f"{root.context.trace_id:032x}"
    assert lines["root"]["span_id"] == f"{root.context.span_id:016x}"
    assert lines["root"]["parent_span_id"] is None
    assert lines["child"]["trace_id"] == f"{child.context.trace_id:032x}"
    assert lines["child"]["trace_id"] == lines["root"]["trace_id"]
    assert lines["child"]["parent_span_id"] == lines["root"]["span_id"]


def test_without_a_provider_the_local_sink_makes_w3c_ids_once_at_the_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(TRACE_DIR_ENV, str(tmp_path))

    with runtime_span("root"), runtime_span("child"):
        pass

    lines = {line["name"]: line for line in _lines(tmp_path)}
    root, child = lines["root"], lines["child"]
    assert len(root["trace_id"]) == 32
    assert len(root["span_id"]) == 16
    assert int(root["trace_id"], 16) != 0
    assert int(root["span_id"], 16) != 0
    assert root["parent_span_id"] is None
    assert child["trace_id"] == root["trace_id"]
    assert child["parent_span_id"] == root["span_id"]


def test_runtime_span_extracts_a_remote_traceparent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(TRACE_DIR_ENV, str(tmp_path))
    tracer, exporter = _recording_tracer()
    traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"

    with runtime_span("server", tracer=tracer, traceparent=traceparent):
        pass

    (recorded,) = exporter.get_finished_spans()
    assert recorded.context.trace_id == 0x4BF92F3577B34DA6A3CE929D0E0E4736
    assert recorded.parent is not None
    assert recorded.parent.span_id == 0x00F067AA0BA902B7
    (line,) = _lines(tmp_path)
    assert line["trace_id"] == "4bf92f3577b34da6a3ce929d0e0e4736"
    assert line["parent_span_id"] == "00f067aa0ba902b7"


def test_an_invalid_traceparent_is_ignored_without_failing_the_span() -> None:
    tracer, exporter = _recording_tracer()

    with runtime_span("root", tracer=tracer, traceparent="not-a-traceparent"):
        pass

    (recorded,) = exporter.get_finished_spans()
    assert recorded.parent is None
    assert recorded.context.is_valid


def test_outgoing_trace_headers_use_otel_context_then_local_ids(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(TRACE_DIR_ENV, str(tmp_path))
    assert outgoing_trace_headers() == {}

    with runtime_span("local-root"):
        local_headers = outgoing_trace_headers()
    (local_line,) = _lines(tmp_path)
    assert local_headers == {
        "traceparent": (f"00-{local_line['trace_id']}-{local_line['span_id']}-01")
    }

    trace_exporter = InMemorySpanExporter()
    provider = TracerProvider()
    provider.add_span_processor(SimpleSpanProcessor(trace_exporter))
    tracer = provider.get_tracer("aid-runtime-phase1-tests")
    with runtime_span("otel-root", tracer=tracer):
        otel_headers = outgoing_trace_headers()
    (otel_span,) = trace_exporter.get_finished_spans()
    version, trace_id, span_id, flags = otel_headers["traceparent"].split("-")
    assert version == "00"
    assert trace_id == f"{otel_span.context.trace_id:032x}"
    assert span_id == f"{otel_span.context.span_id:016x}"
    assert len(flags) == 2


def test_agent_tool_retrieval_and_server_spans_carry_standard_attributes() -> None:
    tracer, exporter = _recording_tracer()

    with agent_span(agent_id="triage", engine="native", tracer=tracer):
        pass
    with tool_span("lookup", call_id="call-1", tracer=tracer):
        pass
    with retrieval_span("handbook", top_k=4, tracer=tracer):
        pass
    with server_span("post", "/items/{id}", tracer=tracer):
        pass

    spans = {span.name: span for span in exporter.get_finished_spans()}
    agent = spans["invoke_agent triage"]
    assert agent.kind is SpanKind.INTERNAL
    assert agent.attributes is not None
    assert agent.attributes["gen_ai.operation.name"] == "invoke_agent"
    assert agent.attributes["gen_ai.agent.name"] == "triage"
    assert agent.attributes["gen_ai.agent.id"] == "triage"
    assert agent.attributes["aid.agent.id"] == "triage"
    assert agent.attributes["aid.agent.engine"] == "native"

    tool = spans["execute_tool lookup"]
    assert tool.kind is SpanKind.CLIENT
    assert tool.attributes is not None
    assert tool.attributes["gen_ai.operation.name"] == "execute_tool"
    assert tool.attributes["gen_ai.tool.name"] == "lookup"
    assert tool.attributes["gen_ai.tool.call.id"] == "call-1"

    retrieval = spans["retrieve handbook"]
    assert retrieval.kind is SpanKind.CLIENT
    assert retrieval.attributes is not None
    assert retrieval.attributes["gen_ai.operation.name"] == "retrieve"
    assert retrieval.attributes["aid.retriever.id"] == "handbook"
    assert retrieval.attributes["aid.retrieval.top_k"] == 4

    server = spans["POST /items/{id}"]
    assert server.kind is SpanKind.SERVER
    assert server.attributes is not None
    assert server.attributes["http.request.method"] == "POST"
    assert server.attributes["http.route"] == "/items/{id}"


async def test_pipeline_opens_one_root_and_nested_pipelines_do_not_add_one(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(TRACE_DIR_ENV, str(tmp_path))

    async def first(context: PipelineContext) -> PipelineContext:
        return context.with_values(first=True)

    async def nested(context: PipelineContext) -> PipelineContext:
        return await Pipeline.of(first, name="inner").run(context)

    await Pipeline.of(first, nested, name="answer").run()

    lines = _lines(tmp_path)
    roots = [
        line
        for line in lines
        if line["attributes"].get(ATTRIBUTES["operation"]) == "invoke_pipeline"
    ]
    assert len(roots) == 1
    root = roots[0]
    assert root["name"] == "invoke_pipeline answer"
    assert root["kind"] == "INTERNAL"
    assert root["attributes"][ATTRIBUTES["pipeline_id"]] == "answer"
    assert root["attributes"][ATTRIBUTES["pipeline_status"]] == "completed"
    steps = [line for line in lines if ATTRIBUTES["pipeline_step"] in line["attributes"]]
    assert [line["attributes"][ATTRIBUTES["pipeline_step"]] for line in steps] == [
        "first",
        "first",
        "nested",
    ]
    assert all(line["trace_id"] == root["trace_id"] for line in lines)


async def test_a_stopped_pipeline_records_its_reason_and_status(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(TRACE_DIR_ENV, str(tmp_path))

    async def stop(_: PipelineContext) -> PipelineContext:
        raise StopPipeline("enough")

    await Pipeline.of(stop, name="answer").run()

    lines = _lines(tmp_path)
    root = next(line for line in lines if line["name"] == "invoke_pipeline answer")
    assert root["attributes"][ATTRIBUTES["pipeline_status"]] == "stopped"
    step = next(line for line in lines if ATTRIBUTES["pipeline_step"] in line["attributes"])
    assert step["attributes"][ATTRIBUTES["pipeline_stop_reason"]] == "enough"


def _executor() -> ToolExecutor:
    schema: dict[str, Any] = {
        "type": "object",
        "properties": {"city": {"type": "string"}},
        "required": ["city"],
    }

    def ok(city: str) -> dict[str, str]:
        return {"city": city}

    def fail(city: str) -> dict[str, str]:
        raise BoomError(f"no weather for {city}")

    return ToolExecutor(
        [Tool.of("ok", ok, parameters=schema), Tool.of("fail", fail, parameters=schema)]
    )


async def test_tool_spans_record_success_invalid_arguments_and_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(TRACE_DIR_ENV, str(tmp_path))
    executor = _executor()

    await executor.execute(ToolCall(id="c1", name="ok", arguments={"city": "Paris"}))
    await executor.execute(ToolCall(id="c2", name="ok", arguments={}))
    await executor.execute(ToolCall(id="c3", name="fail", arguments={"city": "Mars"}))

    lines = {line["attributes"].get("gen_ai.tool.call.id"): line for line in _lines(tmp_path)}
    assert lines["c1"]["name"] == "execute_tool ok"
    assert lines["c1"]["kind"] == "CLIENT"
    assert lines["c1"]["attributes"][ATTRIBUTES["tool_status"]] == "ok"
    assert lines["c2"]["attributes"][ATTRIBUTES["tool_status"]] == "error"
    assert lines["c2"]["status"]["code"] == "ERROR"
    assert lines["c3"]["attributes"][ATTRIBUTES["tool_status"]] == "error"
    assert lines["c3"]["status"]["code"] == "ERROR"
    assert lines["c3"]["events"][0]["name"] == "exception"


async def test_retriever_retrieve_records_a_span_with_result_counts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(TRACE_DIR_ENV, str(tmp_path))
    retriever = __import__("aid_runtime.retrieval.retriever", fromlist=["Retriever"]).Retriever(
        binding(top_k=3)
    )
    one = chunk("doc-1", "first passage")
    second = chunk("doc-2", "second passage")

    async def fake_retrieve(query: str, wanted: int) -> RetrievalResult:
        assert query == "weather"
        assert wanted == 2
        return RetrievalResult(
            retriever="docs",
            query=query,
            items=(
                RetrievedItem(chunk=one, score=0.9, rank=1, citation=cite(one)),
                RetrievedItem(chunk=second, score=0.5, rank=2, citation=cite(second)),
            ),
        )

    retriever._retrieve_query = fake_retrieve
    result = await retriever.retrieve("weather", top_k=2)
    assert len(result) == 2

    (line,) = _lines(tmp_path)
    assert line["name"] == "retrieve docs"
    assert line["kind"] == "CLIENT"
    attributes = line["attributes"]
    assert attributes[ATTRIBUTES["operation"]] == "retrieve"
    assert attributes[ATTRIBUTES["retriever_id"]] == "docs"
    assert attributes[ATTRIBUTES["retrieval_top_k"]] == 2
    assert attributes[ATTRIBUTES["retrieval_items"]] == 2
    assert attributes[ATTRIBUTES["retrieval_doc_ids"]] == ["doc-1", "doc-2"]


async def test_tracing_middleware_makes_one_server_span_for_a_request(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    tracer, exporter = _recording_tracer()

    class Route:
        path = "/items/{item_id}"

    async def app(scope: dict[str, Any], receive: Any, send: Any) -> None:
        scope["route"] = Route()
        await send({"type": "http.response.start", "status": 201, "headers": []})
        await send({"type": "http.response.body", "body": b"ok"})

    middleware = TracingMiddleware(app)
    traceparent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"
    scope: dict[str, Any] = {
        "type": "http",
        "method": "post",
        "path": "/items/42",
        "headers": [(b"traceparent", traceparent.encode("ascii"))],
    }
    sent: list[dict[str, Any]] = []

    async def receive() -> dict[str, Any]:
        return {"type": "http.request", "body": b"", "more_body": False}

    async def send(message: dict[str, Any]) -> None:
        sent.append(message)

    import aid_runtime.tracing as tracing

    monkeypatch.setattr(tracing, "get_tracer", lambda name="aid_runtime": tracer)
    await middleware(scope, receive, send)

    (recorded,) = exporter.get_finished_spans()
    assert recorded.name == "POST /items/{item_id}"
    assert recorded.kind is SpanKind.SERVER
    assert recorded.attributes is not None
    assert recorded.attributes["http.request.method"] == "POST"
    assert recorded.attributes["http.route"] == "/items/{item_id}"
    assert recorded.attributes["http.response.status_code"] == 201
    assert recorded.context.trace_id == 0x4BF92F3577B34DA6A3CE929D0E0E4736
    assert [message["type"] for message in sent] == [
        "http.response.start",
        "http.response.body",
    ]


def test_record_content_emits_standard_messages_and_truncation_markers(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(CONTENT_ENV, "1")
    tracer, exporter = _recording_tracer()
    long_output = "y" * (MAX_CONTENT_CHARS + 10)

    with runtime_span("chat", tracer=tracer) as span:
        record_content(span, input_text="hello", output_text=long_output)

    (recorded,) = exporter.get_finished_spans()
    assert recorded.attributes is not None
    attributes = dict(recorded.attributes)
    assert attributes["aid.input.text"] == "hello"
    assert attributes["aid.output.text"] == "y" * MAX_CONTENT_CHARS
    assert _normalize(attributes["gen_ai.input.messages"]) == [
        {"role": "user", "parts": [{"type": "text", "content": "hello"}]}
    ]
    assert _normalize(attributes["gen_ai.output.messages"]) == [
        {"role": "assistant", "parts": [{"type": "text", "content": "y" * MAX_CONTENT_CHARS}]}
    ]
    assert attributes["gen_ai.prompt.0.role"] == "user"
    assert attributes["gen_ai.prompt.0.content"] == "hello"
    assert attributes["gen_ai.completion.0.role"] == "assistant"
    assert attributes["gen_ai.completion.0.content"] == "y" * MAX_CONTENT_CHARS
    assert attributes["aid.content.truncated"] is True
    assert _normalize(attributes["aid.content.truncated.fields"]) == ["output"]


async def test_gateway_generate_and_stream_record_response_model_and_finish_reason(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(TRACE_DIR_ENV, str(tmp_path))
    model = ModelSpec(
        name="fake-small-1",
        provider="fake",
        cost=CostProfile(input_per_1k_usd=0.15, output_per_1k_usd=0.60),
        context_window=128_000,
        max_output_tokens=4_096,
        capabilities=frozenset(
            {Capability.TOOL_CALLING, Capability.STRUCTURED_OUTPUT, Capability.STREAMING}
        ),
    )
    gateway = ModelGateway({"fake": FakeProvider(seed=0)}, {"small": model})

    await gateway.generate("small", CompletionRequest.prompt("hello"))
    calls = [line for line in _lines(tmp_path) if line["kind"] == "CLIENT"]
    assert calls
    assert calls[-1]["attributes"][ATTRIBUTES["response_model"]] == "fake-small-1"
    assert calls[-1]["attributes"][ATTRIBUTES["response_finish_reasons"]] == ["stop"]

    seen = len(_lines(tmp_path))
    frames = [
        frame async for frame in gateway.stream("small", CompletionRequest.prompt("hello again"))
    ]
    assert frames
    calls = [line for line in _lines(tmp_path)[seen:] if line["kind"] == "CLIENT"]
    assert calls[-1]["attributes"][ATTRIBUTES["response_model"]] == "fake-small-1"
    assert calls[-1]["attributes"][ATTRIBUTES["response_finish_reasons"]] == ["stop"]


def test_deep_agents_warns_once_when_langsmith_tracing_is_enabled(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    deep_agents = pytest.importorskip("aid_runtime.agents.deep_agents")
    monkeypatch.setitem(deep_agents._LANGSMITH_WARNING_STATE, "emitted", False)
    monkeypatch.setenv("LANGSMITH_TRACING", "true")

    with caplog.at_level(logging.WARNING, logger=deep_agents.__name__):
        deep_agents._warn_if_langsmith_tracing_enabled()
        deep_agents._warn_if_langsmith_tracing_enabled()

    warnings = [
        record.getMessage()
        for record in caplog.records
        if record.name == deep_agents.__name__ and record.levelno == logging.WARNING
    ]
    assert len(warnings) == 1
    assert "LANGSMITH_TRACING" in warnings[0]
    assert "duplicating" in warnings[0]


def test_deep_agents_does_not_warn_when_langsmith_tracing_is_off(
    monkeypatch: pytest.MonkeyPatch, caplog: pytest.LogCaptureFixture
) -> None:
    deep_agents = pytest.importorskip("aid_runtime.agents.deep_agents")
    monkeypatch.setitem(deep_agents._LANGSMITH_WARNING_STATE, "emitted", False)
    monkeypatch.delenv("LANGSMITH_TRACING", raising=False)
    monkeypatch.delenv("LANGCHAIN_TRACING_V2", raising=False)

    with caplog.at_level(logging.WARNING, logger=deep_agents.__name__):
        deep_agents._warn_if_langsmith_tracing_enabled()

    assert [record for record in caplog.records if record.name == deep_agents.__name__] == []


def test_a_server_span_reports_an_error_status_from_an_unhandled_exception() -> None:
    tracer, exporter = _recording_tracer()

    caught = False
    try:
        with pipeline_span("refund", tracer=tracer):
            raise BoomError("failed")
    except BoomError:
        caught = True
    assert caught

    (recorded,) = exporter.get_finished_spans()
    assert recorded.status.status_code is StatusCode.ERROR
