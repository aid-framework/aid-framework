---
description: "Archive production traces as checksummed, manifest-backed gzip JSONL segments, pull a bounded window locally, and turn it into an unreviewed eval dataset."
---

# Walkthrough: production trace archive and retrieval

Operational telemetry answers "what is happening now", and OTLP is the right lane for it. The
improvement loop asks a different question: "what did production actually do, and can I turn a
sample of it into an eval set?" That needs a durable, offline-readable corpus, not a vendor query
API.

Spec `0.41` adds a second trace lane for that purpose under `observability.archive`. The runtime
writes compressed JSONL segments with checksummed manifests, the CLI pulls a bounded window onto
your machine, and `aid trace export` turns the result into an unreviewed dataset you curate by hand.
Both generated runtimes write the same format, all four destinations are supported, and OpenTofu
can provision and grant a managed bucket for AWS and GCP.

## Declare the archive

```yaml
specVersion: "0.41"
project:
  name: support-copilot
  targets: [py-fastapi]
observability:
  trace: true
  content: redacted
  contentMaxChars: 4000
  archive:
    kind: filesystem
    uriEnv: AID_TRACE_ARCHIVE_URI
    sampleRate: 0.25
```

- `content`: `none` records spans and metadata without prompts or completions; `redacted` records
  bounded payloads after the same field-value redaction `observability.redact` names. There is no
  raw content mode. When `content: redacted` is omitted and an archive is declared, the archive is
  metadata-only, and `AID_TRACE_CONTENT` cannot widen a `0.41` document.
- `contentMaxChars`: 1–64,000 characters per captured string, default 4,000. A shortened field sets
  `aid.content.truncated: true` and lists the field in `aid.content.truncated.fields`.
- `archive.kind`: `filesystem`, `s3`, `gcs` or `azure-blob`. The generated runtime loads the
  matching optional adapter at startup; the base runtime installs no cloud SDK, and a missing
  adapter reports `adapter-not-installed` on the archive status rather than failing requests.
  Python installs `aid-runtime-python[archive-s3]`, `[archive-gcs]` or `[archive-azure]`; the
  TypeScript runtime lists `@aws-sdk/client-s3`, `@google-cloud/storage`, and
  `@azure/identity` + `@azure/storage-blob` as optional peers. Credentials come only from the
  platform identity chain (`AWS_REGION`/profile/role, Application Default Credentials,
  `DefaultAzureCredential` or `AZURE_STORAGE_CONNECTION_STRING` for emulators), never from the
  spec, a CLI flag or a log line.
- `archive.uriEnv`: the **name** of the environment variable holding the destination root. It is
  never the path or a credential. Accepted values are an absolute path or `file://` URI for
  `filesystem`, `s3://<bucket>/<prefix>` for `s3`, `gs://<bucket>/<prefix>` (or `gcs://`) for
  `gcs`, and `azure://<account>/<container>/<prefix>` (or the `https://<account>.blob.core.windows.net`
  form) for `azure-blob`.
- `archive.managed: true` and optional `archive.retentionDays`: see
  [Managed bucket](#managed-bucket-opentofu-on-aws-or-gcp). The IR gates refuse managed on
  anything but `s3` on AWS or `gcs` on GCP, refuse Kubernetes targets, refuse a cloud mismatch,
  and refuse `retentionDays` without `managed`.
- `archive.sampleRate`: deterministic sampling in `(0, 1]`, default `1`. The decision is
  `SHA-256(trace_id)` (or `SHA-256(seed:trace_id)`) read as a 64-bit fraction, inherited by every
  span of the trace: a sampled trace is archived completely and a rejected trace writes nothing.

The build refuses contradictions before generation: an archive beside `trace: false`
(`ir/archive-trace-off`), a bad kind or environment-variable name (`ir/archive-kind-uri`),
`managed: true` on a kind or backend that cannot provision it (`ir/archive-managed-unsupported`),
`retentionDays` without `managed: true` (`ir/archive-retention-unmanaged`), an `enterprise` archive
recording redacted content with an empty `redact` set (`ir/archive-content-unredacted`), and
redacted content capture beside `trace: false` (`ir/trace-content-off`). Both `py-fastapi` and
`ts-vercel` declare the `trace-archive` capability. The generated lifecycle must be able to flush
the writer: `py-fastapi` refuses `serverless` and `edge` deployments with
`observability-archive-unsupported` (batch workloads get the inline `start_observability()` /
`shutdown_observability()` pair), and `ts-vercel` refuses an `edge` deployment because its
archive writer needs the Node runtime. A `kubernetes` target is emitted as a Helm chart and
supports only a bring-your-own filesystem volume or object store; managed buckets are refused at
plan time on Helm and CDK.

## What gets written

Both runtimes implement the same wire format: the Python runtime's archive writer and the
TypeScript `archive.ts` writer are separate from the synchronous local JSONL sink. Request
threads hand finished spans to a background writer with a bounded trace queue. Complete traces are
buffered per trace id, rotated into segments by size or age, gzip-compressed, fsynced and renamed
into place, and a manifest is written last:

```text
<archive-root>/<service>/<yyyy>/<mm>/<dd>/
  <segment-id>.jsonl.gz
  <segment-id>.manifest.json
```

The segment becomes visible only when its manifest exists. A crash between the data rename and the
manifest write leaves an orphan data object that readers ignore; the writer removes such orphans
when it starts.

```json
{
  "schema": "aid.trace-archive.v1",
  "segment": "4cd9...-20261216T101500123456Z.jsonl.gz",
  "sha256": "<sha-256 of the compressed bytes>",
  "span_count": 14,
  "trace_count": 2,
  "started_at": "2026-12-16T10:14:58.120Z",
  "ended_at": "2026-12-16T10:15:00.445Z",
  "service": "support-copilot",
  "project": "support-copilot",
  "deployment": "api",
  "content": "redacted",
  "redaction": ["email"],
  "truncated": false,
  "sample_rate": 0.25,
  "aid_version": "0.1.225"
}
```

The generated `app/generated/observability.py` exposes `start_archive()`,
`archive_export_status()` and `start_observability()`, which starts the archive writer beside the
OTLP exporters; `shutdown_observability()` flushes queued work with a timeout. `py-fastapi` batch
entrypoints call `start_observability()` before the job loop and `shutdown_observability()` in a
`finally`. The generated `ts-vercel` `app/generated/observability.ts` exposes `startArchive()`,
`archiveStatus()`, `startObservability()` (returning `{ traces, metrics, archive }`) and
`flushArchive(timeoutMs)`; generated route handlers start it once, perform a bounded inline
archive flush after each request, and `flushTelemetry()`/`shutdownObservability()` flush it on
shutdown. An undeclared
archive, unset destination or unwritable spool reports a status (`configured: false`, a `reason`
such as `uri-env-unset`, `uri-invalid`, `spool-unavailable` or `adapter-not-installed`, and a
`detail`) rather than failing a request. Both runtimes' status objects contain only the variable name
(`uriEnv`) and counters (`queued_segments`, `uploaded_segments`, `dropped_segments`,
`last_error_class`, `last_success_at`) — never the destination, credentials or payloads.

Runtime knobs live in the environment, not in the spec:

| Variable | Default | Purpose |
| --- | --- | --- |
| `AID_TRACE_ARCHIVE_URI` (or the declared `uriEnv`) | unset | destination root in the form named by `archive.kind` |
| `AID_TRACE_ARCHIVE_SPOOL_DIR` | system temp directory under `aid-trace-archive` | local spool for sealed segments awaiting upload |
| `AID_TRACE_ARCHIVE_SEGMENT_MAX_BYTES` | 4 MiB | rotate an active segment once its uncompressed JSONL input reaches this size |
| `AID_TRACE_ARCHIVE_SEGMENT_MAX_AGE_SECONDS` | 300 | rotate an active segment after this many seconds |
| `AID_TRACE_ARCHIVE_QUEUE_MAX_TRACES` | 256 | bound traces buffered in memory; overflow drops rather than blocking requests |
| `AID_TRACE_ARCHIVE_SPOOL_MAX_BYTES` | 64 MiB | cap retained spool bytes; the oldest sealed segments are dropped past it |

`start_observability()` writes a status rather than raising: a misconfigured archive must never
stop the service from serving. `aid doctor` checks the entrypoint calls the archive starter (or
`start_observability()`), that it calls `shutdown_observability()`, and lists the declared `uriEnv`
name as a required environment variable without ever printing a value.

## Managed bucket (OpenTofu on AWS or GCP)

With `managed: true`, `aid infra gen --iac tofu` emits a private, versioned, encrypted bucket in
the same environment and project, separate from any `deployment.audit` sink:

- AWS `s3`: `aws_s3_bucket` with public access blocked, server-side encryption, versioning and a
  lifecycle expiry when `retentionDays` is set.
- GCP `gcs`: `google_storage_bucket` with uniform bucket-level access, public access prevention,
  versioning and lifecycle when `retentionDays` is set.

The bucket name is an operator input (`archive_bucket_name` in the OpenTofu env root), never
derived, because object-store bucket names are globally unique. The compute modules inject the
declared `uriEnv` value with the managed destination and attach a write-only grant scoped to the
archive prefix only: `s3:PutObject` on AWS and `roles/storage.objectCreator` on GCP. No workload
gets read, list or delete permission; read access belongs to the operator and the CLI identity.
`aid infra gen` refuses managed archives for `--iac cdk` or `--iac helm` with
`cli/infra-archive-unsupported`, and refuses a managed kind/cloud mismatch (`filesystem`,
`azure-blob`, AWS with `gcs`, GCP with `s3`, Kubernetes targets) at plan time. A bring-your-own
archive emits no bucket module: set `uriEnv` yourself and grant the workload only prefix write.

## Production filesystem requirement

For a `filesystem` archive, `uriEnv` must point at a durable shared volume mounted into the
workload. A container-local disk or an `emptyDir` is not production storage — it disappears when
the workload moves or restarts. AID does not provision NFS/SMB/Azure Files/EFS shares; mount the
operator's volume and set `uriEnv` to the mounted path. Generated infrastructure guidance states
this requirement, and `aid infra gen` emits it beside the deployment notes. The Helm chart carries
`extraVolumes` and `extraVolumeMounts` (global and per-service) so an operator can attach a
PersistentVolumeClaim backed by EFS, Filestore, Azure Files or another file-share driver; point
`uriEnv` at the mounted path inside the container. A cloud object store (`s3`, `gcs` or
`azure-blob`) needs no volume.

## Pull a bounded window

`aid trace pull` reads a local/mounted archive prefix or an object-store prefix and copies the
selected segments into a flat local directory. It never deletes, moves or edits the source, never
reads an orphan data object, and takes no credentials on the command line.

```sh
aid trace pull \
  --from /mnt/trace-archive/support-copilot/api \
  --to artifacts/support-copilot/api \
  --since 2026-12-01T00:00:00Z --until 2026-12-16T00:00:00Z \
  --limit 50 \
  --verify --json
```

- `--from` accepts a local path or `file://` URI, `s3://<bucket>/<prefix>`,
  `gs://<bucket>/<prefix>` (`gcs://` alias), or `azure://<account>/<container>/<prefix>`
  (`az://`, `azure-blob://` or `https://<account>.blob.core.windows.net/<container>/<prefix>`).
  Provider URIs are read through separate optional packages —
  `@aid-framework/trace-provider-s3`, `@aid-framework/trace-provider-gcs` and
  `@aid-framework/trace-provider-azure` — installed beside `aid`; the base install carries no cloud
  SDK. A missing provider package reports `cli/trace-pull-adapter-missing` with exit `2` and the
  install command. Provider listings only read `.manifest.json` objects under the prefix, retry
  transient failures with bounded backoff, and never include an SDK message, response body,
  credential or destination URI in an error. Credentials come from the standard SDK identity
  chain (AWS default chain/`AWS_ENDPOINT_URL` for S3-compatible stores, Application Default
  Credentials/`STORAGE_EMULATOR_HOST`, `DefaultAzureCredential`/`AZURE_STORAGE_CONNECTION_STRING`).
- Only manifests are listed. Each is validated against `aid.trace-archive.v1`; malformed manifests
  are reported with `cli/trace-pull-manifest-invalid` and counted as failures.
- `--since` and `--until` select manifests whose `started_at`/`ended_at` overlap the inclusive
  window. Matching segments are ordered newest first deterministically, then `--limit` keeps the
  newest N.
- Each selected segment's compressed bytes are checked against the manifest SHA-256 and then
  decompressed and parsed as span records before anything is written. A mismatch is
  `cli/trace-pull-checksum`; the command exits `1`, counts the partial results, and writes nothing
  for that segment. `--no-verify` skips checksum and record-schema verification for local trusted
  copies; verification is the default.
- Output is flat: `--to` receives `<segment>.jsonl.gz` and `<segment>.manifest.json`. Files are
  written atomically (temp file, fsync, rename), with the segment before its manifest. A verified
  file already present is skipped, so re-running after an interrupted pull resumes. An existing
  file with different bytes is refused with `cli/trace-pull-would-overwrite` unless `--force` is
  passed.
- `--decompress` also writes a plain `<segment>.jsonl` companion beside the compressed segment and
  manifest. Readers treat the companion as a copy of the verified segment rather than a second
  trace file, so `aid trace` does not double-count it.
- Exit codes: `2` for a bad invocation, unknown provider or no manifests with no window; `1` for a
  corrupt/missing segment, invalid manifest, refused overwrite or write failure; `0` when the
  selection succeeds, including an empty window (which carries a `cli/trace-pull-empty` warning).

The readers now accept `.jsonl.gz` plus manifests alongside legacy `.jsonl` files. Every archive
segment is checksum-verified before it is parsed; a corrupt segment is reported as unreadable and
its contents are never parsed. A legacy `.jsonl` file in a directory that also holds archive
manifests is still read and warned about as `cli/trace-archive-unverified`. Legacy local traces
with no archive remain byte-for-byte readable with their existing output.

## Export an unreviewed dataset

`aid trace export` reads the pulled flat directory without cloud credentials:

```sh
aid trace export \
  --dataset support_quality --version 2 \
  --from artifacts/support-copilot/api \
  --since 2026-12-01T00:00:00Z --until 2026-12-16T00:00:00Z \
  --sample 0.5 --seed nightly --limit 100
```

- `--since`/`--until` filter complete runs whose span timestamps overlap the inclusive window.
  `--sample <rate>` (strictly `0 < rate <= 1`, default `1`) and optional `--seed` apply the same
  deterministic trace-id hash the archive writer uses, before case extraction, so a run is never
  split. `--limit <n>` caps the newest matching cases; the written file remains in canonical
  chronological order so two exports of the same runs diff cleanly.
- A selected case whose captured prompt or answer was shortened by `contentMaxChars` is refused
  with `cli/trace-export-truncated` and exit `2`, before any file is written. Pass
  `--allow-truncated` to accept a partial prompt deliberately: each such case gets the `truncated`
  tag and a warning, so a reviewer can see which cases need re-capture or a larger
  `contentMaxChars`.
- The JSON and human summaries report the window, sample rate and seed, selected/skipped counts and
  truncated count beside the existing fields.
- The export reads the spec and reports `withheld` as the applied trace redaction set
  (`observability.redact`) only. Feedback PII is a separate payload policy and is not treated as
  proof for model-call text: an `enterprise` document with no `observability.redact` is still
  refused with `cli/trace-export-enterprise-capture`.

Every exported case is tagged `unreviewed`; the existing curation and `gate.ci` refusal still apply,
so a nightly workflow can capture a sample artifact but only human curation can turn it into a
versioned dataset a CI gate accepts.

## Scheduled collection recipe

Both generators scaffold `.github/workflows/trace-collection.yml` when the spec declares an archive
and `observability.content: redacted` (a metadata-only archive has no payloads to export). It is
created once and then yours, like the other scaffold workflows, and it is a recipe rather than a
promotion pipeline: it runs weekly and on manual dispatch, pulls a bounded window with
`aid trace pull`, samples it with `aid trace export --sample` into an unreviewed dataset, uploads
that file with `actions/upload-artifact` (14-day retention), and stops. It never commits, pushes,
opens a pull request, merges, promotes or applies anything, and it requests `contents: read` only
plus `id-token: write` when a cloud OIDC login is needed. Every case stays tagged `unreviewed`;
curating a downloaded artifact and wiring it into a `gate.ci` eval remains the only path to a
versioned dataset gate.

Inputs and defaults: `dataset` (`trace_review`), `sample` (`0.25`), `limit` (`200` cases),
`segments` (`50` segments) and `since_days` (`7`). The dataset name is restricted to letters,
digits, dots, underscores and hyphens before it becomes a path segment. A window that matches no
segments posts a notice and uploads nothing; an export that encounters a truncated case refuses
until you raise `contentMaxChars` or re-run it with `--allow-truncated`.

The job targets the `trace-collection` GitHub environment, so operators create that environment
(optionally with required reviewers) and set variables there or at repository level. It reads the
destination from the declared `uriEnv` variable (`vars.<uriEnv>`), never from a credential
embedded in the workflow, and fails fast with a warning per missing variable. Cloud archives
authenticate through the official OIDC actions and no long-lived keys:

| Kind | Variables | OIDC action |
| --- | --- | --- |
| `filesystem` | `<uriEnv>` (an existing mounted directory on the runner), `AID_TRACE_RUNNER` (runner label; defaults to `ubuntu-latest`) | none |
| `s3` | `<uriEnv>`, `AID_TRACE_AWS_ROLE_ARN`, `AID_TRACE_AWS_REGION` | `aws-actions/configure-aws-credentials` |
| `gcs` | `<uriEnv>`, `AID_TRACE_GCP_WORKLOAD_IDENTITY_PROVIDER`, `AID_TRACE_GCP_SERVICE_ACCOUNT` | `google-github-actions/auth` |
| `azure-blob` | `<uriEnv>`, `AID_TRACE_AZURE_CLIENT_ID`, `AID_TRACE_AZURE_TENANT_ID`, `AID_TRACE_AZURE_SUBSCRIPTION_ID` | `azure/login` |

For `filesystem`, point `AID_TRACE_RUNNER` at a self-hosted runner that has the archive share
mounted at the path in `<uriEnv>`; a GitHub-hosted runner has no access to your file share. The
workflow installs the CLI plus the matching `@aid-framework/trace-provider-*` package and optional
cloud SDK, so the base CLI still ships no cloud dependencies. The collection identity needs
list/read access on the archive prefix; that is deliberately separate from the workload's
write-only grant, including for a managed bucket. Editing the scaffolded workflow is expected for a
different schedule, runner or artifact retention; `aid gen` will not overwrite it.

## Redaction boundary, stated plainly

Field-value redaction covers values bound by name in a rendered pipeline prompt and named
arguments in an agent's tool calls. Prose that never passed as a named binding, provider error
text and application-written log lines are not covered by field redaction. There is no raw content
mode; `content: redacted` is the widest capture a `0.41` document can declare, and an enterprise
archive with redacted content requires a non-empty `observability.redact` set.

## Provider packages and identity

The provider packages are optional so the base CLI stays free of cloud SDKs. Install just the one
for the store your archive lives in:

```sh
npm install @aid-framework/trace-provider-s3 @aws-sdk/client-s3
npm install @aid-framework/trace-provider-gcs @google-cloud/storage
npm install @aid-framework/trace-provider-azure @azure/identity @azure/storage-blob
```

Authentication is always delegated to the official SDK's environment/identity chain. No
credential belongs in the spec, a `uriEnv` value, a provider URI, a CLI flag or a log line. For
the archive writer, the same rule holds: install the matching runtime extra (Python) or optional
SDK peers (TypeScript), give the workload identity a write-only prefix grant, and set only the
non-secret destination URI in `uriEnv`. Errors from providers and archive adapters carry a safe
provider/operation/class/status shape and never echo the destination or a response body.
