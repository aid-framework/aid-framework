"""RFC 0014 Phase 2: the archive writer, its manifest and lifecycle."""

from __future__ import annotations

import gzip
import hashlib
import json
import time
from pathlib import Path
from typing import Any

import pytest

import aid_runtime
from aid_runtime.local_trace import local_trace_enabled
from aid_runtime.telemetry import shutdown_observability
from aid_runtime.tracing import (
    CONTENT_ENV,
    agent_span,
    configure_content_policy,
    content_capture_enabled,
    llm_span,
    record_content,
)


@pytest.fixture(autouse=True)
def _reset_observability(monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.delenv("AID_TRACE_DIR", raising=False)
    configure_content_policy(content=None, max_chars=None)
    yield
    aid_runtime.archive.shutdown_archive(2000)
    configure_content_policy(content=None, max_chars=None)
    aid_runtime.archive._STATE.reset()


def _configure(tmp_path: Path, **overrides: Any) -> Any:
    import os

    root = Path(overrides.pop("root", tmp_path / "archive"))
    uri_env = str(overrides.pop("uri_env", aid_runtime.archive.DEFAULT_URI_ENV))
    overrides.setdefault("spool_dir", tmp_path / "spool")
    overrides.setdefault("max_segment_age_seconds", 0.2)
    overrides.setdefault("declared", "filesystem")
    os.environ[uri_env] = str(root)
    return aid_runtime.archive.configure_archive(
        service_name="support-copilot",
        project="support-copilot",
        deployment="prod",
        uri_env=uri_env,
        **overrides,
    )


def _write_trace(*, input_text: str = "hello customer", output_text: str = "answer") -> None:
    with agent_span(agent_id="support", engine="aid") as agent:
        agent.set_attribute("aid.agent.status", "completed")
        with llm_span(model="gpt-4o-mini", provider="openai") as span:
            record_content(span, input_text=input_text, output_text=output_text)


def _wait_for(predicate: Any, timeout: float = 5.0) -> bool:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return True
        time.sleep(0.02)
    return bool(predicate())


def _manifests(root: Path) -> list[Path]:
    return sorted(root.rglob("*.manifest.json"))


def _read_segment(manifest_path: Path) -> tuple[dict[str, Any], list[dict[str, Any]]]:
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    segment_path = manifest_path.with_name(manifest["segment"])
    with gzip.open(segment_path, "rt", encoding="utf-8") as handle:
        records = [json.loads(line) for line in handle if line.strip()]
    return manifest, records


def test_reports_configuration_refusals_without_reading_environment_values(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    unset = "AID_TEST_ARCHIVE_UNSET"
    monkeypatch.delenv(unset, raising=False)
    assert (
        aid_runtime.archive.configure_archive(service_name="svc", declared=None).reason
        == "not-declared"
    )
    assert (
        aid_runtime.archive.configure_archive(service_name="svc", declared="ftp").reason
        == "unsupported-kind"
    )
    assert (
        aid_runtime.archive.configure_archive(
            service_name="svc", declared="filesystem", managed=True
        ).reason
        == "managed-unsupported"
    )
    bad_rate = aid_runtime.archive.configure_archive(
        service_name="svc", declared="filesystem", sample_rate=0
    )
    assert bad_rate.reason == "invalid-config"
    bad_content = aid_runtime.archive.configure_archive(
        service_name="svc", declared="filesystem", content="raw"
    )
    assert bad_content.reason == "invalid-config"
    missing = aid_runtime.archive.configure_archive(
        service_name="svc", declared="filesystem", uri_env=unset
    )
    assert missing.reason == "uri-env-unset"
    assert unset in missing.detail

    for kind, destination, extra in (
        ("s3", "s3://bucket/prefix", "aid-runtime-python[archive-s3]"),
        ("gcs", "gs://bucket/prefix", "aid-runtime-python[archive-gcs]"),
        (
            "azure-blob",
            "azure://account/container/prefix",
            "aid-runtime-python[archive-azure]",
        ),
    ):
        monkeypatch.setenv(unset, destination)
        status = aid_runtime.archive.configure_archive(
            service_name="svc", declared=kind, uri_env=unset
        )
        assert status.configured is False
        assert status.reason == "adapter-not-installed"
        assert extra in status.detail
        assert destination not in status.detail

    # A value of the wrong scheme is refused, and the value never appears in the status.
    destination_value = "s3://bucket/private-prefix"
    monkeypatch.setenv(unset, destination_value)
    invalid = aid_runtime.archive.configure_archive(
        service_name="svc", declared="filesystem", uri_env=unset
    )
    assert invalid.reason == "uri-invalid"
    assert destination_value not in invalid.detail
    assert unset in invalid.detail


def test_archives_complete_trace_with_manifest_and_checksum(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "archive"
    configure_content_policy(content="redacted", max_chars=1000)
    status = _configure(
        tmp_path, root=root, content="redacted", redaction=["authorization", "email"]
    )
    assert status.configured is True
    assert status.reason == "configured"
    assert status.kind == "filesystem"
    assert aid_runtime.archive.archive_enabled() is True
    assert local_trace_enabled() is False

    _write_trace(input_text="my question", output_text="my answer")
    assert _wait_for(lambda: len(_manifests(root)) == 1)
    shutdown = aid_runtime.archive.shutdown_archive(5000)
    assert shutdown.flushed is True
    assert shutdown.uploaded_segments == 1
    assert shutdown.queued_segments == 0

    manifests = _manifests(root)
    assert len(manifests) == 1
    manifest_path = manifests[0]
    manifest, records = _read_segment(manifest_path)
    assert manifest["schema"] == aid_runtime.archive.ARCHIVE_SCHEMA
    assert manifest["service"] == "support-copilot"
    assert manifest["project"] == "support-copilot"
    assert manifest["deployment"] == "prod"
    assert manifest["content"] == "redacted"
    assert manifest["redaction"] == ["authorization", "email"]
    assert manifest["truncated"] is False
    assert manifest["sample_rate"] == 1.0
    assert manifest["aid_version"] == aid_runtime.__version__
    assert manifest["span_count"] == len(records) == 2
    assert manifest["trace_count"] == 1
    assert manifest["started_at"] <= manifest["ended_at"]
    data = manifest_path.with_name(manifest["segment"]).read_bytes()
    assert hashlib.sha256(data).hexdigest() == manifest["sha256"]
    assert all(record["trace_id"] == records[0]["trace_id"] for record in records)
    names = {record["name"] for record in records}
    assert names == {"invoke_agent support", "chat gpt-4o-mini"}
    llm = next(record for record in records if record["name"] == "chat gpt-4o-mini")
    assert llm["attributes"]["aid.input.text"] == "my question"
    assert llm["attributes"]["aid.output.text"] == "my answer"
    # The partition date follows the segment's close time in UTC.
    date = manifest["ended_at"][:10].split("-")
    assert manifest_path.parent.parts[-3:] == tuple(date)
    assert manifest_path.parent.parts[-4] == "support-copilot"
    assert list((tmp_path / "spool").glob("*.manifest.json")) == []

    status = aid_runtime.archive.archive_export_status()
    assert status.configured is True
    assert status.uploaded_segments == 1
    assert status.queued_segments == 0
    assert status.last_error_class is None
    assert status.last_success_at is not None
    as_dict = status.as_dict()
    assert set(as_dict) >= {
        "configured",
        "reason",
        "kind",
        "uriEnv",
        "detail",
        "queued_segments",
        "uploaded_segments",
        "dropped_segments",
        "last_error_class",
        "last_success_at",
        "retry_attempts",
    }
    assert str(root) not in json.dumps(as_dict)


def test_content_policy_is_authoritative_over_the_environment(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    monkeypatch.setenv(CONTENT_ENV, "1")
    configure_content_policy(content="none")
    assert content_capture_enabled() is False

    monkeypatch.delenv(CONTENT_ENV, raising=False)
    configure_content_policy(content="redacted", max_chars=5)
    assert content_capture_enabled() is True

    span: Any = _RecordingSpan()
    record_content(span, input_text="abcdefghij", output_text="xyz")
    attributes = span.attributes
    assert attributes["aid.input.text"] == "abcde"
    assert attributes["aid.content.truncated"] is True
    assert attributes["aid.content.truncated.fields"] == ["input"]
    assert attributes["aid.output.text"] == "xyz"

    with pytest.raises(ValueError, match="observability"):
        configure_content_policy(content="raw")
    with pytest.raises(ValueError, match="observability"):
        configure_content_policy(content="redacted", max_chars=0)
    with pytest.raises(ValueError, match="observability"):
        configure_content_policy(content="redacted", max_chars=64001)

    configure_content_policy(content=None)
    assert content_capture_enabled() is False
    monkeypatch.setenv(CONTENT_ENV, "1")
    assert content_capture_enabled() is True


class _RecordingSpan:
    def __init__(self) -> None:
        self.attributes: dict[str, Any] = {}

    def set_attribute(self, key: str, value: Any) -> None:
        self.attributes[key] = value


def test_truncation_is_marked_in_attributes_and_manifest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.delenv(CONTENT_ENV, raising=False)
    configure_content_policy(content="redacted", max_chars=4)
    root = tmp_path / "archive"
    _configure(tmp_path, root=root, content="redacted")
    _write_trace(input_text="long input", output_text="long output okay")
    assert _wait_for(lambda: len(_manifests(root)) == 1)
    aid_runtime.archive.shutdown_archive(5000)
    manifest, records = _read_segment(_manifests(root)[0])
    assert manifest["truncated"] is True
    llm = next(record for record in records if record["name"] == "chat gpt-4o-mini")
    assert llm["attributes"]["aid.input.text"] == "long"
    assert llm["attributes"]["aid.output.text"] == "long"
    assert llm["attributes"]["aid.content.truncated"] is True
    assert llm["attributes"]["aid.content.truncated.fields"] == ["input", "output"]


def test_sampled_trace_is_complete_or_absent(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    rejected_trace = next(
        f"{index:032x}"
        for index in range(1000)
        if not aid_runtime.archive.sample_trace(f"{index:032x}", 0.5)
    )
    accepted_trace = next(
        f"{index:032x}"
        for index in range(1000)
        if aid_runtime.archive.sample_trace(f"{index:032x}", 0.5)
    )
    assert aid_runtime.archive.sample_trace(accepted_trace, 0.5) is True
    assert aid_runtime.archive.sample_trace(accepted_trace, 0.5, seed="other") in {True, False}
    assert aid_runtime.archive.sample_trace(accepted_trace, 1.0) is True
    assert aid_runtime.archive.sample_trace(accepted_trace, 0.0) is False

    root = tmp_path / "archive"
    _configure(tmp_path, root=root, sample_rate=0.5)
    root_ids = iter([accepted_trace, rejected_trace])
    span_counter = iter(range(1, 1000))

    def fake_token_hex(nbytes: int | None = None) -> str:
        if nbytes == 16:
            return next(root_ids)
        return f"{next(span_counter):016x}"

    monkeypatch.setattr("aid_runtime.local_trace.secrets.token_hex", fake_token_hex)
    for _ in range(2):
        with (
            agent_span(agent_id="support", engine="aid"),
            llm_span(model="m", provider="p") as span,
        ):
            record_content(span, input_text="q", output_text="a")
    aid_runtime.archive.shutdown_archive(5000)
    manifest, records = _read_segment(_manifests(root)[0])
    assert manifest["trace_count"] == 1
    assert {record["trace_id"] for record in records} == {accepted_trace}
    assert manifest["span_count"] == 2
    assert {record["name"] for record in records} == {"invoke_agent support", "chat m"}
    assert all(record["trace_id"] != rejected_trace for record in records)


def test_incomplete_trace_is_never_written(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    root = tmp_path / "archive"
    _configure(tmp_path, root=root)
    # A child ends, then shutdown happens before its root ever does: the buffered span
    # must be discarded whole rather than sealed as a partial trace.
    record = {
        "trace_id": "a" * 32,
        "span_id": "b" * 16,
        "parent_span_id": "c" * 16,
        "name": "child",
        "kind": "INTERNAL",
        "started_at": "2026-12-16T19:00:00.000000Z",
        "ended_at": "2026-12-16T19:00:01.000000Z",
        "duration_ms": 1000.0,
        "attributes": {},
        "events": [],
        "status": None,
    }
    aid_runtime.archive.record_span(record, root=False, remaining_open=True)
    result = aid_runtime.archive.shutdown_archive(5000)
    assert result.flushed is True
    assert _manifests(root) == []
    status = aid_runtime.archive.archive_export_status()
    assert status.dropped_segments == 1


def test_orphan_spool_segment_from_crash_before_manifest_is_invisible(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "archive"
    spool = tmp_path / "spool"
    spool.mkdir()
    orphan = spool / "crashed-20261216T190000Z.jsonl.gz"
    orphan.write_bytes(b"not committed")
    temp = spool / ".active.jsonl.gz.tmp"
    temp.write_bytes(b"partial")
    _configure(tmp_path, root=root, spool_dir=spool)
    assert _wait_for(lambda: not orphan.exists() and not temp.exists())
    assert _manifests(root) == []
    aid_runtime.archive.shutdown_archive(5000)


def test_failed_upload_keeps_spool_and_next_start_drains_it(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    spool = tmp_path / "spool"
    blocked = tmp_path / "not-a-directory"
    blocked.write_text("x", encoding="utf-8")
    _configure(tmp_path, root=blocked, spool_dir=spool)
    _write_trace()
    result = aid_runtime.archive.shutdown_archive(5000)
    assert result.flushed is False
    assert result.queued_segments == 1
    status = aid_runtime.archive.archive_export_status()
    assert status.last_error_class is not None
    assert status.last_error_class != ""
    assert len(list(spool.glob("*.manifest.json"))) == 1
    assert len(list(spool.glob("*.jsonl.gz"))) == 1

    # A restart with the same spool and a working destination drains the pre-existing
    # segment before accepting new work.
    aid_runtime.archive._STATE.reset()
    root = tmp_path / "archive"
    import os

    os.environ[aid_runtime.archive.DEFAULT_URI_ENV] = str(root)
    status = aid_runtime.archive.configure_archive(
        service_name="support-copilot",
        project="support-copilot",
        deployment="prod",
        declared="filesystem",
        uri_env=aid_runtime.archive.DEFAULT_URI_ENV,
        spool_dir=spool,
    )
    assert status.configured is True
    assert _wait_for(lambda: len(_manifests(root)) == 1)
    assert _wait_for(lambda: aid_runtime.archive.archive_export_status().queued_segments == 0)
    final = aid_runtime.archive.shutdown_archive(5000)
    assert final.flushed is True
    assert final.uploaded_segments >= 1
    assert list(spool.glob("*.manifest.json")) == []


def test_spool_cap_evicts_oldest_sealed_segment(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    spool = tmp_path / "spool"
    blocked = tmp_path / "blocked"
    blocked.write_text("x", encoding="utf-8")
    # One complete trace is well below one segment's uncompressed cap; forcing rotation
    # on every trace produces multiple sealed segments while uploads fail.
    _configure(
        tmp_path,
        root=blocked,
        spool_dir=spool,
        max_segment_bytes=1,
        max_segment_age_seconds=10,
        max_spool_bytes=200,
    )
    for _ in range(4):
        _write_trace(input_text="x" * 100)
    deadline = time.monotonic() + 5
    while time.monotonic() < deadline:
        status = aid_runtime.archive.archive_export_status()
        if status.dropped_segments >= 1:
            break
        time.sleep(0.02)
    aid_runtime.archive.shutdown_archive(5000)
    status = aid_runtime.archive.archive_export_status()
    assert status.dropped_segments >= 1
    assert status.queued_segments <= 1
    assert len(list(spool.glob("*.jsonl.gz"))) <= 1


def test_shutdown_observability_seals_and_reports_archive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "archive"
    _configure(tmp_path, root=root)
    _write_trace()
    result = shutdown_observability(timeout_ms=5000)
    assert result.flushed is True
    assert "archive" in result.signals
    assert "archive" in result.detail
    assert len(_manifests(root)) == 1
    # Idempotent: a second call does not hang on an already-stopped writer.
    second = shutdown_observability(timeout_ms=100)
    assert second.flushed is True
    assert second.signals == ()


def test_configure_twice_reports_already_configured(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root = tmp_path / "archive"
    _configure(tmp_path, root=root)
    second = _configure(tmp_path, root=root)
    assert second.configured is True
    assert second.reason == "already-configured"


def test_legacy_local_trace_is_unchanged_without_an_archive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    trace_dir = tmp_path / "traces"
    monkeypatch.setenv("AID_TRACE_DIR", str(trace_dir))
    _write_trace()
    files = list(trace_dir.glob("*.jsonl"))
    assert len(files) == 1
    lines = [json.loads(line) for line in files[0].read_text(encoding="utf-8").splitlines()]
    assert len(lines) == 2
    assert {line["name"] for line in lines} == {"invoke_agent support", "chat gpt-4o-mini"}
    assert aid_runtime.archive.archive_export_status().reason == "not-declared"
    result = shutdown_observability()
    assert result.signals == ()
