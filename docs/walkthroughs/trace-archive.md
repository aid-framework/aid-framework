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
This walkthrough covers the filesystem destination shipped in Phase 2; object-storage adapters,
managed buckets and the TypeScript archive writer are Phase 3.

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
- `archive.kind`: `filesystem`, `s3`, `gcs` or `azure-blob`. Only `filesystem` is wired in this
  release; declaring another kind passes the spec gate but the generated `py-fastapi` plan is
  refused with `observability-archive-unsupported`.
- `archive.uriEnv`: the **name** of the environment variable holding the destination root. It is
  never the path or a credential. `managed: true` and `retentionDays` are reserved for Phase 3 and
  refused by the Phase 2 generator with `observability-archive-managed-unsupported`; the IR gates
  still validate their shape.
- `archive.sampleRate`: deterministic sampling in `(0, 1]`, default `1`. The decision is
  `SHA-256(trace_id)` (or `SHA-256(seed:trace_id)`) read as a 64-bit fraction, inherited by every
  span of the trace: a sampled trace is archived completely and a rejected trace writes nothing.

The build refuses contradictions before generation: an archive beside `trace: false`
(`ir/archive-trace-off`), a bad kind or environment-variable name (`ir/archive-kind-uri`),
`managed: true` on a kind or backend that cannot provision it (`ir/archive-managed-unsupported`),
`retentionDays` without `managed: true` (`ir/archive-retention-unmanaged`), an `enterprise` archive
recording redacted content with an empty `redact` set (`ir/archive-content-unredacted`), and
redacted content capture beside `trace: false` (`ir/trace-content-off`). `py-fastapi` declares the
`trace-archive` capability; a target that does not declare it is refused by the capability gate
before it emits any code.

## What gets written

The Python runtime's archive writer is separate from the synchronous local JSONL sink. Request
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
  "aid_version": "0.1.223"
}
```

The generated `app/generated/observability.py` exposes `start_archive()`,
`archive_export_status()` and `start_observability()`, which starts the archive writer beside the
OTLP exporters; `shutdown_observability()` flushes queued work with a timeout. An undeclared
archive, unset destination or unwritable spool reports a status (`configured: false`, a `reason`
such as `uri-env-unset`, `uri-invalid`, `spool-unavailable` or `adapter-not-installed`, and a
`detail`) rather than failing a request. `ArchiveStatus.as_dict()` contains only the variable name
(`uriEnv`) and counters (`queued_segments`, `uploaded_segments`, `dropped_segments`,
`last_error_class`, `last_success_at`) — never the destination, credentials or payloads.

Runtime knobs live in the environment, not in the spec:

| Variable | Default | Purpose |
| --- | --- | --- |
| `AID_TRACE_ARCHIVE_URI` (or the declared `uriEnv`) | unset | destination root: an absolute path or `file://` URI for a filesystem archive |
| `AID_TRACE_ARCHIVE_SPOOL_DIR` | system temp directory under `aid-trace-archive` | local spool for sealed segments awaiting upload |
| `AID_TRACE_ARCHIVE_SEGMENT_MAX_BYTES` | 4 MiB | rotate an active segment once its uncompressed JSONL input reaches this size |
| `AID_TRACE_ARCHIVE_SEGMENT_MAX_AGE_SECONDS` | 300 | rotate an active segment after this many seconds |
| `AID_TRACE_ARCHIVE_QUEUE_MAX_TRACES` | 256 | bound traces buffered in memory; overflow drops rather than blocking requests |
| `AID_TRACE_ARCHIVE_SPOOL_MAX_BYTES` | 64 MiB | cap retained spool bytes; the oldest sealed segments are dropped past it |

`start_observability()` writes a status rather than raising: a misconfigured archive must never
stop the service from serving. `aid doctor` checks the entrypoint calls the archive starter (or
`start_observability()`), that it calls `shutdown_observability()`, and lists the declared `uriEnv`
name as a required environment variable without ever printing a value.

For production, `uriEnv` must point at a durable shared volume mounted into the workload. A
container-local disk or an `emptyDir` is not production storage — it disappears when the workload
moves or restarts. AID does not provision NFS/SMB/Azure Files/EFS shares; mount the operator's
volume and set `uriEnv` to the mounted path. For a service whose workload cannot mount a persistent
volume at all, wait for the object-storage adapter rather than writing to ephemeral disk.

## Pull a bounded window

`aid trace pull` reads a local or mounted archive prefix and copies the selected segments into a
flat local directory. It never deletes, moves or edits the source, never reads an orphan data
object, and takes no credentials on the command line.

```sh
aid trace pull \
  --from /mnt/trace-archive/support-copilot/api \
  --to artifacts/support-copilot/api \
  --since 2026-12-01T00:00:00Z --until 2026-12-16T00:00:00Z \
  --limit 50 \
  --verify --json
```

- `--from` accepts a local path or `file://` URI in this release. Provider URIs (`s3://`, `gs://`,
  `azure://`) answer `cli/trace-pull-adapter-missing` with exit `2` until their optional adapter
  packages ship.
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

## Redaction boundary, stated plainly

Field-value redaction covers values bound by name in a rendered pipeline prompt and named
arguments in an agent's tool calls. Prose that never passed as a named binding, provider error
text and application-written log lines are not covered by field redaction. There is no raw content
mode; `content: redacted` is the widest capture a `0.41` document can declare, and an enterprise
archive with redacted content requires a non-empty `observability.redact` set.

## Provider connection refused, and why

`s3://`, `gs://` and `azure://` sources are refused now rather than silently treated as local
paths. The CLI's base install carries no cloud SDKs; Phase 3 adds optional provider packages that
use the standard environment/identity chain (never CLI flags, spec fields or logs) and the matching
runtime extras and bucket grants. Until then, mount the archive volume and pull from its local path
— the format and reader behavior will not change.
