import argparse

import pytest
from fake_sources import FakeSources

from cursus_pipeline import cli, ea_lidar, historic_england
from cursus_pipeline.ingest_sources import SOURCES
from cursus_pipeline.store import LocalStore

HERITAGE = {f"he/{layer.product}" for layer in historic_england.LAYERS}


def products(local: LocalStore) -> set[str]:
    return {
        "/".join(info.key.split("/")[1:3])
        for info in local.list("source")
        if "/_records/" not in info.key
    }


@pytest.fixture
def lidar(monkeypatch: pytest.MonkeyPatch) -> list[argparse.Namespace]:
    """Calls of the lidar command, which has tests of its own. It fails."""
    calls: list[argparse.Namespace] = []

    def command(options: argparse.Namespace) -> int:
        calls.append(options)
        return 1

    monkeypatch.setattr(cli, "_ingest_ea_lidar", command)
    return calls


def test_all(sources: FakeSources, local: LocalStore, lidar: list[argparse.Namespace]) -> None:
    assert cli.main(["ingest", "all", "--tile", "SU14SW", "--verify"]) == 1, "lidar failed"
    (options,) = lidar
    assert options.product == list(ea_lidar.PRODUCTS)
    assert options.verify and options.year is None
    assert [tile.os_name for tile in options.tile] == ["SU14SW"]
    assert products(local) == {
        "copernicus/sentinel2_quarterly_mosaics",
        "fc/national_forest_inventory_england",
        "fr/tree_species_map_england",
        "fr/trees_outside_woodland",
        *HERITAGE,
        "ne/living_england",
        "ne/priority_habitats_inventory",
        "os/openmap_local",
        "os/terrain50",
        "osm/geofabrik",
        "rpa/crop_map_of_england",
    }


def test_all_except(
    sources: FakeSources, local: LocalStore, lidar: list[argparse.Namespace]
) -> None:
    excluded = [name for name, source in SOURCES.items() if source.bulk and name != "openstreetmap"]
    command = ["ingest", "all", "--tile", "SU14SW", "--except", "ea-lidar", *excluded]
    assert cli.main(command) == 0
    assert lidar == []
    assert products(local) == {"osm/geofabrik"}


def test_one_failure_does_not_stop_the_rest(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    sources.down = {"environment.data.gov.uk"}
    assert cli.main(["ingest", "all", "--tile", "SU14SW", "--except", "ea-lidar"]) == 1
    error = capsys.readouterr().err
    assert "SU14SW Prediction: FAILED: could not fetch Prediction for SU14SW" in error
    assert "cursus: 18 failed" in error
    assert products(local) == {
        "copernicus/sentinel2_quarterly_mosaics",
        "fc/national_forest_inventory_england",
        *HERITAGE,
        "os/openmap_local",
        "os/terrain50",
        "osm/geofabrik",
    }


def test_one_tile_does_not_stop_the_next(
    sources: FakeSources, local: LocalStore, capsys: pytest.CaptureFixture[str]
) -> None:
    """The features of the fixture are not in the first of these tiles."""
    assert cli.main(["ingest", "forest-inventory", "--tile", "SU04SW", "SU14SW"]) == 1
    assert "outside SU04SW" in capsys.readouterr().err
    assert products(local) == {"fc/national_forest_inventory_england"}
