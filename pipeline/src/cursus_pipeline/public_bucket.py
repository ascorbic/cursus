"""The published world in a bucket, from where a web server passes it on to browsers.

It is under a prefix of its own, which is not a layer of the store: see `publish.LAYOUT`.
"""

import hashlib
from collections.abc import Iterator, Mapping
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass, field
from typing import Any

from cursus_pipeline.errors import CursusError, ImmutableObjectError
from cursus_pipeline.publish import Release, blob_path, kind_of
from cursus_pipeline.store import (
    LAYERS,
    SEGMENT,
    LayeredStore,
    ObjectInfo,
    S3Store,
    head_object,
    is_failed_condition,
    list_objects,
    remote_errors,
)

PREFIX = "public/"


def check_public_prefix(prefix: str) -> str:
    """Normalise a prefix to end in a slash, refusing one that is inside the store."""
    trimmed = prefix.rstrip("/")
    segments = trimmed.split("/")
    if segments[0] in LAYERS or not all(SEGMENT.fullmatch(segment) for segment in segments):
        raise CursusError(
            f"cannot publish under {prefix!r}: expected a path such as {PREFIX}, outside {LAYERS}"
        )
    return f"{trimmed}/"


def http_headers(path: str) -> dict[str, str]:
    """What is stored with a file for browsers to be given, as S3 names it."""
    kind = kind_of(path)
    headers = {"ContentType": kind.content_type, "CacheControl": kind.cache_control}
    if kind.content_encoding:
        headers["ContentEncoding"] = kind.content_encoding
    return headers


class PublicBucket:
    """A prefix of the remote store's bucket, as a destination. Safe to use from many threads."""

    def __init__(self, remote: S3Store, prefix: str = PREFIX) -> None:
        self._client = remote.client
        self._bucket = remote.bucket
        self.prefix = check_public_prefix(prefix)

    def __str__(self) -> str:
        return f"{self._bucket}/{self.prefix}"

    def head(self, path: str) -> dict[str, Any] | None:
        return head_object(self._client, self._bucket, self.prefix + path)

    def sha256(self, path: str) -> str | None:
        """The hash recorded when a file was uploaded. The file itself is never read."""
        return recorded_hash(self.head(path) or {})

    def write(self, path: str, content: bytes) -> None:
        """Upload a file. Only the pointer can replace what is there."""
        from botocore.exceptions import ClientError

        digest = hashlib.sha256(content).hexdigest()
        immutable = kind_of(path).immutable
        # The bucket checks this as it commits, so another writer cannot get in between.
        condition = {"IfNoneMatch": "*"} if immutable else {}
        with remote_errors(f"upload {self.prefix}{path}"):
            try:
                self._client.put_object(
                    Bucket=self._bucket,
                    Key=self.prefix + path,
                    Body=content,
                    Metadata={S3Store.HASH_METADATA: digest},
                    **http_headers(path),
                    **condition,
                )
                return
            except ClientError as error:
                if not (immutable and is_failed_condition(error)):
                    raise
        existing = self.sha256(path)
        # The same content may have come from another writer, or from a request that was retried
        # because its answer was lost.
        if existing != digest:
            raise ImmutableObjectError(
                f"{self.prefix}{path} already exists with different content (recorded hash "
                f"{existing[:12] if existing else 'missing'}, new {digest[:12]}); only the pointer "
                "is ever replaced"
            )

    def list(self) -> Iterator[ObjectInfo]:
        """Every file there is, by path relative to the prefix."""
        for info in list_objects(self._client, self._bucket, self.prefix):
            yield ObjectInfo(info.key.removeprefix(self.prefix), info.size)


def recorded_hash(head: Mapping[str, Any]) -> str | None:
    return head.get("Metadata", {}).get(S3Store.HASH_METADATA) or None


@dataclass
class Findings:
    """How a bucket differs from a release. Paths are relative to the prefix."""

    checked: int
    missing: list[str] = field(default_factory=list)
    # What is wrong with each file.
    wrong: dict[str, str] = field(default_factory=dict)
    # Not part of this release, though perhaps of an earlier one or of another build.
    extra: list[str] = field(default_factory=list)

    @property
    def good(self) -> bool:
        return not (self.missing or self.wrong)


def check(
    release: Release, store: LayeredStore, bucket: PublicBucket, *, workers: int = 1
) -> Findings:
    """Compare a bucket with a release by sizes, recorded hashes and headers, reading no files."""
    # Path to hash and size.
    expected = {
        path: (hashlib.sha256(content).hexdigest(), len(content))
        for path, content in (
            (release.manifest_path, release.manifest),
            (release.pointer_path, release.pointer),
        )
    }
    for digest, key in release.blobs.items():
        expected[blob_path(digest)] = (digest, store.local_path(key).stat().st_size)
    listed = {info.key: info.size for info in bucket.list()}

    def problems(path: str) -> str:
        digest, size = expected[path]
        head = bucket.head(path)
        if head is None:
            return "removed during the check"
        found = []
        # The size is taken from the listing, as a server may leave it out for encoded content.
        if listed[path] != size:
            found.append(f"size is {listed[path]}, not {size}")
        if (recorded := recorded_hash(head)) != digest:
            found.append(f"recorded hash is {recorded or 'missing'}, not {digest}")
        headers = http_headers(path)
        for name in ("ContentType", "ContentEncoding", "CacheControl"):
            if (value := head.get(name) or None) != headers.get(name):
                found.append(f"{name} is {value}, not {headers.get(name)}")
        return "; ".join(found)

    findings = Findings(
        checked=len(expected),
        missing=sorted(expected.keys() - listed.keys()),
        extra=sorted(listed.keys() - expected.keys()),
    )
    present = sorted(expected.keys() & listed.keys())
    with ThreadPoolExecutor(workers) as pool:
        for path, problem in zip(present, pool.map(problems, present), strict=True):
            if problem:
                findings.wrong[path] = problem
    return findings
