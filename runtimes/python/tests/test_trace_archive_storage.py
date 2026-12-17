"""RFC 0014 Phase 3: object-store archive adapters, conditional put, retries and checksums."""

from __future__ import annotations

import hashlib
import io
import json
import sys
import time
import types
from pathlib import Path
from typing import Any, ClassVar

import pytest

from aid_runtime import archive
from aid_runtime.archive_store import (
    ChecksumMismatchError,
    InvalidDestinationError,
    create_store,
)
from aid_runtime.telemetry import shutdown_observability
from aid_runtime.tracing import (
    agent_span,
    configure_content_policy,
    llm_span,
    record_content,
)


@pytest.fixture(autouse=True)
def _reset(monkeypatch: pytest.MonkeyPatch) -> Any:
    monkeypatch.delenv("AID_TRACE_DIR", raising=False)
    configure_content_policy(content=None, max_chars=None)
    yield
    archive.shutdown_archive(2000)
    configure_content_policy(content=None, max_chars=None)
    archive._STATE.reset()


def _sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def _wait_for(predicate: Any, timeout: float = 5.0) -> None:
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if predicate():
            return
        time.sleep(0.01)
    raise AssertionError("condition was not met before the timeout")


def _write_trace() -> None:
    with agent_span(agent_id="support", engine="aid") as agent:
        agent.set_attribute("aid.agent.status", "completed")
        with llm_span(model="gpt-4o-mini", provider="openai") as span:
            record_content(span, input_text="hello", output_text="world")


def _configure_object_archive(
    monkeypatch: pytest.MonkeyPatch,
    tmp_path: Path,
    kind: str,
    destination: str,
    **overrides: Any,
) -> Any:
    env_name = "AID_TEST_ARCHIVE_DESTINATION"
    monkeypatch.setenv(env_name, destination)
    overrides.setdefault("spool_dir", tmp_path / "spool")
    overrides.setdefault("max_segment_age_seconds", 0.1)
    return archive.configure_archive(
        service_name="support-copilot",
        project="support-copilot",
        deployment="prod",
        declared=kind,
        uri_env=env_name,
        **overrides,
    )


class _FakeClientError(Exception):
    def __init__(self, code: str, status: int) -> None:
        super().__init__(code)
        self.response = {
            "Error": {"Code": code},
            "ResponseMetadata": {"HTTPStatusCode": status},
        }


class _FakeS3Client:
    def __init__(self) -> None:
        self.objects: dict[tuple[str, str], tuple[bytes, dict[str, str]]] = {}
        self.put_calls: list[tuple[str, str]] = []
        self.fail_partial_data: int = 0
        self.fail_manifest_once: bool = False
        self.deny: bool = False
        self.always_timeout: bool = False

    def _key(self, bucket: str, key: str) -> tuple[str, str]:
        return bucket, key

    def head_object(self, **kwargs: Any) -> dict[str, Any]:
        bucket = str(kwargs["Bucket"])
        key = str(kwargs["Key"])
        if self.deny:
            raise _FakeClientError("AccessDenied", 403)
        entry = self.objects.get(self._key(bucket, key))
        if entry is None:
            raise _FakeClientError("404", 404)
        return {"Metadata": dict(entry[1])}

    def get_object(self, **kwargs: Any) -> dict[str, Any]:
        bucket = str(kwargs["Bucket"])
        key = str(kwargs["Key"])
        if self.deny:
            raise _FakeClientError("AccessDenied", 403)
        entry = self.objects.get(self._key(bucket, key))
        if entry is None:
            raise _FakeClientError("NoSuchKey", 404)
        return {"Body": io.BytesIO(entry[0])}

    def put_object(self, **kwargs: Any) -> dict[str, Any]:
        bucket = str(kwargs["Bucket"])
        key = str(kwargs["Key"])
        body = kwargs["Body"]
        if self.deny:
            raise _FakeClientError("AccessDenied", 403)
        if self.always_timeout:
            raise TimeoutError("simulated network timeout")
        if self.fail_manifest_once and key.endswith(".manifest.json"):
            self.fail_manifest_once = False
            raise TimeoutError("simulated manifest upload failure")
        if self.fail_partial_data > 0 and key.endswith(".jsonl.gz"):
            self.fail_partial_data -= 1
            # Simulate a partial read before the network drops: nothing becomes visible.
            if hasattr(body, "read"):
                body.read(8)
            raise TimeoutError("simulated partial upload")
        data = body.read() if hasattr(body, "read") else body
        if not isinstance(data, bytes):
            data = bytes(data)
        if kwargs.get("IfNoneMatch") == "*" and self._key(bucket, key) in self.objects:
            raise _FakeClientError("PreconditionFailed", 412)
        self.objects[self._key(bucket, key)] = (
            data,
            dict(kwargs.get("Metadata") or {}),
        )
        self.put_calls.append((bucket, key))
        return {}


def _install_fake_boto3(monkeypatch: pytest.MonkeyPatch, client: _FakeS3Client) -> None:
    module = types.ModuleType("boto3")

    def make_client(name: str) -> _FakeS3Client:
        assert name == "s3"
        return client

    module.client = make_client  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "boto3", module)


def test_s3_store_conditional_put_is_idempotent_and_refuses_conflicts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _FakeS3Client()
    _install_fake_boto3(monkeypatch, client)
    store = create_store("s3", "s3://bucket/private-prefix", uri_env="AID_TRACE_ARCHIVE_URI")
    segment = tmp_path / "seg.jsonl.gz"
    segment.write_bytes(b"segment-bytes")
    expected = _sha(b"segment-bytes")
    manifest = b'{"schema":"aid.trace-archive.v1"}\n'

    store.commit_data(segment, "support-copilot/2026/10/01/seg.jsonl.gz", expected)
    store.commit_data(segment, "support-copilot/2026/10/01/seg.jsonl.gz", expected)
    store.commit_manifest(manifest, "support-copilot/2026/10/01/seg.manifest.json")
    store.commit_manifest(manifest, "support-copilot/2026/10/01/seg.manifest.json")

    key = ("bucket", "private-prefix/support-copilot/2026/10/01/seg.jsonl.gz")
    assert client.objects[key][0] == b"segment-bytes"
    assert client.objects[key][1]["aid-sha256"] == expected
    # The second identical commit of each object was a no-op; only one conditional put ran
    # per object.
    assert len(client.put_calls) == 2
    assert any(k.endswith(".manifest.json") for _, k in client.put_calls)

    # A different object already at the key is refused rather than overwritten.
    other = tmp_path / "other.jsonl.gz"
    other.write_bytes(b"other-bytes")
    with pytest.raises(ChecksumMismatchError):
        store.commit_data(other, "support-copilot/2026/10/01/seg.jsonl.gz", _sha(b"other-bytes"))
    with pytest.raises(ChecksumMismatchError):
        store.commit_manifest(b"different\n", "support-copilot/2026/10/01/seg.manifest.json")


def test_s3_object_upload_retries_after_partial_upload_and_commits_pair(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _FakeS3Client()
    client.fail_partial_data = 1
    _install_fake_boto3(monkeypatch, client)
    status = _configure_object_archive(monkeypatch, tmp_path, "s3", "s3://bucket/archive-prefix")
    assert status.configured is True
    assert status.kind == "s3"
    _write_trace()
    _wait_for(lambda: archive.archive_export_status().uploaded_segments == 1)
    result = archive.shutdown_archive(5000)
    assert result.flushed is True
    status = archive.archive_export_status()
    assert status.queued_segments == 0
    assert status.retry_attempts >= 1
    assert status.last_success_at is not None
    assert result.uploaded_segments == 1
    assert list((tmp_path / "spool").glob("*.jsonl.gz")) == []
    data_keys = [k for _, k in client.put_calls if k.endswith(".jsonl.gz")]
    manifest_keys = [k for _, k in client.put_calls if k.endswith(".manifest.json")]
    assert len(data_keys) == 1
    assert len(manifest_keys) == 1
    assert data_keys[0].startswith("archive-prefix/support-copilot/")
    manifest = json.loads(client.objects[("bucket", manifest_keys[0])][0])
    data = client.objects[("bucket", data_keys[0])][0]
    assert manifest["sha256"] == _sha(data)
    assert manifest["segment"] == Path(data_keys[0]).name


def test_partial_pair_upload_retry_keeps_existing_data_and_commits_manifest(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _FakeS3Client()
    client.fail_manifest_once = True
    _install_fake_boto3(monkeypatch, client)
    status = _configure_object_archive(monkeypatch, tmp_path, "s3", "s3://bucket/archive-prefix")
    assert status.configured is True
    _write_trace()

    def done() -> bool:
        status = archive.archive_export_status()
        return status.uploaded_segments == 1 and status.queued_segments == 0

    _wait_for(done)
    result = archive.shutdown_archive(5000)
    assert result.flushed is True
    status = archive.archive_export_status()
    assert status.retry_attempts >= 1
    assert status.dropped_segments == 0
    data_puts = [k for _, k in client.put_calls if k.endswith(".jsonl.gz")]
    manifest_puts = [k for _, k in client.put_calls if k.endswith(".manifest.json")]
    assert len(data_puts) == 1
    assert len(manifest_puts) == 1
    # The retry re-used the already-committed data object and only retried the manifest.
    assert list((tmp_path / "spool").glob("*.manifest.json")) == []


def test_conflicting_destination_checksum_is_dropped_visibly_not_retried(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _FakeS3Client()
    _install_fake_boto3(monkeypatch, client)
    # Pre-populate every possible destination segment key with conflicting content by
    # seeding the first key the writer will compute (UUID names vary, so intercept put).
    original_head = client.head_object

    def conflicting_head(**kwargs: Any) -> dict[str, Any]:
        if str(kwargs["Key"]).endswith(".jsonl.gz"):
            return {
                "Metadata": {"aid-sha256": "0" * 64},
                "ContentLength": 3,
            }
        return original_head(Bucket=kwargs["Bucket"], Key=kwargs["Key"])

    client.head_object = conflicting_head  # type: ignore[method-assign]
    status = _configure_object_archive(monkeypatch, tmp_path, "s3", "s3://bucket/archive-prefix")
    assert status.configured is True
    _write_trace()
    _wait_for(lambda: archive.archive_export_status().dropped_segments == 1)
    archive.shutdown_archive(5000)
    status = archive.archive_export_status()
    assert status.queued_segments == 0
    assert status.uploaded_segments == 0
    assert status.retry_attempts == 0
    assert status.last_error_class == "ChecksumMismatchError"
    assert list((tmp_path / "spool").glob("*.jsonl.gz")) == []


def test_non_retryable_auth_refusal_drops_once_without_backoff(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _FakeS3Client()
    client.deny = True
    _install_fake_boto3(monkeypatch, client)
    status = _configure_object_archive(monkeypatch, tmp_path, "s3", "s3://bucket/archive-prefix")
    assert status.configured is True
    _write_trace()
    _wait_for(lambda: archive.archive_export_status().dropped_segments == 1)
    archive.shutdown_archive(5000)
    status = archive.archive_export_status()
    assert status.queued_segments == 0
    assert status.uploaded_segments == 0
    assert status.retry_attempts == 0
    assert status.last_error_class == "NonRetryableStoreError"
    assert list((tmp_path / "spool").glob("*.jsonl.gz")) == []


def test_object_store_spool_cap_evicts_oldest_while_upload_keeps_failing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _FakeS3Client()
    client.always_timeout = True
    _install_fake_boto3(monkeypatch, client)
    status = _configure_object_archive(
        monkeypatch,
        tmp_path,
        "s3",
        "s3://bucket/archive-prefix",
        max_segment_bytes=1,
        max_segment_age_seconds=10,
        max_spool_bytes=1000,
    )
    assert status.configured is True
    for _ in range(12):
        _write_trace()

    def evicted_after_retry() -> bool:
        current = archive.archive_export_status()
        return current.retry_attempts >= 1 and current.dropped_segments >= 1

    _wait_for(evicted_after_retry)
    archive.shutdown_archive(5000)
    status = archive.archive_export_status()
    assert status.retry_attempts >= 1
    assert status.dropped_segments >= 1
    assert status.uploaded_segments == 0
    assert status.last_error_class == "StoreError"
    assert len(list((tmp_path / "spool").glob("*.jsonl.gz"))) <= 3


def test_managed_s3_archive_is_accepted_when_destination_is_injected(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _FakeS3Client()
    _install_fake_boto3(monkeypatch, client)
    status = _configure_object_archive(
        monkeypatch,
        tmp_path,
        "s3",
        "s3://managed-bucket/prefix",
        managed=True,
        retention_days=30,
    )
    assert status.configured is True
    assert status.reason == "configured"
    assert "managed-bucket" not in json.dumps(status.as_dict())


class _FakeGcsError(Exception):
    def __init__(self, message: str, status: int = 412) -> None:
        super().__init__(message)
        self.status_code = status
        self.code = status


class _FakeGcsBlob:
    def __init__(self, objects: dict[str, tuple[bytes, dict[str, str]]], key: str) -> None:
        self.objects = objects
        self.key = key
        self.metadata: dict[str, str] = {}

    def reload(self) -> None:
        if self.key not in self.objects:
            raise _FakeGcsError("NotFound", 404)
        self.metadata = dict(self.objects[self.key][1])

    def download_as_bytes(self) -> bytes:
        if self.key not in self.objects:
            raise _FakeGcsError("NotFound", 404)
        return self.objects[self.key][0]

    def _upload(self, data: bytes, if_generation_match: int | None) -> None:
        if if_generation_match == 0 and self.key in self.objects:
            raise _FakeGcsError("PreconditionFailed", 412)
        self.objects[self.key] = (data, dict(self.metadata))

    def upload_from_string(self, data: bytes, if_generation_match: int | None = None) -> None:
        self._upload(bytes(data), if_generation_match)

    def upload_from_filename(self, filename: str, if_generation_match: int | None = None) -> None:
        self._upload(Path(filename).read_bytes(), if_generation_match)


class _FakeGcsClient:
    def __init__(self) -> None:
        self.objects: dict[str, tuple[bytes, dict[str, str]]] = {}

    def bucket(self, name: str) -> Any:
        assert name == "bucket"
        return types.SimpleNamespace(
            blob=lambda key: _FakeGcsBlob(self.objects, key),
        )


def _install_fake_gcs(monkeypatch: pytest.MonkeyPatch) -> _FakeGcsClient:
    client = _FakeGcsClient()
    google = types.ModuleType("google")
    cloud = types.ModuleType("google.cloud")
    storage = types.ModuleType("google.cloud.storage")
    storage.Client = lambda: client  # type: ignore[attr-defined]
    cloud.storage = storage  # type: ignore[attr-defined]
    google.cloud = cloud  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "google", google)
    monkeypatch.setitem(sys.modules, "google.cloud", cloud)
    monkeypatch.setitem(sys.modules, "google.cloud.storage", storage)
    return client


def test_gcs_store_conditional_put_and_manifest_checksum(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _install_fake_gcs(monkeypatch)
    store = create_store("gcs", "gs://bucket/prefix", uri_env="AID_TRACE_ARCHIVE_URI")
    segment = tmp_path / "seg.jsonl.gz"
    segment.write_bytes(b"gcs-segment")
    expected = _sha(b"gcs-segment")
    store.commit_data(segment, "svc/2026/10/01/seg.jsonl.gz", expected)
    store.commit_data(segment, "svc/2026/10/01/seg.jsonl.gz", expected)
    manifest = b'{"schema":"aid.trace-archive.v1"}\n'
    store.commit_manifest(manifest, "svc/2026/10/01/seg.manifest.json")
    store.commit_manifest(manifest, "svc/2026/10/01/seg.manifest.json")
    assert client.objects["prefix/svc/2026/10/01/seg.jsonl.gz"][0] == b"gcs-segment"
    assert client.objects["prefix/svc/2026/10/01/seg.jsonl.gz"][1]["aid-sha256"] == expected
    assert client.objects["prefix/svc/2026/10/01/seg.manifest.json"][0] == manifest

    other = tmp_path / "other.jsonl.gz"
    other.write_bytes(b"different")
    with pytest.raises(ChecksumMismatchError):
        store.commit_data(other, "svc/2026/10/01/seg.jsonl.gz", _sha(b"different"))
    with pytest.raises(ChecksumMismatchError):
        store.commit_manifest(b"conflict\n", "svc/2026/10/01/seg.manifest.json")


class _FakeAzureError(Exception):
    def __init__(self, name: str, status: int) -> None:
        super().__init__(name)
        self.status_code = status
        self._name = name

    def __str__(self) -> str:
        return self._name


class _FakeAzureBlobClient:
    def __init__(self, objects: dict[str, tuple[bytes, dict[str, str]]], key: str) -> None:
        self.objects = objects
        self.key = key

    def get_blob_properties(self) -> Any:
        if self.key not in self.objects:
            raise _FakeAzureError("ResourceNotFoundError", 404)
        return types.SimpleNamespace(metadata=dict(self.objects[self.key][1]))

    def download_blob(self) -> Any:
        if self.key not in self.objects:
            raise _FakeAzureError("ResourceNotFoundError", 404)
        data = self.objects[self.key][0]
        return types.SimpleNamespace(readall=lambda: data)

    def upload_blob(
        self,
        data: Any,
        *,
        overwrite: bool = False,
        validate_content: bool = False,
        metadata: dict[str, str] | None = None,
    ) -> None:
        assert validate_content is True
        if not overwrite and self.key in self.objects:
            raise _FakeAzureError("ResourceExistsError", 409)
        payload = data.read() if hasattr(data, "read") else data
        if not isinstance(payload, bytes):
            payload = bytes(payload)
        self.objects[self.key] = (payload, dict(metadata or {}))


class _FakeAzureService:
    instances: ClassVar[list[_FakeAzureService]] = []

    def __init__(self, *, account_url: str, credential: Any) -> None:
        self.account_url = account_url
        self.credential = credential
        self.objects: dict[str, tuple[bytes, dict[str, str]]] = {}
        self.container = ""
        type(self).instances.append(self)

    def get_blob_client(self, *, container: str, blob: str) -> _FakeAzureBlobClient:
        self.container = container
        return _FakeAzureBlobClient(self.objects, f"{container}/{blob}")


def _install_fake_azure(monkeypatch: pytest.MonkeyPatch) -> list[_FakeAzureService]:
    _FakeAzureService.instances = []
    created = _FakeAzureService.instances
    azure = types.ModuleType("azure")
    storage = types.ModuleType("azure.storage")
    blob = types.ModuleType("azure.storage.blob")
    identity = types.ModuleType("azure.identity")

    class DefaultAzureCredential:
        pass

    blob.BlobServiceClient = _FakeAzureService  # type: ignore[attr-defined]
    identity.DefaultAzureCredential = DefaultAzureCredential  # type: ignore[attr-defined]
    storage.blob = blob  # type: ignore[attr-defined]
    azure.storage = storage  # type: ignore[attr-defined]
    azure.identity = identity  # type: ignore[attr-defined]
    monkeypatch.setitem(sys.modules, "azure", azure)
    monkeypatch.setitem(sys.modules, "azure.storage", storage)
    monkeypatch.setitem(sys.modules, "azure.storage.blob", blob)
    monkeypatch.setitem(sys.modules, "azure.identity", identity)
    return created


def test_azure_blob_store_uses_identity_chain_and_conditional_upload(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    created = _install_fake_azure(monkeypatch)
    store = create_store(
        "azure-blob",
        "azure://account/container/prefix",
        uri_env="AID_TRACE_ARCHIVE_URI",
    )
    segment = tmp_path / "seg.jsonl.gz"
    segment.write_bytes(b"azure-segment")
    expected = _sha(b"azure-segment")
    store.commit_data(segment, "svc/2026/10/01/seg.jsonl.gz", expected)
    store.commit_data(segment, "svc/2026/10/01/seg.jsonl.gz", expected)
    manifest = b'{"schema":"aid.trace-archive.v1"}\n'
    store.commit_manifest(manifest, "svc/2026/10/01/seg.manifest.json")
    store.commit_manifest(manifest, "svc/2026/10/01/seg.manifest.json")

    assert len(created) == 1
    service = created[0]
    assert service.account_url == "https://account.blob.core.windows.net"
    assert type(service.credential).__name__ == "DefaultAzureCredential"
    key = "container/prefix/svc/2026/10/01/seg.jsonl.gz"
    assert service.objects[key][0] == b"azure-segment"
    assert service.objects[key][1]["aid-sha256"] == expected

    other = tmp_path / "other.jsonl.gz"
    other.write_bytes(b"different")
    with pytest.raises(ChecksumMismatchError):
        store.commit_data(other, "svc/2026/10/01/seg.jsonl.gz", _sha(b"different"))


def test_https_azure_uri_and_missing_sdk_stage(monkeypatch: pytest.MonkeyPatch) -> None:
    _install_fake_azure(monkeypatch)
    store = create_store(
        "azure-blob",
        "https://acct.blob.core.windows.net/container/",
        uri_env="AID_TRACE_ARCHIVE_URI",
    )
    assert store.kind == "azure-blob"

    for kind, destination in (
        ("s3", "s3://user:secret@bucket/prefix"),
        ("gcs", "gs://bucket/prefix?token=secret"),
        ("azure-blob", "azure://account/container/prefix#secret"),
    ):
        with pytest.raises(InvalidDestinationError) as caught:
            create_store(kind, destination, uri_env="AID_TRACE_ARCHIVE_URI")
        assert "secret" not in str(caught.value)
        assert "AID_TRACE_ARCHIVE_URI" in str(caught.value)

    # No boto3 in this environment: configuring s3 reports the extra and never echoes value.
    monkeypatch.delitem(sys.modules, "boto3", raising=False)
    monkeypatch.setenv("AID_TEST_DEST", "s3://secret-bucket/prefix")
    status = archive.configure_archive(
        service_name="svc",
        declared="s3",
        uri_env="AID_TEST_DEST",
    )
    assert status.configured is False
    assert status.reason == "adapter-not-installed"
    assert "secret-bucket" not in status.detail
    assert "archive-s3" in status.detail


def test_shutdown_observability_flushes_configured_object_store(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    client = _FakeS3Client()
    _install_fake_boto3(monkeypatch, client)
    _configure_object_archive(monkeypatch, tmp_path, "s3", "s3://bucket/prefix")
    _write_trace()
    result = shutdown_observability(5000)
    assert result.flushed is True
    assert "archive" in result.signals
    status = archive.archive_export_status()
    assert status.uploaded_segments == 1
