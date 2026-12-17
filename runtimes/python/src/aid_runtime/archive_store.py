"""Optional destination adapters for the evaluation trace archive (RFC 0014 Phase 3).

The archive writer seals segments in a local spool, then commits each pair to a
destination through the small protocol in this module. The filesystem destination keeps
the Phase 2 atomic-rename contract; the object-store destinations use the official
provider SDKs, imported lazily when that destination is configured so a default install
pulls no cloud dependency. A missing SDK is reported as ``adapter-not-installed`` with
the runtime extra that supplies it.

Every commit is idempotent by object key and checksum: a segment is written before its
manifest, a retry re-checks an existing object instead of overwriting it, and a
conflicting object is refused rather than silently replaced. Nothing here logs or echoes
the destination URI, credentials or span payloads; errors carry a class or a provider
error code only.
"""

from __future__ import annotations

import base64
import contextlib
import hashlib
import importlib
import os
import uuid
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Final, Protocol
from urllib.parse import unquote, urlsplit

__all__ = [
    "ADAPTER_EXTRAS",
    "AdapterNotInstalledError",
    "ArchiveStore",
    "AzureBlobStore",
    "ChecksumMismatchError",
    "FilesystemStore",
    "GcsStore",
    "InvalidDestinationError",
    "NonRetryableStoreError",
    "S3Store",
    "StoreError",
    "atomic_write_bytes",
    "create_store",
    "fsync_file",
]


ADAPTER_EXTRAS: Final[dict[str, str]] = {
    "s3": "aid-runtime-python[archive-s3]",
    "gcs": "aid-runtime-python[archive-gcs]",
    "azure-blob": "aid-runtime-python[archive-azure]",
}


class StoreError(RuntimeError):
    """Base class for destination failures that the uploader may retry."""


class AdapterNotInstalledError(StoreError):
    """The optional provider SDK for this archive kind is not installed."""

    def __init__(self, kind: str) -> None:
        extra = ADAPTER_EXTRAS.get(kind, "the matching archive adapter")
        super().__init__(
            f"the {kind} archive adapter is not installed; install {extra} to honour "
            "observability.archive"
        )


class InvalidDestinationError(StoreError):
    """The destination variable does not hold a URI for the declared kind."""


class NonRetryableStoreError(StoreError):
    """Authentication, validation or conflict refusal: retrying cannot succeed."""


class ChecksumMismatchError(NonRetryableStoreError):
    """A destination or spool object disagrees with the manifest checksum."""


class ArchiveStore(Protocol):
    """The destination operations the archive writer needs, one pair per segment."""

    kind: str

    def commit_data(self, spool_segment: Path, key: str, expected_sha: str) -> None:
        """Commit a sealed segment under ``key``, verifying ``expected_sha``."""
        raise NotImplementedError

    def commit_manifest(self, raw_manifest: bytes, key: str) -> None:
        """Commit a manifest under ``key`` after its segment is visible."""
        raise NotImplementedError


def sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def fsync_file(path: Path) -> None:
    # Append mode: Windows rejects fsync on a read-only descriptor (EBADF).
    with path.open("ab") as handle:
        os.fsync(handle.fileno())


def atomic_write_bytes(path: Path, data: bytes) -> None:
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
    """Move ``temp`` to ``final`` without overwriting an existing file."""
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


def resolve_filesystem_root(value: str) -> Path | None:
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


class FilesystemStore:
    """Atomic temp-to-rename commits under a mounted directory, manifest last."""

    kind = "filesystem"

    def __init__(self, root: Path) -> None:
        self._root = root

    def commit_data(self, spool_segment: Path, key: str, expected_sha: str) -> None:
        dest = self._root.joinpath(*key.split("/"))
        day_dir = dest.parent
        day_dir.mkdir(parents=True, exist_ok=True)
        if dest.exists():
            if sha256_file(dest) != expected_sha:
                raise ChecksumMismatchError("destination object exists with a different checksum")
            return
        temp = day_dir / f".{dest.name}.tmp-{uuid.uuid4().hex}"
        try:
            with spool_segment.open("rb") as source, temp.open("wb") as target:
                for chunk in iter(lambda: source.read(1024 * 1024), b""):
                    target.write(chunk)
                target.flush()
                os.fsync(target.fileno())
            try:
                _commit_no_clobber(temp, dest)
            except FileExistsError:
                if sha256_file(dest) != expected_sha:
                    raise ChecksumMismatchError(
                        "destination object appeared with a different checksum"
                    ) from None
        finally:
            with contextlib.suppress(OSError):
                temp.unlink()
        fsync_file(dest)

    def commit_manifest(self, raw_manifest: bytes, key: str) -> None:
        dest = self._root.joinpath(*key.split("/"))
        day_dir = dest.parent
        day_dir.mkdir(parents=True, exist_ok=True)
        if dest.exists():
            try:
                if dest.read_bytes() == raw_manifest:
                    return
            except OSError:
                # Unreadable destination: fall through to the mismatch refusal below.
                pass
            raise ChecksumMismatchError("destination manifest exists with different content")
        temp = day_dir / f".{dest.name}.tmp-{uuid.uuid4().hex}"
        try:
            with temp.open("wb") as handle:
                handle.write(raw_manifest)
                handle.flush()
                os.fsync(handle.fileno())
            try:
                _commit_no_clobber(temp, dest)
            except FileExistsError:
                if dest.read_bytes() != raw_manifest:
                    raise ChecksumMismatchError(
                        "destination manifest appeared with different content"
                    ) from None
        finally:
            with contextlib.suppress(OSError):
                temp.unlink()


@dataclass(frozen=True, slots=True)
class _Location:
    bucket: str
    prefix: str


@dataclass(frozen=True, slots=True)
class _AzureLocation:
    account_url: str
    container: str
    prefix: str


def _parse_cloud_uri(value: str, kind: str) -> _Location | None:
    try:
        parsed = urlsplit(value)
    except ValueError:
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    if parsed.query or parsed.fragment:
        return None
    if kind == "s3":
        if parsed.scheme != "s3":
            return None
    elif kind == "gcs":
        if parsed.scheme not in {"gs", "gcs"}:
            return None
    else:
        return None
    bucket = parsed.netloc.strip()
    if not bucket:
        return None
    prefix = parsed.path.strip("/")
    return _Location(bucket=bucket, prefix=prefix)


def _parse_azure_uri(value: str) -> _AzureLocation | None:
    try:
        parsed = urlsplit(value)
    except ValueError:
        return None
    if parsed.username is not None or parsed.password is not None:
        return None
    if parsed.query or parsed.fragment:
        return None
    if parsed.scheme == "azure":
        parts = [part for part in parsed.path.split("/") if part]
        account = parsed.netloc.strip()
        if not account or not parts:
            return None
        container = parts[0]
        prefix = "/".join(parts[1:])
        return _AzureLocation(
            account_url=f"https://{account}.blob.core.windows.net",
            container=container,
            prefix=prefix,
        )
    if parsed.scheme == "https" and parsed.netloc.endswith(".blob.core.windows.net"):
        parts = [part for part in parsed.path.split("/") if part]
        if not parts:
            return None
        return _AzureLocation(
            account_url=f"https://{parsed.netloc}",
            container=parts[0],
            prefix="/".join(parts[1:]),
        )
    return None


def _full_key(prefix: str, key: str) -> str:
    return f"{prefix}/{key}" if prefix else key


def _exception_status(exc: BaseException) -> int | None:
    status = getattr(exc, "status_code", None)
    if isinstance(status, int):
        return status
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        metadata = response.get("ResponseMetadata")
        if isinstance(metadata, dict):
            code = metadata.get("HTTPStatusCode")
            if isinstance(code, int):
                return code
    code = getattr(exc, "code", None)
    if isinstance(code, int):
        return code
    if callable(code):
        called = code()
        if isinstance(called, int):
            return called
    return None


def _exception_code(exc: BaseException) -> str:
    response = getattr(exc, "response", None)
    if isinstance(response, dict):
        error = response.get("Error")
        if isinstance(error, dict):
            code = error.get("Code")
            if isinstance(code, str):
                return code
    return type(exc).__name__


def _is_non_retryable(exc: BaseException) -> bool:
    status = _exception_status(exc)
    if status in {400, 401, 403, 404, 405, 409, 422}:
        return True
    code = _exception_code(exc)
    return code in {
        "AccessDenied",
        "AllAccessDisabled",
        "AuthorizationHeaderMalformed",
        "BadRequest",
        "Forbidden",
        "InvalidAccessKeyId",
        "InvalidArgument",
        "InvalidBucketName",
        "InvalidRequest",
        "NoSuchBucket",
        "NoSuchKey",
        "SignatureDoesNotMatch",
        "Unauthorized",
    }


def _is_precondition(exc: BaseException) -> bool:
    status = _exception_status(exc)
    if status in {409, 412}:
        return True
    name = type(exc).__name__
    code = _exception_code(exc)
    return name in {
        "PreconditionFailed",
        "ConditionalRequestConflict",
        "ResourceExistsError",
        "Conflict",
    } or code in {"PreconditionFailed", "ConditionalRequestConflict", "ResourceExistsError"}


def _wrap_provider_error(exc: BaseException) -> StoreError:
    if isinstance(exc, StoreError):
        return exc
    if _is_non_retryable(exc):
        return NonRetryableStoreError(f"destination refused the request ({_exception_code(exc)})")
    return StoreError(f"destination request failed ({type(exc).__name__})")


class S3Store:
    """S3/S3-compatible destination using the official AWS SDK's conditional put."""

    kind = "s3"

    def __init__(self, location: _Location) -> None:
        self._bucket = location.bucket
        self._prefix = location.prefix
        try:
            self._boto3: Any = importlib.import_module("boto3")
        except ImportError as exc:
            raise AdapterNotInstalledError("s3") from exc
        self._client_instance: Any | None = None

    def _client(self) -> Any:
        if self._client_instance is None:
            self._client_instance = self._boto3.client("s3")
        return self._client_instance

    def _key(self, key: str) -> str:
        return _full_key(self._prefix, key)

    def _head_sha(self, key: str) -> str | None:
        client = self._client()
        try:
            response = client.head_object(Bucket=self._bucket, Key=key)
        except Exception as exc:
            if isinstance(exc, StoreError):
                raise
            status = _exception_status(exc)
            code = _exception_code(exc)
            if status == 404 or code in {"404", "NoSuchKey", "NotFound"}:
                return None
            raise _wrap_provider_error(exc) from exc
        metadata = response.get("Metadata") if isinstance(response, dict) else None
        if isinstance(metadata, dict):
            stored = metadata.get("aid-sha256") or metadata.get("aid_sha256")
            if isinstance(stored, str):
                return stored
        return self._download_sha(key)

    def _download_bytes(self, key: str) -> bytes | None:
        client = self._client()
        try:
            response = client.get_object(Bucket=self._bucket, Key=key)
        except Exception as exc:
            if isinstance(exc, StoreError):
                raise
            status = _exception_status(exc)
            code = _exception_code(exc)
            if status == 404 or code in {"404", "NoSuchKey", "NotFound"}:
                return None
            raise _wrap_provider_error(exc) from exc
        body = response.get("Body") if isinstance(response, dict) else None
        if body is None:
            return b""
        reader = getattr(body, "read", None)
        data = reader() if callable(reader) else body
        if isinstance(data, bytes):
            return data
        if isinstance(data, bytearray):
            return bytes(data)
        return str(data).encode("utf-8")

    def _download_sha(self, key: str) -> str | None:
        data = self._download_bytes(key)
        if data is None:
            return None
        return hashlib.sha256(data).hexdigest()

    def _put(self, key: str, body: Any, sha: str, kind: str) -> None:
        client = self._client()
        checksum = base64.b64encode(bytes.fromhex(sha)).decode("ascii")
        try:
            client.put_object(
                Bucket=self._bucket,
                Key=key,
                Body=body,
                IfNoneMatch="*",
                ChecksumAlgorithm="SHA256",
                ChecksumSHA256=checksum,
                Metadata={"aid-sha256": sha, "aid-kind": kind},
            )
        except Exception as exc:
            if isinstance(exc, StoreError):
                raise
            if _is_precondition(exc):
                raise _PreconditionConflictError from exc
            raise _wrap_provider_error(exc) from exc

    def commit_data(self, spool_segment: Path, key: str, expected_sha: str) -> None:
        full = self._key(key)
        existing = self._head_sha(full)
        if existing is not None:
            if existing != expected_sha:
                raise ChecksumMismatchError("destination object exists with a different checksum")
            return
        try:
            with spool_segment.open("rb") as body:
                self._put(full, body, expected_sha, "segment")
        except _PreconditionConflictError as conflict:
            existing = self._head_sha(full)
            if existing == expected_sha:
                return
            raise ChecksumMismatchError(
                "destination object appeared with a different checksum"
            ) from conflict

    def commit_manifest(self, raw_manifest: bytes, key: str) -> None:
        full = self._key(key)
        existing = self._download_bytes(full)
        if existing is not None:
            if existing != raw_manifest:
                raise ChecksumMismatchError("destination manifest exists with different content")
            return
        sha = hashlib.sha256(raw_manifest).hexdigest()
        try:
            self._put(full, raw_manifest, sha, "manifest")
        except _PreconditionConflictError as conflict:
            existing = self._download_bytes(full)
            if existing == raw_manifest:
                return
            raise ChecksumMismatchError(
                "destination manifest appeared with different content"
            ) from conflict


class _PreconditionConflictError(Exception):
    """Internal marker: the conditional put lost a race; verify the existing object."""


class GcsStore:
    """Google Cloud Storage destination using if-generation-match conditional uploads."""

    kind = "gcs"

    def __init__(self, location: _Location) -> None:
        self._bucket = location.bucket
        self._prefix = location.prefix
        try:
            self._storage: Any = importlib.import_module("google.cloud.storage")
        except ImportError as exc:
            raise AdapterNotInstalledError("gcs") from exc
        self._client_instance: Any | None = None

    def _client(self) -> Any:
        if self._client_instance is None:
            self._client_instance = self._storage.Client()
        return self._client_instance

    def _blob(self, key: str) -> Any:
        bucket = self._client().bucket(self._bucket)
        return bucket.blob(_full_key(self._prefix, key))

    def _download_bytes(self, blob: Any) -> bytes | None:
        try:
            data = blob.download_as_bytes()
        except Exception as exc:
            if isinstance(exc, StoreError):
                raise
            status = _exception_status(exc)
            name = type(exc).__name__
            if status == 404 or name in {"NotFound", "NoSuchKey"}:
                return None
            raise _wrap_provider_error(exc) from exc
        if isinstance(data, bytes):
            return data
        if isinstance(data, bytearray):
            return bytes(data)
        return bytes(data)

    def _existing_sha(self, blob: Any) -> str | None:
        try:
            blob.reload()
        except Exception as exc:
            status = _exception_status(exc)
            name = type(exc).__name__
            if status == 404 or name in {"NotFound", "NoSuchKey"}:
                return None
            raise _wrap_provider_error(exc) from exc
        metadata = getattr(blob, "metadata", None)
        if isinstance(metadata, dict):
            stored = metadata.get("aid-sha256")
            if isinstance(stored, str):
                return stored
        data = self._download_bytes(blob)
        if data is None:
            return None
        return hashlib.sha256(data).hexdigest()

    def _upload(self, blob: Any, source: Path | bytes, sha: str, kind: str) -> None:
        blob.metadata = {"aid-sha256": sha, "aid-kind": kind}
        try:
            if isinstance(source, bytes):
                blob.upload_from_string(source, if_generation_match=0)
            else:
                blob.upload_from_filename(str(source), if_generation_match=0)
        except Exception as exc:
            if isinstance(exc, StoreError):
                raise
            if _is_precondition(exc):
                raise _PreconditionConflictError from exc
            raise _wrap_provider_error(exc) from exc

    def commit_data(self, spool_segment: Path, key: str, expected_sha: str) -> None:
        blob = self._blob(key)
        existing = self._existing_sha(blob)
        if existing is not None:
            if existing != expected_sha:
                raise ChecksumMismatchError("destination object exists with a different checksum")
            return
        try:
            self._upload(blob, spool_segment, expected_sha, "segment")
        except _PreconditionConflictError as conflict:
            existing = self._existing_sha(self._blob(key))
            if existing == expected_sha:
                return
            raise ChecksumMismatchError(
                "destination object appeared with a different checksum"
            ) from conflict

    def commit_manifest(self, raw_manifest: bytes, key: str) -> None:
        blob = self._blob(key)
        existing = self._download_bytes(blob)
        if existing is not None:
            if existing != raw_manifest:
                raise ChecksumMismatchError("destination manifest exists with different content")
            return
        sha = hashlib.sha256(raw_manifest).hexdigest()
        try:
            self._upload(blob, raw_manifest, sha, "manifest")
        except _PreconditionConflictError as conflict:
            existing = self._download_bytes(self._blob(key))
            if existing == raw_manifest:
                return
            raise ChecksumMismatchError(
                "destination manifest appeared with different content"
            ) from conflict


class AzureBlobStore:
    """Azure Blob Storage destination using DefaultAzureCredential and no-overwrite upload."""

    kind = "azure-blob"

    def __init__(self, location: _AzureLocation) -> None:
        self._account_url = location.account_url
        self._container = location.container
        self._prefix = location.prefix
        try:
            self._blob_module: Any = importlib.import_module("azure.storage.blob")
            self._identity_module: Any = importlib.import_module("azure.identity")
        except ImportError as exc:
            raise AdapterNotInstalledError("azure-blob") from exc
        self._service_instance: Any | None = None

    def _blob(self, key: str) -> Any:
        if self._service_instance is None:
            credential = self._identity_module.DefaultAzureCredential()
            self._service_instance = self._blob_module.BlobServiceClient(
                account_url=self._account_url,
                credential=credential,
            )
        return self._service_instance.get_blob_client(
            container=self._container,
            blob=_full_key(self._prefix, key),
        )

    def _download_bytes(self, blob: Any) -> bytes | None:
        try:
            stream = blob.download_blob()
            data = stream.readall()
        except Exception as exc:
            status = _exception_status(exc)
            name = type(exc).__name__
            if status == 404 or name in {"ResourceNotFoundError", "BlobNotFound"}:
                return None
            raise _wrap_provider_error(exc) from exc
        if isinstance(data, bytes):
            return data
        if isinstance(data, bytearray):
            return bytes(data)
        return bytes(data)

    def _existing_sha(self, blob: Any) -> str | None:
        try:
            properties = blob.get_blob_properties()
        except Exception as exc:
            status = _exception_status(exc)
            name = type(exc).__name__
            if status == 404 or name in {"ResourceNotFoundError", "BlobNotFound"}:
                return None
            raise _wrap_provider_error(exc) from exc
        metadata = getattr(properties, "metadata", None)
        if isinstance(metadata, dict):
            stored = metadata.get("aid-sha256")
            if isinstance(stored, str):
                return stored
        data = self._download_bytes(blob)
        if data is None:
            return None
        return hashlib.sha256(data).hexdigest()

    def _upload(self, blob: Any, source: Path | bytes, sha: str, kind: str) -> None:
        metadata = {"aid-sha256": sha, "aid-kind": kind}
        try:
            if isinstance(source, bytes):
                blob.upload_blob(
                    source,
                    overwrite=False,
                    validate_content=True,
                    metadata=metadata,
                )
            else:
                with source.open("rb") as handle:
                    blob.upload_blob(
                        handle,
                        overwrite=False,
                        validate_content=True,
                        metadata=metadata,
                    )
        except Exception as exc:
            if _is_precondition(exc):
                raise _PreconditionConflictError from exc
            raise _wrap_provider_error(exc) from exc

    def commit_data(self, spool_segment: Path, key: str, expected_sha: str) -> None:
        blob = self._blob(key)
        existing = self._existing_sha(blob)
        if existing is not None:
            if existing != expected_sha:
                raise ChecksumMismatchError("destination object exists with a different checksum")
            return
        try:
            self._upload(blob, spool_segment, expected_sha, "segment")
        except _PreconditionConflictError as conflict:
            existing = self._existing_sha(self._blob(key))
            if existing == expected_sha:
                return
            raise ChecksumMismatchError(
                "destination object appeared with a different checksum"
            ) from conflict

    def commit_manifest(self, raw_manifest: bytes, key: str) -> None:
        blob = self._blob(key)
        existing = self._download_bytes(blob)
        if existing is not None:
            if existing != raw_manifest:
                raise ChecksumMismatchError("destination manifest exists with different content")
            return
        sha = hashlib.sha256(raw_manifest).hexdigest()
        try:
            self._upload(blob, raw_manifest, sha, "manifest")
        except _PreconditionConflictError as conflict:
            existing = self._download_bytes(self._blob(key))
            if existing == raw_manifest:
                return
            raise ChecksumMismatchError(
                "destination manifest appeared with different content"
            ) from conflict


def create_store(kind: str, destination: str, *, uri_env: str) -> ArchiveStore:
    """Build the adapter for one declared destination.

    Validation errors never include ``destination`` itself, because the URI may embed an
    account id or token; only the environment variable's name and accepted form appear.
    """
    if kind == "filesystem":
        root = resolve_filesystem_root(destination)
        if root is None:
            raise InvalidDestinationError(
                f"{uri_env} must hold an absolute path or file:// URI for a filesystem archive"
            )
        return FilesystemStore(root)
    if kind == "s3":
        location = _parse_cloud_uri(destination, "s3")
        if location is None:
            raise InvalidDestinationError(
                f"{uri_env} must hold an s3://<bucket>/<prefix> URI for an s3 archive"
            )
        return S3Store(location)
    if kind == "gcs":
        location = _parse_cloud_uri(destination, "gcs")
        if location is None:
            raise InvalidDestinationError(
                f"{uri_env} must hold a gs://<bucket>/<prefix> URI for a gcs archive"
            )
        return GcsStore(location)
    if kind == "azure-blob":
        azure = _parse_azure_uri(destination)
        if azure is None:
            raise InvalidDestinationError(
                f"{uri_env} must hold an azure://<account>/<container>/<prefix> or "
                "https://<account>.blob.core.windows.net/<container>/<prefix> URI for an "
                "azure-blob archive"
            )
        return AzureBlobStore(azure)
    raise InvalidDestinationError("archive kind is not one of filesystem, s3, gcs or azure-blob")
