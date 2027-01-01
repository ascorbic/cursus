import hashlib
from io import BytesIO
from os import mkfifo
from pathlib import Path
from typing import Any

import pytest
from fakes import FakeS3Client, client_error

from cursus_pipeline import store as store_module
from cursus_pipeline.errors import DamagedObjectError, ImmutableObjectError, ObjectError, StoreError
from cursus_pipeline.store import LayeredStore, LocalStore, S3Store, Store


def sha(content: bytes) -> str:
    return hashlib.sha256(content).hexdigest()


def read(store: Store | LayeredStore, key: str) -> bytes:
    with store.open(key) as stream:
        return stream.read()


@pytest.fixture(params=["local", "s3", "layered"])
def store(request: pytest.FixtureRequest, tmp_path: Path) -> Store | LayeredStore:
    local = LocalStore(tmp_path / "data")
    s3 = S3Store(FakeS3Client(), "bucket")
    stores: dict[str, Store | LayeredStore] = {
        "local": local,
        "s3": s3,
        "layered": LayeredStore(local, s3),
    }
    return stores[request.param]


def test_round_trip(store: Store, tmp_path: Path) -> None:
    path = tmp_path / "file"
    path.write_bytes(b"from a path")
    assert not store.exists("work/a/one")
    assert store.put("work/a/one", path) == sha(b"from a path")
    assert store.put("work/a/two", BytesIO(b"from a stream")) == sha(b"from a stream")
    assert read(store, "work/a/one") == b"from a path"
    assert store.sha256("work/a/two") == store.sha256("work/a/two", reread=True)
    assert store.sha256("work/a/two") == sha(b"from a stream")
    with pytest.raises(StoreError):
        store.sha256("work/missing")
    with pytest.raises(StoreError):
        store.open("work/missing")


def test_list_matches_whole_segments(store: Store) -> None:
    for key in ("work/a/one", "work/a/b/two", "work/ab/three", "source/a/four"):
        store.put(key, BytesIO(b"x"))
    assert {info.key for info in store.list("work/a")} == {"work/a/b/two", "work/a/one"}
    assert [info.key for info in store.list("work/a/one")] == ["work/a/one"]
    assert len(list(store.list("work"))) == 3
    assert list(store.list("runtime/")) == []


def test_source_is_immutable_and_work_is_not(store: Store) -> None:
    store.put("source/a", BytesIO(b"first"))
    store.put("source/a", BytesIO(b"first"))
    with pytest.raises(ImmutableObjectError):
        store.put("source/a", BytesIO(b"second"))
    assert read(store, "source/a") == b"first"

    store.put("work/a", BytesIO(b"first"))
    store.put("work/a", BytesIO(b"second"))
    assert read(store, "work/a") == b"second"


@pytest.mark.parametrize(
    "key",
    [
        "",
        "source",
        "other/a",
        "/source/a",
        "source//a",
        "source/../work/a",
        "source/.tmp-a",
        "work/a/",
    ],
)
def test_bad_keys(store: Store, key: str) -> None:
    with pytest.raises(StoreError, match="invalid key"):
        store.put(key, BytesIO(b"x"))


def test_failed_write_leaves_nothing(local: LocalStore) -> None:
    class Broken(BytesIO):
        def read(self, size: int | None = -1, /) -> bytes:
            raise OSError("connection lost")

    with pytest.raises(OSError, match="connection lost"):
        local.put("source/a", Broken())
    assert not local.exists("source/a")
    assert list((local.root / "source").iterdir()) == []


def test_s3_hashes_objects_that_have_no_metadata() -> None:
    client = FakeS3Client()
    client.objects["work/a"] = (b"uploaded by hand", {})
    assert S3Store(client, "bucket").sha256("work/a") == sha(b"uploaded by hand")


def test_s3_hash_comes_from_metadata_unless_reread() -> None:
    client = FakeS3Client()
    client.objects["work/a"] = (b"damaged", {"sha256": sha(b"original")})
    store = S3Store(client, "bucket")
    assert store.sha256("work/a") == sha(b"original")
    assert client.downloads == 0
    assert store.sha256("work/a", reread=True) == sha(b"damaged")


def test_s3_refusal_is_not_mistaken_for_absence() -> None:
    class Forbidden(FakeS3Client):
        def head_object(self, **_: str) -> dict[str, Any]:
            raise client_error("403")

    with pytest.raises(StoreError, match="could not look up work/a"):
        S3Store(Forbidden(), "bucket").exists("work/a")


def test_layered_writes_to_both(layered: LayeredStore, remote: S3Store) -> None:
    layered.put("work/a", BytesIO(b"x"))
    assert read(layered.local, "work/a") == read(remote, "work/a") == b"x"


def test_layered_reads_through_and_caches(layered: LayeredStore, remote: S3Store) -> None:
    remote.put("source/a", BytesIO(b"x"))
    assert layered.exists("source/a")
    assert layered.sha256("source/a") == sha(b"x")
    assert not layered.local.exists("source/a"), "hashing must not download"
    assert read(layered, "source/a") == b"x"
    assert layered.local.exists("source/a")
    assert [info.key for info in layered.list("source")] == ["source/a"]


def test_layered_refuses_damaged_download(local: LocalStore) -> None:
    client = FakeS3Client()
    client.objects["source/a"] = (b"damaged", {"sha256": sha(b"original")})
    layered = LayeredStore(local, S3Store(client, "bucket"))
    with pytest.raises(StoreError, match="arrived damaged"):
        layered.open("source/a")
    assert not local.exists("source/a")


@pytest.mark.parametrize("holder", ["local", "remote"])
def test_layered_immutability_covers_both(layered: LayeredStore, holder: str) -> None:
    keeper = layered.local if holder == "local" else layered.remote
    other = layered.remote if holder == "local" else layered.local
    assert keeper is not None and other is not None
    keeper.put("source/a", BytesIO(b"first"))
    with pytest.raises(ImmutableObjectError):
        layered.put("source/a", BytesIO(b"second"))
    assert not other.exists("source/a")


def test_failed_remote_write_leaves_nothing_local(local: LocalStore) -> None:
    class Down(FakeS3Client):
        def put_object(self, **_: object) -> None:
            raise client_error("500")

    with pytest.raises(StoreError):
        LayeredStore(local, S3Store(Down(), "bucket")).put("source/a", BytesIO(b"x"))
    assert not local.exists("source/a")


def test_works_without_a_remote(local: LocalStore) -> None:
    layered = LayeredStore(local)
    layered.put("work/a", BytesIO(b"x"))
    assert read(layered, "work/a") == b"x"
    assert not layered.exists("work/b")
    with pytest.raises(StoreError, match="no remote store"):
        layered.push("work")


def test_push_and_pull_skip_what_matches(local: LocalStore) -> None:
    client = FakeS3Client()
    layered = LayeredStore(local, S3Store(client, "bucket"))
    for name in ("a", "b"):
        local.put(f"work/x/{name}", BytesIO(name.encode()))
    local.put("work/y/c", BytesIO(b"c"))

    report = layered.push("work/x")
    assert (report.copied, report.skipped, report.bytes) == (2, 0, 2)
    assert "work/y/c" not in client.objects
    report = layered.push("work/x")
    assert (report.copied, report.skipped, client.uploads) == (0, 2, 2)

    local.put("work/x/a", BytesIO(b"changed"))
    local.path("work/x/b").unlink()
    report = layered.pull("work/x")
    assert (report.copied, report.skipped) == (2, 0)
    assert read(local, "work/x/a") == b"a"
    report = layered.pull("work/x")
    assert (report.copied, report.skipped, client.downloads) == (0, 2, 2)


def test_push_sends_records_after_outputs(local: LocalStore) -> None:
    client = FakeS3Client()
    local.put("source/_records/t/k.json", BytesIO(b"{}"))
    local.put("source/ea/z", BytesIO(b"z"))
    LayeredStore(local, S3Store(client, "bucket")).push("source")
    assert list(client.objects) == ["source/ea/z", "source/_records/t/k.json"]


def test_push_never_replaces_a_source(layered: LayeredStore, remote: S3Store) -> None:
    layered.local.put("source/a", BytesIO(b"mine"))
    remote.put("source/a", BytesIO(b"theirs"))
    with pytest.raises(ImmutableObjectError):
        layered.push("source")
    with pytest.raises(ImmutableObjectError):
        layered.pull("source")


def test_s3_sends_large_objects_in_parts(
    bucket: FakeS3Client, remote: S3Store, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(store_module, "PART_SIZE", 4)
    sent: list[bytes] = []
    upload_part = bucket.upload_part

    def record(**part: Any) -> dict[str, str]:  # noqa: ANN401
        sent.append(part["Body"])
        return upload_part(**part)

    monkeypatch.setattr(bucket, "upload_part", record)
    remote.put("source/a", BytesIO(b"ten bytes!"))
    assert read(remote, "source/a") == b"ten bytes!"
    assert remote.sha256("source/a") == sha(b"ten bytes!")
    assert sent == [b"ten ", b"byte", b"s!"]
    assert bucket.pending == {}


@pytest.mark.parametrize("part_size", [4, 1000])
def test_s3_interleaved_writers_of_a_source(
    bucket: FakeS3Client, remote: S3Store, monkeypatch: pytest.MonkeyPatch, part_size: int
) -> None:
    """The second writer commits after the first has checked that the key is free."""
    monkeypatch.setattr(store_module, "PART_SIZE", part_size)
    other = S3Store(bucket, "bucket")

    bucket.before_commit = lambda: other.put("source/a", BytesIO(b"from the other"))
    with pytest.raises(ImmutableObjectError):
        remote.put("source/a", BytesIO(b"from this one"))
    assert read(remote, "source/a") == b"from the other"

    bucket.before_commit = lambda: other.put("source/b", BytesIO(b"the same"))
    assert remote.put("source/b", BytesIO(b"the same")) == sha(b"the same")
    assert bucket.pending == {}


def test_s3_replaces_damage_only_when_told(bucket: FakeS3Client, remote: S3Store) -> None:
    remote.put("work/a", BytesIO(b"good"))
    bucket.damage("work/a")
    remote.put("work/a", BytesIO(b"good"))
    assert read(remote, "work/a") == b"damaged"
    remote.put("work/a", BytesIO(b"good"), replace=True)
    assert read(remote, "work/a") == b"good"


def test_ensure_uploads_what_the_remote_lacks(layered: LayeredStore, remote: S3Store) -> None:
    layered.local.put("work/a", BytesIO(b"good"))
    assert layered.ensure("work/a", sha(b"good"))
    assert read(remote, "work/a") == b"good"
    remote.put("work/a", BytesIO(b"something else"))
    assert layered.ensure("work/a", sha(b"good"))
    assert read(remote, "work/a") == b"good"
    assert not layered.ensure("work/a", sha(b"content nobody has"))


def test_ensure_repairs_a_mutable_object_but_not_a_source(
    layered: LayeredStore, bucket: FakeS3Client, remote: S3Store
) -> None:
    for key in ("work/a", "source/a"):
        layered.put(key, BytesIO(b"good"))
        bucket.damage(key)
        assert layered.ensure(key, sha(b"good")), "damage shows only when the bytes are read"
    assert layered.ensure("work/a", sha(b"good"), reread=True)
    assert read(remote, "work/a") == b"good"
    with pytest.raises(DamagedObjectError, match="never replaced"):
        layered.ensure("source/a", sha(b"good"), reread=True)


def test_baked_files_are_local_unless_pushed(layered: LayeredStore, remote: S3Store) -> None:
    layered.put("runtime/a", BytesIO(b"mine"))
    assert not remote.exists("runtime/a")
    remote.put("runtime/a", BytesIO(b"theirs"))
    remote.put("runtime/b", BytesIO(b"theirs"))
    assert read(layered, "runtime/a") == b"mine"
    assert layered.sha256("runtime/a") == sha(b"mine")
    assert layered.ensure("runtime/a", sha(b"mine"))
    assert not layered.exists("runtime/b")
    assert [info.key for info in layered.list("runtime")] == ["runtime/a"]
    assert remote.sha256("runtime/a") == sha(b"theirs")
    assert layered.push("runtime").copied == 1
    assert remote.sha256("runtime/a") == sha(b"mine")
    assert layered.pull("runtime").copied == 1
    assert read(layered, "runtime/b") == b"theirs"


def test_the_remote_is_authoritative_for_reads(layered: LayeredStore, remote: S3Store) -> None:
    layered.put("work/a", BytesIO(b"old"))
    remote.put("work/a", BytesIO(b"new"))
    assert layered.sha256("work/a") == sha(b"new")
    assert read(layered, "work/a") == b"new"
    layered.put("source/a", BytesIO(b"right"))
    layered.local.path("source/a").write_bytes(b"wrong")
    with pytest.raises(DamagedObjectError, match="local copy"):
        layered.open("source/a")


def test_symbolic_links_never_lead_out_of_the_store(
    layered: LayeredStore, bucket: FakeS3Client, tmp_path: Path
) -> None:
    local = layered.local
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "secret").write_bytes(b"private")
    (local.root / "work").mkdir(parents=True)
    (local.root / "work/directory").symlink_to(outside)
    (local.root / "work/file").symlink_to(outside / "secret")
    (local.root / "work/dangling").symlink_to(outside / "new")
    (local.root / "runtime").symlink_to(outside)
    bucket.objects["work/directory/pulled"] = (b"x", {})

    for key in ("work/directory/secret", "work/file", "work/dangling", "runtime/secret"):
        for action in (local.exists, local.open, local.sha256):
            with pytest.raises(ObjectError, match="symbolic link"):
                action(key)
        with pytest.raises(ObjectError, match="symbolic link"):
            local.put(key, BytesIO(b"overwritten"))
    for prefix in ("work", "work/directory", "work/file", "runtime"):
        with pytest.raises(ObjectError, match="symbolic link"):
            layered.push(prefix)
    with pytest.raises(ObjectError, match="symbolic link"):
        layered.pull("work")
    assert [path.name for path in outside.iterdir()] == ["secret"]
    assert (outside / "secret").read_bytes() == b"private"
    assert bucket.uploads == 0


def test_special_files_are_refused(local: LocalStore) -> None:
    (local.root / "work").mkdir(parents=True)
    mkfifo(local.root / "work/pipe")
    with pytest.raises(ObjectError, match="not a regular file"):
        local.open("work/pipe")
    with pytest.raises(ObjectError, match="not a regular file"):
        list(local.list("work"))


def test_the_root_itself_may_be_a_link(tmp_path: Path) -> None:
    (tmp_path / "real").mkdir()
    (tmp_path / "link").symlink_to(tmp_path / "real")
    store = LocalStore(tmp_path / "link")
    store.put("work/a", BytesIO(b"x"))
    assert [info.key for info in store.list("work")] == ["work/a"]
