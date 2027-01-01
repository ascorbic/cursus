"""Publish baked files in the layout that clients read: blobs, a manifest, and a pointer to it.

This is not a task, because what it writes is outside the store. It needs no record either: blobs
and manifests are named by their content, so whatever is already at the destination is left alone.
"""

import hashlib
import tempfile
from collections.abc import Callable, Iterable, Mapping
from concurrent.futures import FIRST_EXCEPTION, ThreadPoolExecutor, wait
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from cursus_pipeline import backdrop, classes, heights, vectors
from cursus_pipeline.errors import CursusError, DamagedObjectError
from cursus_pipeline.heights import TileId
from cursus_pipeline.store import LayeredStore, hash_file
from cursus_pipeline.terrain import Build

FOREVER = "public, max-age=31536000, immutable"
REVALIDATE = "no-cache"


@dataclass(frozen=True)
class Kind:
    """A kind of published file: where it is, and how browsers are to be given it."""

    directory: str
    suffix: str
    content_type: str
    cache_control: str
    content_encoding: str | None = None

    @property
    def immutable(self) -> bool:
        return self.cache_control == FOREVER


BLOB = Kind("blobs", heights.SUFFIX, "application/octet-stream", FOREVER, "br")
CLASS_BLOB = Kind("blobs", classes.SUFFIX, "application/octet-stream", FOREVER, "br")
JSON_BLOB = Kind("blobs", vectors.VECTOR_SUFFIX, "application/json", FOREVER, "br")
TREE_BLOB = Kind("blobs", vectors.TREE_SUFFIX, "application/octet-stream", FOREVER, "br")
MANIFEST = Kind("manifests", ".json", "application/json", FOREVER)
POINTER = Kind("current", ".json", "application/json", REVALIDATE)
LAYOUT = (BLOB, CLASS_BLOB, JSON_BLOB, TREE_BLOB, MANIFEST, POINTER)


def kind_of(path: str) -> Kind:
    for kind in LAYOUT:
        if path.startswith(f"{kind.directory}/") and path.endswith(kind.suffix):
            return kind
    raise CursusError(f"{path} is not part of the published layout")


class Destination(Protocol):
    """Somewhere to publish to. Paths are relative to the base URL.

    Files are written from several threads at once if `publish` is given several workers. A
    destination that serves files over HTTP must give each the headers of its `Kind`.
    """

    def sha256(self, path: str) -> str | None:
        """Hash of what is at a path, or None if there is nothing or it is not known."""
        ...

    def write(self, path: str, content: bytes) -> None:
        """Write a whole file at once, so that a reader never sees part of it."""
        ...


class Directory:
    """A local directory as a destination."""

    def __init__(self, root: Path) -> None:
        self.root = root

    def __str__(self) -> str:
        return str(self.root)

    def sha256(self, path: str) -> str | None:
        try:
            return hash_file(self.root / path)
        except FileNotFoundError:
            return None

    def write(self, path: str, content: bytes) -> None:
        target = self.root / path
        target.parent.mkdir(parents=True, exist_ok=True)
        with tempfile.NamedTemporaryFile(
            dir=target.parent, prefix=".tmp-", delete_on_close=False
        ) as temporary:
            temporary.write(content)
            temporary.close()
            written = Path(temporary.name)
            written.chmod(0o644)
            # Leaves nothing for the context manager to delete, which it allows.
            written.replace(target)


class NameCollisionError(CursusError):
    """Two different files of a release would have the same name."""


@dataclass(frozen=True)
class Blob:
    """A baked file to publish: its full hash, and a store key that has that content."""

    digest: str
    key: str


@dataclass(frozen=True)
class Release:
    """Every file of a published build: its blobs, its manifest and the pointer to that.

    However many layers a world has, they are all in one release, so they change together.
    """

    # By path. The same content in two layers is two blobs, as they have different suffixes.
    blobs: Mapping[str, Blob]
    manifest_path: str
    manifest: bytes
    pointer_path: str
    pointer: bytes


@dataclass
class Published:
    manifest: str
    pointer: str
    # Baked files, some of which may have the same content.
    tiles: int
    blobs: int = 0
    written: int = 0
    # Size of the files written.
    bytes: int = 0

    @property
    def kept(self) -> int:
        """Files that were already there."""
        return self.blobs + 2 - self.written


def blob_path(digest: str, kind: Kind = BLOB) -> str:
    """Where a blob goes, given its full hash."""
    name = heights.published_name(digest)
    return f"{kind.directory}/{name[:2]}/{name}{kind.suffix}"


def plan_release(
    build: Build, tiles: Mapping[TileId, str], land: Mapping[str, str] | None = None
) -> Release:
    """Lay out a version 0 world, which has only heights, given the hash of each of its tiles, and
    those of the files of its backdrop, by store key, if it has one."""
    manifest = heights.manifest(
        game=build.game,
        style=build.style,
        reconstruction=build.reconstruction.name,
        tiles=tiles,
    )
    files = {build.key(tile): each for tile, each in tiles.items()}
    if land:
        manifest["backdrop"] = backdrop.describe(build, land)
        files |= land
    return lay_out(build, manifest, {BLOB: files})


def lay_out(
    build: Build, manifest: Mapping[str, object], files: Mapping[Kind, Mapping[str, str]]
) -> Release:
    """Lay out a release, given its manifest and the hash of every baked file, by its store key."""
    _check_names(files)
    path = f"{build.game}/{build.style}/{build.reconstruction.name}"
    content = heights.canonical_json(manifest)
    name = heights.published_name(hashlib.sha256(content).hexdigest())
    manifest_path = f"{MANIFEST.directory}/{path}/{name}{MANIFEST.suffix}"
    return Release(
        blobs={
            blob_path(digest, kind): Blob(digest, key)
            for kind, baked in files.items()
            for key, digest in baked.items()
        },
        manifest_path=manifest_path,
        manifest=content,
        pointer_path=f"{POINTER.directory}/{path}{POINTER.suffix}",
        pointer=heights.canonical_json({"manifest": manifest_path}),
    )


def _check_names(files: Mapping[Kind, Mapping[str, str]]) -> None:
    """Refuse a release in which two different files have the same shortened hash."""
    named: dict[str, tuple[str, str]] = {}
    for baked in files.values():
        for key, digest in baked.items():
            name = heights.published_name(digest)
            other, other_key = named.setdefault(name, (digest, key))
            if other != digest:
                raise NameCollisionError(
                    f"{other_key} and {key} differ, but the first {heights.NAME_LENGTH} "
                    f"characters of their hashes are both {name}. Nothing was published. Names "
                    "must be longer: raise `NAME_LENGTH` in heights.py, once clients accept it"
                )


def publish(
    build: Build,
    tiles: Mapping[TileId, str],
    store: LayeredStore,
    destination: Destination,
    *,
    land: Mapping[str, str] | None = None,
    workers: int = 1,
) -> Published:
    """Publish a version 0 world, given what `plan_release` needs."""
    release = plan_release(build, tiles, land)
    return publish_release(
        release, len(tiles) + len(land or ()), store, destination, workers=workers
    )


def publish_release(
    release: Release, files: int, store: LayeredStore, destination: Destination, *, workers: int = 1
) -> Published:
    """Publish a release that is laid out, which was made of so many baked files.

    Everything is written before whatever refers to it, so an interrupted run leaves the previous
    release in place. Running again writes only what is still missing.
    """
    result = Published(release.manifest_path, release.pointer_path, files, blobs=len(release.blobs))

    def put(path: str, digest: str, read: Callable[[], bytes]) -> int | None:
        """Write a file unless it is there. Returns the size of what was written."""
        if destination.sha256(path) == digest:
            return None
        content = read()
        destination.write(path, content)
        return len(content)

    def put_blob(path: str) -> int | None:
        blob = release.blobs[path]
        return put(path, blob.digest, lambda: _read_blob(store, blob))

    def put_content(path: str, content: bytes) -> int | None:
        return put(path, hashlib.sha256(content).hexdigest(), lambda: content)

    def count(sizes: Iterable[int | None]) -> None:
        for size in sizes:
            if size is not None:
                result.written += 1
                result.bytes += size

    count(_all_or_error(put_blob, sorted(release.blobs), workers))
    count([put_content(release.manifest_path, release.manifest)])
    count([put_content(release.pointer_path, release.pointer)])
    return result


def _read_blob(store: LayeredStore, blob: Blob) -> bytes:
    with store.open(blob.key) as stream:
        content = stream.read()
    if hashlib.sha256(content).hexdigest() != blob.digest:
        raise DamagedObjectError(f"{blob.key} changed while it was being published")
    return content


def _all_or_error(
    put: Callable[[str], int | None], paths: list[str], workers: int
) -> list[int | None]:
    """Put every blob. A failure cancels those not yet started, and waits for the rest."""
    with ThreadPoolExecutor(workers) as pool:
        futures = [pool.submit(put, path) for path in paths]
        try:
            wait(futures, return_when=FIRST_EXCEPTION)
        finally:
            pool.shutdown(cancel_futures=True)
    finished = [future for future in futures if not future.cancelled()]
    errors = [error for future in finished if (error := future.exception())]
    if not errors:
        return [future.result() for future in futures]
    # Anything but an expected error is a fault in the code, and is better with its traceback.
    for error in errors:
        if not isinstance(error, CursusError):
            raise error
    others = f" (and {len(errors) - 1} more failed)" if len(errors) > 1 else ""
    raise type(errors[0])(
        f"{errors[0]}{others}\n"
        f"  {len(finished) - len(errors)} of {len(paths)} blobs are known to be in place. The "
        "manifest and pointer were not written; publish again to carry on from here."
    ) from errors[0]
