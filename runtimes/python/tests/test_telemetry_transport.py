"""The OTLP transport controls: headers, signal selection, metrics fallback, shutdown."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, cast

import pytest
from opentelemetry import metrics as otel_metrics
from opentelemetry.metrics._internal import _ProxyMeterProvider
from opentelemetry.sdk.metrics import MeterProvider
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.trace import ProxyTracerProvider

from aid_runtime import telemetry
from aid_runtime.telemetry import (
    DEFAULT_ENDPOINT_ENV,
    ExportStatus,
    ShutdownStatus,
    configure_export,
    configure_metrics,
    shutdown_observability,
)

ENDPOINT = "http://collector:4318/v1/traces"
METRIC_ENDPOINT = "http://collector:4318/v1/metrics"
HOSTILE_ENV_NAMES = (
    "OTEL_EXPORTER_OTLP_HEADERS",
    "OTEL_EXPORTER_OTLP_TRACES_HEADERS",
    "OTEL_EXPORTER_OTLP_METRICS_HEADERS",
)


@pytest.fixture(autouse=True)
def clean_owned_providers(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setattr(telemetry, "_OWNED_PROVIDERS", [])
    for name in HOSTILE_ENV_NAMES:
        monkeypatch.delenv(name, raising=False)


class Captured:
    def __init__(self) -> None:
        self.provider: TracerProvider | None = None
        self.meter_provider: MeterProvider | None = None


@pytest.fixture
def captured(monkeypatch: pytest.MonkeyPatch) -> Captured:
    monkeypatch.setenv(DEFAULT_ENDPOINT_ENV, ENDPOINT)
    monkeypatch.setattr("opentelemetry.trace.get_tracer_provider", ProxyTracerProvider)
    monkeypatch.setattr(otel_metrics, "get_meter_provider", _ProxyMeterProvider)
    held = Captured()
    monkeypatch.setattr(
        "opentelemetry.trace.set_tracer_provider",
        lambda provider: setattr(held, "provider", provider),
    )
    monkeypatch.setattr(
        otel_metrics,
        "set_meter_provider",
        lambda provider: setattr(held, "meter_provider", provider),
    )
    return held


def _span_exporter(captured: Captured) -> Any:
    assert captured.provider is not None
    processors = captured.provider._active_span_processor._span_processors
    assert len(processors) == 1
    return cast(Any, processors[0]).span_exporter


def _metric_reader(captured: Captured) -> Any:
    assert captured.meter_provider is not None
    readers = captured.meter_provider._metric_readers
    assert len(readers) == 1
    return readers[0]


def test_explicit_headers_reach_the_exporter_and_never_the_status(
    captured: Captured, monkeypatch: pytest.MonkeyPatch
) -> None:
    header_value = "super-secret-token"
    basic = "Basic dXNlcjpwYXNz"
    monkeypatch.setenv(
        "COLLECTOR_HEADERS",
        f"x-api-key={header_value},Authorization={basic}",
    )

    status = configure_export(
        service_name="copilot", headers_env="COLLECTOR_HEADERS", signals=("traces",)
    )

    assert status.configured is True
    assert status.reason == "configured"
    assert status.headers_env == "COLLECTOR_HEADERS"
    headers = _span_exporter(captured)._client._headers
    assert headers["x-api-key"] == header_value
    assert headers["authorization"] == basic
    rendered = json.dumps(status.as_dict()) + status.detail + repr(status)
    assert header_value not in rendered
    assert basic not in rendered
    assert "COLLECTOR_HEADERS" in rendered


def test_headers_env_unset_refuses_without_printing_anything(
    captured: Captured, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv("COLLECTOR_HEADERS", raising=False)

    status = configure_export(service_name="copilot", headers_env="COLLECTOR_HEADERS")

    assert status.configured is False
    assert status.reason == "headers-env-unset"
    assert status.endpoint_env == DEFAULT_ENDPOINT_ENV
    assert status.headers_env == "COLLECTOR_HEADERS"
    assert captured.provider is None
    assert telemetry._OWNED_PROVIDERS == []


@pytest.mark.parametrize(
    "raw",
    [
        "x-api-key",  # no equals
        "x-api-key=",  # empty value
        "=secret",  # empty name
        "bad name=secret",  # invalid header name
        "x-api-key=ok,bad",  # one malformed pair
        "x-api-key=line\r\nInjected: yes",  # header injection
    ],
)
def test_an_invalid_header_map_is_refused_without_echoing_values(
    captured: Captured, monkeypatch: pytest.MonkeyPatch, raw: str
) -> None:
    monkeypatch.setenv("COLLECTOR_HEADERS", raw)

    status = configure_export(service_name="copilot", headers_env="COLLECTOR_HEADERS")

    assert status.configured is False
    assert status.reason == "headers-env-invalid"
    assert captured.provider is None
    rendered = json.dumps(status.as_dict()) + status.detail
    assert "secret" not in rendered
    assert "Injected" not in rendered
    assert "COLLECTOR_HEADERS" in rendered


def test_percent_escaped_headers_are_decoded(
    captured: Captured, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("COLLECTOR_HEADERS", "x-api-key=abc%3Ddef")
    status = configure_export(service_name="copilot", headers_env="COLLECTOR_HEADERS")
    assert status.configured is True
    assert _span_exporter(captured)._client._headers["x-api-key"] == "abc=def"


def test_an_invalid_endpoint_url_is_a_status_not_a_crash(
    captured: Captured, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(DEFAULT_ENDPOINT_ENV, "not-a-url")

    status = configure_export(service_name="copilot")

    assert status.configured is False
    assert status.reason == "endpoint-invalid"
    assert captured.provider is None


def test_a_trace_only_selection_disables_the_metrics_exporter(
    captured: Captured, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("COLLECTOR_HEADERS", "x-api-key=secret")
    trace = configure_export(
        service_name="copilot",
        headers_env="COLLECTOR_HEADERS",
        signals=("traces",),
    )
    metric = configure_metrics(
        service_name="copilot",
        headers_env="COLLECTOR_HEADERS",
        signals=("traces",),
    )

    assert trace.configured is True
    assert metric.configured is False
    assert metric.reason == "signal-disabled"
    assert metric.endpoint_env == DEFAULT_ENDPOINT_ENV
    assert captured.meter_provider is None
    assert "observability.signals" in metric.detail
    assert "secret" not in metric.detail


def test_a_metrics_only_selection_disables_the_trace_exporter(
    captured: Captured, monkeypatch: pytest.MonkeyPatch
) -> None:
    trace = configure_export(service_name="copilot", signals=("metrics",))
    metric = configure_metrics(service_name="copilot", signals=("metrics",))
    assert trace.configured is False
    assert trace.reason == "signal-disabled"
    assert captured.provider is None
    assert metric.configured is True


def test_metrics_use_their_own_endpoint_and_headers_when_declared(
    captured: Captured, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("TRACE_ENDPOINT", ENDPOINT)
    monkeypatch.setenv("METRICS_ENDPOINT", "http://metrics:4318/custom")
    monkeypatch.setenv("TRACE_HEADERS", "x-api-key=trace-secret")
    monkeypatch.setenv("METRICS_HEADERS", "Authorization=Basic bWV0cmljcw==")

    status = configure_metrics(
        service_name="copilot",
        endpoint_env="TRACE_ENDPOINT",
        headers_env="TRACE_HEADERS",
        metrics_endpoint_env="METRICS_ENDPOINT",
        metrics_headers_env="METRICS_HEADERS",
        interval_ms=2500,
    )

    assert status.configured is True
    assert status.endpoint_env == "METRICS_ENDPOINT"
    assert status.headers_env == "METRICS_HEADERS"
    reader = _metric_reader(captured)
    assert reader._exporter._endpoint == "http://metrics:4318/custom/v1/metrics"
    headers = reader._exporter._client._headers
    assert headers["authorization"] == "Basic bWV0cmljcw=="
    assert "x-api-key" not in headers


def test_metrics_fall_back_to_the_trace_endpoint_and_headers(
    captured: Captured, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("TRACE_ENDPOINT", "http://trace:4318/otel")
    monkeypatch.setenv("TRACE_HEADERS", "x-api-key=shared-secret")

    status = configure_metrics(
        service_name="copilot",
        endpoint_env="TRACE_ENDPOINT",
        headers_env="TRACE_HEADERS",
        interval_ms=2500,
    )

    assert status.configured is True
    assert status.endpoint_env == "TRACE_ENDPOINT"
    assert status.headers_env == "TRACE_HEADERS"
    reader = _metric_reader(captured)
    assert reader._exporter._endpoint == "http://trace:4318/otel/v1/metrics"
    assert reader._exporter._client._headers["x-api-key"] == "shared-secret"


def test_metrics_headers_env_unset_is_refused_even_when_trace_headers_exist(
    captured: Captured, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("TRACE_HEADERS", "x-api-key=trace-secret")
    monkeypatch.delenv("METRICS_HEADERS", raising=False)

    status = configure_metrics(
        service_name="copilot",
        headers_env="TRACE_HEADERS",
        metrics_headers_env="METRICS_HEADERS",
    )

    assert status.configured is False
    assert status.reason == "headers-env-unset"
    assert status.headers_env == "METRICS_HEADERS"
    assert captured.meter_provider is None


def test_vendor_paths_are_preserved_for_langsmith_and_langfuse(
    captured: Captured, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv(DEFAULT_ENDPOINT_ENV, "https://api.smith.langchain.com/otel")
    trace = configure_export(service_name="copilot", signals=("traces",))
    assert trace.configured is True
    assert _span_exporter(captured)._endpoint == "https://api.smith.langchain.com/otel/v1/traces"

    # A full trace URL (including Langfuse's vendor path and signal suffix) normalizes to
    # the same vendor path rather than treating the path as the collector root.
    assert (
        telemetry._signal_endpoint("https://cloud.langfuse.com/api/public/otel/v1/traces", "traces")
        == "https://cloud.langfuse.com/api/public/otel/v1/traces"
    )
    assert (
        telemetry._signal_endpoint("https://cloud.langfuse.com/api/public/otel", "traces")
        == "https://cloud.langfuse.com/api/public/otel/v1/traces"
    )


def test_shutdown_flushes_and_closes_only_owned_providers() -> None:
    calls: list[tuple[str, int | str]] = []

    class FakeProvider:
        def __init__(self, label: str) -> None:
            self.label = label

        def force_flush(self, timeout_millis: int) -> None:
            calls.append((f"{self.label}:flush", timeout_millis))

        def shutdown(self) -> None:
            calls.append((f"{self.label}:shutdown", self.label))

    telemetry._OWNED_PROVIDERS.extend(
        [("traces", FakeProvider("spans")), ("metrics", FakeProvider("meters"))]
    )

    first = shutdown_observability(timeout_ms=1234)
    second = shutdown_observability()

    assert isinstance(first, ShutdownStatus)
    assert first.flushed is True
    assert first.signals == ("traces", "metrics")
    assert "1234ms" in first.detail
    assert second.flushed is True
    assert second.signals == ()
    assert calls == [
        ("spans:flush", 1234),
        ("spans:shutdown", "spans"),
        ("meters:flush", 1234),
        ("meters:shutdown", "meters"),
    ]


def test_shutdown_attempts_both_flush_and_close_and_reports_failures() -> None:
    calls: list[str] = []

    class FlakyProvider:
        def force_flush(self, timeout_millis: int) -> None:
            calls.append("flush")
            raise RuntimeError("flush exploded")

        def shutdown(self) -> None:
            calls.append("shutdown")

    telemetry._OWNED_PROVIDERS.append(("traces", FlakyProvider()))

    status = shutdown_observability(timeout_ms=-5)

    assert status.flushed is False
    assert status.signals == ("traces",)
    assert "flush: RuntimeError" in status.detail
    assert "exploded" not in status.detail
    assert calls == ["flush", "shutdown"]


class _Receiver:
    """A tiny local HTTP server standing in for an OTLP vendor endpoint."""

    def __init__(self) -> None:
        received: list[dict[str, Any]] = []
        self.received = received

        class Handler(BaseHTTPRequestHandler):
            def do_POST(self) -> None:
                length = int(self.headers.get("content-length", "0"))
                body = self.rfile.read(length)
                received.append(
                    {
                        "path": self.path,
                        "headers": {key.lower(): value for key, value in self.headers.items()},
                        "body_length": len(body),
                        "body": body,
                    }
                )
                self.send_response(200)
                self.send_header("content-type", "application/x-protobuf")
                self.send_header("content-length", "0")
                self.end_headers()

            def log_message(self, format: str, *args: object) -> None:  # noqa: A002
                return

        self._server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._server.serve_forever, daemon=True)

    @property
    def port(self) -> int:
        return int(self._server.server_address[1])

    def __enter__(self) -> _Receiver:
        self._thread.start()
        return self

    def __exit__(self, *exc: object) -> None:
        self._server.shutdown()
        self._server.server_close()
        self._thread.join(timeout=5)

    def reset(self) -> None:
        self.received.clear()


def _run_vendor_script(script: str, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(  # noqa: S603 - fixed argv, no shell, test-local script
        [sys.executable, "-c", script],
        capture_output=True,
        text=True,
        env={**os.environ, **env},
        check=False,
        timeout=120,
    )


def test_a_langsmith_style_trace_only_configuration_posts_one_trace_to_the_vendor_path() -> None:
    header_value = "ls-secret-token"
    with _Receiver() as receiver:
        env = {
            "LS_ENDPOINT": f"http://127.0.0.1:{receiver.port}/otel",
            "LS_HEADERS": f"x-api-key={header_value}",
        }
        script = (
            "import json\n"
            "from aid_runtime import configure_export, configure_metrics\n"
            "from aid_runtime.telemetry import shutdown_observability\n"
            "from aid_runtime.tracing import runtime_span\n"
            "trace = configure_export(service_name='e2e', endpoint_env='LS_ENDPOINT',"
            " headers_env='LS_HEADERS', signals=('traces',)).as_dict()\n"
            "metric = configure_metrics(service_name='e2e', endpoint_env='LS_ENDPOINT',"
            " headers_env='LS_HEADERS', signals=('traces',)).as_dict()\n"
            "with runtime_span('root'):\n"
            "    with runtime_span('child', attributes={'gen_ai.system': 'openai'}):\n"
            "        pass\n"
            "shutdown = shutdown_observability(timeout_ms=3000).as_dict()\n"
            "print(json.dumps({'trace': trace, 'metric': metric, 'shutdown': shutdown}))\n"
        )
        completed = _run_vendor_script(script, env)

        assert completed.returncode == 0, completed.stderr
        assert header_value not in completed.stdout
        reported = json.loads(completed.stdout)
        assert reported["trace"]["configured"] is True
        assert reported["metric"]["configured"] is False
        assert reported["metric"]["reason"] == "signal-disabled"
        assert reported["shutdown"]["signals"] == ["traces"]
        assert [request["path"] for request in receiver.received] == ["/otel/v1/traces"]
        request = receiver.received[0]
        assert request["headers"]["x-api-key"] == header_value
        assert request["body_length"] > 0


def test_a_langfuse_style_basic_auth_configuration_posts_only_to_the_trace_path() -> None:
    authorization = "Basic dXNlcjpwYXNz"
    with _Receiver() as receiver:
        env = {
            "LF_ENDPOINT": f"http://127.0.0.1:{receiver.port}/api/public/otel",
            "LF_HEADERS": f"Authorization={authorization}",
        }
        script = (
            "import json\n"
            "from aid_runtime import configure_export\n"
            "from aid_runtime.telemetry import shutdown_observability\n"
            "from aid_runtime.tracing import runtime_span\n"
            "status = configure_export(service_name='e2e', endpoint_env='LF_ENDPOINT',"
            " headers_env='LF_HEADERS', signals=('traces',)).as_dict()\n"
            "with runtime_span('root'):\n"
            "    pass\n"
            "shutdown = shutdown_observability(timeout_ms=3000).as_dict()\n"
            "print(json.dumps({'status': status, 'shutdown': shutdown}))\n"
        )
        completed = _run_vendor_script(script, env)

        assert completed.returncode == 0, completed.stderr
        assert authorization not in completed.stdout
        reported = json.loads(completed.stdout)
        assert reported["status"]["configured"] is True
        assert reported["shutdown"]["signals"] == ["traces"]
        assert [request["path"] for request in receiver.received] == ["/api/public/otel/v1/traces"]
        assert receiver.received[0]["headers"]["authorization"] == authorization


def test_a_both_signals_configuration_sends_spans_and_metrics_to_their_paths() -> None:
    with _Receiver() as receiver:
        env = {
            "OTEL_EXPORTER_OTLP_ENDPOINT": f"http://127.0.0.1:{receiver.port}",
            "OTEL_EXPORTER_OTLP_HEADERS": "x-api-key=both-secret",
        }
        script = (
            "import json\n"
            "from aid_runtime import configure_export, configure_metrics\n"
            "from aid_runtime.metrics import record_agent_run\n"
            "from aid_runtime.telemetry import shutdown_observability\n"
            "from aid_runtime.tracing import runtime_span\n"
            "trace = configure_export(service_name='e2e',"
            " signals=('traces', 'metrics')).as_dict()\n"
            "metric = configure_metrics(service_name='e2e', signals=('traces', 'metrics'),"
            " interval_ms=60000).as_dict()\n"
            "record_agent_run(agent_id='a', cost_usd=0.25, tokens=42)\n"
            "with runtime_span('root'):\n"
            "    pass\n"
            "shutdown = shutdown_observability(timeout_ms=3000).as_dict()\n"
            "print(json.dumps({'trace': trace, 'metric': metric, 'shutdown': shutdown}))\n"
        )
        completed = _run_vendor_script(script, env)

        assert completed.returncode == 0, completed.stderr
        reported = json.loads(completed.stdout)
        assert reported["trace"]["configured"] is True
        assert reported["metric"]["configured"] is True
        paths = [request["path"] for request in receiver.received]
        assert "/v1/traces" in paths
        assert "/v1/metrics" in paths
        for request in receiver.received:
            assert request["headers"]["x-api-key"] == "both-secret"
        assert reported["shutdown"]["signals"] == ["traces", "metrics"]


def test_mock_otlp_receives_the_same_trace_id_as_the_local_jsonl_sink(tmp_path: Path) -> None:
    from opentelemetry.proto.collector.trace.v1.trace_service_pb2 import (
        ExportTraceServiceRequest,
    )

    with _Receiver() as receiver:
        env = {
            "OTEL_EXPORTER_OTLP_ENDPOINT": f"http://127.0.0.1:{receiver.port}",
            "AID_TRACE_DIR": str(tmp_path),
        }
        script = (
            "import json\n"
            "from aid_runtime import configure_export\n"
            "from aid_runtime.telemetry import shutdown_observability\n"
            "from aid_runtime.tracing import runtime_span\n"
            "configure_export(service_name='e2e', signals=('traces',))\n"
            "with runtime_span('root'):\n"
            "    with runtime_span('child', attributes={'gen_ai.system': 'openai'}):\n"
            "        pass\n"
            "print(json.dumps(shutdown_observability(timeout_ms=3000).as_dict()))\n"
        )
        completed = _run_vendor_script(script, env)

        assert completed.returncode == 0, completed.stderr
        assert [request["path"] for request in receiver.received] == ["/v1/traces"]
        message = ExportTraceServiceRequest()
        message.ParseFromString(receiver.received[0]["body"])
        spans = {
            span.name: span
            for resource_spans in message.resource_spans
            for scope_spans in resource_spans.scope_spans
            for span in scope_spans.spans
        }
        assert set(spans) == {"root", "child"}
        assert spans["child"].trace_id == spans["root"].trace_id
        assert spans["child"].parent_span_id == spans["root"].span_id

        (trace_file,) = tmp_path.glob("trace-*.jsonl")
        lines = {
            line["name"]: line
            for line in (json.loads(raw) for raw in trace_file.read_text("utf-8").splitlines())
        }
        assert {line["trace_id"] for line in lines.values()} == {spans["root"].trace_id.hex()}
        root_line, child_line = lines["root"], lines["child"]
        assert root_line["span_id"] == spans["root"].span_id.hex()
        assert child_line["parent_span_id"] == spans["root"].span_id.hex()


def test_status_and_shutdown_status_serialize_to_json_safe_dicts() -> None:
    status = ExportStatus(
        configured=False,
        reason="headers-env-invalid",
        endpoint_env=DEFAULT_ENDPOINT_ENV,
        detail="no values here",
        headers_env="COLLECTOR_HEADERS",
    )
    assert status.as_dict() == {
        "configured": False,
        "reason": "headers-env-invalid",
        "endpointEnv": DEFAULT_ENDPOINT_ENV,
        "detail": "no values here",
        "headersEnv": "COLLECTOR_HEADERS",
    }
    shutdown = shutdown_observability()
    assert json.loads(json.dumps(shutdown.as_dict())) == {
        "flushed": True,
        "signals": [],
        "detail": shutdown.detail,
    }
