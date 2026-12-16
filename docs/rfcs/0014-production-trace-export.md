# RFC 0014 — Production trace archive, retrieval, and backend compatibility

| Field | Value |
| --- | --- |
| Status | **Proposed — design only; no feature code in this RFC.** |
| Author | Agent-assisted analysis, 2026 |
| Date | 2026-12-16 |
| Phase | Follow-on to RFC 0011 §8 P2 and the trace→dataset work in RFC 0003 |
| Affects | `packages/spec`, `packages/ir`, `packages/generator-sdk`, both generators, both runtimes, `packages/cli`, generated infrastructure and workflows, `docs/` and `site/` |
| Verified against | spec `0.40`, release `0.1.218`, tree at `3b3213a` |

> **What this document is.** A design for taking traces from a production deployment to
> durable storage, retrieving them safely, and turning them into a self-evaluation dataset —
> plus the backend-compatibility and runtime work required for that path to be truthful.
> It also records the production-readiness gaps found while checking the current feature set.
>
> **What it is not.** It is not an implementation, a hosted control plane, or a promise that
> every gap below is solved here. Where a gap belongs to another RFC, this document says so.

---

## 0. Summary

AID has two useful tracing facilities today, but they do not meet:

- **Operational tracing.** `observability.export: otlp` installs an OTLP/HTTP exporter from
  `py-fastapi`; `aid` exposes no exporter for `ts-vercel`.
- **Evaluation tracing.** `AID_TRACE_DIR` writes a local JSONL file that `aid trace`,
  `aid cost`, `aid report` and `aid trace export` read.

There is no built-in way to send those JSONL traces to object storage or a mounted file
server, no retrieval command, no trace-level sampling, and no complete answer to “can I use
LangSmith or another vendor backend?”. The answer to the LangSmith question today is **no
first-class integration**; the codebase lists `langsmith` and `langfuse` in a manifest
vocabulary, but neither generator or runtime implements them. Generic OTLP can reach
LangSmith in principle, but the current span shape, headers, signal routing and root-span
behaviour leave it partial and undocumented.

### The recommendation: two lanes, one canonical span set

```mermaid
flowchart LR
  A[Generated app] --> B[Canonical trace instrumentation]
  B --> C[Operational lane<br/>OTLP/HTTP]
  B --> D[Evaluation archive lane<br/>manifest-backed JSONL segments]
  C --> E[Collector / LangSmith / Langfuse / any OTLP backend]
  D --> F[Object storage or mounted file server]
  F -->|aid trace pull| G[Verified local trace directory]
  G -->|aid trace export| H[Unreviewed dataset]
  H -->|a person curates| I[Versioned eval dataset]
  I --> J[aid eval --baseline / --compare]
```

1. **Operational lane — keep OTLP as the vendor-neutral transport.** Do not add native
   LangSmith or Langfuse SDKs to generated apps. Fix the span set and the OTLP transport so
   any OTLP/HTTP backend, including LangSmith and Langfuse, receives complete, standard
   GenAI traces with explicit content and auth policy.
2. **Evaluation archive lane — make the JSONL trace a production artifact.** Add an
   optional, spec-declared archive that writes compressed, checksummed, manifest-committed
   segments to an object store or a mounted network filesystem, with trace-level sampling,
   redacted content and bounded failure isolation.
3. **Retrieval — add `aid trace pull`.** It reads only committed manifests, verifies
   checksums, writes a flat local directory compatible with existing commands, and never
   mutates the remote archive. `aid trace export` gains time-window, sampling and truncation
   controls while keeping the human curation and `unreviewed` gate intact.
4. **Be truthful about targets and backends.** Add a `trace-archive` capability to the
   manifest vocabulary; `ts-vercel` refuses features it does not implement rather than
   claiming them. Remove or validate the unused `langsmith`/`langfuse` vocabulary entries.
5. **Ship in slices.** Operational OTLP compatibility first, then filesystem archive and
   retrieval, then object-store adapters and managed buckets, then optional scheduled
   collection. No auto-promotion and no hosted service.

---

## 1. What exists today, and what it does not cover

### 1.1 The current trace paths

| Surface | What exists | Production limitation |
| --- | --- | --- |
| Span emitters (Python) | `llm_span` and `agent_span` in `runtimes/python/src/aid_runtime/tracing.py:117-252`; per-step pipeline spans in `pipeline.py:118-141` | No HTTP/server span, no tool span, no retrieval span; each pipeline step outside an agent span is a separate root with its own trace id; agent span is `INTERNAL` with `aid.*` attributes but no standard `gen_ai.operation.name`/`gen_ai.agent.*` |
| Span emitters (TypeScript) | `llmSpan`/`withLlmSpan` in `runtimes/typescript/src/tracing.ts:118-170`; pipeline spans in `pipeline.ts:157-190` | Agent-loop tracing is explicitly not ported (`runtimes/typescript/src/agents/loop.ts:95-98`, decision D-7); no content capture; `llmSpan` uses `startSpan` and does not make the span active; local `kind` is `"chat"`/`"decision"` rather than `CLIENT`, so the dataset exporter's `isClient` filter cannot match TS spans |
| OTLP exporter | Python `configure_export()` in `runtimes/python/src/aid_runtime/telemetry.py:180-253`; generated helper in `packages/generators/py-fastapi/src/emit/observability.ts:73-94`; examples call it at startup (`examples/support-copilot/app/main.py:24-25`) | Only `py-fastapi`; no header/auth configuration; one endpoint env feeds both traces and metrics; no shutdown flush; generated entrypoints are user-owned and not checked for the tracing call |
| Local JSONL sink | `runtimes/python/src/aid_runtime/local_trace.py:1-260` and `runtimes/typescript/src/local-trace.ts:1-262`, enabled by `AID_TRACE_DIR` | Synchronous append on the request path; no rotation, retention, spool limit or retry; failures are swallowed; local IDs are generated independently of OTel IDs, so JSONL and OTLP cannot be correlated; only wrapped spans appear |
| Content capture and redaction | Python `record_content` (`tracing.py:187-216`), `AID_TRACE_CONTENT`, 4,000-char cap; redaction generated from `observability.redact` | Python-only; type/TS refuses `observability.redact` (`packages/generators/ts-vercel/src/validate.ts:303-310`); enabling content for local evaluation also attaches it to any OTLP exporter in the same process; truncated text is indistinguishable from complete text |
| CLI readers | `readTraceDir` in `packages/cli/src/trace-dir.ts:51-75`; `aid trace`, `aid cost`, `aid report`, `aid trace export` | Reads only immediate, uncompressed `*.jsonl` files; ignores subdirectories; no remote source; `trace export` has no time-window, sampling or truncation controls |
| Infrastructure | Deployment env/secrets are forwarded by generated modules; Helm chart mounts only an ephemeral `/tmp` (`packages/cli/src/infra/helm.ts:212-220`) | No trace bucket, no trace volume, no collector generated; the `deployment.audit` module creates an audit destination but explicitly does not write a record (`packages/cli/src/infra/modules/audit.ts:1-30`) |

The existing dataset route works from **Python** local traces:

```text
AID_TRACE_DIR + AID_TRACE_CONTENT=1 -> runtime JSONL -> aid trace export -> unreviewed dataset
```

Everything that makes that route production-grade — durable destination, retrieval,
sampling, payload completeness, TypeScript support and scalable exports — is missing.

### 1.2 LangSmith and Langfuse: what the repository actually supports

**Repository finding: neither is integrated today.**

- `TRACING_BACKENDS` contains `['otel-genai', 'langfuse', 'langsmith']`
  (`packages/generator-sdk/src/manifest.ts:53`), but both generator manifests declare
  `tracing: 'otel-genai'` only (`packages/generators/py-fastapi/src/manifest.ts:77`,
  `packages/generators/ts-vercel/src/manifest.ts:83`). Grep finds no emitter, exporter or
  runtime setting for either name.
- The Deep Agents adapter states it explicitly: “LangSmith … is absent and off”
  (`runtimes/python/src/aid_runtime/agents/deep_agents.py:24-32`).
- The TypeScript runtime lists `langsmith` as an optional peer dependency, but only because
  the optional Deep Agents/LangChain peer set pulls it; no AID code configures it.
- The original design says “Integrate Langfuse/LangSmith/Phoenix rather than rebuild”
  (`docs/design.md:1334`), but that intent never became code.

**What the vendors accept (external facts, as of December 2026).** See the
[LangSmith OpenTelemetry guide](https://docs.langchain.com/langsmith/trace-with-opentelemetry),
the [Langfuse OpenTelemetry integration](https://langfuse.com/integrations/native/opentelemetry)
and the [OpenTelemetry GenAI observability overview](https://opentelemetry.io/blog/2026/genai-observability/).
LangSmith accepts
OTLP/HTTP traces at `https://api.smith.langchain.com/otel/v1/traces` (with regional and
self-hosted base-path variants such as `/api/v1/otel`), authenticated with an `x-api-key`
header; it maps `gen_ai.operation.name`, standard token/model attributes, and content
attributes such as `gen_ai.input.messages` and `gen_ai.output.messages`. It drops a child
whose ancestors never arrive within its buffer window. Langfuse accepts OTLP/HTTP traces at
`/api/public/otel/v1/traces` with Basic authentication and also ingests traces only. Neither
is an AID dataset source: both are backends, not a file contract `aid trace export` can read.

**Why the generic OTLP path is not a drop-in today.**

| Gap | Effect on LangSmith/Langfuse |
| --- | --- |
| `observability.endpointEnv` has no companion header environment variable | LangSmith needs `x-api-key` and optional routing headers; relying on implicit SDK environment variables is undocumented and untested |
| One endpoint feeds traces **and** metrics | `configure_metrics` posts to `/v1/metrics`; LangSmith/Langfuse are trace-only, so metrics export fails in the background or requires a collector |
| Content is written as `aid.input.text` / `aid.output.text` | Neither vendor maps those names to trace inputs/outputs; standard GenAI message attributes are not emitted |
| Agent, pipeline and tool spans lack standard semantics or do not exist | Multi-step pipelines appear as disconnected roots; tool calls are not spans; agent spans are not recognisable as agent runs |
| Local JSONL generates IDs independent of OTLP spans | The archive/CLI path and the vendor trace cannot be joined by trace id |
| Python does not record response model/finish reasons on the span | Vendor model panels show only the requested model |
| No flush/shutdown contract; `aid doctor` only checks `metrics_export_status` | Buffered spans can be lost on shutdown; an app can declare export and never call the helper without a diagnostic |

**Decision for this RFC:** support LangSmith and Langfuse **through the generic OTLP
exporter**, with explicit headers and signal selection, standard GenAI attributes, complete
trace roots and contract tests. Do not add vendor SDKs to the runtime. Keep Deep Agents
native tracing off so the same run cannot produce two divergent trace trees.

### 1.3 Production-readiness gap register

These are gaps that materially block production operation. The first block is what this RFC
addresses; the second is recorded so the framework does not imply it is solved.

| ID | Area | Gap and evidence | Severity | Disposition |
| --- | --- | --- | --- | --- |
| **G1** | OTLP transport | No header/auth env config; single endpoint for traces and metrics; signal selection impossible (`telemetry.py:180-340`, schema `observability`); exporters can fail silently in background | High | **This RFC**, §5.3 |
| **G2** | Trace completeness | No HTTP server spans, tool spans or retrieval spans; multi-step pipeline spans are disjoint roots (`pipeline.py:118-141`); no W3C context extraction/injection; Python omits response model/finish reasons | High | **This RFC**, §5.1 |
| **G3** | TypeScript parity | No OTLP exporter, no content capture, no redaction, no agent spans; local span kind not `CLIENT` (`runtimes/typescript/src/agents/loop.ts:95-98`, `validate.ts:294-310`, `tracing.ts:118-146`) | High | **This RFC**, §5.1–5.5 and Phase 1b |
| **G4** | Exporter lifecycle and generated dependencies | No force-flush/shutdown; helper call is manual; doctor checks only the metrics call when alerts exist (`doctor.ts:180-222`); generated Python projects and Dockerfile install only base `aid-runtime-python`, omitting the `[otlp]`/`[identity]` extras that gated features require (`project-files.ts:45-52,162-164`; `dockerfile.ts:237-239`; `runtimes/python/pyproject.toml:27-59`). A generated image can therefore report `exporter-not-installed` and never send OTLP or metrics without hand edits | High | **This RFC**, §5.3 and Phase 1 dependency reconciliation |
| **G5** | Local sink | Sync append on request path, swallowed failures, no rotation/retention/size cap; local JSONL ids differ from OTel ids (`local_trace.py:116-127,153-158`, `local-trace.ts:106-110`) | High | **This RFC**, §5.4 |
| **G6** | Trace archive and retrieval | No object/file-share sink, no upload/retry, no manifest/checksum, no `aid trace pull`, no time/sample/limit flags in export | High | **This RFC**, §4–7 |
| **G7** | Content and redaction | 4,000-char silent truncation; Python-only capture; `AID_TRACE_CONTENT` also sends content to OTLP; CLI `ExportPolicy.withheld` unions `feedback.redact` with trace redaction (`trace-export.ts:284-292`) while generated runtime capture applies only `observability.redact`. The agent enterprise check is strict (`trace-export.ts:294-311`), but a non-agent enterprise document with only feedback PII fields can pass the proof check even though those names never redact model text; policy reporting should state the applied set | High | **This RFC**, §5.2, with existing prose limit stated |
| **G8** | Service observability and health | Only four metric series exist (`agent.cost`, `agent.tokens`, `eval.cost`, `eval.latency.p95`), so there are no request/error/latency, provider-failure or guardrail series to alert on; no structured request logs/request ids. Health is incomplete: Helm renders no probes unless a path is set (`helm.ts:588-590`), liveness/readiness share one path with no startup probe; ECS target-group health accepts any 200–499 (including 404) as healthy with no container health check or stop timeout (`container.ts:617-720,763-768`); Cloud Run sets no application probes or request timeout, so the 300s default applies (`cloudrun.ts:258-282`); the managed `/ping` always returns Healthy (`emit/runtime.ts:61-66`) | High | Adjacent: separate observability/operations RFC; this RFC fixes trace flush wiring only |
| **G9** | Runtime controls | No kill switch, no inbound rate limiting or per-tenant quotas, pooled tenancy undecided, no environment-promotion model, `observability.feedback` declared but not captured (`docs/rfcs/0011-delivery-operating-model.md:413-423`; `docs/features.md:620-630`) | High | Adjacent: RFC 0011 P3/P4/P9/P10 and separate feedback RFC |
| **G10** | Storage and audit | Generated compute has no persistent volume or bucket grant for traces. The audit module selects a sink but does not write a record (`audit.ts:1-30`), and its destinations are incomplete for production: GCP logging sinks set a unique writer identity without bucket/BigQuery grants and apply no log filter; S3 versioned-bucket lifecycle expires only current versions; CloudWatch audit group defaults to retention `0` (never expire); encryption is provider-default AES256 with no customer KMS key (`audit.ts:137-298`) | High | Trace archive grants in this RFC; audit writer and retention fixes are separate |
| **G11** | Loop operation | Trace capture requires two environment variables per deployment; no scheduled trace pull/export job; no online eval/drift monitoring; `aid export` cases are unreviewed by design (`docs/rfcs/0011-delivery-operating-model.md:413`) | Medium | This RFC adds pull/sampling building blocks and an optional workflow recipe; curation remains human |
| **G12** | Backend truthfulness | Unimplemented `langsmith`/`langfuse` vocabulary entries and no tested vendor contract; Deep Agents native tracing can duplicate traces if operators enable its env directly | Medium | **This RFC**, §8 and Phase 1 |
| **G13** | Network-placement enforcement | Declared private/internal ingress and restricted egress pass validation but are not enforced on GCP Cloud Run or the AWS CDK emitter: Cloud Run services default `allow_unauthenticated = true` with no ingress setting (`cloudrun.ts:133-137,258-267`), CDK creates an internet-facing ALB (`cdk.ts:1223-1240`), and only AWS OpenTofu container/serverless implement the restrictions (`gates/network.ts:60,82`; `infra.ts:413-433`) | High | Adjacent: infrastructure security hardening; this RFC must not assume network controls hold on every target |
| **G14** | Plaintext ingress | Generated ECS and CDK ALB ingress is internet-facing HTTP on port 80 only (`0.0.0.0/0`; `container.ts:422-430,724-751,771-815`; `cdk.ts:1223-1240`), with no HTTPS listener, ACM certificate, redirect, WAF, access logging or deletion protection; the API endpoint output is `http://` | High | Adjacent: infrastructure TLS/ingress hardening |
| **G15** | Secret delivery and rotation | Serverless secrets are written into Lambda environment variables as `{{resolve:secretsmanager:<arn>:SecretString}}` (`serverless.ts:230-236,380-382`); OpenTofu passes that string literally, and even CloudFormation resolution happens at deploy time rather than invoke time, so rotation needs redeploy. AWS AgentCore is hardcoded to public networking and refuses deployments declaring secrets; GCP reasoning-engine memory TTL is fixed rather than spec-driven (`agent-runtime.ts:310-320,544-568,596-652`). Helm pod checksums cover only `.Values`, so rotating `existingSecret` does not restart pods; ECS does not roll tasks on secret change; Edge creates a 0-day recovery secret (`helm.ts:109-118,453-456`; `edge.ts:200-229`) | High | Adjacent: security and runtime hardening; trace archive credentials rely on workload identity, not this path |
| **G16** | State, release and promotion safety | OpenTofu environment roots configure no remote state backend, locking or encryption, while the infra-plan workflow runs in an ephemeral runner (`env-root.ts:418-423,425-665`; `tofu.ts:137-150`; `scaffold.ts:894-902`). `aid infra apply` runs `tofu apply -auto-approve` without the saved plan, and production confirmation keys on the literal environment name `prod`. The release workflow triggers on any `v*` tag and pushes mutable tags after only validate/generate checks, with no tests, eval gate, SBOM, signing or vulnerability scan; the generated infra workflow is dispatch-only plan, AWS-only, and has no apply/deploy/rollback (`scaffold.ts:380-388,537-623,784-907`; `.github/workflows/ci.yml:395-446`) | High | Adjacent: delivery/CI hardening; not solved by trace export |
| **G17** | Availability and scaling | ECS uses a fixed `desired_count` with no autoscaling (`container.ts:376-391,674-720`); the generated VPC has one NAT gateway in one AZ, so an AZ failure removes private egress (`container.ts:609-613`); Helm has no HPA, PodDisruptionBudget, topology spread, anti-affinity or rollout strategy (`helm.ts:154-222`); Cloud Run exposes only static min/max defaults (`cloudrun.ts:258-281`); everything deploys to one region and the spec's region pin is not bound into AWS env roots or the generated infra workflow (`scaffold.ts:803-805,855-882`) | High | Adjacent: reliability/HA hardening; the archive writer's spool only tolerates short telemetry outages |

**What does not need rebuilding:** build-time gates, redaction-at-capture design for Python
pipelines/agents, budget/cost accounting, dataset canonicalization, `unreviewed` gating,
promotion policy, OTLP endpoint/path normalization, and the audit module's separation of
environment-level sink ownership are sound foundations. The design extends them rather than
replacing them. The infrastructure rows above come from a source audit of the emitted
Terraform/CDK/Helm/workflows; they have not been validated against live cloud deployments in
this design round.

---

## 2. Requirements and non-goals

### 2.1 Requirements

1. **No secrets in the spec or generated files.** Destinations and credentials are named by
   environment variable or resolved by the provider's workload-identity chain, following the
   `endpointEnv`/`apiKeyEnv`/`urlEnv` convention.
2. **Public data stays public by default.** Archived payloads have no option but redacted
   capture; content capture is explicit, bounded, marked when truncated, and governed by the
   document's redaction set. There is no “raw content” mode.
3. **Requests never fail because telemetry failed.** Export and archive write failures are
   contained, observable through status/counters, and never raise into a request path.
4. **Complete traces or no trace at all.** Sampling and error handling never produce
   half-traces with missing parents; exported child spans always have their ancestor chain.
5. **Portable storage.** A destination may be an S3/GCS/Azure Blob prefix or a mounted
   POSIX-like network filesystem; the archive format is AID-owned and readable without the
   original runtime.
6. **Vendor compatibility without vendor coupling.** LangSmith and Langfuse work through
   OTLP/HTTP and standard GenAI attributes; no generated app imports a vendor SDK.
7. **Retrieval is explicit and verifiable.** `aid trace pull` verifies manifests and
   checksums, is resumable and idempotent, and never deletes remote data.
8. **The eval loop stays honest.** Export still produces `unreviewed` cases; a person
   curates and versions datasets; promotion stays a reviewed merge. No automatic
   self-modification or deployment.
9. **Backward compatibility.** Existing `AID_TRACE_DIR`, `AID_TRACE_CONTENT`, flat JSONL
   files, CLI flags and spec `0.40` documents keep working; new behavior is version-gated.
10. **Target claims match emitted code.** A target that cannot capture, redact or flush
    refuses the declaration at plan time with a named diagnostic.

### 2.2 Non-goals

- A hosted AID telemetry service, control plane or collector. The collector and bucket
  lifecycle remain the operator's infrastructure (AID may generate a bucket where a cloud
  backend supports it).
- Native LangSmith/Langfuse SDK instrumentation or automatic LangChain/Deep Agents tracing.
- SFTP/WebDAV/IMAP-style “file servers”. “File server” here means a filesystem shared by
  the workload and the operator (NFS, SMB, Azure Files, EFS, Filestore) and mounted into
  the runtime; a network protocol adapter can be added later behind the same adapter seam.
- Runtime kill switch, quotas, pooled tenancy, environment promotion, and feedback capture
  (RFC 0011 items and a future feedback RFC).
- Guaranteeing redaction of values that arrive only as unbound prose or in exception
  messages; that limitation is already documented for the current redaction boundary.

---

## 3. Architecture and decisions

### 3.1 One span model, two independent sinks

AID records one canonical span set. Sinks are projections of it, not separate
instrumentations:

- **OTLP sink** (`observability.export`): real-time operational traces and the four series
  `observability.alerts` watches. Backends are collectors, LangSmith, Langfuse or any
  OTLP/HTTP receiver.
- **Archive sink** (`observability.archive`): evaluation-grade artifacts for retrieval and
  `aid trace export`. It is sampled independently, may carry redacted content, and is
  stored where the self-eval pipeline can fetch it.
- **Legacy local sink** (`AID_TRACE_DIR`): kept as the developer/debug sink and for
  backward compatibility. New archive writing does not reuse its synchronous append path.

A run may use any combination. The two lanes have separate retention and privacy trade-offs:
operations may want 100% metadata spans for 14 days in a vendor backend; the eval loop may
want 5% of traces with redacted payloads for 30 days in a bucket.

### 3.2 Decisions

| # | Decision | Reason |
| --- | --- | --- |
| D1 | Keep OTLP and archive as separate spec fields | One is operational telemetry; one is a file contract for evaluation. A single `export` enum cannot express content policy, sampling, retention or retrieval |
| D2 | Support LangSmith/Langfuse through OTLP only | Both accept OTLP/HTTP; the existing runtime is OTel-native; no duplicate SDK trees, and self-hosted/vendor-neutral backends remain possible |
| D3 | Archive format is gzipped JSONL segments with a JSON manifest committed last | Keeps the existing span record shape/CLI compatibility; manifest-last gives atomic visibility on object stores without transactions; gzip cuts storage and transfer |
| D4 | Runtime writes a local spool, uploads via provider adapter; filesystem destination writes directly | Bounded non-blocking capture survives short outages; one archive format serves both destinations; filesystem needs no uploader |
| D5 | `aid trace pull` materializes a local directory; existing commands do not talk to cloud APIs | Keeps `trace`, `cost`, `export` deterministic and offline-capable; retrieval is explicit and auditable; remote access is isolated in one command |
| D6 | Trace-level deterministic sampling; complete traces only | Prevents bias inside a trace and prevents LangSmith orphan drops; deterministic by trace id means retries/processes agree |
| D7 | Content is redacted at capture, bounded and marked when truncated | Preserves the existing safety model; avoids silently building eval cases from half a prompt |
| D8 | Generated buckets are optional Phase 3; bring-your-own destination is the base contract | File mounts and customer-owned buckets work on every cloud without AID owning storage-class/bucket naming; managed buckets add ergonomics later |

### 3.3 Archive layout and manifest

```text
<archive-root>/
  <service>/<yyyy>/<mm>/<dd>/
    <segment-id>.jsonl.gz
    <segment-id>.manifest.json
```

The record shape stays compatible with the existing local trace format (`trace_id`,
`span_id`, `parent_span_id`, `name`, `kind`, `started_at`, `ended_at`, `duration_ms`,
`attributes`, `events`, `status`). New spans simply add records; existing readers ignore
unknown attributes. A manifest is sidecar JSON:

```json
{
  "schema": "aid.trace-archive.v1",
  "segment": "8e4f...-20261216T190000Z.jsonl.gz",
  "sha256": "<hex of compressed object>",
  "span_count": 42,
  "trace_count": 3,
  "started_at": "2026-12-16T19:00:00.000Z",
  "ended_at": "2026-12-16T19:00:27.114Z",
  "service": "support-copilot",
  "project": "support-copilot",
  "deployment": "prod",
  "content": "redacted",
  "redaction": ["customer_email", "authorization"],
  "truncated": false,
  "sample_rate": 0.1,
  "aid_version": "0.1.x"
}
```

- **Commit protocol.** Write the segment to a temporary name, seal it, upload/move the data
  object first, then upload/move the manifest with a conditional create (`If-None-Match: *`
  where supported). Readers list and read **manifests only**; an uncommitted data object is
  invisible and harmless. Local filesystem writes use temp file → fsync → rename, data first,
  manifest last.
- **Immutability.** Segment IDs are generated from time + UUID, never from user content.
  Retries reuse the same key; an existing object with the same key must match the checksum
  or be treated as an error, never overwritten.
- **Partitioning.** The date comes from the segment close time in UTC; services and
  deployments are fixed identifiers, never tenant/user-controlled strings. A deployment
  prefix isolates customers/tenants in the silo model.
- **Compression.** gzip JSONL; the CLI accepts `.jsonl` and `.jsonl.gz`. A manifest is
  required for archive segments; legacy flat `.jsonl` files remain readable with no
  manifest.
- **Retention.** Remote retention is a bucket lifecycle / share policy. AID does not
  pretend to enforce remote retention unless it creates the bucket (managed mode, §7.2);
  local spool retention is an operator setting with a bounded default.

---

## 4. Proposed spec and gates (spec 0.41)

### 4.1 Shape

```yaml
specVersion: "0.41"

observability:
  trace: true
  redact: [customer_email, authorization]

  # Explicit, redacted payload capture. Absence preserves legacy behavior.
  content: redacted                 # none | redacted
  contentMaxChars: 16000            # optional; default 4000, bounded

  # Operational OTLP lane (existing fields remain valid).
  export: otlp
  endpointEnv: LANGSMITH_OTEL_ENDPOINT
  headersEnv: LANGSMITH_OTEL_HEADERS
  signals: [traces]                 # optional; default [traces, metrics]
  metricsEndpointEnv: OTEL_EXPORTER_OTLP_METRICS_ENDPOINT  # optional
  metricsHeadersEnv: OTEL_EXPORTER_OTLP_METRICS_HEADERS   # optional

  # Evaluation archive lane.
  archive:
    kind: s3                        # filesystem | s3 | gcs | azure-blob
    uriEnv: AID_TRACE_ARCHIVE_URI   # e.g. s3://bucket/prefix or /mnt/aid-traces
    sampleRate: 0.1                 # optional; default 1
    managed: true                   # optional; Phase 3+ only
    retentionDays: 30               # optional; valid only with managed: true
```

Field rules:

- `content: redacted` requires `trace: true`; it uses the same redaction set as
  `observability.redact`, including the derived sensitive-field default. The value cannot
  be widened by an environment variable in a `0.41` document.
- `contentMaxChars` is meaningful only with `content: redacted`, defaults to `4000` for
  compatibility and is capped (proposed `64000`) so one span cannot inflate a segment.
- `headersEnv` and `metricsHeadersEnv` name environment variables containing header maps
  in the OTLP exporter's standard `key=value,key=value` form; the spec never holds a value.
- `signals` lists `traces` and/or `metrics`. Omitting it preserves the current behavior
  (both). If `signals` excludes `metrics`, `observability.alerts` is refused unless a
  future metric-specific signal is enabled; a trace-only vendor cannot appear to support
  alarms it will reject.
- `archive.uriEnv` names the variable holding the destination root. The scheme must agree
  with `kind`. `managed: true` is supported only for cloud object kinds where the
  infrastructure backend can create and grant the bucket; otherwise `infra gen` refuses.
- `retentionDays` is refused without `managed: true`, because an unenforced retention
  promise is worse than no field.

### 4.2 Gates and diagnostics

New spec version `0.41`; existing documents are unchanged. A document below `0.41` naming
`content`, `headersEnv`, `signals`, `archive`, `metricsEndpointEnv` or
`metricsHeadersEnv` is refused by the existing version gate (`spec/not-supported` style),
not silently ignored.

| Code | Refuses | Hint |
| --- | --- | --- |
| `ir/archive-trace-off` | `archive` declared while `trace: false` | Enable tracing or remove the archive block |
| `ir/archive-kind-uri` | `kind` unsupported or scheme/kind mismatch | Use `filesystem` with `/…` or `file:///…`; `s3` with `s3://…`; and so on |
| `ir/archive-managed-unsupported` | `managed: true` for filesystem, Azure/Kubernetes backends not yet supported, or a cloud/kind mismatch | Drop `managed` and supply the destination, or use a supported cloud target |
| `ir/archive-retention-unmanaged` | `retentionDays` with `managed: false` | Configure a bucket lifecycle rule or set `managed: true` |
| `ir/archive-content-unredacted` | `archive` with `content: redacted` under `enterprise` while the withheld set is empty | Declare `observability.redact`, or record metadata only |
| `ir/trace-content-off` | `content: redacted` with `trace: false` | Enable tracing |
| `ir/export-signals` | Empty `signals`, unknown signal, or `alerts` declared while metrics are excluded | Include `metrics` and provide a metrics endpoint, or drop `alerts` |
| `ir/export-headers-without-otlp` | headers/env fields declared with `export: none` | Set `export: otlp` or remove the fields |
| `ir/capability-missing` | Target lacks new `trace-archive` capability (through the existing capability gate) | Generate with a target that declares it |

Generator-specific refusals keep the current pattern (`observability-export-unsupported`):

- `observability-archive-unsupported` — target emits no archive wiring;
- `observability-archive-managed-unsupported` — target/infra cannot emit the managed
  bucket/grant;
- `observability-signals-unsupported` — target cannot emit the requested signal.

`ts-vercel` keeps its existing refusals for `export: otlp` and `observability.redact`
until its runtime parity work lands. It must not receive a `trace-archive` capability
before content capture, redaction and flush are implemented and tested.

### 4.3 Backward compatibility

- `observability` without `content`/`archive` behaves as before; `AID_TRACE_CONTENT` still
  enables payload capture for existing local/OTLP paths and existing spec versions.
- `export: otlp` with no `headersEnv`/`signals` keeps reading `endpointEnv` for both
  signals exactly as today.
- Existing `AID_TRACE_DIR` flat JSONL files and command flags remain supported. New
  commands and flags are additive.
- `trace-archive` is a target capability; `py-fastapi` adds it only when its generated
  helper and runtime tests cover the chosen destination kinds. `ts-vercel` adds it later.

---

## 5. Runtime design

### 5.1 Canonical spans and context

Add a generated HTTP/ASGI/route middleware that starts one **server span** per request
(`http.request.method`, route template, status code) and extracts an incoming W3C
`traceparent`/`tracestate`; it injects context into outgoing requests where the runtime owns
the transport. Every pipeline/agent/step becomes a child of that request span. For direct
runtime calls with no active span, the runtime creates a root run span at the public entry
point (pipeline `run`, agent `run`).

Span coverage to add or repair:

| Span | Operation / kind | Required attributes |
| --- | --- | --- |
| HTTP server | server; `http.request.method` | route, status, duration; request body is **not** an attribute |
| Pipeline/run root | `invoke_pipeline <pipeline>` | pipeline id, trigger, status; all steps nested beneath one root |
| Agent | `invoke_agent <agent>`; standard `gen_ai.operation.name`/`gen_ai.agent.*` alongside existing `aid.agent.*`; CLIENT or INTERNAL per convention | status, steps, transfer/delegate, budget degradation; HITL and guardrail events remain |
| LLM call | existing `chat <model>`/`decision` spans | add Python `gen_ai.response.model` and `gen_ai.response.finish_reasons`, preserve existing `aid.*` and usage/cost |
| Tool call | `execute_tool <name>` with `gen_ai.operation.name=execute_tool`, `gen_ai.tool.name` | call id, status, duration; arguments/results only under redacted content policy |
| Retrieval | `retrieve <retriever>` | retriever id, topK, document ids/scores (no raw document text unless redacted content policy) |
| Guardrail | event on the containing span, or a child span when it has duration | existing `aid.guardrail.*` event attributes |

**One trace id.** The runtime's local/archive writer must use the same trace/span ids as the
OTel context, not independently generated ids (`local_trace.py:130-181`). The wrapper around
a span can emit the JSONL record and delegate to the OTel span; when no OTel SDK is
installed, the runtime still generates W3C-compatible 16-byte/8-byte ids once at the root so
OTLP and archive IDs agree. Parent-child ordering is guaranteed by emitting the parent
record and making sampling decisions before children write.

**Why this matters for every backend.** LangSmith and Tempo-style UIs model a trace as a
root and descendants. Disjoint pipeline-step roots split one request into several traces;
missing ancestors trigger LangSmith's orphan drop. Complete roots are a compatibility
requirement, not just polish.

### 5.2 Content capture and redaction

- Keep `aid.input.text`/`aid.output.text` for existing CLI behavior and add standard
  `gen_ai.input.messages`, `gen_ai.output.messages` and (where applicable)
  `gen_ai.system_instructions` when `content: redacted` is on. The standard attributes carry
  redacted message objects; `aid.*` remains the stable AID extraction format.
- Capture redaction at the existing boundary: rendered pipeline bindings and named agent
  tool arguments are replaced with `[redacted:<name>]` before recording. Apply the same
  transformation to tool/retrieval attributes when those attributes are captured. Do not
  add a second redaction pass in the CLI; instead fix the reported policy so it describes
  what the runtime actually applied. Today `ExportPolicy.withheld` unions
  `observability.redact` with `feedback.redact` (`trace-export.ts:284-292`), while generated
  runtime capture applies only `observability.redact` to model/tool text. The existing
  enterprise-agent refusal correctly demands `observability.redact`
  (`trace-export.ts:294-311`), but a non-agent enterprise document carrying only feedback PII
  names can satisfy the non-empty-set check without anything having redacted its traces.
  Align the proof check for every capture path and state the actually applied set in the
  export summary and archive manifest.
- `AID_TRACE_CONTENT` is not allowed to widen a `0.41` document that declares
  `content: none`/omits content with an archive; the spec is authoritative for generated
  apps. For older documents the environment switch remains for compatibility.
- Every captured string is bounded by `contentMaxChars`; truncation sets
  `aid.content.truncated: true` (and may list the affected fields). `aid trace export`
  refuses to build cases whose input or output was truncated unless `--allow-truncated` is
  passed; such cases carry a `truncated` tag and warning. A partial prompt must not become
  an eval case silently.
- State the residual boundary in docs: prose that never passed as a named binding, provider
  error text, and application-written log lines are not covered by field redaction. Exception
  events should not include raw provider response bodies; keep only type/message/status
  where possible.
- TypeScript parity requires implementing the redaction hook and content capture rather
  than continuing to refuse `observability.redact`; until then TS targets refuse archive.

### 5.3 OTLP transport and lifecycle

Extend `configure_export`/`configure_metrics` and the generated helper:

- **Explicit headers.** When `headersEnv` (or `metricsHeadersEnv`) is set, read the named
  environment variable at startup and pass the parsed headers to the exporter. Never log
  header values. This makes LangSmith `x-api-key` and Langfuse Basic auth explicit rather
  than relying on SDK defaults.
- **Signal selection and endpoints.** `signals` controls which exporters install.
  `metricsEndpointEnv`/`metricsHeadersEnv` fall back to the trace endpoint/headers when
  absent. Endpoint normalization must preserve base URLs with vendor paths and accept a
  full `/v1/traces` URL; it already strips signal suffixes in
  `telemetry.py:159-178`.
- **Flush and shutdown.** `configure_export` returns/provides an idempotent shutdown handle
  that calls `force_flush(timeout_millis)` and `shutdown()` on the provider; metrics likewise.
  Generated startup helpers should expose a single `start_observability(service_name)` and
  `shutdown_observability(timeout_ms)` pair, and the app lifecycle (FastAPI lifespan or
  generated route wrapper) must call the shutdown path. If the entrypoint remains
  developer-owned, templates and `aid doctor` must make omission visible.
- **Status.** Keep `ExportStatus` (configured/reason/detail) and add a status accessor for
  the archive counters. Missing endpoint, missing extra, invalid URL, and unset header env
  return a status with a fix in `detail`; they do not crash startup.
- **Generated dependency wiring.** The generated Python project and Dockerfile currently
  install only the base `aid-runtime-python` package (`project-files.ts:45-52,162-164`;
  `dockerfile.ts:237-239`). Generation must add the required runtime extras automatically:
  `[otlp]` when `export: otlp`, `[identity]` when `identity.verifiedBy: aid`, and the selected
  archive adapter extras when `archive` is declared. The archive writer must still degrade
  to a named `adapter-not-installed` status rather than failing a request. `aid doctor`
  warns when a declared feature's extra is absent from the project metadata/image.
- **Generated wiring.** `app/generated/observability.py` emits the resolved `signals`,
  endpoint/header env names, content policy and archive helper. `aid doctor` checks:
  - when `export: otlp`, the entrypoint calls the tracing/metrics starter (not only
    `metrics_export_status` when alerts exist);
  - when `archive` is declared, the entrypoint calls the archive starter (or uses the
    generated lifecycle hook);
  - required environment variable **names** are listed and missing-in-local-tree warnings
    are surfaced; values are never printed.

### 5.4 Archive writer and spool

The archive writer is a separate runtime component, not an extension of synchronous
`appendFileSync`:

1. **Sampling at root.** When a trace starts, compute a deterministic value from its trace
   id; include it in the archive when `hash < sampleRate`. The decision is inherited by all
   children; a rejected trace writes no archive records. OTLP sampling is unchanged, so
   operational telemetry remains complete while the archive is sampled. Document that
   `aid cost` over an archive is a sample estimate, not a full cost ledger.
2. **Bounded buffer and local spool.** Span records serialize into a bounded in-memory
   queue and are written by a background writer thread/worker into a spool directory
   (operator-configurable, separate from `AID_TRACE_DIR`). Rotate segments by max age and
   max bytes (e.g. env knobs with defaults; no unbounded memory). Do not block the request
   thread/event loop on disk or network. When the spool or queue is full, drop the oldest
   **sealed** segment, increment a visible dropped-segment counter, and continue serving;
   never emit a partial trace from a partially written segment.
3. **Segment close.** On rotation/shutdown, flush and fsync the segment, write its
   manifest, and enqueue it for upload (filesystem destinations move it into place directly;
   object destinations upload data then manifest).
4. **Uploader.** Retry with bounded exponential backoff and jitter; never retry a
   non-retryable auth/validation error forever; keep failed segments in spool for retry
   until the spool cap evicts them. Upload is idempotent by object key + checksum. Delete
   uploaded local segments only after both data and manifest commits succeed, or retain for
   an operator-configured local spool window.
5. **Graceful lifecycle.** The shutdown hook stops accepting spans, seals the active
   segment, waits up to a bounded timeout for upload/flush, and reports remaining queued
   segments. On process restart, the uploader drains pre-existing spool segments before
   accepting new ones. For serverless/edge targets that lack a reliable background process,
   the generated wrapper must perform an inline bounded flush at request end; a target that
   cannot prove this is refused for archive rather than shipping a lossy background writer.
6. **Status.** `archive_export_status()` returns configured/reason plus counters
   (`queued_segments`, `uploaded_segments`, `dropped_segments`, `last_error_class`,
   `last_success_at`); status never contains credentials or payload text. Startup logs the
   status detail like `configure_export`.

Provider adapters:

| Kind | Runtime transport | Auth / configuration |
| --- | --- | --- |
| `filesystem` | atomic temp→rename in a mounted directory; manifest commit last | filesystem permissions; operator mounts NFS/SMB/Azure Files/EFS/Filestore/PVC |
| `s3` | optional adapter extra using the official AWS SDK; conditional PutObject, SSE by bucket policy | AWS default credential chain/workload role; optional standard SDK endpoint env for S3-compatible stores |
| `gcs` | optional adapter extra using the official Google Cloud Storage client | Application Default Credentials / service account; resumable/conditional object writes |
| `azure-blob` | optional adapter extra using the official Azure Blob client | `DefaultAzureCredential` or managed identity; container SAS/role permissions |

Python extras are lazy-imported per provider (`aid-runtime-python[archive-s3]`, etc.) and
failure returns `adapter-not-installed` naming the extra. TypeScript adapters are optional
peer packages with lazy dynamic imports, added only after the runtime parity phase. The CLI
uses matching optional provider packages for `aid trace pull`; the base `aid` install does
not pull cloud SDKs. Unsupported provider/kind combinations are refused at validation/plan
time.

### 5.5 Target and environment matrix

| Generator | OTLP traces/metrics | Archive filesystem | Archive object storage | Notes |
| --- | --- | --- | --- | --- |
| `py-fastapi` | Supported today; hardened in Phase 1 | Phase 2 | Phase 3 | Lifecycle, headers, semantics, archive helper; deployment targets must support flush |
| `ts-vercel` | Refused today | Refused until parity | Refused until parity | Phase 1b requires content capture, redaction, agent/tool spans, shared ids, OTLP exporter and a serverless flush hook before enabling capabilities |

Deployment lifecycle support is part of the gate: `container`, `kubernetes`, `batch` and
managed agent runtimes with graceful shutdown/flush can use the archive; `serverless` and
`edge` require a tested inline flush contract and otherwise refuse the declaration. No
generator declares `trace-archive` just because a shared runtime module exists.

---

## 6. CLI and retrieval

### 6.1 `aid trace pull`

```sh
aid trace pull \
  --from s3://bucket/aid/support-copilot/prod \
  --to artifacts/support-copilot/prod \
  --since 2026-12-01T00:00:00Z --until 2026-12-16T00:00:00Z \
  --verify --json
```

- `--from` accepts a local mounted path/`file://` URI or a provider URI supported by an
  installed adapter (`s3://`, `gs://`, `azure://`/provider-qualified form designed at
  implementation). Credentials come from the provider's standard environment/identity
  chain, never CLI flags or spec fields.
- The source reader lists **manifest objects** under the prefix, filters by manifest
  `started_at`/`ended_at` overlap with `--since`/`--until`, orders deterministically, and
  downloads the referenced segment. It never reads an orphan data object.
- Each segment is verified against the manifest's SHA-256 and record schema before being
  written; a corrupt or missing segment is reported and the command exits non-zero with
  partial results counted. Downloads are written to a temp file then renamed; an existing
  matching file is skipped for resumability, while a mismatching existing file requires
  `--force`.
- Output is a **flat** local directory of `.jsonl.gz` files plus their manifests (so
  `aid trace`, `aid cost`, `aid trace export` work unchanged), optionally decompressed with
  a flag if an operator needs plain JSONL. `readTraceDir` is extended to read `.jsonl.gz`
  in addition to `.jsonl`, and to warn on files without a manifest in archive mode.
- `--limit <n>` bounds the number of newest matching segments for a bounded self-eval
  sample; `--verify` is always recommended and the default for remote sources.
- No remote deletion, move or retention changes. Pulling is read-only. Exit codes follow
  the existing CLI taxonomy: `2` bad invocation/unknown provider/empty selection, `1`
  corrupt/unreadable/write failure, `0` with a warning on an empty window.

Proposed diagnostics: `cli/trace-pull-adapter-missing`, `cli/trace-pull-source-invalid`,
`cli/trace-pull-empty`, `cli/trace-pull-checksum`, `cli/trace-pull-manifest-invalid`,
`cli/trace-pull-would-overwrite`, `cli/trace-pull-unwritable`.

### 6.2 `aid trace export` enhancements

Add to the existing command (no change to `--dataset`, `--from`, `--filter`, `--spec`,
`--version`, `--out`, `--force`):

| Flag | Semantics |
| --- | --- |
| `--since <ISO date/instant>` / `--until <...>` | Select complete runs whose span timestamps overlap the window |
| `--sample <rate>` | Deterministically sample complete runs by trace id hash; `0 < rate <= 1`; default `1` |
| `--seed <string>` | Optional seed mixed into the trace-id hash for reproducible different samples |
| `--limit <n>` | Maximum cases after filtering, newest-first deterministic order |
| `--allow-truncated` | Permit cases whose captured input/output is marked truncated; they are tagged `truncated` and warned about |

Sampling selection happens before case extraction and never splits a run. The JSON output
and human summary add the window, sample rate/seed, selected/skipped counts and truncated
counts. Every exported case remains `unreviewed`; the `gate.ci` refusal and enterprise
policy checks remain unchanged. `aid trace export` continues to read local/archive files
only (after `pull`), so a CI job can inspect exactly what it is about to export without
cloud credentials.

### 6.3 Readers, reporting and doctor

- `readTraceDir` accepts compressed segments and verifies manifest checksums when manifests
  are present; legacy files without manifests are still read. `aid trace`, `aid cost` and
  `aid report` gain the same format support without changing their output contracts.
- `aid report` continues to expect one directory per deployment; documentation shows
  `aid trace pull --to artifacts/<deployment>` feeding the same fleet artifact layout.
- `aid doctor` adds the checks in §5.3, including warning when a declared observability
  helper is not called in the developer-owned entrypoint and listing required env variable
  names. It never prints values.
- Optional Phase 4 scaffold: a documented scheduled workflow recipe that runs
  `aid trace pull` + `aid trace export --sample` and uploads the unreviewed dataset as an
  artifact. It must not commit a curated dataset, open a promotion PR or embed cloud
  credentials; credentials are repository OIDC/environment configuration supplied by the
  operator.

---

## 7. Infrastructure and deployment

### 7.1 Bring-your-own destination (base contract)

- **Environment.** `observability.archive.uriEnv` names the destination; the operator sets
  that variable through `deployments[].env` (literal) or platform configuration. Runtime
  spool/queue limits are documented environment knobs, not spec fields.
- **Workload permissions.** For a customer-owned bucket, the platform operator grants the
  generated workload role/service account `PutObject`/`objectCreator` on the configured
  prefix (and optional KMS permissions). Generated compute modules already create per-service
  AWS task roles / GCP service accounts and attach resource-specific policies using the
  `knowledgeBaseGrant` pattern (`packages/cli/src/infra/modules/container.ts:38,615`) and
  inject resource-bound environment values (`container.ts:287-297`); a grant helper for a
  declared archive destination can use the same pattern without creating a bucket.
  Without a declared grant, the operator supplies an execution role that already has access.
- **File server.** AID does not provision storage classes, EFS/Filestore/Azure Files or
  NFS shares. The operator mounts a persistent volume into the workload and sets
  `uriEnv` to the mounted path. Helm values should expose standard extra volume/mount
  support (existing chart mounts only ephemeral `/tmp`, `helm.ts:212-220`), and the guide
  states clearly that `emptyDir` or container-local disk is not durable production storage.
- **Generated collector.** None. OTLP points at the operator's collector/vendor endpoint.

### 7.2 Managed archive bucket (Phase 3, optional)

When `archive.managed: true`:

- `aid infra gen` emits a private object-store bucket for the cloud (initially AWS S3 and
  GCP Cloud Storage; Azure/Kubernetes refuse managed mode unless a backend grows support),
  with public access blocked, server-side encryption, a lifecycle rule when `retentionDays`
  is set, and an operator-supplied globally unique bucket name input (matching the audit
  bucket convention, `packages/cli/src/infra/modules/audit.ts:1-30`).
- It grants each workload's runtime identity the minimal write permission on the archive
  prefix and injects the destination variable into the service environment (the same
  mechanism used for knowledge-base/gateway env values). It does not grant read/list to
  the workload; read/ship access belongs to the operator/CLI identity.
- It outputs the destination reference/URI for documentation and `aid doctor` checks.
- It never reuses the audit sink or claims audit-record semantics. Audit records and trace
  archives are separate data classes with separate retention and access.
- The infrastructure plan refuses unsupported cloud/backend combinations at plan time
  rather than emitting a bucket that no runtime can write to.

---

## 8. Backend compatibility matrix and tests

| Backend | How it connects | Traces | Metrics | Content | Configuration notes |
| --- | --- | --- | --- | --- | --- |
| Generic OTel collector | OTLP/HTTP | Yes | Yes | redacted if enabled | `endpointEnv` (+ optional headers); collector owns export/storage |
| LangSmith | OTLP/HTTP; cloud `/otel/v1/traces`, self-hosted `/api/v1/otel/v1/traces` | Yes after Phase 1 | **No** — set `signals: [traces]` | `gen_ai.input.messages`/`output.messages` after Phase 1 | `endpointEnv` holds base URL without duplicate `/v1/traces`; `headersEnv` holds `x-api-key=…` and optional paired agent/routing headers; full root chain required |
| Langfuse | OTLP/HTTP; `/api/public/otel/v1/traces` | Yes after Phase 1 | **No** — set `signals: [traces]` | standard GenAI content attrs after Phase 1 | `headersEnv` holds `Authorization=Basic …`; `metricsEndpointEnv` for a separate metrics collector if needed |
| S3/GCS/Azure Blob | Archive writer + `aid trace pull` | Archive (not live UI) | No | redacted content only | workload identity; manifest/checksum verification |
| Network filesystem / PVC | Archive writer to mounted path + `aid trace pull` | Archive | No | redacted content only | operator owns mount and permissions |

**LangSmith/Langfuse details that affect the design.**

- LangSmith's OTLP endpoint accepts standard GenAI conventions; the current custom
  `aid.input.text`/`aid.output.text` names will not populate inputs/outputs. Standard
  message attributes must be emitted alongside the AID attributes.
- LangSmith requires an API-key header and may require paired agent-routing headers or a
  project header depending on workspace/agent setup. Header values are environment data,
  never spec data; startup status must not echo them.
- A child span whose parent never arrives is dropped after the vendor's buffer window. AID
  must emit roots and children as one complete trace and sample whole traces.
- Trace-only backends must not receive `/v1/metrics` posts from `metrics_export_status()`;
  `signals` and `metricsEndpointEnv` make that explicit. An `observability.alerts` document
  without a metrics-capable destination is refused.
- Deep Agents' native LangChain/LangSmith tracing remains off; operators must not set
  `LANGSMITH_TRACING` to use LangSmith if they want a single AID trace tree. Documentation
  warns about duplicate/divergent traces; a doctor warning may detect conflicting local env.
- No vendor SDKs are added to generated apps. LangSmith's optional `langsmith` peer remains
  only for the optional Deep Agents backend, not as an AID exporter.

**Contract tests instead of live-vendor CI.** Add a local mock OTLP/HTTP server in tests
asserting path construction, headers (never logged), protobuf JSON/body shape, standard
GenAI attributes, root/parent relationships and no `/v1/metrics` request when traces-only.
Golden tests cover the LangSmith/Langfuse documented environment recipes. No test in CI
calls a vendor network endpoint. Archive tests use a temporary filesystem and a fake S3/GCS
client (plus an optional local MinIO integration job outside required CI) covering
manifest-last commit, checksum failure, retry/backoff, spool overflow, resume and pull.

---

## 9. Security, privacy, failure modes, and retention

| Concern | Design response |
| --- | --- |
| Content leaving the deployment | `content` is explicit, redacted at capture, bounded and marked; enterprise requires a non-empty redaction set for content archive; no raw mode |
| Secrets in spec/logs | Only env variable names appear in the spec/generated code; status/logs print env names and reasons, never values; header env values stay process-local |
| Cross-tenant/customer mixing | One archive prefix per deployment/customer; date/service keys use generated ids, not user data; shared runtime tenancy is explicitly out of scope until RFC 0011 P9 |
| Tampering/corruption | Segment SHA-256 in manifest; manifest-last commit; CLI verifies before use; immutable keys with conditional put |
| Loss on crash/outage | Local spool retains sealed segments; retry with backoff; shutdown flush; eviction increments a visible dropped counter; requests never fail |
| Partial traces | Sampling is trace-level at root; uploader ships sealed complete segments; parent before child emission; CLI requires complete manifests |
| Unbounded data | `contentMaxChars` cap, segment size/age rotation, spool byte cap, pull `--limit`/window, local spool retention |
| Remote deletion | Runtime deletes local spool only after successful commit; CLI never deletes remote; retention is bucket lifecycle/share policy (managed mode enforces lifecycle) |
| Error text leaks | Exception messages are bounded and documented as not field-redacted; provider response bodies are not attached by default; operators redact at source |
| Credential scope | Managed mode grants workload write-only on one prefix; read/list belongs to operator/CLI identity; BYO policies are operator-owned |
| Audit distinction | Trace archive is not the audit sink; separate data classes, retention and access; `deployment.audit` still requires its own record writer (separate gap) |

---

## 10. Phased delivery and acceptance

### Phase 1 — Truthful OTLP and LangSmith/Langfuse compatibility

**Scope:** Standard GenAI span attributes and root/server/tool/retrieval spans; W3C trace
context and shared ids; Python response model/finish reasons; `headersEnv`,
`signals`/metrics endpoint config; graceful flush/shutdown and helper lifecycle; generated
dependency extras reconciled with declared features (`[otlp]`, `[identity]`); `aid doctor`
checks; correct/remove dead tracing-backend vocabulary; contract tests + docs recipes for
LangSmith and Langfuse via OTLP; Deep Agents duplicate warning.

**Acceptance:** a generated Python app emits one complete trace per HTTP request with
standard attributes; the generated project metadata and image include every runtime extra
required by declared gates; mock OTLP server sees correct paths/headers and one trace id
shared by JSONL/OTLP; LangSmith/Langfuse configuration works on the wire without vendor
SDKs; tracing helper omission or a missing exporter extra is reported by `aid doctor`; a
trace-only `signals` document never posts to `/v1/metrics`; shutdown flushes buffered spans.

### Phase 1b — TypeScript parity

**Scope:** TS content capture, redaction, agent/guardrail spans, active context/parenting,
shared trace ids, non-blocking spool, OTLP exporter and lifecycle; remove `ts-vercel`
refusals only when tests prove each feature. Until then `ts-vercel` remains refused for
archive/OTLP/redaction.

**Acceptance:** TypeScript conformance spans match Python fields and redaction markers; a
TS trace can become a dataset; exporter tests run against the mock OTLP endpoint and pass;
`ts-vercel` manifest only declares capabilities it emits.

### Phase 2 — Archive and CLI retrieval (filesystem)

**Scope:** Spec `0.41` fields/gates; `trace-archive` capability; generated archive writer
with manifest/checksum/spool/sampling/truncation markers; Python filesystem adapter;
`aid trace pull` for local/mounted sources; `.jsonl.gz` + manifest reader support;
`aid trace export` window/sample/limit/truncation flags; `aid doctor` archive checks; docs
and site feature registry updates.

**Acceptance:** crash before manifest leaves no visible segment; corrupt checksum fails
pull with `cli/trace-pull-checksum`; resume skips verified files; sampled trace is complete
or absent; truncated case is refused without `--allow-truncated`; an exported dataset still
passes through curation/`unreviewed`/eval gates; legacy local traces remain unchanged.

### Phase 3 — Object storage, managed buckets, TypeScript archive

**Scope:** optional S3/GCS/Azure adapters and CLI provider packages; retry/backoff/status
coverage; Helm extra-mount support and filesystem production guidance; managed bucket
modules/grants for supported clouds/targets; TS archive adapters after Phase 1b; deployment
lifecycle gates.

**Acceptance:** fake/emulated object store tests cover conditional put, partial upload,
retry, checksum, spool eviction and pull; workload role receives only prefix write in
generated plans; unsupported cloud/backend combination refuses at plan time; file-share
deployment shows persistent mount requirement in docs.

### Phase 4 — Optional collection automation

**Scope:** documented/generated scheduled workflow recipe for `pull` + `export --sample`
to a review artifact; direct remote-source option if demand proves valuable; additional
protocol adapters only if requested.

**Acceptance:** workflow contains no embedded credentials or auto-promotion/merge; requires
explicit operator OIDC/environment configuration; human curation remains the only path to a
versioned `gate.ci` dataset.

### Separate follow-up work (not this RFC)

Kill switch, quotas/rate limits, tenancy (RFC 0011 P3/P9/P10), environment promotion (P4),
feedback capture endpoint, structured logging/request ids, RED metrics and health/readiness
endpoints, a structured audit-record writer, and infrastructure hardening for network
placement, TLS ingress, secret delivery/rotation, remote state, release/promotion gates and
HA/autoscaling (G13–G17). They are production gaps, but each has a different data model and
owner; bundling them would delay the trace improvement loop.

---

## 11. Alternatives considered

| Alternative | Why not chosen |
| --- | --- |
| Extend `observability.export` to `s3`/`gcs`/`file` instead of a separate archive block | Metrics and traces share the current enum; object storage is not a metrics backend. Content, sampling, retention and retrieval differ from operational OTLP. A separate `archive` field keeps both honest |
| Use an OTel Collector as the only export/retrieval path | Collector does not produce AID's JSONL dataset input, adds infrastructure to every small deployment, and vendor trace APIs are not uniform for bulk pull. Keep OTLP/collector supported; add the archive for evals |
| Native LangSmith and Langfuse SDKs | Duplicates OTel instrumentation, couples generated apps to vendor versions, and risks duplicate Deep Agents traces. Standard OTLP plus attribute contract covers both vendors without SDKs |
| Sidecar-only uploader | Good when the runtime has no bucket identity or no lifecycle hook, but does not fit serverless/managed runtimes by default. The local spool + filesystem path preserves a future `aid trace ship` sidecar mode over the same manifest format |
| Parquet/columnar archive | Efficient querying but heavier codecs/dependencies and no streaming append compatibility with existing CLI. JSONL gzip keeps the existing reader contract; a future reader can add Parquet without changing the spec |
| `aid eval --from-traces` or automatic dataset promotion | The expected answer in production is behaviour, not a judgement; RFC 0002 deliberately keeps export and curation separate. The design keeps `unreviewed` and human curation |
| Auto-install exporter on runtime import | A library must not choose host telemetry; existing double opt-in is sound. The fix is generated lifecycle wiring and doctor checks, not import side effects |

---

## 12. Open questions for review

1. **Managed buckets in scope?** The base design is bring-your-own destination; managed
   S3/GCS buckets are Phase 3. Is the extra infra surface wanted now, or is documentation
   plus a grant helper enough for the first release?
2. **Default sampling and content limit.** Should archive default to `sampleRate: 1` (with
   operators choosing production rates), and should `contentMaxChars` default to 4,000 for
   compatibility or a higher value for new `0.41` documents?
3. **Per-sink content policy.** This design lets `content: redacted` serve both archive and
   OTLP. Should operators be able to archive content while sending metadata-only spans to a
   third-party backend, or is a collector-side filter acceptable?
4. **Provider adapter packaging.** Separate optional packages (`aid-runtime-python[archive-s3]`,
   CLI provider packages) keep installs lean but add packaging/release units. Confirm the
   preferred granularity before Phase 3.
5. **File-server protocol.** AID assumes a mounted filesystem (NFS/SMB/Azure Files/EFS).
   Is an SFTP/WebDAV adapter needed for on-premises customers, or should that remain a
   separate plugin?
6. **Deletion and retention.** Should the CLI ever delete verified remote traces after
   pull (proposed: no), and should managed bucket retention be the only enforceable
   retention promise?
7. **LangSmith routing.** Confirm whether the documentation should model workspace/project
   selection via LangSmith headers alongside paired agent headers, and whether AID should
   emit any `langsmith.*` attributes or rely purely on standard GenAI mappings.

## 13. Decision requested

Approve the two-lane architecture (OTLP for operations, manifest archive for evaluation),
the `0.41` spec shape, and the phased order: **Phase 1 OTLP/LangSmith/Langfuse compatibility,
Phase 1b TypeScript parity, Phase 2 archive + retrieval, Phase 3 object storage/managed
infrastructure**, with the adjacent production-control gaps tracked separately.
