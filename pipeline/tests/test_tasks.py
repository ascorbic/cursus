import json
import sys
from collections.abc import Callable, Mapping
from dataclasses import replace
from functools import partial
from io import BytesIO
from pathlib import Path
from types import ModuleType
from typing import Any

import pytest
from fakes import FakeS3Client

from cursus_pipeline import heights, mending, publish, rasters, tasks, terrain, tiles
from cursus_pipeline.config import PIPELINE_ROOT
from cursus_pipeline.ea_lidar import PRODUCTS, Survey
from cursus_pipeline.errors import DamagedObjectError, IngestError, ObjectError, TaskError
from cursus_pipeline.store import LayeredStore, LocalStore, S3Store, hash_file
from cursus_pipeline.tasks import Ingest, Json, Task, TaskContext, run_ingest, run_task

OUT = "work/upper/out"


class Upper:
    """A small derivation that counts its runs."""

    def __init__(self) -> None:
        self.runs = 0
        self.before_reading: Callable[[], object] = lambda: None

    def __call__(self, context: TaskContext) -> Mapping[str, Json]:
        self.runs += 1
        self.before_reading()
        text = context.input("text").read_text().upper()
        context.output(OUT).write_text(text)
        return {"length": len(text)}


@pytest.fixture
def upper() -> Upper:
    return Upper()


@pytest.fixture
def task(upper: Upper, local: LocalStore) -> Task:
    local.put("work/in", BytesIO(b"hello"))
    return Task(
        name="upper",
        version="1",
        params={"b": 1, "a": [1, 2]},
        inputs={"text": "work/in"},
        outputs=[OUT],
        run=upper,
    )


@pytest.fixture
def store(local: LocalStore) -> LayeredStore:
    return LayeredStore(local)


def test_second_run_is_skipped(
    task: Task, upper: Upper, local: LocalStore, store: LayeredStore
) -> None:
    first = run_task(task, store)
    second = run_task(task, store)
    assert (first.status, second.status, upper.runs) == ("ran", "skipped", 1)
    assert first.key == second.key
    assert first.record == second.record
    record = first.record
    assert record["outputs"] == {OUT: {"sha256": local.sha256(OUT), "size": 5}}
    assert record["details"] == {"length": 5}
    assert record["input_keys"] == {"text": "work/in"}
    assert local.exists(f"work/_records/upper/{first.key}.json")


def test_force_runs_again(task: Task, upper: Upper, store: LayeredStore) -> None:
    first = run_task(task, store)
    again = run_task(task, store, force=True)
    assert (again.status, again.key, upper.runs) == ("ran", first.key, 2)


# What is and is not part of a key.


def test_key_covers_everything_that_matters(
    task: Task, upper: Upper, local: LocalStore, store: LayeredStore, tmp_path: Path
) -> None:
    overrides = tmp_path / "overrides.json"
    overrides.write_text("{}")
    local.put("work/next", BytesIO(b"next door"))
    with_file = replace(task, inputs={"text": "work/in", "overrides": overrides})
    variants = [
        task,
        replace(task, name="other"),
        replace(task, version="2"),
        replace(task, params={**task.params, "b": 2}),
        replace(task, params={**task.params, "b": True}),
        replace(task, inputs={"text": "work/in", "neighbour": "work/next"}),
        with_file,
    ]
    keys = [run_task(variant, store).key for variant in variants]
    overrides.write_text('{"changed": true}')
    keys.append(run_task(with_file, store).key)
    local.put("work/in", BytesIO(b"changed"))
    keys.append(run_task(task, store).key)
    assert len(set(keys)) == len(keys) == upper.runs


@pytest.fixture
def edit(monkeypatch: pytest.MonkeyPatch, tmp_path: Path) -> Callable[[ModuleType], None]:
    """Makes a module's source appear to have been edited."""

    def apply(module: ModuleType) -> None:
        assert module.__file__
        source = Path(module.__file__)
        edited = tmp_path / source.name
        edited.write_bytes(source.read_bytes() + b"# edited\n")
        monkeypatch.setattr(module, "__file__", str(edited))

    return apply


@pytest.mark.parametrize(
    ("module", "status"),
    [(sys.modules[__name__], "ran"), (heights, "ran"), (tiles, "skipped")],
    ids=["defining", "named", "unnamed"],
)
def test_key_covers_the_modules_a_task_names(
    task: Task,
    store: LayeredStore,
    edit: Callable[[ModuleType], None],
    module: ModuleType,
    status: str,
) -> None:
    task = replace(task, modules=[heights])
    run_task(task, store)
    edit(module)
    assert run_task(task, store).status == status


def test_wrapping_a_function_does_not_hide_its_module(task: Task) -> None:
    assert list(tasks.code_digests(replace(task, run=partial(task.run)))) == [__name__]


def test_key_does_not_cover_the_lockfile(
    task: Task, store: LayeredStore, monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    run_task(task, store)
    lockfile = (PIPELINE_ROOT / "uv.lock").read_text()
    added = '\n[[package]]\nname = "another"\nversion = "1.0"\n'
    (tmp_path / "uv.lock").write_text(lockfile + added)
    monkeypatch.setattr(tasks, "PIPELINE_ROOT", tmp_path)
    assert run_task(task, store).status == "skipped"


def test_modules_in_the_keys_of_terrain_tasks(edit: Callable[[ModuleType], None]) -> None:
    survey = Survey(PRODUCTS["dtm"], 2021, tiles.parse_tile("SU14SW"))
    present = terrain.RECONSTRUCTIONS["present"]
    covered = {survey.tile: [heights.TileId(level, 0, 0) for level in range(heights.LEVELS)]}
    plan = terrain.plan_bake(terrain.Build(present, "viewer", "plain"), covered)
    assert plan.coarse
    expected: list[tuple[Task, set[ModuleType]]] = [
        (terrain.observe_task(survey), {terrain, mending, rasters, tiles}),
        (terrain.reconstruct_task(survey, present), {terrain, heights, rasters, tiles}),
        (next(iter(plan.blocks.values())), {terrain, heights, rasters, tiles}),
        (plan.coarse, {terrain, heights}),
    ]
    before = [tasks.code_digests(each) for each, _ in expected]
    for (_, modules), digests in zip(expected, before, strict=True):
        assert set(digests) == {module.__name__ for module in modules}
    edit(publish)
    assert [tasks.code_digests(each) for each, _ in expected] == before


def test_order_and_number_type_do_not_matter(
    task: Task, local: LocalStore, store: LayeredStore
) -> None:
    local.put("work/other", BytesIO(b"other"))
    task = replace(task, inputs={"text": "work/in", "other": "work/other"})
    key = run_task(task, store).key
    same = [
        replace(task, params={"a": [1, 2], "b": 1}),
        replace(task, params={"b": 1.0, "a": (1.0, 2)}),
        replace(task, inputs={"other": "work/other", "text": "work/in"}),
    ]
    assert [run_task(each, store).status for each in same] == ["skipped"] * 3
    swapped = replace(task, inputs={"text": "work/other", "other": "work/in"})
    assert run_task(swapped, store).key != key


def test_a_task_sees_normalised_parameters(task: Task) -> None:
    value = replace(task, params={"step": 2.0, "half": 0.5}).params
    assert value == {"step": 2, "half": 0.5}
    assert type(value["step"]) is int


@pytest.mark.parametrize("value", [float("nan"), float("inf"), [float("-inf")], {"x": {1, 2}}])
def test_unusable_parameters_are_refused(task: Task, value: Any) -> None:  # noqa: ANN401
    with pytest.raises(TaskError, match="not allowed as a parameter"):
        replace(task, params={"value": value})


def test_repeated_input_names_are_refused(task: Task) -> None:
    pairs: Any = [("text", "work/in"), ("text", "work/other")]
    with pytest.raises(TaskError, match="two inputs are named text"):
        replace(task, inputs=pairs)


# The bytes a task reads are the bytes in its key.


def test_input_changed_while_running_is_not_read(
    task: Task, upper: Upper, local: LocalStore, store: LayeredStore
) -> None:
    upper.before_reading = lambda: local.path("work/in").write_bytes(b"changed in place")
    run_task(task, store)
    assert local.path(OUT).read_text() == "HELLO"


@pytest.mark.parametrize("kind", ["store", "file"])
def test_input_changed_after_hashing_changes_the_key(
    task: Task,
    local: LocalStore,
    store: LayeredStore,
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    kind: str,
) -> None:
    path = local.path("work/in")
    if kind == "file":
        path = tmp_path / "override"
        path.write_bytes(b"hello")
        task = replace(task, inputs={"text": path})
    real = tasks._snapshot

    def change_first(source: Path, directory: Path) -> str:
        path.write_bytes(b"changed")
        return real(source, directory)

    monkeypatch.setattr(tasks, "_snapshot", change_first)
    result = run_task(task, store)
    assert local.path(OUT).read_text() == "CHANGED"
    assert result.record["identity"]["inputs"]["text"] == hash_file(path)
    monkeypatch.undo()
    assert run_task(task, store).status == "skipped"


def test_input_replaced_in_the_remote_is_read_afresh(
    task: Task, layered: LayeredStore, remote: S3Store
) -> None:
    layered.push("work")
    remote.put("work/in", BytesIO(b"rebuilt elsewhere"))
    run_task(task, layered)
    assert layered.local.path(OUT).read_text() == "REBUILT ELSEWHERE"


# When outputs can be trusted.


def test_output_overwritten_or_missing_is_made_again(
    task: Task, local: LocalStore, store: LayeredStore
) -> None:
    run_task(task, store)
    store.put(OUT, BytesIO(b"something else"))
    assert run_task(task, store).status == "ran"
    local.path(OUT).unlink()
    assert run_task(task, store).status == "ran"


def test_a_machine_with_only_the_remote_skips(
    task: Task, upper: Upper, layered: LayeredStore, tmp_path: Path
) -> None:
    layered.push("work")
    first = run_task(task, layered)
    runner = LayeredStore(LocalStore(tmp_path / "runner"), layered.remote)
    second = run_task(task, runner)
    assert (second.status, second.key, upper.runs) == ("skipped", first.key, 1)
    assert not runner.local.exists(OUT)


def test_skipping_completes_the_remote(
    task: Task, upper: Upper, layered: LayeredStore, remote: S3Store
) -> None:
    """Work done before a remote was configured reaches it, record included."""
    result = run_task(task, LayeredStore(layered.local))
    assert run_task(task, layered).status == "skipped"
    assert remote.exists(OUT)
    assert remote.exists(f"work/_records/upper/{result.key}.json")
    remote.put(OUT, BytesIO(b"something else"))
    assert run_task(task, layered).status == "skipped"
    assert remote.sha256(OUT) == result.record["outputs"][OUT]["sha256"]
    assert upper.runs == 1


def test_stale_local_output_is_refreshed(task: Task, layered: LayeredStore) -> None:
    run_task(task, layered)
    layered.local.put(OUT, BytesIO(b"stale"))
    assert run_task(task, layered).status == "skipped"
    assert layered.local.path(OUT).read_text() == "HELLO"


@pytest.mark.parametrize("keep_local", [True, False])
def test_verify_repairs_a_damaged_remote(
    task: Task, layered: LayeredStore, bucket: FakeS3Client, keep_local: bool
) -> None:
    run_task(task, layered)
    bucket.damage(OUT)
    assert run_task(task, layered).status == "skipped", "the recorded hash still looks right"
    if not keep_local:
        layered.local.path(OUT).unlink()
    result = run_task(task, layered, verify=True)
    assert result.status == ("skipped" if keep_local else "ran")
    assert bucket.objects[OUT][0] == b"HELLO"


@pytest.mark.parametrize(
    "change",
    [
        lambda record: record.update(outputs={}),
        lambda record: record["outputs"].update({"work/extra": record["outputs"][OUT]}),
        lambda record: record["outputs"][OUT].update(sha256="abc"),
        lambda record: record["outputs"][OUT].pop("size"),
        lambda record: record.update(schema=0),
        lambda record: record.pop("schema"),
        lambda record: record.update(kind="ingest"),
        lambda record: record.update(task="another"),
        lambda record: record.update(key="0" * 64),
        lambda record: record["identity"].update(version="0"),
        lambda record: record.clear(),
    ],
)
def test_malformed_record_does_not_cause_a_skip(
    task: Task, local: LocalStore, store: LayeredStore, change: Callable[[Any], None]
) -> None:
    path = local.path(f"work/_records/upper/{run_task(task, store).key}.json")
    record = json.loads(path.read_text())
    change(record)
    path.write_text(json.dumps(record))
    assert run_task(task, store).status == "ran"
    assert run_task(task, store).status == "skipped"


def test_record_missing_one_output_does_not_cause_a_skip(
    local: LocalStore, store: LayeredStore
) -> None:
    def run(context: TaskContext) -> None:
        context.output("work/a").write_text("a")
        context.output("work/b").write_text("b")

    task = Task(name="two", version="1", outputs=["work/a", "work/b"], run=run)
    path = local.path(f"work/_records/two/{run_task(task, store).key}.json")
    record = json.loads(path.read_text())
    del record["outputs"]["work/b"]
    path.write_text(json.dumps(record))
    local.path("work/b").unlink()
    assert run_task(task, store).status == "ran"


# Declarations.


def test_undeclared_access_is_refused(task: Task, store: LayeredStore) -> None:
    with pytest.raises(TaskError, match="without declaring it as an input"):
        run_task(replace(task, inputs={}), store)
    with pytest.raises(TaskError, match="without declaring it as an output"):
        run_task(replace(task, outputs=["work/other"]), store)
    with pytest.raises(TaskError, match="did not write work/other"):
        run_task(replace(task, outputs=[OUT, "work/other"]), store)
    assert not store.exists(OUT)


@pytest.mark.parametrize(
    ("outputs", "message"),
    [
        ([], "exactly one of"),
        (["source/out"], "exactly one of"),
        (["work/a", "runtime/a"], "exactly one of"),
        (["work/a", "work/a"], "twice"),
        (["work/_records/a"], "may not write records"),
    ],
)
def test_bad_outputs_are_refused(task: Task, outputs: list[str], message: str) -> None:
    with pytest.raises(TaskError, match=message):
        replace(task, outputs=outputs)


def test_outputs_are_scoped_by_build(task: Task) -> None:
    scope = {"reconstruction": "present", "tile": "SU1040"}
    good = "work/ground/reconstruction=present/tile=SU1040/classes.tif"
    replace(task, scope=scope, outputs=[good])
    for bad in (
        "work/ground/tile=SU1040/classes.tif",
        "work/ground/reconstruction=past/tile=SU1040/classes.tif",
        "work/ground/present/SU1040/classes.tif",
    ):
        with pytest.raises(TaskError, match="reconstruction=present as a path segment"):
            replace(task, scope=scope, outputs=[good, bad])
    with pytest.raises(TaskError, match="belongs in scope"):
        replace(task, params={"reconstruction": "present"})


# Incremental and clean builds.


def toy_build(store: LayeredStore) -> list[str]:
    """Two stages over a row of tiles. The second reads each tile's neighbours too."""

    def double(context: TaskContext) -> None:
        number = int(context.input("raw").read_text())
        context.output(f"work/double/tile={context.scope['tile']}/n").write_text(str(number * 2))

    def blur(context: TaskContext) -> None:
        names = context.params["neighbours"]
        assert isinstance(names, list)
        total = sum(int(context.input(name).read_text()) for name in names)
        context.output(f"work/blur/tile={context.scope['tile']}/n").write_text(str(total))

    statuses = []
    for tile in range(5):
        task = Task(
            name="double",
            version="1",
            scope={"tile": str(tile)},
            inputs={"raw": f"source/raw/{tile}"},
            outputs=[f"work/double/tile={tile}/n"],
            run=double,
        )
        statuses.append(run_task(task, store).status)
    for tile in range(5):
        near = {f"n{x}": f"work/double/tile={x}/n" for x in range(tile - 1, tile + 2) if 0 <= x < 5}
        task = Task(
            name="blur",
            version="1",
            scope={"tile": str(tile)},
            params={"neighbours": sorted(near)},
            inputs=near,
            outputs=[f"work/blur/tile={tile}/n"],
            run=blur,
        )
        statuses.append(run_task(task, store).status)
    return [status for status in statuses if status == "ran"]


def test_incremental_build_equals_clean_rebuild(tmp_path: Path) -> None:
    def new_store(name: str, last: str) -> LayeredStore:
        store = LayeredStore(LocalStore(tmp_path / name))
        for tile in range(5):
            store.put(f"source/raw/{tile}", BytesIO(last.encode() if tile == 4 else b"1"))
        return store

    def contents(store: LayeredStore) -> dict[str, str]:
        return {
            info.key: store.sha256(info.key)
            for layer in ("work/double", "work/blur")
            for info in store.list(layer)
        }

    incremental = new_store("incremental", "1")
    assert len(toy_build(incremental)) == 10
    assert toy_build(incremental) == []
    before = contents(incremental)
    # Sources never change through the store, so this stands in for a corrected input.
    incremental.local.path("source/raw/4").write_bytes(b"7")
    assert len(toy_build(incremental)) == 3, "one tile, then it and its neighbour"

    clean = new_store("clean", "7")
    assert len(toy_build(clean)) == 10
    assert contents(incremental) == contents(clean) != before


# Ingest.


class Download:
    def __init__(self, content: bytes = b"raw") -> None:
        self.content = content
        self.fetches = 0

    def fetch(self, path: Path) -> Mapping[str, Json]:
        self.fetches += 1
        path.write_bytes(self.content)
        return {"url": "https://example.test/raw"}

    def validate(self, path: Path) -> Mapping[str, Json]:
        if path.read_bytes() == b"bad":
            raise IngestError("not what was expected")
        return {"valid": True}

    def task(self, destination: str = "source/x/{tile}") -> Ingest:
        return Ingest("fetch", {"tile": "SU1040"}, destination, self.fetch, self.validate)


RAW = "source/x/SU1040"


def test_ingest_fetches_once(
    local: LocalStore, store: LayeredStore, edit: Callable[[ModuleType], None]
) -> None:
    download = Download()
    first = run_ingest(download.task(), store)
    edit(sys.modules[__name__])
    second = run_ingest(download.task(), store, verify=True)
    assert (first.status, second.status, download.fetches) == ("ran", "skipped", 1)
    assert first.record["retrieval"] == {"url": "https://example.test/raw"}
    assert list(first.record["outputs"]) == [RAW]
    assert local.exists(f"source/_records/fetch/{first.key}.json")


def test_invalid_download_does_not_enter_the_store(store: LayeredStore) -> None:
    with pytest.raises(IngestError):
        run_ingest(Download(b"bad").task(), store)
    assert list(store.list("source")) == []


def test_ingest_adopts_an_object_without_a_record(store: LayeredStore) -> None:
    download = Download()
    store.put(RAW, BytesIO(b"raw"))
    result = run_ingest(download.task(), store)
    assert (result.status, download.fetches) == ("skipped", 0)
    assert result.record["retrieval"] is None
    assert result.record["details"] == {"valid": True}


def test_ingest_reports_a_lost_or_damaged_source(local: LocalStore, store: LayeredStore) -> None:
    download = Download()
    run_ingest(download.task(), store)
    local.path(RAW).write_bytes(b"damaged")
    with pytest.raises(ObjectError, match="no longer matches"):
        run_ingest(download.task(), store)
    local.path(RAW).unlink()
    with pytest.raises(ObjectError, match="missing from the store"):
        run_ingest(download.task(), store)
    assert download.fetches == 1


def test_ingest_never_replaces_a_damaged_remote_source(
    layered: LayeredStore, bucket: FakeS3Client
) -> None:
    download = Download()
    run_ingest(download.task(), layered)
    bucket.damage(RAW)
    with pytest.raises(DamagedObjectError, match="never replaced"):
        run_ingest(download.task(), layered, verify=True)
    assert bucket.objects[RAW][0] == b"damaged"


def test_ingest_record_must_fit_its_destination(store: LayeredStore) -> None:
    download = Download()
    run_ingest(download.task(), store)
    with pytest.raises(ObjectError, match="its outputs are not those of the task"):
        run_ingest(download.task("source/y/{tile}"), store)
    with pytest.raises(TaskError, match="must write to source/"):
        run_ingest(download.task("work/{tile}"), store)
