"""Bake the synthetic world into the client's test fixtures. Run it after changing either.

It also writes the tiles of `height_cases.py`. `test_world.py` and `test_heights.py` check that
what is committed is still what the pipeline makes. `old-form-world` beside them is not baked: it
is a release as the pipeline made it before the format changed, and has to stay as it is.
"""

import shutil
import tempfile
from pathlib import Path

import brotli
import height_cases
import synthetic

from cursus_pipeline import heights
from cursus_pipeline.cli import main
from cursus_pipeline.store import LocalStore

FIXTURES = Path(__file__).parents[2] / "packages" / "cursus" / "test" / "fixtures"
CLIENT_FIXTURE = FIXTURES / "synthetic-world"
HEIGHT_TILES = FIXTURES / "height-tiles"


def height_tiles() -> dict[str, bytes]:
    """Each case as the pipeline writes it, and as plain samples to compare that with."""
    found = {}
    for name, samples in height_cases.cases().items():
        found[f"{name}.u16.br"] = heights.pack(samples)
        plain = samples.astype("<u2").tobytes()
        found[f"{name}.plain.br"] = brotli.compress(plain, **heights.BROTLI)
    return found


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
    HEIGHT_TILES.mkdir(exist_ok=True)
    for name, content in height_tiles().items():
        (HEIGHT_TILES / name).write_bytes(content)
