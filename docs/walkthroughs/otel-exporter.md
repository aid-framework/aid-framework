---
description: "A walkthrough of the OTel exporter: a spec that declares a collector, the target that refuses it because it installs no exporter, the fix, and the one line in your own entrypoint that makes the other target send the spans."
---

# Walkthrough: the exporter 0.27 declared but did not install

Spec 0.27 put `export: otlp` in the language. It declared where spans *belong*: a destination, an
environment variable holding the collector's address, and a gate that refused a document whose
export contradicted its tracing. What it did not do was install anything. A document could say
`otlp` and every span still died with the process, because installing an exporter is a runtime
decision and AID had not made one.

This walkthrough is about making that decision, and about the refusal that keeps the declaration
honest in the one target that still cannot honour it. Every console block below is real output from
this repository's CLI, and every file shown is real generated output.

## The document

Start from `examples/support-copilot-ts`, the committed TypeScript example, and add the block:

```yaml
specVersion: "0.30"
```

```yaml
observability:
  trace: true
  export: otlp
  endpointEnv: OTEL_EXPORTER_OTLP_ENDPOINT
```

`aid validate` accepts it. The document is not wrong; the *target* is not able to serve it.

## The refusal

The example's `project.targets` is `[ts-vercel]`, and `ts-vercel` records spans without installing
an exporter. That is what its capability row says -- `otel` is declared, `emitsAgainst.tracing` is
`otel-genai` -- and it is true: the runtime opens spans and fills them. What it never does is open a
connection to a collector.

So the generator refuses, rather than accept an address it will never write to:

```console
$ aid gen app/app.spec.yaml --target ts-vercel --dry-run
<spec>: error: this target records spans but installs no exporter, so `otlp` would name a collector nothing is sent to; generate this document with py-fastapi to export, or declare `export: none` to keep spans in the process [observability-export-unsupported]
    at observability.export
```

Three things about that message are deliberate:

- It is refused at **plan time**, inside `planTsVercel`, not by a check a caller could skip. A gate
  that only ran when someone asked it would leave the default `aid gen` path emitting the
  deployment the gate exists to prevent.
- It names **both** ways out. "This target cannot do that" without a next step is a dead end, so the
  message says which target can, and which declaration is the honest alternative.
- It distinguishes two claims that are easy to conflate. `otel` means *this app records spans*;
  `export` means *this app ships them*. `ts-vercel` makes the first and refuses the second. A
  capability matrix that collapsed the two would have to lie about one of them.

## The fix, if you are staying on this target

Declare that the spans stay in the process, on purpose:

```yaml
observability:
  trace: true
  export: none
```

```console
$ aid gen app/app.spec.yaml --target ts-vercel --dry-run
ts-vercel: dry run, 37 created, 0 updated, 0 unchanged, 0 kept, 1 scaffold kept
```

The document generates. Nothing else moved -- the trees are byte-identical to what they were before
`observability` was declared, because `export: none` is what an absent block already meant.

That is the whole cost of the refusal: a document that wants to export has to name a target that
can.

## The fix, if you want the spans to leave

Use the target that installs the exporter. The same block, generated with `py-fastapi`, is accepted
and adds exactly one file:

```console
$ aid gen app/app.spec.yaml --target py-fastapi --dry-run | grep observability
  app/generated/observability.py
```

That file is generated, so it carries the ownership header and is not yours to edit. Its interesting
part is the second function -- the first is `generated_capabilities()`, which every py-fastapi
example has:

```python
def tracing_export_status(service_name: str) -> ExportStatus:
    """Install the span exporter this document declared, and report what happened. Call it once at
    startup, before serving, from the entrypoint this app owns -- the generator cannot make the call
    for you because it does not own that file. Nothing here raises: an unset endpoint, unset headers
    or an uninstalled exporter comes back as a status whose `detail` names the fix, because
    telemetry that cannot start must not stop the service from serving.
    """

    return configure_export(
        service_name=service_name,
        declared="otlp",
        endpoint_env="OTEL_EXPORTER_OTLP_ENDPOINT",
        headers_env=None,
        signals=("traces", "metrics"),
    )


def start_observability(service_name: str) -> dict[str, ExportStatus]:
    """Install the exporters this document declared and report each signal status."""

    return {
        "traces": tracing_export_status(service_name),
        "metrics": metrics_export_status(service_name),
    }
```

The generated module also emits `install_tracing(app)`, which attaches an idempotent ASGI
middleware that opens one SERVER span per HTTP request, and `shutdown_observability(timeout_ms)`,
which flushes and closes the providers the runtime installed. The status helpers report what was
resolved: the endpoint and optional header environment-variable **names**, and the `signals`
selection (`("traces", "metrics")` when the document omits it).

## The calls the generator cannot write

`app/main.py` is developer-owned. The generator scaffolds it once and never touches it again --
that is the ownership boundary -- so calls the application must make at startup and shutdown are
calls the application must make. Both py examples in this repository do, from their own lifespan:

```python
from collections.abc import AsyncIterator
from contextlib import asynccontextmanager

from fastapi import FastAPI

from app.generated.observability import (
    install_tracing,
    shutdown_observability,
    start_observability,
)

start_observability("support-copilot")


@asynccontextmanager
async def lifespan(_app: FastAPI) -> AsyncIterator[None]:
    yield
    shutdown_observability()


app = FastAPI(title="support-copilot", version="0.1.0", lifespan=lifespan)
install_tracing(app)
```

Regeneration does not remove it and does not need to repeat it. The scaffold derives the runtime
extras the declared gates need into both `pyproject.toml` and `requirements.txt`:
`aid-runtime-python[otlp]` when `export: otlp`, and `aid-runtime-python[identity]` when
`identity.verifiedBy: aid` generates the verifier. A project scaffolded before extras were derived
gets a `cli/runtime-extra-missing` warning from `aid doctor`; install the extra by hand with:

```console
pip install "aid-runtime-python[otlp]"
```

Call `start_observability()` and the selected exporters go to the collector the environment names,
over OTLP/HTTP, from batched processors tagged with `service.name`. The middleware makes each
request one trace: the SERVER span uses the matched route template, records the status code, and
extracts a valid incoming W3C `traceparent`/`tracestate` as its parent. Pipeline, agent, model,
tool and retrieval spans are children of that request span, and the local JSONL sink and OTLP
exporter share the same trace and span ids. Do not call the helpers and nothing is installed and
nothing changes -- which is the same behaviour every document before 0.27 had.

`shutdown_observability()` is what keeps the last batch from being lost. A batched span processor
and periodic metric reader hold telemetry in memory between exports, so call it from the app's
shutdown hook or lifespan; it bounds each flush by `timeout_ms` (5000 by default), closes only
providers AID installed, is safe to call twice, and reports failures in its status instead of
raising during shutdown. `aid doctor` warns with `cli/observability-shutdown-missing` when the
entrypoint calls an export helper but never calls `shutdown_observability()`, and with
`cli/tracing-uninstalled`/`cli/metrics-uninstalled` when a declared startup helper is missing.

## Trace-only backends: LangSmith and Langfuse

LangSmith and Langfuse accept OTLP/HTTP traces, not AID's own protocol, and neither accepts the
metrics signal. Spec 0.41 makes that explicit with `headersEnv` (the **name** of the environment
variable holding a `key=value,key=value` header map) and `signals: [traces]`. No vendor SDK is
installed in the generated app; the OpenTelemetry OTLP/HTTP exporter is the only client.

### LangSmith

LangSmith's cloud OTLP base is `https://api.smith.langchain.com/otel`; the runtime appends
`/v1/traces`, so a full `/v1/traces` value is accepted too and is not doubled. Its API key travels
in the `x-api-key` header:

```yaml
specVersion: "0.41"
observability:
  trace: true
  export: otlp
  endpointEnv: LANGSMITH_OTEL_ENDPOINT
  headersEnv: LANGSMITH_OTEL_HEADERS
  signals: [traces]
```

```sh
export LANGSMITH_OTEL_ENDPOINT="https://api.smith.langchain.com/otel"
export LANGSMITH_OTEL_HEADERS="x-api-key=<your-langsmith-api-key>"
```

If your workspace or self-hosted deployment needs additional headers, append them as further
comma-separated `key=value` entries in `LANGSMITH_OTEL_HEADERS`; values may contain `=` (as Basic
auth and base64 tokens do), and percent-escapes are decoded. A self-hosted base URL keeps its vendor
path too: the runtime only appends or replaces the `/v1/traces` or `/v1/metrics` suffix.

### Langfuse

Langfuse's OTLP endpoint is `https://cloud.langfuse.com/api/public/otel` (or your self-hosted
base), and its credentials are sent as HTTP Basic auth built from the public and secret keys:

```yaml
specVersion: "0.41"
observability:
  trace: true
  export: otlp
  endpointEnv: LANGFUSE_OTEL_ENDPOINT
  headersEnv: LANGFUSE_OTEL_HEADERS
  signals: [traces]
```

```sh
export LANGFUSE_OTEL_ENDPOINT="https://cloud.langfuse.com/api/public/otel"
export LANGFUSE_OTEL_HEADERS="Authorization=Basic <base64(public-key:secret-key)>"
```

The same `signals: [traces]` rule applies: Langfuse receives no `/v1/metrics` request. If the
document also declares `alerts`, or you want metrics sent elsewhere, add `metrics` to `signals` and
set `metricsEndpointEnv`/`metricsHeadersEnv` to a collector that accepts metrics.

### What stays out of logs and specs

Only environment-variable names appear in the spec, generated code and status objects. Header
values are read from the named variable at startup, handed to the exporter, and never logged or
printed; a missing or malformed map returns a status whose `detail` names the variable and reason
(`headers-env-unset` or `headers-env-invalid`) without echoing the value. `aid doctor` lists the
required environment-variable **names** and warns when one is unset in the local environment, but
never reads or prints its value. Prompt and completion text stays governed by `AID_TRACE_CONTENT`
and the spec's `observability.redact` list; enabling content adds the standard
`gen_ai.input.messages`/`gen_ai.output.messages` attributes (plus the indexed legacy pairs) beside
AID's `aid.input.text`/`aid.output.text`, with `aid.content.truncated` and
`aid.content.truncated.fields` marking a capped payload.

### One trace, no duplicate vendor trace

A trace-only document returns `signal-disabled` from `metrics_export_status()` and installs no
metric exporter; the contract tests run a local mock OTLP/HTTP server and assert that only the
trace path is posted and that its headers match the configured env map. The mock server also
checks that the JSONL record and the OTLP span carry the same W3C trace id.

One source of duplicates is outside AID: Deep Agents' native LangSmith tracing. Do not also set
`LANGSMITH_TRACING=true` (or the legacy `LANGCHAIN_TRACING_V2`) when you want LangSmith to receive
one AID trace tree; the Deep Agents runtime logs a warning once at startup if either variable is
enabled while it runs, because the harness would emit its own spans beside AID's.

## Why it is opt-in twice over

The runtime could have installed an exporter on import. `import aid_runtime` would then set a global
tracer provider, and every application embedding AID would export wherever AID decided. It cannot be
undone: `set_tracer_provider` is one-way, so a host that wanted its own provider would have to use a
process AID never loaded.

So the first opt-in is the call. The second is the generator's: it emits the call *shape* and leaves
the call to you, because the file that would make it belongs to you. Both are refusals to decide
something on your behalf, and both cost exactly one line.

What is *not* deferred is the failure mode. `configure_export` never raises. An unset endpoint, a
missing SDK, an endpoint the SDK rejects -- each comes back as an `ExportStatus` with a frozen reason
and a `detail` that names the fix, and the application serves anyway. Telemetry that cannot start
must not stop a service from serving, and a startup crash over a metrics backend is the classic way
that goes wrong.

## What this is not

There is no exporter for `ts-vercel`. Writing one means picking a Node OpenTelemetry SDK major and a
shutdown hook that fits a serverless lifetime, and neither is a choice to guess at in a generator;
the refusal is the honest answer until then.

There is no generated OpenTelemetry Collector. The spec names the environment variable that holds
the address, and running the collector that answers it is yours -- for the same reason
`alert_channel_ids` defaults to empty rather than to an invented account id.

This walkthrough's original release added no new cost or latency *metric*; it moved the spans that
already existed. Metrics shipped later as a separate declared stream (`agent.cost`, `agent.tokens`,
`eval.cost`, `eval.latency.p95`) and now follow the same `export` and `signals` selection:
`signals: [traces]` installs no metric exporter, while `metricsEndpointEnv`/`metricsHeadersEnv`
can point metrics at a separate collector. `aid report` still aggregates from files, and the local
JSONL sink still writes the same records it always did.
