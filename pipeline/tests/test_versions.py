"""Validity, selection and overrides."""

import json
from dataclasses import replace
from pathlib import Path
from typing import Any

import pytest
import shapely
import synthetic
from shapely.geometry import mapping

from cursus_pipeline.authored import (
    AuthoredError,
    AuthoredVersion,
    DateRule,
    Override,
    holds_on,
    read_versions,
)
from cursus_pipeline.errors import CursusError, TaskError
from cursus_pipeline.identity import Ledger
from cursus_pipeline.tables import Bound, Node, Observation, Version
from cursus_pipeline.versions import (
    Report,
    apply_overrides,
    asserted_version,
    field_digest,
    observed_version,
    select,
    version_table,
)

OPEN = Bound("open")
SQUARE = shapely.box(412_000, 142_000, 412_010, 142_010)


def known(value: str) -> Bound:
    return Bound("known", value)


def observed(number: int = 1, **changes: Any) -> Version:  # noqa: ANN401
    row = Observation(
        obs_id=f"osm:way/{number}",
        role="building",
        source="osm",
        source_version="2026-12-01",
        retrieved="2026-12-01",
        observed_from=None,
        observed_to=None,
        observed_basis="unknown",
        class_="building",
        attrs={"name": "Hovle"},
        tags={"building": "yes"},
        nodes=(),
        geometry=SQUARE,
        owner_tile="SU1040",
    )
    return observed_version(replace(row, **changes), Ledger())


def asserted(start: Bound, end: Bound, version: str = "old", feature: str = "a_hovel") -> Version:
    return asserted_version(
        AuthoredVersion(
            feature=feature,
            version=version,
            kind="building",
            class_="building",
            state="intact",
            attrs={},
            valid_from=start,
            valid_to=end,
            confidence="mapped",
            evidence=(),
            nodes=(),
            geometry=SQUARE,
        )
    )


ABOUT_1800 = Bound("approximate", earliest="1790", latest="1810")


@pytest.mark.parametrize(
    ("start", "end", "date", "possible", "certain"),
    [
        (known("1800"), known("1850"), "1800", True, True),
        # The end is left out, so that the next version can start on it.
        (known("1800"), known("1850"), "1850", False, False),
        (known("1800"), known("1850-06-02"), "1850-06", True, True),
        (OPEN, OPEN, "1000", True, True),
        (ABOUT_1800, OPEN, "1800", True, False),
        (ABOUT_1800, OPEN, "1789-12-31", False, False),
        (OPEN, ABOUT_1800, "1800", True, False),
        (OPEN, ABOUT_1800, "1780", True, True),
        (Bound("unknown"), known("1850"), "1800", True, False),
    ],
)
def test_validity(start: Bound, end: Bound, date: str, possible: bool, certain: bool) -> None:
    rules: dict[DateRule, bool] = {"possible": possible, "certain": certain}
    for rule, expected in rules.items():
        assert holds_on(start, end, date, rule) == expected, rule


def test_dates_are_checked() -> None:
    with pytest.raises(AuthoredError, match="is not a date"):
        holds_on(known("1850-13"), OPEN, "1800", "possible")


@pytest.mark.parametrize(
    ("heights", "fits"),
    [
        ({"height": 5, "min_height": 4}, True),
        ({"height": 5, "min_height": 5}, False),
        ({"height": 5, "min_height": -1}, False),
        ({"min_height": 4}, False),
    ],
)
def test_an_underside_is_below_the_top(
    heights: dict[str, float], fits: bool, tmp_path: Path
) -> None:
    source = synthetic.FIXTURE / "authored" / "features" / "trilithon.geojson"
    body = json.loads(source.read_text())
    body["features"][0]["properties"]["attrs"] = heights
    path = tmp_path / source.name
    path.write_text(json.dumps(body))
    if fits:
        assert next(read_versions(path)).attrs == heights
    else:
        with pytest.raises(AuthoredError, match="min_height must be"):
            list(read_versions(path))


@pytest.mark.parametrize(
    ("attrs", "problem"),
    [
        ({"top_level": 105, "underside_level": 104, "material": "sarsen"}, None),
        ({"top_level": 105, "underside_level": 105}, "levels are for"),
        ({"underside_level": 104}, "levels are for"),
        ({"top_level": 105, "height": 4}, "levels are for"),
        ({"height": 4, "material": "sarson"}, "not a material"),
        ({"height": 4, "taper": 0.3, "lean_east": 0.5, "slope_north": 0.2}, None),
        ({"height": 4, "taper": 1.2}, "taper must be"),
    ],
)
def test_levels_and_materials_are_checked(
    attrs: dict[str, float | str], problem: str | None, tmp_path: Path
) -> None:
    source = synthetic.FIXTURE / "authored" / "features" / "trilithon.geojson"
    body = json.loads(source.read_text())
    body["features"][0]["properties"]["attrs"] = attrs
    path = tmp_path / source.name
    path.write_text(json.dumps(body))
    if problem is None:
        assert next(read_versions(path)).attrs == attrs
    else:
        with pytest.raises(CursusError, match=problem):
            list(read_versions(path))


def test_at_most_one_version_is_selected() -> None:
    now = observed()
    before = asserted(known("1800"), known("1850"), feature=now.feature)
    after = asserted(known("1850"), known("1900"), "new", feature=now.feature)
    table = version_table([now, before, after, observed(2)])

    def chosen(date: str) -> dict[str, str]:
        return {each.feature: each.version for each in select(table, date, "possible")}

    other = {observed(2).feature: "observed"}
    assert chosen("2027") == {now.feature: "observed", **other}
    # Asserted beats observed, and versions that follow each other do not overlap.
    assert chosen("1849-12-31") == {now.feature: "old", **other}
    assert chosen("1850") == {now.feature: "new", **other}


def test_two_asserted_versions_at_once_are_an_error() -> None:
    table = version_table(
        [asserted(known("1800"), known("1860")), asserted(known("1850"), OPEN, "new")]
    )
    assert len(select(table, "1870", "possible")) == 1
    with pytest.raises(TaskError, match="a_hovel has two versions on 1855: old and new"):
        select(table, "1855", "possible")
    with pytest.raises(TaskError, match="two versions called old"):
        version_table([asserted(OPEN, OPEN), asserted(OPEN, OPEN)])


def patch(version: Version, change: dict[str, Any] | None, **rest: Any) -> Override:  # noqa: ANN401
    digest = version.revision if change is None else field_digest(version, change.keys())
    values = {"digest": digest, "revision": None, **rest}
    return Override("o.json#0", version.feature, version.version, change, **values)


def apply(version: Version, override: Override) -> tuple[list[Version], Report]:
    report = Report()
    return list(apply_overrides(version_table([version]), [override], report).values()), report


def test_override_conflicts_only_if_its_own_fields_changed() -> None:
    written = observed()
    override = patch(written, {"attrs.name": "Hovel"}, revision=written.revision)
    ((fixed,), report) = apply(written, override)
    assert (fixed.attrs["name"], fixed.patched_by) == ("Hovel", ("o.json#0",))
    assert fixed.revision != written.revision
    assert not report.conflicts and not report.carried

    # Something else changed upstream: it still applies, and that is reported.
    moved = observed(geometry=shapely.box(412_000, 142_000, 412_020, 142_010))
    ((fixed,), report) = apply(moved, override)
    assert fixed.attrs["name"] == "Hovel" and fixed.geometry == moved.geometry
    assert not report.conflicts and len(report.carried) == 1

    # The name itself changed: it does not apply, and the rest of the run goes on.
    renamed = observed(attrs={"name": "House"})
    ((kept,), report) = apply(renamed, override)
    assert kept == renamed
    (conflict,) = report.conflicts
    assert conflict["digest"] == field_digest(renamed, ["attrs.name"])


def test_removal_is_written_against_the_whole_version() -> None:
    written = observed()
    override = patch(written, None)
    assert apply(written, override) == ([], Report())
    (_, report) = apply(observed(attrs={}), override)
    assert report.conflicts


def test_override_of_nothing_is_a_conflict() -> None:
    (_, report) = apply(observed(), patch(observed(2), {"state": "ruin"}))
    assert report.conflicts[0]["reason"] == "there is no such version"


def test_moving_a_feature_changes_its_owner_and_keeps_nodes_it_still_has() -> None:
    nodes = (Node("osm:node/1", 412_000, 142_000), Node("osm:node/2", 412_050, 142_000))
    line = shapely.LineString([(each.easting, each.northing) for each in nodes])
    way = observed(role="way", class_="way.track", geometry=line, nodes=nodes)
    longer = shapely.LineString([(412_000, 142_000), (416_000, 142_000), (419_000, 142_000)])
    ((moved,), _) = apply(way, patch(way, {"geometry": mapping(longer)}))
    assert (way.owner_tile, moved.owner_tile) == ("SU1040", "SU1540")
    assert [node.id for node in moved.nodes] == [
        "osm:node/1",
        f"{way.feature}/1",
        f"{way.feature}/2",
    ]


def test_only_a_stone_has_a_shape(tmp_path: Path) -> None:
    source = synthetic.FIXTURE / "authored" / "features" / "trilithon.geojson"
    body = json.loads(source.read_text())
    body["features"][0]["properties"] |= {"class": "site.monument", "attrs": {"lean_east": 1}}
    path = tmp_path / source.name
    path.write_text(json.dumps(body))
    with pytest.raises(AuthoredError, match="only a stone"):
        list(read_versions(path))
