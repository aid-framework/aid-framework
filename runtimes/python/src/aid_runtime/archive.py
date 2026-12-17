"""The evaluation trace archive: complete, gzip-compressed JSONL segments with manifests.

An operational OTLP collector is the right home for live debugging, but an evaluation loop
needs a durable, offline-readable corpus of production traces. This module is that second
lane (RFC 0014). It records the same span records the local JSONL sink writes and turns
them into per-segment ``.jsonl.gz`` files with a sidecar manifest carrying the segment's
SHA-256, counts, time range and redaction policy.

The writer is deliberately not synchronous. Request threads append a finished span to an
in-memory per-trace buffer and return immediately; a background thread serializes complete
traces into a spool directory, rotates segments by age and size, seals each one to the
destination with the manifest committed last, and retries failed uploads from the spool. A
trace is archived completely or not at all: sampling is a deterministic hash of the trace
id decided at the root, and a segment only becomes visible once it and its manifest are in
place.

Nothing here raises into a request. Bad configuration, an unset destination variable, an
unwritable spool or a failed upload are reported through :func:`archive_export_status` and
:func:`shutdown_archive`, with the environment variable *names* -- never their values or
the trace payloads -- in the status.
"""

from __future__ import annotations

import contextlib
import gzip
import hashlib
import json
import math
import os
import queue as queue_module
import re
import secrets
import tempfile
import threading
import time
import uuid
from collections.abc import Collection, Iterable, Mapping
from dataclasses import dataclass, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final, Literal
from urllib.parse import unquote, urlsplit

__all__ = [
    "ARCHIVE_KINDS",
    "ARCHIVE_SCHEMA",
    "DEFAULT_ARCHIVE_SAMPLE_RATE",
    "DEFAULT_URI_ENV",
    "SPOOL_DIR_ENV",
    "ArchiveReason",
    "ArchiveShutdownStatus",
    "ArchiveStatus",
    "archive_active",
    "archive_enabled",
    "archive_export_status",
    "configure_archive",
    "sample_trace",
    "shutdown_archive",
]

ARCHIVE_SCHEMA: Final = "aid.trace-archive.v1"
ARCHIVE_KINDS: Final[tuple[str, ...]] = ("filesystem", "s3", "gcs", "azure-blob")
DEFAULT_URI_ENV: Final = "AID_TRACE_ARCHIVE_URI"
DEFAULT_ARCHIVE_SAMPLE_RATE: Final = 1.0

#: Environment knobs for the writer. Defaults keep one segment bounded at a few MiB and a
#: few minutes and cap memory and spool so an outage cannot grow without limit.
SPOOL_DIR_ENV: Final = "AID_TRACE_ARCHIVE_SPOOL_DIR"
SEGMENT_MAX_BYTES_ENV: Final = "AID_TRACE_ARCHIVE_SEGMENT_MAX_BYTES"
SEGMENT_MAX_AGE_ENV: Final = "AID_TRACE_ARCHIVE_SEGMENT_MAX_AGE_SECONDS"
QUEUE_MAX_TRACES_ENV: Final = "AID_TRACE_ARCHIVE_QUEUE_MAX_TRACES"
SPOOL_MAX_BYTES_ENV: Final = "AID_TRACE_ARCHIVE_SPOOL_MAX_BYTES"

DEFAULT_SEGMENT_MAX_BYTES: Final = 4 * 1024 * 1024
DEFAULT_SEGMENT_MAX_AGE_SECONDS: Final = 300.0
DEFAULT_QUEUE_MAX_TRACES: Final = 256
DEFAULT_SPOOL_MAX_BYTES: Final = 64 * 1024 * 1024

_ADAPTER_EXTRAS: Final[dict[str, str]] = {
    "s3": "aid-runtime-python[archive-s3]",
    "gcs": "aid-runtime-python[archive-gcs]",
    "azure-blob": "aid-runtime-python[archive-azure]",
}

_ENV_NAME = re.compile(r"^[A-Z][A-Z0-9_]*$")
_SAFE_COMPONENT = re.compile(r"[^A-Za-z0-9._-]+")
_HEX_SHA256 = re.compile(r"^[0-9a-f]{64}$")
_MAX_BACKOFF_SECONDS = 2.0
_BASE_BACKOFF_SECONDS = 0.05

ArchiveReason = Literal[
    "configured",
    "already-configured",
    "not-declared",
    "invalid-config",
    "unsupported-kind",
    "managed-unsupported",
    "adapter-not-installed",
    "uri-env-unset",
    "uri-invalid",
    "spool-unavailable",
]


@dataclass(frozen=True, slots=True)
class ArchiveStatus:
    """What :func:`configure_archive` configured and what the writer has done since.

    Every field is safe to log or expose on a health endpoint: ``uri_env`` is the name of
    an environment variable, and no field holds the destination value, credentials or span
    content. Counter names follow RFC 0014's status contract.
    """

    configured: bool
    reason: ArchiveReason
    kind: str
    uri_env: str
    detail: str
    queued_segments: int = 0
    uploaded_segments: int = 0
    dropped_segments: int = 0
    last_error_class: str | None = None
    last_success_at: str | None = None

    def as_dict(self) -> dict[str, object]:
        """A JSON-safe view for a startup log or health endpoint."""
        return {
            "configured": self.configured,
            "reason": self.reason,
            "kind": self.kind,
            "uriEnv": self.uri_env,
            "detail": self.detail,
            "queued_segments": self.queued_segments,
            "uploaded_segments": self.uploaded_segments,
            "dropped_segments": self.dropped_segments,
            "last_error_class": self.last_error_class,
            "last_success_at": self.last_success_at,
        }


@dataclass(frozen=True, slots=True)
class ArchiveShutdownStatus:
    """What :func:`shutdown_archive` sealed, uploaded and left queued."""

    flushed: bool
    queued_segments: int
    uploaded_segments: int
    dropped_segments: int
    detail: str

    def as_dict(self) -> dict[str, object]:
        return {
            "flushed": self.flushed,
            "queued_segments": self.queued_segments,
            "uploaded_segments": self.uploaded_segments,
            "dropped_segments": self.dropped_segments,
            "detail": self.detail,
        }


def sample_trace(trace_id: str, sample_rate: float, seed: str | None = None) -> bool:
    """Decide whether one trace is archived, deterministically from its trace id.

    The first 64 bits of the SHA-256 digest (with ``seed:`` prefixed when a seed is given)
    are read as a fraction in ``[0, 1)`` and compared with ``sample_rate``. Every span of a
    trace carries the same id, so every process and every retry reaches the same decision;
    the CLI uses the same hash for dataset sampling, so an operator can reproduce a sample.
    """
    if sample_rate >= 1:
        return True
    if sample_rate <= 0 or not math.isfinite(sample_rate):
        return False
    material = f"{seed}:{trace_id}" if seed else trace_id
    digest = hashlib.sha256(material.encode("utf-8")).digest()
    value = int.from_bytes(digest[:8], "big") / 2**64
    return value < sample_rate


def _now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="milliseconds").replace("+00:00", "Z")


def _aid_version() -> str:
    try:
        import aid_runtime

        return str(getattr(aid_runtime, "__version__", "unknown"))
    except Exception:
        return "unknown"


def _env_int(name: str, default: int) -> int:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = int(raw)
    except ValueError:
        return default
    return value if value > 0 else default


def _env_float(name: str, default: float) -> float:
    raw = os.environ.get(name, "").strip()
    if not raw:
        return default
    try:
        value = float(raw)
    except ValueError:
        return default
    return value if value > 0 and math.isfinite(value) else default


def _sanitize_component(value: str, fallback: str) -> str:
    cleaned = _SAFE_COMPONENT.sub("-", value).strip(".-")
    if not cleaned or cleaned in {".", ".."}:
        return fallback
    return cleaned


def _resolve_filesystem_root(value: str) -> Path | None:
    """Parse a filesystem destination, or return None when the value is not one."""
    lowered = value.lower()
    if lowered.startswith("file://"):
        parsed = urlsplit(value)
        if parsed.netloc not in {"", "localhost"}:
            return None
        path_text = unquote(parsed.path)
        if os.name == "nt" and len(path_text) >= 3 and path_text[0] == "/" and path_text[2] == ":":
            path_text = path_text[1:]
        if not path_text:
            return None
        return Path(path_text)
    if "://" in value or lowered.startswith("file:"):
        return None
    if not Path(value).is_absolute():
        return None
    return Path(value)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def _fsync_file(path: Path) -> None:
    # Append mode: Windows rejects fsync on a read-only descriptor (EBADF).
    with path.open("ab") as handle:
        os.fsync(handle.fileno())


def _atomic_write_bytes(path: Path, data: bytes) -> None:
    temp = path.with_name(f".{path.name}.tmp-{uuid.uuid4().hex}")
    try:
        with temp.open("wb") as handle:
            handle.write(data)
            handle.flush()
            os.fsync(handle.fileno())
        temp.replace(path)
    finally:
        with contextlib.suppress(OSError):
            temp.unlink()


def _commit_no_clobber(temp: Path, final: Path) -> None:
    """Move ``temp`` to ``final`` without overwriting an existing file.

    Uses a hard link, which fails atomically if the destination exists. On filesystems
    that do not support links, falls back to a checked rename.
    """
    try:
        os.link(temp, final)
        temp.unlink()
        return
    except FileExistsError:
        raise
    except OSError:
        if final.exists():
            raise FileExistsError(final) from None
        temp.replace(final)


def _date_component(value: str) -> tuple[str, str, str]:
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        parsed = datetime.now(UTC)
    if parsed.tzinfo is None:
        parsed = parsed.replace(tzinfo=UTC)
    parsed = parsed.astimezone(UTC)
    return (f"{parsed.year:04d}", f"{parsed.month:02d}", f"{parsed.day:02d}")


@dataclass(frozen=True, slots=True)
class _ArchiveConfig:
    service: str
    project: str
    deployment: str
    kind: str
    uri_env: str
    root: Path
    spool_dir: Path
    sample_rate: float
    content: str
    redaction: tuple[str, ...]
    max_segment_bytes: int
    max_segment_age_seconds: float
    queue_max_traces: int
    max_spool_bytes: int


class _InvalidManifestError(ValueError):
    pass


class _ChecksumMismatchError(RuntimeError):
    pass


class _Writer:
    """Background serializer/uploader for one configured archive destination."""

    def __init__(self, config: _ArchiveConfig) -> None:
        self._config = config
        self._lock = threading.Lock()
        self._pending: dict[str, dict[str, Any]] = {}
        self._sequence = 0
        self._accepting = True
        self._counters: dict[str, Any] = {
            "queued": 0,
            "uploaded": 0,
            "dropped": 0,
            "last_error_class": None,
            "last_success_at": None,
        }
        self._queue: queue_module.Queue[list[dict[str, Any]] | None] = queue_module.Queue(
            maxsize=max(1, config.queue_max_traces)
        )
        self._active: dict[str, Any] | None = None
        self._retry_after = 0.0
        self._backoff = _BASE_BACKOFF_SECONDS
        self._stop = threading.Event()
        self._config.spool_dir.mkdir(parents=True, exist_ok=True)
        self._surviving_spool_segments()
        self._thread = threading.Thread(
            target=self._run,
            name="aid-trace-archive-writer",
            daemon=True,
        )
        self._thread.start()

    # -- request-thread side ---------------------------------------------------------

    def submitting(self) -> bool:
        with self._lock:
            return self._accepting

    def submit(
        self,
        record: Mapping[str, Any],
        *,
        root: bool,
        remaining_open: bool,
    ) -> None:
        trace_id = str(record.get("trace_id", ""))
        if not trace_id:
            return
        if not sample_trace(trace_id, self._config.sample_rate):
            return
        batch: list[dict[str, Any]] | None = None
        dropped = 0
        with self._lock:
            if not self._accepting:
                return
            entry = self._pending.get(trace_id)
            if entry is None:
                if len(self._pending) >= self._config.queue_max_traces:
                    oldest_key = min(self._pending, key=lambda key: self._pending[key]["sequence"])
                    self._pending.pop(oldest_key, None)
                    dropped += 1
                self._sequence += 1
                entry = {
                    "spans": [],
                    "root_seen": False,
                    "sequence": self._sequence,
                }
                self._pending[trace_id] = entry
            entry["spans"].append(dict(record))
            if root:
                entry["root_seen"] = True
            if entry["root_seen"] and not remaining_open:
                self._pending.pop(trace_id, None)
                batch = entry["spans"]
            if dropped:
                self._counters["dropped"] += dropped
        if batch:
            self._enqueue(batch)

    def _enqueue(self, batch: list[dict[str, Any]] | None) -> None:
        while True:
            try:
                self._queue.put_nowait(batch)
                return
            except queue_module.Full:
                try:
                    self._queue.get_nowait()
                except queue_module.Empty:
                    continue
                with self._lock:
                    self._counters["dropped"] += 1

    # -- status ----------------------------------------------------------------------

    def snapshot(self) -> ArchiveStatus:
        with self._lock:
            counters = dict(self._counters)
        return ArchiveStatus(
            configured=True,
            reason="configured",
            kind=self._config.kind,
            uri_env=self._config.uri_env,
            detail=(
                f"archive writes {self._config.kind} segments with content="
                f"{self._config.content} and sampleRate={self._config.sample_rate}"
            ),
            queued_segments=int(counters["queued"]),
            uploaded_segments=int(counters["uploaded"]),
            dropped_segments=int(counters["dropped"]),
            last_error_class=counters["last_error_class"],
            last_success_at=counters["last_success_at"],
        )

    def shutdown(self, timeout_ms: int) -> ArchiveShutdownStatus:
        with self._lock:
            was_accepting = self._accepting
            self._accepting = False
            incomplete = len(self._pending)
            self._pending.clear()
            if incomplete:
                self._counters["dropped"] += incomplete
        if was_accepting:
            with contextlib.suppress(Exception):
                self._enqueue(None)
            self._stop.set()
            bounded = max(0, int(timeout_ms))
            self._thread.join(timeout=bounded / 1000)
        alive = self._thread.is_alive()
        status = self.snapshot()
        if alive:
            return ArchiveShutdownStatus(
                flushed=False,
                queued_segments=status.queued_segments,
                uploaded_segments=status.uploaded_segments,
                dropped_segments=status.dropped_segments,
                detail=(
                    f"archive writer did not finish within {max(0, int(timeout_ms))}ms; "
                    f"{status.queued_segments} segment(s) remain in the spool"
                ),
            )
        if status.queued_segments > 0:
            return ArchiveShutdownStatus(
                flushed=False,
                queued_segments=status.queued_segments,
                uploaded_segments=status.uploaded_segments,
                dropped_segments=status.dropped_segments,
                detail=(
                    f"archive sealed its active segment; {status.queued_segments} segment(s) "
                    "remain in the spool for the next start"
                ),
            )
        return ArchiveShutdownStatus(
            flushed=True,
            queued_segments=0,
            uploaded_segments=status.uploaded_segments,
            dropped_segments=status.dropped_segments,
            detail=(
                "archive sealed the active segment and committed its spool "
                f"({status.uploaded_segments} uploaded, {status.dropped_segments} dropped)"
            ),
        )

    # -- spool maintenance -----------------------------------------------------------

    def _surviving_spool_segments(self) -> None:
        spool = self._config.spool_dir
        try:
            entries = [entry for entry in spool.iterdir() if entry.is_file()]
        except OSError:
            entries = []
        manifest_bases = {
            entry.name[: -len(".manifest.json")]
            for entry in entries
            if entry.name.endswith(".manifest.json")
        }
        data_bases = {
            entry.name[: -len(".jsonl.gz")] for entry in entries if entry.name.endswith(".jsonl.gz")
        }
        surviving = manifest_bases & data_bases
        for entry in entries:
            name = entry.name
            if name.endswith(".manifest.json"):
                if name[: -len(".manifest.json")] not in surviving:
                    with contextlib.suppress(OSError):
                        entry.unlink()
            elif name.endswith(".jsonl.gz"):
                if name[: -len(".jsonl.gz")] not in surviving:
                    # A crash between the data rename and the manifest write leaves an
                    # uncommitted segment; it is not visible to readers and is removed.
                    with contextlib.suppress(OSError):
                        entry.unlink()
            elif ".tmp" in name:
                with contextlib.suppress(OSError):
                    entry.unlink()
        with self._lock:
            self._counters["queued"] = len(surviving)

    def _spool_manifests(self) -> list[Path]:
        spool = self._config.spool_dir
        try:
            found = [entry for entry in spool.glob("*.manifest.json") if entry.is_file()]
        except OSError:
            return []
        found.sort(key=lambda path: (path.stat().st_mtime_ns, path.name))
        return found

    def _enforce_spool_cap(self) -> None:
        spool = self._config.spool_dir
        try:
            data_files = [entry for entry in spool.glob("*.jsonl.gz") if entry.is_file()]
        except OSError:
            return
        total = 0
        sizes: dict[Path, int] = {}
        for entry in data_files:
            try:
                size = entry.stat().st_size
            except OSError:
                continue
            sizes[entry] = size
            total += size
        if total <= self._config.max_spool_bytes:
            return
        ordered = sorted(sizes, key=lambda path: (path.stat().st_mtime_ns, path.name))
        dropped = 0
        for data in ordered:
            if total <= self._config.max_spool_bytes:
                break
            base = data.name[: -len(".jsonl.gz")]
            manifest = spool / f"{base}.manifest.json"
            try:
                data.unlink()
                with contextlib.suppress(OSError):
                    manifest.unlink()
            except OSError:
                continue
            total -= sizes.get(data, 0)
            dropped += 1
        if dropped:
            with self._lock:
                self._counters["dropped"] += dropped
                self._counters["queued"] = max(0, int(self._counters["queued"]) - dropped)

    # -- background writer -----------------------------------------------------------

    def _run(self) -> None:
        # Drain anything a previous process sealed before accepting new work.
        try:
            self._drain_spool()
        except Exception as exc:
            self._record_error(exc)
        while True:
            timeout = self._next_timeout()
            try:
                batch = self._queue.get(timeout=timeout)
            except queue_module.Empty:
                try:
                    self._rotate_if_due()
                    self._drain_spool_if_due()
                except Exception as exc:
                    self._record_error(exc)
                continue
            if batch is None:
                try:
                    self._seal_active()
                except Exception as exc:
                    self._record_error(exc)
                    self._discard_active()
                self._drain_spool(force=True)
                return
            try:
                self._write_batch(batch)
                self._drain_spool_if_due()
            except Exception as exc:
                self._record_error(exc)
                self._discard_active()

    def _next_timeout(self) -> float:
        timeout = 0.25
        if self._active is not None:
            elapsed = time.monotonic() - float(self._active["opened"])
            remaining = self._config.max_segment_age_seconds - elapsed
            timeout = min(timeout, max(0.01, remaining))
        if self._retry_after > 0:
            delay = self._retry_after - time.monotonic()
            if delay > 0:
                timeout = min(timeout, max(0.01, delay))
        if self._stop.is_set():
            timeout = min(timeout, 0.01)
        return timeout

    def _serialize(
        self, batch: Iterable[Mapping[str, Any]]
    ) -> tuple[bytes, list[Mapping[str, Any]]]:
        lines: list[bytes] = []
        records: list[Mapping[str, Any]] = []
        for record in batch:
            line = json.dumps(record, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
            lines.append(f"{line}\n".encode())
            records.append(record)
        return b"".join(lines), records

    def _write_batch(self, batch: list[dict[str, Any]]) -> None:
        payload, records = self._serialize(batch)
        now = time.monotonic()
        if self._active is not None:
            age_exceeded = (
                now - float(self._active["opened"])
            ) >= self._config.max_segment_age_seconds
            bytes_exceeded = (
                int(self._active["span_count"]) > 0
                and int(self._active["uncompressed_bytes"]) + len(payload)
                > self._config.max_segment_bytes
            )
            if age_exceeded or bytes_exceeded:
                self._seal_active()
        if self._active is None:
            self._open_segment()
        active = self._active
        if active is None:
            raise RuntimeError("archive segment was not opened")
        active["gzip"].write(payload)
        active["uncompressed_bytes"] = int(active["uncompressed_bytes"]) + len(payload)
        active["span_count"] = int(active["span_count"]) + len(records)
        for record in records:
            trace_id = record.get("trace_id")
            if trace_id is not None:
                active["trace_ids"].add(str(trace_id))
            started = record.get("started_at")
            ended = record.get("ended_at")
            if isinstance(started, str) and (
                active["started_at"] is None or started < active["started_at"]
            ):
                active["started_at"] = started
            if isinstance(ended, str) and (
                active["ended_at"] is None or ended > active["ended_at"]
            ):
                active["ended_at"] = ended
            attributes = record.get("attributes")
            if isinstance(attributes, Mapping) and attributes.get("aid.content.truncated") is True:
                active["truncated"] = True

    def _open_segment(self) -> None:
        spool = self._config.spool_dir
        spool.mkdir(parents=True, exist_ok=True)
        segment_id = f"{uuid.uuid4().hex}-{datetime.now(UTC).strftime('%Y%m%dT%H%M%S%fZ')}"
        temp = spool / f".{segment_id}.jsonl.gz.tmp"
        raw = temp.open("wb")
        gz = gzip.GzipFile(fileobj=raw, mode="wb", mtime=0, compresslevel=6)
        self._active = {
            "segment_id": segment_id,
            "temp": temp,
            "raw": raw,
            "gzip": gz,
            "opened": time.monotonic(),
            "uncompressed_bytes": 0,
            "span_count": 0,
            "trace_ids": set(),
            "started_at": None,
            "ended_at": None,
            "truncated": False,
        }

    def _discard_active(self) -> None:
        active = self._active
        self._active = None
        if active is None:
            return
        for handle in (active.get("gzip"), active.get("raw")):
            if handle is not None:
                with contextlib.suppress(Exception):
                    handle.close()
        with contextlib.suppress(OSError):
            active["temp"].unlink()

    def _seal_active(self) -> None:
        active = self._active
        self._active = None
        if active is None:
            return
        raw = active["raw"]
        temp: Path = active["temp"]
        try:
            active["gzip"].close()
            raw.flush()
            os.fsync(raw.fileno())
        finally:
            raw.close()
        if int(active["span_count"]) == 0:
            with contextlib.suppress(OSError):
                temp.unlink()
            return
        segment_id: str = active["segment_id"]
        spool = self._config.spool_dir
        final = spool / f"{segment_id}.jsonl.gz"
        temp.replace(final)
        _fsync_file(final)
        checksum = _sha256_file(final)
        ended_at = active["ended_at"] or _now_iso()
        manifest = {
            "schema": ARCHIVE_SCHEMA,
            "segment": final.name,
            "sha256": checksum,
            "span_count": int(active["span_count"]),
            "trace_count": len(active["trace_ids"]),
            "started_at": active["started_at"] or ended_at,
            "ended_at": ended_at,
            "service": self._config.service,
            "project": self._config.project,
            "deployment": self._config.deployment,
            "content": self._config.content,
            "redaction": sorted(self._config.redaction),
            "truncated": bool(active["truncated"]),
            "sample_rate": self._config.sample_rate,
            "aid_version": _aid_version(),
        }
        manifest_path = spool / f"{segment_id}.manifest.json"
        data = json.dumps(manifest, ensure_ascii=False, separators=(",", ":"), sort_keys=True)
        _atomic_write_bytes(manifest_path, f"{data}\n".encode())
        with self._lock:
            self._counters["queued"] += 1
        self._enforce_spool_cap()

    def _rotate_if_due(self) -> None:
        active = self._active
        if active is None:
            return
        if int(active["uncompressed_bytes"]) == 0:
            return
        if time.monotonic() - float(active["opened"]) >= self._config.max_segment_age_seconds:
            self._seal_active()
            self._drain_spool_if_due()

    # -- upload ----------------------------------------------------------------------

    def _record_error(self, exc: BaseException) -> None:
        with self._lock:
            self._counters["last_error_class"] = type(exc).__name__

    def _drain_spool_if_due(self) -> None:
        if time.monotonic() < self._retry_after:
            return
        self._drain_spool()

    def _drain_spool(self, force: bool = False) -> None:
        if not force and time.monotonic() < self._retry_after:
            return
        if force:
            self._retry_after = 0.0
        for manifest_path in self._spool_manifests():
            try:
                self._upload_pair(manifest_path)
            except Exception as exc:
                self._record_error(exc)
                jitter = secrets.randbelow(int(_BASE_BACKOFF_SECONDS * 1000)) / 1000
                self._retry_after = time.monotonic() + self._backoff + jitter
                self._backoff = min(self._backoff * 2, _MAX_BACKOFF_SECONDS)
                return
            self._backoff = _BASE_BACKOFF_SECONDS
            self._retry_after = 0.0

    def _read_manifest(self, manifest_path: Path) -> tuple[dict[str, Any], bytes]:
        raw = manifest_path.read_bytes()
        manifest = json.loads(raw.decode("utf-8"))
        if not isinstance(manifest, dict):
            raise _InvalidManifestError("manifest is not an object")
        required = (
            "schema",
            "segment",
            "sha256",
            "span_count",
            "trace_count",
            "started_at",
            "ended_at",
            "service",
            "project",
            "deployment",
            "content",
            "redaction",
            "truncated",
            "sample_rate",
            "aid_version",
        )
        missing = [field for field in required if field not in manifest]
        if missing or manifest.get("schema") != ARCHIVE_SCHEMA:
            raise _InvalidManifestError("manifest is missing required fields or schema")
        segment = manifest.get("segment")
        checksum = manifest.get("sha256")
        if (
            not isinstance(segment, str)
            or not segment.endswith(".jsonl.gz")
            or Path(segment).name != segment
            or not isinstance(checksum, str)
            or not _HEX_SHA256.match(checksum)
        ):
            raise _InvalidManifestError("manifest segment or checksum is malformed")
        return manifest, raw

    def _upload_pair(self, manifest_path: Path) -> None:
        spool = self._config.spool_dir
        manifest, raw_manifest = self._read_manifest(manifest_path)
        segment_name = str(manifest["segment"])
        segment_base = segment_name[: -len(".jsonl.gz")]
        spool_segment = spool / segment_name
        if not spool_segment.is_file():
            raise FileNotFoundError(segment_name)
        expected = str(manifest["sha256"])
        if _sha256_file(spool_segment) != expected:
            raise _ChecksumMismatchError("spool segment does not match its manifest checksum")
        year, month, day = _date_component(str(manifest["ended_at"]))
        service = _sanitize_component(str(manifest["service"]), "service")
        day_dir = self._config.root / service / year / month / day
        day_dir.mkdir(parents=True, exist_ok=True)
        dest_segment = day_dir / segment_name
        dest_manifest = day_dir / f"{segment_base}.manifest.json"
        self._commit_data(spool_segment, dest_segment, expected, day_dir, segment_name)
        self._commit_manifest(raw_manifest, dest_manifest, day_dir, f"{segment_base}.manifest.json")
        # Both objects are committed; only now remove the spool copy.
        with contextlib.suppress(OSError):
            manifest_path.unlink()
        with contextlib.suppress(OSError):
            spool_segment.unlink()
        with self._lock:
            self._counters["uploaded"] += 1
            self._counters["queued"] = max(0, int(self._counters["queued"]) - 1)
            self._counters["last_success_at"] = _now_iso()

    def _commit_data(
        self,
        spool_segment: Path,
        dest: Path,
        expected_sha: str,
        day_dir: Path,
        segment_name: str,
    ) -> None:
        if dest.exists():
            if _sha256_file(dest) != expected_sha:
                raise _ChecksumMismatchError("destination object exists with a different checksum")
            return
        temp = day_dir / f".{segment_name}.tmp-{uuid.uuid4().hex}"
        try:
            with spool_segment.open("rb") as source, temp.open("wb") as target:
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    target.write(chunk)
                target.flush()
                os.fsync(target.fileno())
            try:
                _commit_no_clobber(temp, dest)
            except FileExistsError:
                if _sha256_file(dest) != expected_sha:
                    raise _ChecksumMismatchError(
                        "destination object appeared with a different checksum"
                    ) from None
        finally:
            with contextlib.suppress(OSError):
                temp.unlink()
        _fsync_file(dest)

    def _commit_manifest(
        self,
        raw_manifest: bytes,
        dest: Path,
        day_dir: Path,
        name: str,
    ) -> None:
        if dest.exists():
            try:
                if dest.read_bytes() == raw_manifest:
                    return
            except OSError:
                # Unreadable destination: fall through to the mismatch refusal below.
                pass
            raise _ChecksumMismatchError("destination manifest exists with different content")
        temp = day_dir / f".{name}.tmp-{uuid.uuid4().hex}"
        try:
            with temp.open("wb") as handle:
                handle.write(raw_manifest)
                handle.flush()
                os.fsync(handle.fileno())
            try:
                _commit_no_clobber(temp, dest)
            except FileExistsError:
                if dest.read_bytes() != raw_manifest:
                    raise _ChecksumMismatchError(
                        "destination manifest appeared with different content"
                    ) from None
        finally:
            with contextlib.suppress(OSError):
                temp.unlink()


class _ArchiveState:
    """Mutable process-wide archive state, guarded by ``_STATE_LOCK``."""

    def __init__(self) -> None:
        self.writer: _Writer | None = None
        self.last_status: ArchiveStatus | None = None
        self.last_shutdown: ArchiveShutdownStatus | None = None

    def reset(self) -> None:
        with _STATE_LOCK:
            self.writer = None
            self.last_status = None
            self.last_shutdown = None


_STATE_LOCK = threading.Lock()
_STATE = _ArchiveState()


def _not_declared_status() -> ArchiveStatus:
    return ArchiveStatus(
        configured=False,
        reason="not-declared",
        kind="",
        uri_env=DEFAULT_URI_ENV,
        detail="this document declares no observability.archive",
    )


def configure_archive(
    *,
    service_name: str,
    project: str = "",
    deployment: str = "",
    declared: str | None = None,
    uri_env: str = DEFAULT_URI_ENV,
    sample_rate: float = DEFAULT_ARCHIVE_SAMPLE_RATE,
    content: str = "none",
    redaction: Collection[str] = (),
    managed: bool = False,
    retention_days: int | None = None,
    spool_dir: str | os.PathLike[str] | None = None,
    max_segment_bytes: int | None = None,
    max_segment_age_seconds: float | None = None,
    queue_max_traces: int | None = None,
    max_spool_bytes: int | None = None,
) -> ArchiveStatus:
    """Start the archive writer for a declared destination, or report why it stayed off.

    ``declared`` is the document's ``observability.archive.kind`` (``None`` when no archive
    was declared), so an undeclared document reports ``not-declared`` rather than reading
    the environment speculatively. ``uri_env`` is the *name* of the variable holding the
    destination root; its value is read here and never echoed in the status. Failures
    leave the writer off and request handling untouched.
    """

    def refuse(reason: ArchiveReason, detail: str, kind: str = "") -> ArchiveStatus:
        status = ArchiveStatus(
            configured=False,
            reason=reason,
            kind=kind,
            uri_env=uri_env,
            detail=detail,
        )
        with _STATE_LOCK:
            _STATE.last_status = status
        return status

    if declared is None or declared == "":
        return refuse("not-declared", "this document declares no observability.archive")
    if declared not in ARCHIVE_KINDS:
        return refuse(
            "unsupported-kind",
            f'archive kind "{declared}" is not one of filesystem, s3, gcs or azure-blob',
            kind=declared,
        )
    kind = declared
    if managed:
        return refuse(
            "managed-unsupported",
            "managed archives are not supported by this runtime version; "
            "supply the destination yourself and drop observability.archive.managed",
            kind=kind,
        )
    if retention_days is not None:
        return refuse(
            "invalid-config",
            "archive retentionDays is only valid with managed: true",
            kind=kind,
        )
    if not math.isfinite(sample_rate) or sample_rate <= 0 or sample_rate > 1:
        return refuse(
            "invalid-config",
            "archive sampleRate must be greater than 0 and at most 1",
            kind=kind,
        )
    if content not in {"none", "redacted"}:
        return refuse(
            "invalid-config",
            'archive content must be "none" or "redacted"',
            kind=kind,
        )
    if not _ENV_NAME.match(uri_env):
        return refuse(
            "invalid-config",
            "archive uriEnv is not an environment variable name",
            kind=kind,
        )
    if kind != "filesystem":
        extra = _ADAPTER_EXTRAS.get(kind, "the matching archive adapter")
        return refuse(
            "adapter-not-installed",
            f"the {kind} archive adapter is not installed; install {extra} to honour "
            "observability.archive",
            kind=kind,
        )

    destination_value = os.environ.get(uri_env, "").strip()
    if not destination_value:
        return refuse(
            "uri-env-unset",
            f"{uri_env} is unset, so archive segments have no destination and stay unwritten",
            kind=kind,
        )
    root = _resolve_filesystem_root(destination_value)
    if root is None:
        return refuse(
            "uri-invalid",
            f"{uri_env} must hold an absolute path or file:// URI for a filesystem archive",
            kind=kind,
        )

    with _STATE_LOCK:
        if _STATE.writer is not None:
            status = _STATE.writer.snapshot()
            return replace(
                status,
                reason="already-configured",
                detail="an archive writer is already configured; this call installed nothing",
            )

    resolved_spool = (
        Path(spool_dir)
        if spool_dir is not None
        else Path(
            os.environ.get(SPOOL_DIR_ENV, "").strip()
            or str(
                Path(tempfile.gettempdir())
                / "aid-trace-archive-spool"
                / _sanitize_component(service_name, "service")
            )
        )
    )
    config = _ArchiveConfig(
        service=service_name or "service",
        project=project,
        deployment=deployment,
        kind=kind,
        uri_env=uri_env,
        root=root,
        spool_dir=resolved_spool,
        sample_rate=float(sample_rate),
        content=content,
        redaction=tuple(sorted({str(name) for name in redaction})),
        max_segment_bytes=max(
            1,
            max_segment_bytes
            if max_segment_bytes is not None
            else _env_int(SEGMENT_MAX_BYTES_ENV, DEFAULT_SEGMENT_MAX_BYTES),
        ),
        max_segment_age_seconds=(
            float(max_segment_age_seconds)
            if max_segment_age_seconds is not None
            else _env_float(SEGMENT_MAX_AGE_ENV, DEFAULT_SEGMENT_MAX_AGE_SECONDS)
        ),
        queue_max_traces=max(
            1,
            queue_max_traces
            if queue_max_traces is not None
            else _env_int(QUEUE_MAX_TRACES_ENV, DEFAULT_QUEUE_MAX_TRACES),
        ),
        max_spool_bytes=max(
            1,
            max_spool_bytes
            if max_spool_bytes is not None
            else _env_int(SPOOL_MAX_BYTES_ENV, DEFAULT_SPOOL_MAX_BYTES),
        ),
    )
    try:
        writer = _Writer(config)
    except Exception as exc:
        return refuse(
            "spool-unavailable",
            f"cannot open the archive spool ({type(exc).__name__}); archive stays inactive",
            kind=kind,
        )
    with _STATE_LOCK:
        _STATE.writer = writer
        _STATE.last_shutdown = None
        status = writer.snapshot()
        _STATE.last_status = status
    return status


def archive_active() -> bool:
    """Whether an archive writer has been configured and not yet shut down."""
    with _STATE_LOCK:
        return _STATE.writer is not None


def archive_enabled() -> bool:
    """Whether spans should be routed to the archive writer."""
    with _STATE_LOCK:
        writer = _STATE.writer
    return writer is not None and writer.submitting()


def archive_export_status() -> ArchiveStatus:
    """The archive writer's configuration and counters; safe to log or expose."""
    with _STATE_LOCK:
        writer = _STATE.writer
        last = _STATE.last_status
    if writer is not None:
        return writer.snapshot()
    if last is not None:
        return last
    return _not_declared_status()


def shutdown_archive(timeout_ms: int = 5000) -> ArchiveShutdownStatus:
    """Stop accepting spans, seal the active segment, flush the spool within ``timeout_ms``.

    Safe to call more than once: a second call reports the last shutdown result rather than
    waiting on a writer that already exited.
    """
    with _STATE_LOCK:
        writer = _STATE.writer
        if writer is None and _STATE.last_shutdown is not None:
            return _STATE.last_shutdown
        if writer is None:
            return ArchiveShutdownStatus(
                flushed=True,
                queued_segments=0,
                uploaded_segments=0,
                dropped_segments=0,
                detail="no archive writer configured; nothing to flush",
            )
        _STATE.writer = None
    result = writer.shutdown(timeout_ms)
    with _STATE_LOCK:
        _STATE.last_shutdown = result
        _STATE.last_status = writer.snapshot()
    return result


def record_span(
    record: Mapping[str, Any],
    *,
    root: bool = False,
    remaining_open: bool = False,
) -> None:
    """Offer one finished span record to the archive writer. Never raises.

    Called from the local trace wrapper on the request thread; the background writer does
    all compression and disk I/O.
    """
    try:
        with _STATE_LOCK:
            writer = _STATE.writer
        if writer is None:
            return
        writer.submit(record, root=root, remaining_open=remaining_open)
    except Exception:
        return
