"""Installing the exporters a document declared.

``observability.export`` states where telemetry should go, and ``observability.endpointEnv``
names -- never holds -- the variable carrying the collector address. Those facts were
declarable from spec 0.27 and unenforced until this module: :mod:`aid_runtime.tracing`
writes every span through the OpenTelemetry *API*, so with no provider installed the spans
were recorded and dropped.

Two exporters are installed from that one switch, because a document that asked for a
collector asked for the telemetry stream, not for one of its halves:

- :func:`configure_export` installs the span exporter behind ``observability.trace``.
- :func:`configure_metrics` installs the metric exporter that publishes the four series
  ``observability.alerts`` watches (:mod:`aid_runtime.metrics`), which is what makes a
  declared alarm watch a series something actually writes.

The same variable feeds both by default, so the value is read as a collector address and
completed with the signal's own path -- a document never has to name two variables to get
two signals. Spec 0.41 adds explicit controls without changing the default: ``signals``
selects which exporters install, ``headersEnv``/``metricsHeadersEnv`` name variables
holding ``key=value,key=value`` header maps (never header values in the spec), and the
metrics endpoint and headers fall back to the trace ones when their own are absent.

:func:`shutdown_observability` flushes and closes the providers this module installed.
Call it from the application's shutdown lifecycle; batch processors buffer spans, and a
process that exits without flushing loses the last batch before it reaches a collector.

This is the one place the runtime installs a provider, and it is deliberately a function
the application calls rather than an import side effect. A library that configured global
telemetry on import would decide its host's export destination, and the entrypoint that
runs it belongs to the application, not to this package.

Nothing here raises. A missing endpoint, missing headers, missing exporter or invalid value
is reported as a status the caller can log, because telemetry that cannot start must not
stop a service from serving -- the honest alternative to a silent drop is a status that
names what was missing. Header values never appear in a status or in a log line.
"""

from __future__ import annotations

import os
import re
from collections.abc import Collection
from dataclasses import dataclass
from typing import Final, Literal
from urllib.parse import unquote, urlsplit

__all__ = [
    "DEFAULT_ENDPOINT_ENV",
    "EXPORT_KINDS",
    "OTLP_EXTRA",
    "ExportReason",
    "ExportStatus",
    "ShutdownStatus",
    "configure_export",
    "configure_metrics",
    "shutdown_observability",
]

#: The variable an OTLP/HTTP collector address conventionally lives in, and the value a
#: document's ``endpointEnv`` names on every walkthrough.
DEFAULT_ENDPOINT_ENV: Final = "OTEL_EXPORTER_OTLP_ENDPOINT"

#: The transport this module installs. OTLP over HTTP with protobuf bodies: it needs no
#: gRPC runtime, and every collector that speaks OTLP speaks this half of it.
EXPORT_KINDS: Final[tuple[str, ...]] = ("otlp",)

#: The extra that carries the exporter, quoted back when the import fails. The SDK itself
#: is not enough -- the OTLP exporter is a separate distribution, which is exactly the
#: mistake this message exists to stop.
OTLP_EXTRA: Final = "aid-runtime-python[otlp]"

#: The two signals this module can send. Named once so the status details and the
#: endpoint paths cannot drift from the exporter each one installs.
Signal = Literal["traces", "metrics"]

#: Signals :func:`shutdown_observability` can close. ``archive`` appears when an archive
#: writer was configured; OTLP configuration statuses still use :data:`Signal`.
ShutdownSignal = Literal["traces", "metrics", "archive"]

#: The OTLP/HTTP path each signal is posted to, in the order a collector address is
#: stripped of one before another is appended.
SIGNAL_PATHS: Final[tuple[str, ...]] = ("/v1/traces", "/v1/metrics")

#: A header name that is safe to hand to an HTTP client. ``requests`` would reject most
#: invalid names itself, but rejecting here turns a runtime exception into a reported
#: status naming only the environment variable.
_HEADER_NAME: Final = re.compile(r"^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$")

ExportReason = Literal[
    "configured",
    "already-configured",
    "not-declared",
    "signal-disabled",
    "endpoint-env-unset",
    "endpoint-invalid",
    "headers-env-unset",
    "headers-env-invalid",
    "exporter-not-installed",
]


@dataclass(frozen=True, slots=True)
class ExportStatus:
    """What :func:`configure_export` or :func:`configure_metrics` did, in terms a caller
    can log or assert on.

    ``configured`` is the answer to "will this signal leave this process", and it is never
    inferred from the document alone: an endpoint variable that is unset means the same
    dropped telemetry as no declaration, so it reports ``False`` with a reason rather than
    echoing the declaration back as if it had been honoured.

    ``headers_env`` names the environment variable a header map was read from, when the
    document asked for explicit headers. It is a name, never a value. The key is omitted
    from :meth:`as_dict` when no explicit headers variable applies, so older status
    payloads keep their shape.
    """

    configured: bool
    reason: ExportReason
    endpoint_env: str
    detail: str
    headers_env: str | None = None

    def as_dict(self) -> dict[str, object]:
        """A JSON-safe view, for a health endpoint or a startup log line."""
        view: dict[str, object] = {
            "configured": self.configured,
            "reason": self.reason,
            "endpointEnv": self.endpoint_env,
            "detail": self.detail,
        }
        if self.headers_env is not None:
            view["headersEnv"] = self.headers_env
        return view


@dataclass(frozen=True, slots=True)
class ShutdownStatus:
    """What :func:`shutdown_observability` flushed and closed.

    ``flushed`` is True when at least one owned provider was flushed and shut down, or when
    there was nothing owned to close. ``signals`` lists the signals whose providers were
    closed, so a caller can log the same vocabulary the export statuses use.
    """

    flushed: bool
    signals: tuple[ShutdownSignal, ...]
    detail: str

    def as_dict(self) -> dict[str, object]:
        return {
            "flushed": self.flushed,
            "signals": list(self.signals),
            "detail": self.detail,
        }


#: Providers this module installed, in install order. Only these are shut down by
#: :func:`shutdown_observability`: a provider the host installed belongs to the host.
_OWNED_PROVIDERS: list[tuple[Signal, object]] = []


def _status(
    *,
    configured: bool,
    reason: ExportReason,
    endpoint_env: str,
    detail: str,
    headers_env: str | None = None,
) -> ExportStatus:
    return ExportStatus(
        configured=configured,
        reason=reason,
        endpoint_env=endpoint_env,
        detail=detail,
        headers_env=headers_env,
    )


def _signals_enabled(signals: Collection[str] | None, signal: Signal) -> bool:
    """Whether ``signals`` asks for ``signal``. ``None`` preserves the both default."""
    return signals is None or signal in signals


def _valid_endpoint(endpoint: str) -> bool:
    if any(char.isspace() or ord(char) < 0x20 for char in endpoint):
        return False
    try:
        parts = urlsplit(endpoint)
    except ValueError:
        return False
    return parts.scheme.lower() in {"http", "https"} and bool(parts.netloc)


def _parse_headers(raw: str) -> dict[str, str] | None:
    """Parse an OTLP-style ``key=value,key=value`` header map, or return ``None``.

    Values may contain ``=`` (Basic auth and base64 tokens routinely do), so each entry
    splits on the first one. Percent escapes are decoded like the OpenTelemetry SDK's own
    header parser; names are lower-cased because HTTP header names are case-insensitive
    and the exporter lower-cases them anyway. Names and values are checked so a malformed
    map is refused as a status instead of raising inside the HTTP client.
    """
    headers: dict[str, str] = {}
    for entry in raw.split(","):
        part = entry.strip(" \t")
        if not part:
            continue
        if "=" not in part:
            return None
        name, value = part.split("=", 1)
        name = unquote(name.strip(" \t")).lower()
        value = unquote(value.strip(" \t"))
        if not _HEADER_NAME.fullmatch(name) or not value:
            return None
        if any(ord(char) < 0x20 or ord(char) == 0x7F for char in value):
            return None
        headers[name] = value
    return headers or None


def _read_headers(
    headers_env: str | None, *, inactive: str
) -> tuple[dict[str, str] | None, ExportStatus | None]:
    """Read explicit headers from the named variable, without ever echoing its value."""
    if headers_env is None:
        return None, None
    raw = os.environ.get(headers_env, "").strip()
    if not raw:
        return None, _status(
            configured=False,
            reason="headers-env-unset",
            endpoint_env="",
            detail=(
                f"{headers_env} is unset or empty, so the OTLP exporter has no headers "
                f"to send and {inactive}"
            ),
            headers_env=headers_env,
        )
    parsed = _parse_headers(raw)
    if parsed is None:
        return None, _status(
            configured=False,
            reason="headers-env-invalid",
            endpoint_env="",
            detail=(
                f"{headers_env} is not a valid key=value,key=value header map, so the "
                f"OTLP exporter has no usable headers and {inactive}"
            ),
            headers_env=headers_env,
        )
    return parsed, None


def _preamble(
    *,
    declared: Literal["otlp", "none"],
    signal: Signal,
    signals: Collection[str] | None,
    endpoint_env: str,
    headers_env: str | None,
    inactive: str,
) -> tuple[ExportStatus | None, str, dict[str, str] | None]:
    """The gates both signals share, and what passed them.

    ``inactive`` finishes the sentence "…so nothing is exported and <inactive>", which is
    the only part that differs between spans and series: the gates themselves are the same
    facts -- what the document asked for, whether the signal is selected, whether the
    environment supplied a valid collector and headers.
    """
    if declared != "otlp":
        return (
            _status(
                configured=False,
                reason="not-declared",
                endpoint_env=endpoint_env,
                detail=(
                    f"observability.export is not otlp, so no exporter is installed and {inactive}"
                ),
                headers_env=headers_env,
            ),
            "",
            None,
        )

    if not _signals_enabled(signals, signal):
        return (
            _status(
                configured=False,
                reason="signal-disabled",
                endpoint_env=endpoint_env,
                detail=(
                    f"observability.signals does not include {signal}, so no exporter is "
                    f"installed and {inactive}"
                ),
                headers_env=headers_env,
            ),
            "",
            None,
        )

    endpoint = os.environ.get(endpoint_env, "").strip()
    if not endpoint:
        return (
            _status(
                configured=False,
                reason="endpoint-env-unset",
                endpoint_env=endpoint_env,
                detail=(
                    f"{endpoint_env} is unset or empty, so the OTLP exporter has no "
                    f"collector to send to and {inactive}"
                ),
                headers_env=headers_env,
            ),
            "",
            None,
        )
    if not _valid_endpoint(endpoint):
        return (
            _status(
                configured=False,
                reason="endpoint-invalid",
                endpoint_env=endpoint_env,
                detail=(
                    f"{endpoint_env} is not a valid http(s) URL, so the OTLP exporter has "
                    f"no collector to send to and {inactive}"
                ),
                headers_env=headers_env,
            ),
            "",
            None,
        )

    headers, refused = _read_headers(headers_env, inactive=inactive)
    if refused is not None:
        # The refusal's detail already names the headers variable; add the endpoint
        # variable's name alongside it by rewriting the status with the same fields.
        return (
            ExportStatus(
                configured=False,
                reason=refused.reason,
                endpoint_env=endpoint_env,
                detail=refused.detail,
                headers_env=headers_env,
            ),
            "",
            None,
        )
    return None, endpoint, headers


def _signal_endpoint(endpoint: str, signal: Signal) -> str:
    """The URL a request carrying ``signal`` is posted to.

    One document declares one ``endpointEnv``, and that variable now feeds two signals. The
    OTLP spec answers this with a base address per signal, so the value is read as a
    collector address: this signal's own path is used when the value already ends with it,
    the other signal's path is replaced, and a bare address gets the path appended.

    Without this, the values in use today would all break -- a variable holding
    ``http://collector:4318/v1/traces`` would post metric protobuf to the trace endpoint, a
    collector would reject it, and the alarms watching those series would report no data
    while every startup status claimed the exporter was running.

    A vendor path in the value is preserved: LangSmith's ``https://…/otel`` becomes
    ``https://…/otel/v1/traces`` and Langfuse's ``https://…/api/public/otel`` becomes
    ``https://…/api/public/otel/v1/traces``.
    """
    trimmed = endpoint.rstrip("/")
    for path in SIGNAL_PATHS:
        if trimmed.endswith(path):
            trimmed = trimmed[: -len(path)]
            break
    return f"{trimmed}/v1/{signal}"


def _fallback(value: str | None, default: str | None) -> str | None:
    """Use ``value`` when non-empty, otherwise the trace-level setting."""
    return value if value else default


def configure_export(
    *,
    service_name: str,
    declared: Literal["otlp", "none"] = "otlp",
    endpoint_env: str = DEFAULT_ENDPOINT_ENV,
    headers_env: str | None = None,
    signals: Collection[str] | None = None,
) -> ExportStatus:
    """Install an OTLP span exporter when the document declared one and the endpoint is set.

    Call it once, at startup, before serving:

    .. code-block:: python

        from aid_runtime.telemetry import configure_export

        status = configure_export(service_name="support-copilot")
        if not status.configured:
            logger.warning("tracing export inactive: %s", status.detail)

    ``declared`` is the document's ``observability.export`` as generated, so a document
    that never asked for export reports ``not-declared`` instead of guessing from the
    environment. ``endpoint_env`` is the *name* of the variable to read at call time,
    which is what lets one image run in several environments. Its value may be the
    collector's base address or this signal's own URL; see :func:`_signal_endpoint`.

    ``signals`` is the document's ``observability.signals`` list; ``None`` (omitted)
    preserves the both-signals default. ``headers_env`` is the *name* of a variable
    holding ``key=value,key=value`` OTLP headers; when omitted, the exporter's own
    environment-variable defaults still apply.

    Re-calling after a successful install returns ``already-configured`` and installs
    nothing: the OpenTelemetry API forbids replacing a global provider, and quietly trying
    would produce the warning every second call currently produces.
    """
    refused, endpoint, headers = _preamble(
        declared=declared,
        signal="traces",
        signals=signals,
        endpoint_env=endpoint_env,
        headers_env=headers_env,
        inactive="spans stay in-process",
    )
    if refused is not None:
        return refused

    try:
        from opentelemetry.exporter.otlp.proto.http.trace_exporter import (
            OTLPSpanExporter,
        )
        from opentelemetry.sdk.resources import Resource
        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import BatchSpanProcessor
    except ImportError:
        return _status(
            configured=False,
            reason="exporter-not-installed",
            endpoint_env=endpoint_env,
            detail=(
                "the OpenTelemetry SDK and OTLP exporter are not installed; install "
                f"{OTLP_EXTRA} to honour observability.export"
            ),
            headers_env=headers_env,
        )

    from opentelemetry import trace

    existing = trace.get_tracer_provider()
    if isinstance(existing, TracerProvider):
        return _status(
            configured=True,
            reason="already-configured",
            endpoint_env=endpoint_env,
            detail="a tracer provider is already installed; this call installed nothing",
            headers_env=headers_env,
        )

    provider = TracerProvider(resource=Resource.create({"service.name": service_name}))
    target = _signal_endpoint(endpoint, "traces")
    exporter = (
        OTLPSpanExporter(endpoint=target, headers=headers)
        if headers is not None
        else OTLPSpanExporter(endpoint=target)
    )
    provider.add_span_processor(BatchSpanProcessor(exporter))
    trace.set_tracer_provider(provider)
    _OWNED_PROVIDERS.append(("traces", provider))
    return _status(
        configured=True,
        reason="configured",
        endpoint_env=endpoint_env,
        detail=f"spans export to {target} over OTLP/HTTP as service {service_name}",
        headers_env=headers_env,
    )


def configure_metrics(
    *,
    service_name: str,
    declared: Literal["otlp", "none"] = "otlp",
    endpoint_env: str = DEFAULT_ENDPOINT_ENV,
    headers_env: str | None = None,
    signals: Collection[str] | None = None,
    metrics_endpoint_env: str | None = None,
    metrics_headers_env: str | None = None,
    interval_ms: int = 60000,
) -> ExportStatus:
    """Install the OTLP metric exporter that carries the series alarms watch.

    This is the other half of the same switch. A document may declare four alarms over
    ``agent.cost``, ``agent.tokens``, ``eval.cost`` and ``eval.latency.p95``; the recording
    points live in :mod:`aid_runtime.metrics` and write nothing anywhere until a meter
    provider exists. An alarm over a series nobody publishes does not fail -- it reports no
    data, forever, which is the failure mode that looks like health.

    The gates are :func:`configure_export`'s gates, because they are the same questions: did
    the document ask for a collector, did it select the metrics signal, and did the
    environment supply an endpoint and any declared headers. ``metrics_endpoint_env`` and
    ``metrics_headers_env`` name optional metrics-specific overrides; when absent, the
    trace ``endpoint_env``/``headers_env`` are used, so a trace-only vendor with
    ``signals: [traces]`` never reaches this far and a split exporter can use its own
    endpoint and credentials. ``interval_ms`` is the export period; the default matches the
    periodic reader's own, so a caller passes it only to shorten the window in a test.

    Call it beside :func:`configure_export`, at startup:

    .. code-block:: python

        from aid_runtime.telemetry import configure_export, configure_metrics

        configure_export(service_name="support-copilot")
        configure_metrics(service_name="support-copilot")
    """
    effective_endpoint_env = _fallback(metrics_endpoint_env, endpoint_env) or DEFAULT_ENDPOINT_ENV
    effective_headers_env = _fallback(metrics_headers_env, headers_env)
    refused, endpoint, headers = _preamble(
        declared=declared,
        signal="metrics",
        signals=signals,
        endpoint_env=effective_endpoint_env,
        headers_env=effective_headers_env,
        inactive="the alert series are never published",
    )
    if refused is not None:
        return refused

    try:
        from opentelemetry.exporter.otlp.proto.http.metric_exporter import (
            OTLPMetricExporter,
        )
        from opentelemetry.sdk.metrics import MeterProvider
        from opentelemetry.sdk.metrics.export import PeriodicExportingMetricReader
        from opentelemetry.sdk.resources import Resource
    except ImportError:
        return _status(
            configured=False,
            reason="exporter-not-installed",
            endpoint_env=effective_endpoint_env,
            detail=(
                "the OpenTelemetry SDK and OTLP exporter are not installed; install "
                f"{OTLP_EXTRA} to publish the series observability.alerts watches"
            ),
            headers_env=effective_headers_env,
        )

    from opentelemetry import metrics

    existing = metrics.get_meter_provider()
    if isinstance(existing, MeterProvider):
        return _status(
            configured=True,
            reason="already-configured",
            endpoint_env=effective_endpoint_env,
            detail="a meter provider is already installed; this call installed nothing",
            headers_env=effective_headers_env,
        )

    target = _signal_endpoint(endpoint, "metrics")
    exporter = (
        OTLPMetricExporter(endpoint=target, headers=headers)
        if headers is not None
        else OTLPMetricExporter(endpoint=target)
    )
    reader = PeriodicExportingMetricReader(exporter, export_interval_millis=interval_ms)
    provider = MeterProvider(
        resource=Resource.create({"service.name": service_name}),
        metric_readers=[reader],
    )
    metrics.set_meter_provider(provider)
    _OWNED_PROVIDERS.append(("metrics", provider))
    return _status(
        configured=True,
        reason="configured",
        endpoint_env=effective_endpoint_env,
        detail=(
            f"metrics export to {target} over OTLP/HTTP as service {service_name} "
            f"every {interval_ms}ms"
        ),
        headers_env=effective_headers_env,
    )


def shutdown_observability(timeout_ms: int = 5000) -> ShutdownStatus:
    """Flush and shut down the providers this module installed.

    Batch span processors and periodic metric readers hold telemetry in memory between
    exports; a process that exits without flushing loses the last batch. Call this from
    the application's shutdown lifecycle (for example a FastAPI lifespan) with a positive
    ``timeout_ms``. It flushes each owned provider with that timeout and then closes it.

    It is safe to call more than once and safe to call when nothing was installed: the
    owned-provider list is drained once, and a provider the host installed is never closed
    because it is not ours. Failures are swallowed after being reflected in the returned
    status so shutdown cannot turn a clean process exit into an error.
    """
    owned = list(_OWNED_PROVIDERS)
    _OWNED_PROVIDERS.clear()
    bounded_timeout = max(0, int(timeout_ms))
    archive_result = None
    archive_error: str | None = None
    try:
        from aid_runtime import archive as archive_module

        if archive_module.archive_active():
            archive_result = archive_module.shutdown_archive(bounded_timeout)
    except Exception as exc:
        archive_error = f"archive flush: {type(exc).__name__}"
    if not owned and archive_result is None and archive_error is None:
        return ShutdownStatus(
            flushed=True,
            signals=(),
            detail="no OTLP providers installed by aid_runtime; nothing to flush",
        )
    signals: list[ShutdownSignal] = []
    failures: list[str] = []
    for signal, provider in owned:
        if signal not in signals:
            signals.append(signal)
        try:
            force_flush = getattr(provider, "force_flush", None)
            if callable(force_flush):
                force_flush(bounded_timeout)
        except Exception as exc:
            failures.append(f"{signal} flush: {type(exc).__name__}")
        try:
            shutdown = getattr(provider, "shutdown", None)
            if callable(shutdown):
                shutdown()
        except Exception as exc:
            failures.append(f"{signal} shutdown: {type(exc).__name__}")
    if archive_result is not None:
        signals.append("archive")
    if archive_error is not None:
        failures.append(archive_error)
    base_detail = (
        f"flushed and shut down {len(owned)} OTLP provider"
        f"{'' if len(owned) == 1 else 's'} with timeout {bounded_timeout}ms"
    )
    if archive_result is not None:
        base_detail = f"{base_detail}; {archive_result.detail}" if owned else archive_result.detail
    if failures:
        return ShutdownStatus(
            flushed=False,
            signals=tuple(signals),
            detail="some providers failed to flush: " + ", ".join(failures),
        )
    if archive_result is not None and not archive_result.flushed:
        return ShutdownStatus(
            flushed=False,
            signals=tuple(signals),
            detail=base_detail,
        )
    return ShutdownStatus(
        flushed=True,
        signals=tuple(signals),
        detail=base_detail,
    )
