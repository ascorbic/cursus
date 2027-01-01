"""Object storage: a local directory, an S3-compatible bucket, and the two layered together.

Keys are POSIX-style paths whose first segment is a layer. Objects under `source/` never change
once written.
"""

import contextlib
import hashlib
import io
import os
import re
import stat
import tempfile
from collections.abc import Iterator
from dataclasses import dataclass
from pathlib import Path
from typing import Any, BinaryIO, Protocol

from cursus_pipeline.errors import (
    DamagedObjectError,
    ImmutableObjectError,
    ObjectError,
    StoreError,
)

LAYERS = ("source", "work", "runtime")
CHUNK_SIZE = 1024 * 1024
RECORDS = "_records"

# Uploads larger than one part are sent in parts, each held in memory in turn.
PART_SIZE = 16 * 1024 * 1024

# The most requests that can usefully be made to a bucket at once.
MAX_CONNECTIONS = 64

SEGMENT = re.compile(r"[A-Za-z0-9_][A-Za-z0-9_.+=@-]*")


@dataclass(frozen=True)
class ObjectInfo:
    key: str
    size: int


def check_key(key: str) -> str:
    """Return the key unchanged if it is valid, and raise otherwise.

    Names starting with a dot are refused: the local store uses them for unfinished writes.
    """
    segments = key.split("/")
    if (
        len(segments) < 2
        or segments[0] not in LAYERS
        or not all(SEGMENT.fullmatch(segment) for segment in segments)
    ):
        raise StoreError(f"invalid key {key!r}: expected <layer>/<path>, layer one of {LAYERS}")
    return key


def check_prefix(prefix: str) -> str:
    """Normalise a prefix: a layer, or a path of whole segments inside one."""
    trimmed = prefix.rstrip("/")
    if trimmed in LAYERS:
        return trimmed
    return check_key(trimmed)


def is_immutable(key: str) -> bool:
    return key.startswith("source/")


def copy_and_hash(source: BinaryIO, target: BinaryIO | None = None) -> str:
    """Read a stream to its end, optionally copying it, and return its sha256."""
    digest = hashlib.sha256()
    while chunk := source.read(CHUNK_SIZE):
        digest.update(chunk)
        if target is not None:
            target.write(chunk)
    return digest.hexdigest()


def hash_file(path: Path) -> str:
    with path.open("rb") as stream:
        return copy_and_hash(stream)


class Store(Protocol):
    def exists(self, key: str) -> bool: ...

    def open(self, key: str) -> BinaryIO:
        """Open an object for reading. The caller closes it."""
        ...

    def put(self, key: str, source: Path | BinaryIO, *, replace: bool = False) -> str:
        """Store a file or stream and return its sha256.

        Content that is already there is kept, going by its recorded hash. With `replace`, a
        mutable object is written regardless and read back, because its record may be wrong.
        """
        ...

    def sha256(self, key: str, *, reread: bool = False) -> str:
        """Content hash. With `reread`, always computed from the bytes, never from metadata."""
        ...

    def list(self, prefix: str) -> Iterator[ObjectInfo]:
        """Objects at or below a prefix, which matches whole path segments."""
        ...


def _refuse_change(key: str, existing: str, new: str) -> None:
    if is_immutable(key) and existing != new:
        raise ImmutableObjectError(
            f"{key} already exists with different content "
            f"(stored {existing[:12]}, new {new[:12]}); source objects are never replaced"
        )


@contextlib.contextmanager
def _as_file(source: Path | BinaryIO) -> Iterator[Path]:
    """Give a path for a source, spooling a stream to a temporary file."""
    if isinstance(source, Path):
        yield source
        return
    with tempfile.TemporaryDirectory(prefix="cursus-") as directory:
        path = Path(directory) / "object"
        with path.open("wb") as target:
            copy_and_hash(source, target)
        yield path


class LocalStore:
    """Objects as plain files below a root directory.

    Nothing below the root may be a symbolic link, so a key never reaches a file outside it.
    """

    def __init__(self, root: Path) -> None:
        # The root itself may be a link: where the store lives is the user's choice.
        self.root = root.resolve()

    def path(self, key: str) -> Path:
        """Where an object is or would be, having checked that the way there is safe."""
        return self._locate(key)[0]

    def _locate(self, key: str) -> tuple[Path, int | None]:
        """Path of a key and its size, or None if there is no such object."""
        path = self.root
        segments = check_key(key).split("/")
        for depth, segment in enumerate(segments, start=1):
            path = path / segment
            try:
                status = path.lstat()
            except FileNotFoundError:
                return self.root.joinpath(*segments), None
            last = depth == len(segments)
            if stat.S_ISDIR(status.st_mode):
                if last:
                    return path, None
            elif not (last and stat.S_ISREG(status.st_mode)):
                raise _unsafe(path)
        return path, status.st_size

    def exists(self, key: str) -> bool:
        return self._locate(key)[1] is not None

    def open(self, key: str) -> BinaryIO:
        path, size = self._locate(key)
        if size is None:
            raise ObjectError(f"{key} is not in the local store")
        return os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW), "rb")

    def put(
        self,
        key: str,
        source: Path | BinaryIO,
        *,
        replace: bool = False,
        expected_sha256: str | None = None,
    ) -> str:
        """Write through a temporary file, so a partial object never appears under its key.

        Mutable objects are always written, so `replace` changes nothing here.
        """
        path = self.path(key)
        path.parent.mkdir(parents=True, exist_ok=True)
        descriptor, name = tempfile.mkstemp(prefix=".tmp-", dir=path.parent)
        temporary = Path(name)
        try:
            with os.fdopen(descriptor, "wb") as target:
                if isinstance(source, Path):
                    with source.open("rb") as stream:
                        digest = copy_and_hash(stream, target)
                else:
                    digest = copy_and_hash(source, target)
            if expected_sha256 is not None and digest != expected_sha256:
                raise DamagedObjectError(
                    f"{key} arrived damaged: expected {expected_sha256[:12]}, got {digest[:12]}"
                )
            temporary.chmod(0o644)
            if is_immutable(key):
                # A hard link fails if the target exists, so two writers cannot both win.
                try:
                    path.hardlink_to(temporary)
                except FileExistsError:
                    _refuse_change(key, self.sha256(key), digest)
            else:
                temporary.replace(path)
        finally:
            temporary.unlink(missing_ok=True)
        return digest

    def sha256(self, key: str, *, reread: bool = False) -> str:
        with self.open(key) as stream:
            return copy_and_hash(stream)

    def list(self, prefix: str) -> Iterator[ObjectInfo]:
        prefix = check_prefix(prefix)
        if prefix in LAYERS:
            start = self.root / prefix
            if start.is_symlink():
                raise _unsafe(start)
        else:
            start, size = self._locate(prefix)
            if size is not None:
                yield ObjectInfo(prefix, size)
                return
        if start.is_dir():
            yield from self._walk(start)

    def _walk(self, directory: Path) -> Iterator[ObjectInfo]:
        for entry in sorted(os.scandir(directory), key=lambda each: each.name):
            # Unfinished writes, and files that desktop software leaves behind.
            if entry.name.startswith("."):
                continue
            path = Path(entry.path)
            if entry.is_dir(follow_symlinks=False):
                yield from self._walk(path)
                continue
            # Another process may remove a file while it is being listed.
            with contextlib.suppress(FileNotFoundError):
                status = path.lstat()
                if not stat.S_ISREG(status.st_mode):
                    raise _unsafe(path)
                yield ObjectInfo(path.relative_to(self.root).as_posix(), status.st_size)


def _unsafe(path: Path) -> ObjectError:
    return ObjectError(f"{path} is a symbolic link or not a regular file, which the store refuses")


@contextlib.contextmanager
def remote_errors(action: str) -> Iterator[None]:
    from boto3.exceptions import Boto3Error
    from botocore.exceptions import BotoCoreError, ClientError

    try:
        yield
    except (Boto3Error, BotoCoreError, ClientError) as error:
        raise StoreError(f"remote store: could not {action}: {error}") from error


def head_object(client: Any, bucket: str, key: str) -> dict[str, Any] | None:  # noqa: ANN401
    """Size and metadata of an object in a bucket, or None if there is no such object."""
    from botocore.exceptions import ClientError

    with remote_errors(f"look up {key}"):
        try:
            head: dict[str, Any] = client.head_object(Bucket=bucket, Key=key)
        except ClientError as error:
            if error.response.get("Error", {}).get("Code") in {"404", "NoSuchKey", "NotFound"}:
                return None
            raise
    return head


def list_objects(client: Any, bucket: str, prefix: str) -> Iterator[ObjectInfo]:  # noqa: ANN401
    with remote_errors(f"list {prefix}"):
        pages = client.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix=prefix)
        for page in pages:
            for item in page.get("Contents", []):
                yield ObjectInfo(item["Key"], item["Size"])


def is_failed_condition(error: Any) -> bool:  # noqa: ANN401 (botocore has no types)
    """Whether a conditional write was refused because the object is already there."""
    return error.response.get("Error", {}).get("Code") in {"412", "PreconditionFailed"}


class _RemoteBody(io.RawIOBase):
    """A response body as a normal binary stream, with failures reported as store errors."""

    def __init__(self, body: Any, key: str) -> None:  # noqa: ANN401 (botocore has no types)
        self._body = body
        self._key = key

    def readable(self) -> bool:
        return True

    def readinto(self, buffer: Any) -> int:  # noqa: ANN401 (the stdlib's own signature)
        with remote_errors(f"read {self._key}"):
            data: bytes = self._body.read(len(buffer))
        buffer[: len(data)] = data
        return len(data)

    def close(self) -> None:
        if not self.closed:
            self._body.close()
        super().close()


class S3Store:
    """Objects in an S3-compatible bucket, with the sha256 kept as object metadata."""

    HASH_METADATA = "sha256"

    def __init__(self, client: Any, bucket: str) -> None:  # noqa: ANN401 (boto3 has no types)
        self._client = client
        self._bucket = bucket

    @property
    def client(self) -> Any:  # noqa: ANN401 (boto3 has no types)
        return self._client

    @property
    def bucket(self) -> str:
        return self._bucket

    @classmethod
    def connect(
        cls, *, endpoint: str, bucket: str, access_key_id: str, secret_access_key: str
    ) -> "S3Store":
        import boto3
        from botocore.config import Config

        with remote_errors("connect"):
            client = boto3.client(
                "s3",
                endpoint_url=endpoint,
                region_name="auto",
                aws_access_key_id=access_key_id,
                aws_secret_access_key=secret_access_key,
                config=Config(
                    retries={"mode": "standard", "max_attempts": 5},
                    # R2 does not support every checksum that boto3 adds by default.
                    request_checksum_calculation="when_required",
                    response_checksum_validation="when_required",
                    max_pool_connections=MAX_CONNECTIONS,
                ),
            )
        return cls(client, bucket)

    def _head(self, key: str) -> dict[str, Any] | None:
        return head_object(self._client, self._bucket, check_key(key))

    def exists(self, key: str) -> bool:
        return self._head(key) is not None

    def open(self, key: str) -> BinaryIO:
        check_key(key)
        with remote_errors(f"open {key}"):
            response = self._client.get_object(Bucket=self._bucket, Key=key)
        return io.BufferedReader(_RemoteBody(response["Body"], key), CHUNK_SIZE)

    def put(self, key: str, source: Path | BinaryIO, *, replace: bool = False) -> str:
        check_key(key)
        replace = replace and not is_immutable(key)
        # One open file for hashing and sending, so that replacing the path in between is harmless.
        with _as_file(source) as path, path.open("rb") as stream:
            digest = copy_and_hash(stream)
            if not replace and self._head(key) is not None:
                existing = self.sha256(key)
                _refuse_change(key, existing, digest)
                if existing == digest:
                    return digest
            if not self._upload(key, stream, digest):
                # Another writer created it after the check above.
                _refuse_change(key, self.sha256(key), digest)
        if replace and self.sha256(key, reread=True) != digest:
            raise DamagedObjectError(f"{key} is still damaged in the remote after replacing it")
        return digest

    def _upload(self, key: str, stream: BinaryIO, digest: str) -> bool:
        """Send an object. False if it is immutable and already exists.

        boto3's own upload_file cannot send a condition, hence the separate calls.
        """
        from botocore.exceptions import ClientError

        target = {"Bucket": self._bucket, "Key": key}
        metadata = {self.HASH_METADATA: digest}
        condition = {"IfNoneMatch": "*"} if is_immutable(key) else {}
        size = stream.seek(0, os.SEEK_END)
        stream.seek(0)
        with remote_errors(f"upload {key}"):
            try:
                if size <= PART_SIZE:
                    self._client.put_object(**target, Body=stream, Metadata=metadata, **condition)
                    return True
                upload = self._client.create_multipart_upload(**target, Metadata=metadata)
                target["UploadId"] = upload["UploadId"]
                try:
                    parts: list[dict[str, Any]] = []
                    while chunk := stream.read(PART_SIZE):
                        number = len(parts) + 1
                        part = self._client.upload_part(**target, PartNumber=number, Body=chunk)
                        parts.append({"PartNumber": number, "ETag": part["ETag"]})
                    # The condition counts when the object is committed, not when it is begun.
                    self._client.complete_multipart_upload(
                        **target, MultipartUpload={"Parts": parts}, **condition
                    )
                except BaseException:
                    with contextlib.suppress(Exception):
                        self._client.abort_multipart_upload(**target)
                    raise
            except ClientError as error:
                if condition and is_failed_condition(error):
                    return False
                raise
        return True

    def sha256(self, key: str, *, reread: bool = False) -> str:
        head = self._head(key)
        if head is None:
            raise ObjectError(f"{key} is not in the remote store")
        recorded = head.get("Metadata", {}).get(self.HASH_METADATA)
        if recorded and not reread:
            return str(recorded)
        with self.open(key) as stream:
            return copy_and_hash(stream)

    def list(self, prefix: str) -> Iterator[ObjectInfo]:
        prefix = check_prefix(prefix)
        if prefix not in LAYERS and (head := self._head(prefix)) is not None:
            yield ObjectInfo(prefix, head["ContentLength"])
        yield from list_objects(self._client, self._bucket, f"{prefix}/")


class LayeredStore:
    """The store that tasks use: a local directory, backed by an optional remote.

    The remote is authoritative when there is one. Local copies save downloads, and are brought up
    to date when they differ from it.

    That is not so for `runtime/`, which tasks read and write locally only. Baked files are many,
    small and quick to make again, and publishing uploads them to where they are served. Only `push`
    and `pull` copy them to and from the remote, for a bake that is split between machines.
    """

    def __init__(self, local: LocalStore, remote: Store | None = None) -> None:
        self.local = local
        self.remote = remote

    def exists(self, key: str) -> bool:
        remote = self._remote_of(key)
        return self.local.exists(key) or (remote is not None and remote.exists(key))

    def local_path(self, key: str) -> Path:
        """Path of an up-to-date local copy, pulled from the remote if necessary."""
        here = self.local.sha256(key) if self.local.exists(key) else None
        there = self._remote_sha256(key)
        if here is None and there is None:
            raise ObjectError(f"{key} is not in the store")
        if there is not None and here != there:
            self._refresh(key, here, there)
        return self.local.path(key)

    def open(self, key: str) -> BinaryIO:
        self.local_path(key)
        return self.local.open(key)

    def put(self, key: str, source: Path | BinaryIO, *, replace: bool = False) -> str:
        """Write to the remote first, so a local object implies the remote write succeeded."""
        remote = self._remote_of(key)
        if remote is None:
            return self.local.put(key, source, replace=replace)
        with _as_file(source) as path:
            if is_immutable(key) and self.local.exists(key):
                _refuse_change(key, self.local.sha256(key), hash_file(path))
            digest = remote.put(key, path, replace=replace)
            return self.local.put(key, path, expected_sha256=digest)

    def sha256(self, key: str, *, reread: bool = False) -> str:
        """Hash of the content that `open` would give, without downloading it unless asked to."""
        return self._remote_sha256(key, reread=reread) or self.local.sha256(key)

    def list(self, prefix: str) -> Iterator[ObjectInfo]:
        found = {info.key: info for info in self.local.list(prefix)}
        if remote := self._remote_of(prefix):
            found.update({info.key: info for info in remote.list(prefix)})
        yield from (found[key] for key in sorted(found))

    def ensure(self, key: str, sha256: str, *, reread: bool = False) -> bool:
        """Make this content current under a key everywhere, if any copy of it can be found.

        With a remote, true means that the remote holds it: a good local copy is uploaded if the
        remote lacks it, and an out-of-date local copy is refreshed. With `reread` the remote's
        bytes are read rather than its recorded hash. An immutable object that differs is an error.
        """
        here = self.local.sha256(key) if self.local.exists(key) else None
        remote = self._remote_of(key)
        if remote is None:
            return here == sha256
        there = self._remote_sha256(key, reread=reread)
        if there == sha256:
            if here not in (None, sha256):
                self._refresh(key, here, there)
            return True
        if there is not None and is_immutable(key):
            raise DamagedObjectError(
                f"{key} in the remote store is {there[:12]}, not {sha256[:12]} as recorded; source "
                "objects are never replaced, so this needs looking at by hand"
            )
        if here != sha256:
            return False
        remote.put(key, self.local.path(key), replace=there is not None)
        return True

    def _remote_of(self, key: str) -> Store | None:
        """The remote, if it has a say in the layer that a key or prefix is in."""
        return None if key.split("/")[0] == "runtime" else self.remote

    def _remote_sha256(self, key: str, *, reread: bool = False) -> str | None:
        remote = self._remote_of(key)
        if remote is None or not remote.exists(key):
            return None
        return remote.sha256(key, reread=reread)

    def _refresh(self, key: str, here: str | None, there: str) -> None:
        if here is not None and is_immutable(key):
            raise DamagedObjectError(
                f"the local copy of {key} is {here[:12]} but the remote has {there[:12]}; "
                "delete the local one if the remote is right"
            )
        self._pull(key, self._require_remote())

    def push(self, prefix: str) -> "TransferReport":
        """Copy local objects to the remote, skipping those whose content already matches."""
        remote = self._require_remote()
        report = TransferReport()
        for info in _records_last(self.local.list(prefix)):
            if remote.exists(info.key) and remote.sha256(info.key) == self.local.sha256(info.key):
                report.skipped += 1
                continue
            remote.put(info.key, self.local.path(info.key))
            report.copied += 1
            report.bytes += info.size
        return report

    def pull(self, prefix: str) -> "TransferReport":
        """Copy remote objects to the local store, skipping those that already match."""
        remote = self._require_remote()
        report = TransferReport()
        for info in _records_last(remote.list(prefix)):
            if self.local.exists(info.key) and self.local.sha256(info.key) == remote.sha256(
                info.key
            ):
                report.skipped += 1
                continue
            self._pull(info.key, remote)
            report.copied += 1
            report.bytes += info.size
        return report

    def _pull(self, key: str, remote: Store) -> None:
        while True:
            expected = remote.sha256(key)
            try:
                with remote.open(key) as stream:
                    self.local.put(key, stream, expected_sha256=expected)
                return
            except DamagedObjectError:
                # Not damaged if another writer replaced it between the two requests.
                if remote.sha256(key) == expected:
                    raise

    def _require_remote(self) -> Store:
        if self.remote is None:
            raise StoreError(
                "no remote store is configured: set CURSUS_R2_BUCKET and its credentials"
            )
        return self.remote


@dataclass
class TransferReport:
    copied: int = 0
    skipped: int = 0
    bytes: int = 0


def _records_last(objects: Iterator[ObjectInfo]) -> list[ObjectInfo]:
    """Order a transfer so that a record never arrives before the outputs it describes."""
    return sorted(objects, key=lambda info: (f"/{RECORDS}/" in info.key, info.key))
