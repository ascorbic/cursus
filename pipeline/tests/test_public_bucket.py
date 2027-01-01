"""Publishing to a bucket, and checking what is there, on invented tiles."""

import hashlib
import json
import threading
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path

import pytest
from fakes import FakeS3Client, client_error

from cursus_pipeline import config
from cursus_pipeline import publish as publishing
from cursus_pipeline.cli import main
from cursus_pipeline.errors import CursusError, ImmutableObjectError, StoreError
from cursus_pipeline.heights import TileId
from cursus_pipeline.public_bucket import Findings, PublicBucket, check
from cursus_pipeline.publish import (
    BLOB,
    CLASS_BLOB,
    NameCollisionError,
    blob_path,
    lay_out,
    plan_release,
    publish,
)
from cursus_pipeline.store import LayeredStore, LocalStore, S3Store
from cursus_pipeline.terrain import RECONSTRUCTIONS, Build, Stages

BUILD = Build(RECONSTRUCTIONS["present"], "viewer", "plain")
POINTER = "public/current/viewer/plain/present.json"
FOREVER = "public, max-age=31536000, immutable"
COUNT = 20


@pytest.fixture
def store(local: LocalStore) -> LayeredStore:
    return LayeredStore(local)


@pytest.fixture
def tiles(local: LocalStore) -> dict[TileId, str]:
    return {TileId(0, x, 0): bake(local, TileId(0, x, 0), f"tile {x}") for x in range(COUNT)}


@pytest.fixture
def public(remote: S3Store) -> PublicBucket:
    return PublicBucket(remote)


def bake(local: LocalStore, tile: TileId, content: str) -> str:
    path = local.path(BUILD.key(tile))
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_bytes(content.encode())
    return hashlib.sha256(content.encode()).hexdigest()


def key(digest: str) -> str:
    return f"public/{blob_path(digest)}"


def started(bucket: FakeS3Client) -> list[str]:
    return [key for event, key in bucket.events if event == "start"]


def refuse(*keys: str) -> Callable[[str], None]:
    def on_upload(key: str) -> None:
        if key in keys:
            raise client_error("InternalError", "PutObject")

    return on_upload


def test_layout_and_headers(
    bucket: FakeS3Client, store: LayeredStore, tiles: dict[TileId, str], public: PublicBucket
) -> None:
    published = publish(BUILD, tiles, store, public)
    assert published.pointer == "current/viewer/plain/present.json"
    manifest = f"public/{published.manifest}"
    blobs = {key(digest) for digest in tiles.values()}
    assert bucket.objects.keys() == {*blobs, manifest, POINTER}
    for blob in blobs:
        assert bucket.headers[blob] == {
            "ContentType": "application/octet-stream",
            "ContentEncoding": "br",
            "CacheControl": FOREVER,
        }
    assert bucket.headers[manifest] == {
        "ContentType": "application/json",
        "CacheControl": FOREVER,
    }
    assert bucket.headers[POINTER] == {
        "ContentType": "application/json",
        "CacheControl": "no-cache",
    }
    for content, metadata in bucket.objects.values():
        assert metadata == {"sha256": hashlib.sha256(content).hexdigest()}
    assert json.loads(bucket.objects[POINTER][0]) == {"manifest": published.manifest}
    sizes = sum(len(content) for content, _ in bucket.objects.values())
    assert (published.written, published.kept, published.bytes) == (COUNT + 2, 0, sizes)


def test_parallel_uploads_are_bounded_and_ordered(
    bucket: FakeS3Client, store: LayeredStore, tiles: dict[TileId, str], public: PublicBucket
) -> None:
    # Each group of four waits for the others, so this only passes if four run at once.
    together = threading.Barrier(4, timeout=10)

    def on_upload(key: str) -> None:
        if "/blobs/" in key:
            together.wait()

    bucket.on_upload = on_upload
    published = publish(BUILD, tiles, store, public, workers=4)
    running = most = 0
    for event, _ in bucket.events:
        running += 1 if event == "start" else -1
        most = max(most, running)
    assert most == 4
    # Every blob is finished before the manifest starts, and that before the pointer does.
    assert bucket.events[-4:] == [
        ("start", f"public/{published.manifest}"),
        ("end", f"public/{published.manifest}"),
        ("start", POINTER),
        ("end", POINTER),
    ]


@pytest.mark.parametrize("workers", [1, 4])
def test_retry_uploads_only_what_is_missing(
    bucket: FakeS3Client,
    store: LayeredStore,
    tiles: dict[TileId, str],
    public: PublicBucket,
    monkeypatch: pytest.MonkeyPatch,
    workers: int,
) -> None:
    failing = key(sorted(tiles.values())[COUNT // 2])
    cancelled = threading.Event()

    class Pool(ThreadPoolExecutor):
        """Says when it has cancelled what had not started."""

        def shutdown(self, wait: bool = True, *, cancel_futures: bool = False) -> None:
            super().shutdown(wait=False, cancel_futures=cancel_futures)
            cancelled.set()
            super().shutdown(wait=wait)

    monkeypatch.setattr(publishing, "ThreadPoolExecutor", Pool)

    def on_upload(key: str) -> None:
        refuse(failing)(key)
        # A worker may take one more upload before the failure is noticed. None gets past here
        # until then, so that how fast the threads run does not matter.
        if ("start", failing) in bucket.events:
            assert cancelled.wait(timeout=10)

    bucket.on_upload = on_upload
    with pytest.raises(StoreError, match=r"could not upload public/blobs/.*InternalError") as error:
        publish(BUILD, tiles, store, public, workers=workers)
    there = set(bucket.objects)
    assert f"{len(there)} of {COUNT} blobs are known to be in place" in str(error.value)
    assert failing not in there
    assert all(each.startswith("public/blobs/") for each in there)
    # It stopped early.
    assert len(started(bucket)) < COUNT

    bucket.on_upload = None
    bucket.events.clear()
    published = publish(BUILD, tiles, store, public, workers=workers)
    assert sorted(started(bucket)) == sorted(set(bucket.objects) - there)
    assert (published.written, published.kept) == (COUNT + 2 - len(there), len(there))
    assert POINTER in bucket.objects


def test_no_pointer_without_the_manifest(
    bucket: FakeS3Client, store: LayeredStore, tiles: dict[TileId, str], public: PublicBucket
) -> None:
    manifest = f"public/{plan_release(BUILD, tiles).manifest_path}"
    bucket.on_upload = refuse(manifest)
    with pytest.raises(StoreError, match="could not upload public/manifests/"):
        publish(BUILD, tiles, store, public)
    assert manifest not in bucket.objects
    assert POINTER not in bucket.objects


def test_publishing_again_uploads_nothing(
    bucket: FakeS3Client, store: LayeredStore, tiles: dict[TileId, str], public: PublicBucket
) -> None:
    publish(BUILD, tiles, store, public)
    bucket.events.clear()
    again = publish(BUILD, tiles, store, public, workers=4)
    assert (again.written, again.kept, again.bytes) == (0, COUNT + 2, 0)
    assert (bucket.events, bucket.downloads) == ([], 0)


@pytest.mark.parametrize("metadata", [{"sha256": "0" * 64}, {}])
@pytest.mark.parametrize("kind", ["blob", "manifest"])
def test_different_content_is_refused(
    bucket: FakeS3Client,
    store: LayeredStore,
    tiles: dict[TileId, str],
    public: PublicBucket,
    kind: str,
    metadata: dict[str, str],
) -> None:
    release = plan_release(BUILD, tiles)
    taken = key(tiles[TileId(0, 3, 0)]) if kind == "blob" else f"public/{release.manifest_path}"
    bucket.objects[taken] = (b"other", metadata)
    with pytest.raises(ImmutableObjectError, match="already exists with different content"):
        publish(BUILD, tiles, store, public)
    assert bucket.objects[taken] == (b"other", metadata)
    assert POINTER not in bucket.objects


@pytest.mark.parametrize("same", [True, False])
def test_another_writer_gets_there_first(
    bucket: FakeS3Client, public: PublicBucket, same: bool
) -> None:
    content = b"mine" if same else b"theirs"
    digest = hashlib.sha256(b"mine").hexdigest()

    def other_writer() -> None:
        recorded = {"sha256": hashlib.sha256(content).hexdigest()}
        bucket.objects[key(digest)] = (content, recorded)

    bucket.before_commit = other_writer
    if same:
        public.write(blob_path(digest), b"mine")
    else:
        with pytest.raises(ImmutableObjectError):
            public.write(blob_path(digest), b"mine")
    assert bucket.objects[key(digest)][0] == content


def test_shortened_hashes_that_collide_are_refused(
    bucket: FakeS3Client, store: LayeredStore, tiles: dict[TileId, str], public: PublicBucket
) -> None:
    taken = tiles[TileId(0, 3, 0)]
    # The same content twice is one file, and not a collision.
    tiles[TileId(0, 3, 1)] = taken
    assert len(plan_release(BUILD, tiles).blobs) == COUNT
    # Alike in all that is published, and different after that.
    tiles[TileId(0, 3, 2)] = taken[:16] + "0" * 48
    with pytest.raises(
        NameCollisionError, match=r"heights/0/3/0\S+ and \S+/heights/0/3/2\S+ differ"
    ):
        publish(BUILD, tiles, store, public)
    assert not bucket.events
    # Layers have different suffixes, but names are still not reused between them.
    with pytest.raises(NameCollisionError, match="one and other differ"):
        lay_out(BUILD, {}, {BLOB: {"one": taken}, CLASS_BLOB: {"other": taken[:16] + "0" * 48}})


def test_pointer_follows_the_manifest(
    bucket: FakeS3Client, store: LayeredStore, tiles: dict[TileId, str], public: PublicBucket
) -> None:
    first = publish(BUILD, tiles, store, public)
    tiles[TileId(0, 0, 0)] = bake(store.local, TileId(0, 0, 0), "new")
    second = publish(BUILD, tiles, store, public)
    assert second.manifest != first.manifest
    assert (second.written, second.kept) == (3, COUNT - 1)
    assert json.loads(bucket.objects[POINTER][0]) == {"manifest": second.manifest}
    # A session on the earlier release can carry on.
    assert f"public/{first.manifest}" in bucket.objects


def test_prefix(
    bucket: FakeS3Client, store: LayeredStore, tiles: dict[TileId, str], remote: S3Store
) -> None:
    bucket.objects["source/a"] = (b"a", {})
    bucket.objects["elsewhere-too/a"] = (b"a", {})
    elsewhere = PublicBucket(remote, "elsewhere")
    publish(BUILD, tiles, store, elsewhere)
    assert all(each.startswith("elsewhere/") for each in started(bucket))
    found = check(plan_release(BUILD, tiles), store, elsewhere)
    assert found == Findings(checked=COUNT + 2)


@pytest.mark.parametrize("prefix", ["", "/", "source", "runtime/public/", "a/../source", "/a"])
def test_bad_prefixes_are_refused(remote: S3Store, prefix: str) -> None:
    with pytest.raises(CursusError, match="cannot publish under"):
        PublicBucket(remote, prefix)


def test_only_the_published_layout_can_be_written(
    bucket: FakeS3Client, public: PublicBucket
) -> None:
    with pytest.raises(CursusError, match="not part of the published layout"):
        public.write("blobs/ab/file.txt", b"x")
    assert not bucket.events


def test_check_finds_what_is_missing_wrong_and_extra(
    bucket: FakeS3Client, store: LayeredStore, tiles: dict[TileId, str], public: PublicBucket
) -> None:
    release = plan_release(BUILD, tiles)
    published = publish(BUILD, tiles, store, public)
    assert check(release, store, public, workers=4) == Findings(checked=COUNT + 2)

    missing, rehashed, resized, unencoded = (blob_path(tiles[TileId(0, x, 0)]) for x in range(4))
    del bucket.objects[f"public/{missing}"]
    bucket.objects[f"public/{rehashed}"] = (b"tile X", {"sha256": "0" * 64})
    content, metadata = bucket.objects[f"public/{resized}"]
    bucket.objects[f"public/{resized}"] = (content[:3], metadata)
    del bucket.headers[f"public/{unencoded}"]["ContentEncoding"]
    bucket.headers[f"public/{published.manifest}"]["CacheControl"] = "no-store"
    bucket.objects[POINTER] = (b"{}", {})
    bucket.objects["public/stray"] = (b"", {})
    bucket.objects["source/a"] = (b"", {})
    bucket.events.clear()

    found = check(release, store, public, workers=4)
    assert not found.good
    assert found.missing == [missing]
    assert found.extra == ["stray"]
    assert found.wrong.keys() == {
        rehashed,
        resized,
        unencoded,
        published.manifest,
        published.pointer,
    }
    assert found.wrong[rehashed].startswith("recorded hash is 0000")
    assert found.wrong[resized] == "size is 3, not 6"
    assert found.wrong[unencoded] == "ContentEncoding is None, not br"
    assert found.wrong[published.manifest] == f"CacheControl is no-store, not {FOREVER}"
    assert "recorded hash is missing" in found.wrong[published.pointer]
    assert (bucket.events, bucket.downloads) == ([], 0)


# From the command line.


@pytest.fixture
def cursus(
    local: LocalStore,
    tiles: dict[TileId, str],
    remote: S3Store,
    monkeypatch: pytest.MonkeyPatch,
) -> Callable[..., int]:
    """The command, with a remote store and a bake that is always up to date."""
    monkeypatch.setattr(config, "remote_store", lambda: remote)
    monkeypatch.setattr(Stages, "baked", lambda *_: tiles)
    return lambda *arguments: main(["--data-dir", str(local.root), *arguments])


def test_publish_and_check_commands(
    cursus: Callable[..., int],
    bucket: FakeS3Client,
    tiles: dict[TileId, str],
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert cursus("check", "terrain") == 1
    assert f"missing   {COUNT + 2} files" in capsys.readouterr().out

    assert cursus("publish", "terrain", "--to-bucket", "--local", "--workers", "4") == 0
    size = sum(len(content) for content, _ in bucket.objects.values())
    output = capsys.readouterr().out
    assert f"published {COUNT} tiles as {COUNT} blobs to bucket/public/" in output
    assert f"uploaded  {COUNT + 2} files, {size:,} bytes" in output
    assert "kept      0 files" in output
    assert all(each.startswith("public/") for each in bucket.objects)

    assert cursus("publish", "terrain", "--to-bucket", "--local") == 0
    output = capsys.readouterr().out
    assert "uploaded  0 files, 0 bytes" in output
    assert f"kept      {COUNT + 2} files" in output

    bucket.objects["public/stray"] = (b"", {})
    assert cursus("check", "terrain") == 0
    assert "extra     1 files" in capsys.readouterr().out
    del bucket.objects[key(tiles[TileId(0, 0, 0)])]
    assert cursus("check", "terrain") == 1
    assert f"    {blob_path(tiles[TileId(0, 0, 0)])}" in capsys.readouterr().out


def test_failed_upload_fails_the_command(
    cursus: Callable[..., int],
    bucket: FakeS3Client,
    tiles: dict[TileId, str],
    capsys: pytest.CaptureFixture[str],
) -> None:
    bucket.on_upload = refuse(key(tiles[TileId(0, 0, 0)]))
    assert cursus("publish", "terrain", "--to-bucket", "--local") == 1
    captured = capsys.readouterr()
    assert "published" not in captured.out
    assert "publish again to carry on" in captured.err
    assert POINTER not in bucket.objects


def test_directory_is_still_the_default(
    cursus: Callable[..., int], local: LocalStore, bucket: FakeS3Client, tmp_path: Path
) -> None:
    assert cursus("publish", "terrain", "--local") == 0
    assert (local.root / "public/current/viewer/plain/present.json").is_file()
    assert cursus("publish", "terrain", "--local", "--to", str(tmp_path / "other")) == 0
    assert (tmp_path / "other/current/viewer/plain/present.json").is_file()
    assert not bucket.events


def test_option_problems(
    cursus: Callable[..., int],
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
) -> None:
    assert cursus("publish", "terrain", "--prefix", "x") == 1
    assert "needs --to-bucket" in capsys.readouterr().err
    assert cursus("publish", "terrain", "--to-bucket", "--prefix", "source") == 1
    assert "cannot publish under" in capsys.readouterr().err
    for arguments in (["--workers", "0"], ["--workers", "65"], ["--to", "x", "--to-bucket"]):
        with pytest.raises(SystemExit):
            cursus("publish", "terrain", *arguments)
    monkeypatch.setattr(config, "remote_store", lambda: None)
    for command in (["publish", "terrain", "--to-bucket"], ["check", "terrain"]):
        assert cursus(*command) == 1
        assert "set CURSUS_R2_BUCKET" in capsys.readouterr().err
