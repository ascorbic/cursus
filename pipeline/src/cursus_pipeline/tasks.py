"""The task runner: tasks are keyed by a hash of everything they depend on, and run once per key.

There are two kinds. A `Task` derives outputs from inputs. An `Ingest` fetches one source object,
so it has no inputs to hash and is keyed by the identity of the thing fetched.
"""

import hashlib
import json
import math
import platform
import re
import subprocess
import sys
import tempfile
import time
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field
from datetime import UTC, datetime
from functools import cache, partial
from importlib import metadata
from io import BytesIO
from pathlib import Path
from types import ModuleType
from typing import Any, Literal

from cursus_pipeline.config import PIPELINE_ROOT
from cursus_pipeline.errors import ObjectError, TaskError
from cursus_pipeline.store import RECORDS, LayeredStore, check_key, copy_and_hash, hash_file

type Json = str | int | float | bool | Sequence[Json] | Mapping[str, Json] | None
type Record = dict[str, Any]
type Inputs = Mapping[str, str | Path]

SCHEMA = 1

# Dimensions that separate builds which are valid at the same time.
DIMENSIONS = frozenset({"reconstruction", "game", "style", "tile"})

_NAME = re.compile(r"[a-z0-9][a-z0-9_-]*")
_SHA256 = re.compile(r"[0-9a-f]{64}")


def normalise(value: Json) -> Json:
    """Reduce a value to one form per meaning: 1.0 is 1, and a tuple is a list."""
    if value is None or isinstance(value, str | bool | int):
        return value
    if isinstance(value, float):
        if not math.isfinite(value):
            raise TaskError(f"{value} is not allowed as a parameter")
        return int(value) if value.is_integer() else value
    if isinstance(value, Mapping):
        if not all(isinstance(name, str) for name in value):
            raise TaskError("parameter names must be strings")
        return {name: normalise(each) for name, each in value.items()}
    if isinstance(value, list | tuple):
        return [normalise(each) for each in value]
    raise TaskError(f"{type(value).__name__} is not allowed as a parameter")


def _normalise_mapping(values: Mapping[str, Json]) -> dict[str, Json]:
    return {name: normalise(value) for name, value in values.items()}


def _hash_json(value: Json) -> str:
    text = json.dumps(
        value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False
    )
    return hashlib.sha256(text.encode()).hexdigest()


class TaskContext:
    """What a running task may touch: its parameters, its inputs, and where to write its outputs."""

    def __init__(self, task: "Task", workspace: Path) -> None:
        self._task = task
        self.workspace = workspace
        self.params = task.params
        self.scope = task.scope

    def input(self, name: str) -> Path:
        """Path of a named input: a private copy of exactly the bytes that are in the task's key."""
        if name not in self._task.inputs:
            raise TaskError(f"{self._task.name} read {name} without declaring it as an input")
        return self.workspace / "inputs" / name / Path(self._task.inputs[name]).name

    def output(self, key: str) -> Path:
        """Path to write a declared output to. It enters the store when the task finishes."""
        if key not in self._task.outputs:
            raise TaskError(f"{self._task.name} wrote {key} without declaring it as an output")
        path = self.workspace / "outputs" / key
        path.parent.mkdir(parents=True, exist_ok=True)
        return path


@dataclass(frozen=True)
class Task:
    """A derivation.

    `inputs` maps a name to a store key, or to the path of a file in the repository such as an
    override. Names say what an input is for. Their order never matters: if precedence does, make
    it a parameter. A sequence of pairs is accepted too, and a repeated name is an error.

    `scope` gives the build that the outputs belong to, in every dimension that makes a separate
    build: the reconstruction, the game, the style, the tile. Each must be a `dimension=value`
    segment of every output key, so that two valid builds never overwrite each other.

    `params` holds anything else that affects the output.

    The key covers the source of the module that `run` is defined in, and of any others listed in
    `modules`. List those that compute part of the output. Raise `version` when the output changes
    for a reason that the key cannot see, such as code in a module not listed, or a library.
    """

    name: str
    version: str
    outputs: Sequence[str]
    run: Callable[[TaskContext], Mapping[str, Json] | None]
    inputs: Inputs = field(default_factory=dict)
    params: Mapping[str, Json] = field(default_factory=dict)
    scope: Mapping[str, str] = field(default_factory=dict)
    modules: Sequence[ModuleType] = ()

    def __post_init__(self) -> None:
        pairs: Iterable[tuple[str, str | Path]] = (
            self.inputs.items() if isinstance(self.inputs, Mapping) else self.inputs
        )
        inputs: dict[str, str | Path] = {}
        for name, source in pairs:
            if not _NAME.fullmatch(name):
                raise TaskError(f"{self.name}: {name!r} is not a valid input name")
            if name in inputs:
                raise TaskError(f"{self.name}: two inputs are named {name}")
            inputs[name] = source if isinstance(source, Path) else check_key(source)
        object.__setattr__(self, "inputs", inputs)
        object.__setattr__(self, "params", _normalise_mapping(self.params))
        self._check_outputs()

    def _check_outputs(self) -> None:
        layers = {check_key(output).split("/")[0] for output in self.outputs}
        if len(layers) != 1 or "source" in layers:
            raise TaskError(f"{self.name} must write to exactly one of work/ and runtime/")
        if len(set(self.outputs)) != len(self.outputs):
            raise TaskError(f"{self.name} declares an output twice")
        if unscoped := sorted(DIMENSIONS & self.params.keys()):
            raise TaskError(f"{self.name}: {', '.join(unscoped)} belongs in scope, not params")
        for output in self.outputs:
            segments = output.split("/")
            if segments[1] == RECORDS:
                raise TaskError(f"{self.name} may not write records itself")
            for dimension, value in self.scope.items():
                if f"{dimension}={value}" not in segments:
                    raise TaskError(
                        f"{self.name}: {output} must have {dimension}={value} as a path segment"
                    )

    @property
    def layer(self) -> str:
        return self.outputs[0].split("/")[0]


@dataclass(frozen=True)
class Ingest:
    """A download of one source object.

    `destination` is a key with the fields of `identity` as placeholders, so where an object is
    stored always follows from what it is. `fetch` writes the object to the path it is given and
    returns how it was retrieved. `validate` raises if the object is not what was expected, and
    otherwise returns details for the record.
    """

    name: str
    identity: Mapping[str, Json]
    destination: str
    fetch: Callable[[Path], Mapping[str, Json]]
    validate: Callable[[Path], Mapping[str, Json]]

    def __post_init__(self) -> None:
        object.__setattr__(self, "identity", _normalise_mapping(self.identity))

    @property
    def output(self) -> str:
        key = check_key(self.destination.format_map(self.identity))
        if not key.startswith("source/"):
            raise TaskError(f"{self.name} must write to source/")
        return key


@dataclass(frozen=True)
class Result:
    key: str
    status: Literal["ran", "skipped"]
    record: Record


def record_key(layer: str, name: str, key: str) -> str:
    return check_key(f"{layer}/{RECORDS}/{name}/{key}.json")


def _read_record(
    store: LayeredStore, at: str, expected: Mapping[str, Json], outputs: Sequence[str]
) -> Record:
    """Read a record and check that it is the one expected and is complete."""

    def check(condition: bool, problem: str) -> None:
        if not condition:
            raise ObjectError(f"{at} is not a valid record: {problem}")

    with store.open(at) as stream:
        try:
            record: Record = json.load(stream)
        except ValueError as error:
            raise ObjectError(f"{at} is not a valid record: not JSON") from error
    check(isinstance(record, dict), "not an object")
    check(record.get("schema") == SCHEMA, f"schema is {record.get('schema')}, not {SCHEMA}")
    for name, value in expected.items():
        check(record.get(name) == value, f"its {name} is not that of the task")
    entries: Any = record.get("outputs")
    check(isinstance(entries, dict), "it has no outputs")
    check(set(entries) == set(outputs), "its outputs are not those of the task")
    for entry in entries.values():
        check(
            isinstance(entry, dict)
            and isinstance(entry.get("sha256"), str)
            and _SHA256.fullmatch(entry["sha256"]) is not None
            and type(entry.get("size")) is int
            and entry["size"] >= 0,
            "an output has no proper hash and size",
        )
    check(isinstance(record.get("details"), dict), "it has no details")
    return record


def _publish_record(store: LayeredStore, at: str) -> None:
    """Make sure the remote has a record too. Called once it has the outputs."""
    store.ensure(at, store.sha256(at))


def run_task(
    task: Task, store: LayeredStore, *, force: bool = False, verify: bool = False
) -> Result:
    """Run a task unless its outputs are already in the store, in the remote if there is one.

    Outputs count as present only if their content is what the record says. With `verify` the
    remote's bytes are read to check that, and anything written is read back.
    """
    if not force:
        hashes = {name: hash_file(_locate(source, store)) for name, source in task.inputs.items()}
        if done := _completed(task, store, hashes, verify):
            return done

    timer = _Timer()
    with tempfile.TemporaryDirectory(prefix="cursus-") as directory:
        workspace = Path(directory)
        # An input may have changed since it was hashed above. From here on only the copies count.
        copied = {
            name: _snapshot(_locate(source, store), workspace / "inputs" / name)
            for name, source in task.inputs.items()
        }
        if not force and copied != hashes and (done := _completed(task, store, copied, verify)):
            return done
        identity = _identity(task, copied)
        key = _hash_json(identity)

        context = TaskContext(task, workspace)
        details = task.run(context)
        paths = {output: context.output(output) for output in task.outputs}
        if missing := [output for output, path in paths.items() if not path.is_file()]:
            raise TaskError(f"{task.name} did not write {', '.join(missing)}")
        outputs = {
            output: _store_output(store, output, path, replace=verify or force)
            for output, path in paths.items()
        }
    record = {
        "schema": SCHEMA,
        "kind": "task",
        "task": task.name,
        "key": key,
        "identity": identity,
        "input_keys": {name: key for name, key in task.inputs.items() if isinstance(key, str)},
        "outputs": outputs,
        "details": dict(details or {}),
        **timer.finish(),
        "audit": _audit(),
    }
    _write_record(store, record_key(task.layer, task.name, key), record)
    return Result(key, "ran", record)


def completed(task: Task, store: LayeredStore) -> Result | None:
    """The result of an earlier run, if it is still what the task would give now.

    Like the check that `run_task` begins with, but it goes by the hashes that the remote has
    recorded, so it does not pull the inputs. None if the task needs to run, or an input is missing.
    """
    hashes = {}
    for name, source in task.inputs.items():
        if isinstance(source, Path):
            hashes[name] = hash_file(source)
        elif store.exists(source):
            hashes[name] = store.sha256(source)
        else:
            return None
    return _completed(task, store, hashes, verify=False)


def _locate(source: str | Path, store: LayeredStore) -> Path:
    return source if isinstance(source, Path) else store.local_path(source)


def _snapshot(path: Path, directory: Path) -> str:
    """Copy an input and return the hash of what was copied."""
    directory.mkdir(parents=True)
    copy = directory / path.name
    with path.open("rb") as source, copy.open("wb") as target:
        digest = copy_and_hash(source, target)
    copy.chmod(0o444)
    return digest


def _identity(task: Task, hashes: Mapping[str, str]) -> dict[str, Json]:
    return {
        "task": task.name,
        "version": task.version,
        "scope": dict(task.scope),
        "params": dict(task.params),
        "inputs": dict(hashes),
        "outputs": sorted(task.outputs),
        "code": dict(code_digests(task)),
    }


def _completed(
    task: Task, store: LayeredStore, hashes: Mapping[str, str], verify: bool
) -> Result | None:
    identity = _identity(task, hashes)
    key = _hash_json(identity)
    at = record_key(task.layer, task.name, key)
    if not store.exists(at):
        return None
    expected: dict[str, Json] = {
        "kind": "task",
        "task": task.name,
        "key": key,
        "identity": identity,
    }
    try:
        record = _read_record(store, at, expected, task.outputs)
    except ObjectError:
        # Running again writes a good one.
        return None
    if not all(
        store.ensure(output, entry["sha256"], reread=verify)
        for output, entry in record["outputs"].items()
    ):
        return None
    _publish_record(store, at)
    return Result(key, "skipped", record)


def code_digests(task: Task) -> Mapping[str, str]:
    """Hashes of the source of the modules that a task's key covers, by module name."""
    run: Any = task.run
    while isinstance(run, partial):
        run = run.func
    digests = {}
    for module in (sys.modules[run.__module__], *task.modules):
        if module.__file__ is None:
            raise TaskError(f"{task.name}: {module.__name__} has no source file")
        digests[module.__name__] = _source_digest(Path(module.__file__))
    return digests


@cache
def _source_digest(path: Path) -> str:
    """Hash of a source file, read once so that an edit during a run does not change its keys."""
    return hash_file(path)


def run_ingest(task: Ingest, store: LayeredStore, *, verify: bool = False) -> Result:
    """Fetch a source object unless it has been fetched before. There is no way to force a refetch.

    The object is validated before it enters the store, so nothing unusable becomes immutable.
    """
    output = task.output
    identity = dict(task.identity)
    key = _hash_json({"task": task.name, "identity": identity})
    at = record_key("source", task.name, key)
    expected: dict[str, Json] = {
        "kind": "ingest",
        "task": task.name,
        "key": key,
        "identity": identity,
    }
    if store.exists(at):
        record = _read_record(store, at, expected, [output])
        if not store.exists(output):
            raise ObjectError(
                f"{output} was fetched before but is missing from the store: restore it, or "
                f"delete {at} to allow fetching it again"
            )
        if not store.ensure(output, record["outputs"][output]["sha256"], reread=verify):
            raise ObjectError(f"{output} no longer matches the hash in its ingest record")
        _publish_record(store, at)
        return Result(key, "skipped", record)

    timer = _Timer()
    retrieval: Mapping[str, Json] | None
    if store.exists(output):
        # An earlier run stored the object but stopped before writing its record.
        path = store.local_path(output)
        retrieval = None
        details = task.validate(path)
        outputs = {output: _store_output(store, output, path)}
    else:
        with tempfile.TemporaryDirectory(prefix="cursus-") as directory:
            path = Path(directory) / Path(output).name
            retrieval = task.fetch(path)
            details = task.validate(path)
            outputs = {output: _store_output(store, output, path)}
    record = {
        "schema": SCHEMA,
        **expected,
        "outputs": outputs,
        "retrieval": None if retrieval is None else dict(retrieval),
        "details": dict(details),
        **timer.finish(),
        "audit": _audit(),
    }
    _write_record(store, at, record)
    return Result(key, "skipped" if retrieval is None else "ran", record)


def _store_output(
    store: LayeredStore, key: str, path: Path, *, replace: bool = False
) -> dict[str, Json]:
    return {"sha256": store.put(key, path, replace=replace), "size": path.stat().st_size}


def _write_record(store: LayeredStore, key: str, record: Record) -> None:
    text = json.dumps(record, indent=2, ensure_ascii=False, allow_nan=False) + "\n"
    store.put(key, BytesIO(text.encode()))


class _Timer:
    def __init__(self) -> None:
        self._started = datetime.now(UTC)
        self._clock = time.monotonic()

    def finish(self) -> dict[str, Json]:
        return {
            "started": self._started.isoformat(timespec="seconds"),
            "duration_seconds": round(time.monotonic() - self._clock, 3),
        }


@cache
def _audit() -> dict[str, Json]:
    """What produced a record. For people to read later; never part of a key."""
    import rasterio

    lockfile = PIPELINE_ROOT / "uv.lock"
    return {
        "python": platform.python_version(),
        "gdal": rasterio.__gdal_version__,
        "packages": {
            package.name: package.version
            for package in sorted(metadata.distributions(), key=lambda each: each.name.lower())
        },
        "lockfile_sha256": hash_file(lockfile) if lockfile.is_file() else None,
        "git_commit": _git("rev-parse", "HEAD"),
        "git_dirty": bool(_git("status", "--porcelain", "--", str(PIPELINE_ROOT))),
    }


def _git(*arguments: str) -> str | None:
    try:
        result = subprocess.run(
            ["git", "-C", str(PIPELINE_ROOT), *arguments],
            capture_output=True,
            text=True,
            check=True,
        )
    except (OSError, subprocess.CalledProcessError):
        return None
    return result.stdout.strip()
