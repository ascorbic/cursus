"""Bake the synthetic world into the client's test fixtures. Run it after changing either.

`test_world.py` checks that what is committed is still what the pipeline makes.
"""

import shutil
import tempfile
from pathlib import Path

import synthetic

from cursus_pipeline.cli import main
from cursus_pipeline.store import LocalStore

CLIENT_FIXTURE = (
    Path(__file__).parents[2] / "packages" / "cursus" / "test" / "fixtures" / "synthetic-world"
)


def bake(data: Path, target: Path) -> None:
    files = ["--authored-dir", str(synthetic.FIXTURE / "authored")]
    synthetic.mirror(LocalStore(data))
    for arguments in (
        ["identity", "append"],
        ["world", "--to", str(target)],
        ["world", "--to", str(target), "--reconstruction", "past"],
    ):
        if status := main(["--data-dir", str(data), *arguments, *files]):
            raise SystemExit(status)


if __name__ == "__main__":
    with tempfile.TemporaryDirectory() as directory:
        if CLIENT_FIXTURE.exists():
            shutil.rmtree(CLIENT_FIXTURE)
        bake(Path(directory), CLIENT_FIXTURE)
