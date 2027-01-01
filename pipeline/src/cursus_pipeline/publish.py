"""Publish baked tiles in the layout that clients read: blobs, a manifest, and a pointer to it.

This is not a task, because what it writes is outside the store. It needs no record either: blobs
and manifests are named by their content, so whatever is already at the destination is left alone.
"""

import hashlib
import tempfile
from collections.abc import Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Protocol

from cursus_pipeline import heights
from cursus_pipeline.errors import DamagedObjectError
from cursus_pipeline.heights import TileId
from cursus_pipeline.store import LayeredStore, hash_file
from cursus_pipeline.terrain import Build


class Destination(Protocol):
    """Somewhere to publish to. Paths are relative to the base URL.

    One that serves files over HTTP must give those ending in `.br` a `Content-Encoding` of `br`,
    let blobs and manifests be cached forever, and have the pointer revalidated.
    """

    def sha256(self, path: str) -> str | None:
        """Hash of what is at a path, or None if there is nothing."""
        ...

    def write(self, path: str, content: bytes) -> None:
        """Write a whole file at once, so that a reader never sees part of it."""
        ...


class Directory:
    """A local directory as a destination."""

    def __init__(self, root: Path) -> None:
        self.root = root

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


@dataclass
class Published:
    manifest: str
    pointer: str
    tiles: int
    blobs: int = 0
    written: int = 0


def blob_path(digest: str) -> str:
    return f"blobs/{digest[:2]}/{digest}{heights.SUFFIX}"


def publish(
    build: Build, tiles: Mapping[TileId, str], store: LayeredStore, destination: Destination
) -> Published:
    """Publish a bake, given the hash of each of its tiles.

    Everything is written before whatever refers to it, so an interrupted run leaves the previous
    release in place.
    """
    path = f"{build.game}/{build.style}/{build.reconstruction.name}"
    manifest = heights.canonical_json(
        heights.manifest(
            game=build.game,
            style=build.style,
            reconstruction=build.reconstruction.name,
            tiles=tiles,
        )
    )
    manifest_path = f"manifests/{path}/{hashlib.sha256(manifest).hexdigest()}.json"
    result = Published(manifest_path, f"current/{path}.json", len(tiles))

    def put(path: str, content: bytes) -> None:
        if destination.sha256(path) != hashlib.sha256(content).hexdigest():
            destination.write(path, content)
            result.written += 1

    keys = {digest: build.key(tile) for tile, digest in tiles.items()}
    result.blobs = len(keys)
    for digest, key in sorted(keys.items()):
        if destination.sha256(blob_path(digest)) == digest:
            continue
        with store.open(key) as stream:
            content = stream.read()
        if hashlib.sha256(content).hexdigest() != digest:
            raise DamagedObjectError(f"{key} changed while it was being published")
        destination.write(blob_path(digest), content)
        result.written += 1
    put(manifest_path, manifest)
    put(result.pointer, heights.canonical_json({"manifest": manifest_path}))
    return result
