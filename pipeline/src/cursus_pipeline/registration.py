"""Where the lidar has OpenStreetMap's buildings, and proposals for areas to shift them by.

Each footprint is slid over the canopy height model until the two agree best. One building is a
poor guide, but neighbours are out by nearly the same shift, so the buildings of an area are given
one between them. Nothing here changes an authored file: a proposal is for a person to accept.
"""

import json
from collections import defaultdict
from collections.abc import Collection, Iterator, Mapping, Sequence
from dataclasses import dataclass, replace
from functools import cached_property
from pathlib import Path
from typing import Any

import numpy as np
import shapely
from numpy.typing import NDArray
from rasterio.features import rasterize
from rasterio.transform import from_origin
from shapely.affinity import translate

from cursus_pipeline import tables
from cursus_pipeline.authored import (
    FURTHEST,
    Authored,
    AuthoredError,
    ShiftArea,
    check_shift_areas,
    load_json,
    read_shift_areas,
)
from cursus_pipeline.rasters import Box, Mosaic
from cursus_pipeline.tables import Observation, Version
from cursus_pipeline.versions import touching

type Floats = NDArray[np.float64]


@dataclass(frozen=True)
class Options:
    """All provisional. Distances are in metres."""

    # Shifts are tried up to `reach` each way, in steps of 1 / `fine`, which is also how finely
    # footprints are drawn.
    reach: int = 6
    fine: int = 4
    # What is compared: the samples this far around a footprint, with heights cut off at `top`.
    around: int = 3
    top: float = 3.0
    # Neighbouring samples share returns, so this many of them count as one.
    alike: float = 4.0
    # A fit is good if the correlation is at least `correlation`, its standard error is at most
    # `error` each way, and no shift over `apart` away does better than `rival` of it.
    correlation: float = 0.75
    error: float = 0.6
    rival: float = 0.93
    apart: float = 2.0
    # A sample this high is part of something that stands. A building stands in the lidar if its
    # fit, good or not, has this correlation and this share of its footprint on such samples.
    raised: float = 1.5
    standing: tuple[float, float] = (0.5, 0.6)
    # Areas are made of square cells of this size. One with fewer good fits than `few` says nothing.
    # Neighbouring groups of cells are joined, the most alike first, while their shifts are within
    # `join` of each other.
    cell: int = 500
    few: int = 3
    join: float = 0.5
    # An area is refused if it has fewer good fits than `least`, or if their spread either way is
    # over `loosest`.
    least: int = 10
    loosest: float = 0.8
    # Whether the shift grows with height is only looked at with this many good fits, and only
    # said if the slope is this many times its standard error.
    lean_least: int = 30
    lean_sure: float = 4.0


OPTIONS = Options()


@dataclass(frozen=True)
class Fit:
    """How one building fits the lidar."""

    obs_id: str
    geometry: Any
    # The shift that it needs, and the standard error of that, each way.
    shift: tuple[float, float]
    error: float
    correlation: float
    good: bool
    # Whether something that is plainly the building is in the lidar at all.
    standing: bool
    # Height of the middle of it, where it is when shifted. None if it is too narrow to say.
    height: float | None
    # Footprint and surroundings, to try shifts on: positions in it, and which samples are raised.
    points: Floats
    raised: NDArray[np.bool_]
    corner: tuple[float, float]

    @cached_property
    def at(self) -> tuple[float, float]:
        """The point that says which area it is in."""
        return tables.middle(self.geometry)

    def share(self, shift: tuple[float, float]) -> float:
        """The share of the footprint that is on raised samples, once it is shifted."""
        columns, rows = np.floor(self.points + np.subtract(shift, self.corner)).astype(int).T
        height, width = self.raised.shape
        inside = (rows >= 0) & (rows < height) & (columns >= 0) & (columns < width)
        return float(self.raised[rows[inside], columns[inside]].sum() / len(rows))


def fit_buildings(
    buildings: Sequence[Observation],
    near: Sequence[Observation],
    canopy: Mosaic,
    options: Options = OPTIONS,
) -> Iterator[Fit]:
    """Fit each building that has lidar all around it. `near` are those that may be next to them,
    themselves included: they move with it, so that a neighbour is not taken for the building."""
    shapes = np.array([each.geometry for each in near], dtype=object)
    tree = shapely.STRtree(shapes)
    for each in sorted(buildings, key=lambda each: each.obs_id):
        box = Box.around(each.geometry.bounds, options.around)
        margin = options.reach + 1
        wide = Box(
            box.west - margin,
            box.south - margin,
            box.columns + 2 * margin,
            box.rows + 2 * margin,
        )
        samples = canopy.read(wide)
        above = samples[box.within(wide)]
        if not np.isfinite(above).all():
            continue
        (west, *_), (south, *_) = (edge - 0.5 for edge in wide.positions())
        area = shapely.box(west, south, west + wide.columns, south + wide.rows)
        drawn = _draw(list(shapes[np.sort(tree.query(area))]), wide, west, south, options.fine)
        rows, columns = np.nonzero(_draw([each.geometry], wide, west, south, options.fine))
        points = (np.stack([columns, rows], axis=1) + 0.5) / options.fine + (west, south)
        if not len(points):
            continue
        found = _slide(drawn, np.minimum(above, options.top), margin, options)
        if found is None:
            continue
        shift, error, correlation, rival, inside = found
        fit = Fit(
            obs_id=each.obs_id,
            geometry=each.geometry,
            shift=shift,
            error=error,
            correlation=correlation,
            good=inside
            and correlation >= options.correlation
            and error <= options.error
            and rival <= options.rival,
            standing=False,
            height=_height(each.geometry, shift, samples, wide),
            points=points,
            raised=samples > options.raised,
            corner=(west, south),
        )
        least, share = options.standing
        standing = correlation >= least and fit.share(shift) >= share
        yield replace(fit, standing=standing)


def _draw(shapes: list[Any], box: Box, west: float, south: float, fine: int) -> NDArray[np.uint8]:
    """Shapes over a box, `fine` times finer than its samples, from south to north."""
    drawn: NDArray[np.uint8] = rasterize(
        shapes,
        out_shape=(box.rows * fine, box.columns * fine),
        transform=from_origin(west, south + box.rows, 1 / fine, 1 / fine),
        dtype="uint8",
    )
    return drawn[::-1]


def _slide(
    drawn: NDArray[np.uint8], above: NDArray[Any], margin: int, options: Options
) -> tuple[tuple[float, float], float, float, float, bool] | None:
    """Slide footprints over the heights that were measured. Gives the best shift, its standard
    error, its correlation, that of the best rival as a part of it, and whether it is clear of the
    limit on shifts. None if nothing agrees."""
    fine, limit = options.fine, options.reach * options.fine
    # The share of each sample that is covered, for samples that start at any fine position.
    total = np.pad(drawn.cumsum(0, dtype=np.int64).cumsum(1), ((1, 0), (1, 0)))
    inner = total[fine:, fine:] - total[:-fine, fine:] - total[fine:, :-fine]
    cover = (inner + total[:-fine, :-fine]) / fine**2
    level = above - above.mean(dtype=np.float64)
    variation = float((level**2).sum())
    if variation < 1:
        return None
    steps = np.arange(-limit, limit + 1)
    fits = np.zeros((len(steps), len(steps)))
    start, (rows, columns) = margin * fine, above.shape
    for i, north in enumerate(steps):
        for j, east in enumerate(steps):
            part = cover[start - north :: fine, start - east :: fine][:rows, :columns]
            part = part - part.mean()
            spread = float((part**2).sum())
            if spread > 0:
                fits[i, j] = max(float((part * level).sum()) / np.sqrt(spread * variation), 0)
    i, j = divmod(int(fits.argmax()), len(steps))
    best = float(fits[i, j])
    if best <= 0:
        return None
    # How likely each shift is, if what the footprints do not explain is noise.
    misfit = above.size / options.alike * (1 - fits**2) / (1 - min(best, 0.98) ** 2) / 2
    weight = np.exp(misfit.min() - misfit)
    weight /= weight.sum()
    metres = steps / fine
    middle, error = [], 0.0
    for along in (weight.sum(0), weight.sum(1)):
        middle.append(float((along * metres).sum()))
        error = max(error, float(np.sqrt((along * (metres - middle[-1]) ** 2).sum())))
    away = np.hypot(*np.meshgrid(metres - metres[j], metres - metres[i])) > options.apart
    inside = 0 < i < len(steps) - 1 and 0 < j < len(steps) - 1
    return (middle[0], middle[1]), error, best, float(fits[away].max() / best), inside


def _height(geometry: Any, shift: tuple[float, float], samples: Any, box: Box) -> float | None:  # noqa: ANN401
    """The median height within a building, away from its edges."""
    eastings, northings = np.meshgrid(*box.positions())
    found = samples[
        shapely.contains_xy(translate(geometry, *shift).buffer(-1), eastings, northings)
    ]
    return float(np.median(found)) if found.size and np.isfinite(found).all() else None


# Areas.

type Cell = tuple[int, int]


@dataclass(frozen=True)
class Group:
    """Cells next to each other whose buildings need nearly the same shift."""

    cells: frozenset[Cell]
    # The buildings with good fits.
    good: tuple[Fit, ...]

    @cached_property
    def shifts(self) -> Floats:
        return np.array([each.shift for each in self.good])

    @cached_property
    def shift(self) -> tuple[float, float]:
        """The median of each way, to the nearest centimetre."""
        east, north = np.median(self.shifts, axis=0)
        return round(float(east), 2), round(float(north), 2)

    @property
    def spread(self) -> tuple[float, float]:
        """Like a standard deviation, but not upset by a few that are far out."""
        east, north = 1.4826 * np.median(np.abs(self.shifts - np.median(self.shifts, 0)), axis=0)
        return float(east), float(north)

    def beside(self, other: "Group") -> bool:
        return any(
            abs(east - x) + abs(north - y) == 1
            for east, north in self.cells
            for x, y in other.cells
        )


def cell_of(fit: Fit, options: Options) -> Cell:
    return int(fit.at[0] // options.cell), int(fit.at[1] // options.cell)


def group_fits(fits: Sequence[Fit], options: Options = OPTIONS) -> list[Group]:
    """Join cells into groups, from the good fits."""
    cells: dict[Cell, list[Fit]] = defaultdict(list)
    for each in fits:
        if each.good:
            cells[cell_of(each, options)].append(each)
    groups = [
        Group(frozenset([cell]), tuple(found))
        for cell, found in sorted(cells.items())
        if len(found) >= options.few
    ]
    while True:
        pairs = [
            (apart, i, j)
            for j, other in enumerate(groups)
            for i, one in enumerate(groups[:j])
            if (apart := float(np.hypot(*np.subtract(one.shift, other.shift)))) <= options.join
            and one.beside(other)
        ]
        if not pairs:
            return groups
        _, i, j = min(pairs)
        other = groups.pop(j)
        groups[i] = Group(groups[i].cells | other.cells, groups[i].good + other.good)


@dataclass(frozen=True)
class Check:
    """How buildings stand in the lidar as mapped and once shifted, by shifts that were fitted to
    other buildings."""

    # Those that stand in the lidar, and those of them with good fits.
    standing: int
    good: int
    # Median distance from where the good ones fit best.
    off: tuple[float, float]
    # Mean share of a footprint on raised samples, and the part with a share below 0.8.
    share: tuple[float, float]
    below: tuple[float, float]

    @classmethod
    def of(cls, tried: Sequence[tuple[Fit, tuple[float, float]]]) -> "Check | None":
        standing = [(each, shift) for each, shift in tried if each.standing]
        good = [(each, shift) for each, shift in tried if each.good]
        if not standing or not good:
            return None
        shares = np.array([(each.share((0, 0)), each.share(shift)) for each, shift in standing])
        off = [
            (np.hypot(*each.shift), np.hypot(*np.subtract(each.shift, shift)))
            for each, shift in good
        ]

        def both(values: Floats) -> tuple[float, float]:
            return float(values[0]), float(values[1])

        return cls(
            standing=len(standing),
            good=len(good),
            off=both(np.median(off, axis=0)),
            share=both(shares.mean(axis=0)),
            below=both((shares < 0.8).mean(axis=0)),
        )

    def json(self) -> dict[str, Any]:
        return {
            "standing": self.standing,
            "good": self.good,
            "off": [round(each, 2) for each in self.off],
            "share": [round(each, 3) for each in self.share],
            "below": [round(each, 3) for each in self.below],
        }


def check_group(fits: Sequence[Fit]) -> Check | None:
    """Fit the shift of one group on each half of its buildings, and measure it on the other."""
    tried = []
    for side in (0, 1):
        used = tuple(each for each in fits[side::2] if each.good)
        if not used:
            return None
        shift = Group(frozenset(), used).shift
        tried += [(each, shift) for each in fits[1 - side :: 2]]
    return Check.of(tried)


def check_areas(fits: Sequence[Fit], options: Options = OPTIONS) -> Check | None:
    """Do the whole of the grouping on each half of the buildings, and measure it on the other. An
    area then needs half as many."""
    halved = replace(options, least=options.least // 2)
    tried = []
    for side in (0, 1):
        shifts = {
            cell: group.shift
            for group in group_fits(fits[side::2], options)
            if not refusals(group, None, halved)
            for cell in group.cells
        }
        tried += [
            (each, shifts.get(cell_of(each, options), (0.0, 0.0))) for each in fits[1 - side :: 2]
        ]
    return Check.of(tried)


def refusals(group: Group, check: Check | None, options: Options = OPTIONS) -> list[str]:
    """Why a group is not fit to be an area, if it is not."""
    reasons = []
    if len(group.good) < options.least:
        reasons.append(f"only {len(group.good)} buildings fit well, and it takes {options.least}")
    if max(group.spread) > options.loosest:
        east, north = group.spread
        reasons.append(
            f"the shifts that its buildings need are too unlike each other: their spread is "
            f"{east:.2f} m east and {north:.2f} m north, and may be {options.loosest:g} m"
        )
    if (far := float(np.hypot(*group.shift))) > FURTHEST:
        reasons.append(f"its shift is {far:.2f} m, and may be {FURTHEST:g} m")
    if check and check.off[1] >= check.off[0]:
        reasons.append("the shift does not bring buildings that it was not fitted to any closer")
    return reasons


def lean(group: Group, options: Options = OPTIONS) -> tuple[float, float] | None:
    """How much further east and north a building needs to go for each metre of its height, if that
    shows. It does where roofs were traced from photographs taken at an angle."""
    middle, spread = np.median(group.shifts, axis=0), np.array(group.spread)
    near = [
        (each.height, *each.shift)
        for each in group.good
        if each.height is not None
        and (np.abs(np.subtract(each.shift, middle)) <= 3 * spread + 0.01).all()
    ]
    if len(near) < options.lean_least:
        return None
    heights, *ways = np.array(near).T
    heights = heights - heights.mean()
    variation = float((heights**2).sum())
    if not variation:
        return None
    slopes, sure = [], False
    for shifts in ways:
        slope = float((heights * shifts).sum()) / variation
        left = shifts - shifts.mean() - slope * heights
        error = float(np.sqrt((left**2).sum() / (len(left) - 2) / variation))
        slopes.append(slope)
        sure |= abs(slope) > options.lean_sure * error
    return (slopes[0], slopes[1]) if sure else None


# Proposals.


def propose(
    fits: Sequence[Fit],
    buildings: int,
    layer: str,
    snapshot: str,
    survey: int,
    committed: Sequence[ShiftArea] = (),
    options: Options = OPTIONS,
) -> dict[str, Any]:
    """A file of areas in the form of those under `authored/registration/`, with a `review` of the
    whole for a person to judge it by. The same fits always give the same file."""
    fits = sorted(fits, key=lambda each: each.obs_id)
    features, refused, covered = [], [], 0
    for group in group_fits(fits, options):
        members = [each for each in fits if cell_of(each, options) in group.cells]
        check = check_group(members)
        east, north = min(group.cells)
        name = f"e{east * options.cell // 100}-n{north * options.cell // 100}"
        reasons = refusals(group, check, options)
        if check is None:
            reasons.append("there are too few buildings to hold any out of the fit")
        if reasons or check is None:
            shift = list(group.shift)
            refused.append(
                {"name": name, "buildings": len(group.good), "shift": shift, "reasons": reasons}
            )
            continue
        covered += len(members)
        fit: dict[str, Any] = {
            "buildings": len(group.good),
            "spread": [round(each, 2) for each in group.spread],
            "snapshot": snapshot,
            "survey": survey,
            "held_out": check.json(),
        }
        if slopes := lean(group, options):
            fit["lean"] = [round(each, 2) for each in slopes]
        features.append(
            {
                "type": "Feature",
                "properties": {
                    "name": name,
                    "layer": layer,
                    "east": group.shift[0],
                    "north": group.shift[1],
                    "fit": fit,
                },
                "geometry": _outline(group, options),
            }
        )
    whole = check_areas(fits, options)
    return {
        "type": "FeatureCollection",
        "crs": {"type": "name", "properties": {"name": "urn:ogc:def:crs:EPSG::27700"}},
        "review": {
            "buildings": buildings,
            "fitted": sum(each.good for each in fits),
            "in_areas": covered,
            "held_out": whole.json() if whole else None,
            "refused": refused,
            "committed": list(_leftover(fits, committed)),
        },
        "features": sorted(features, key=lambda each: str(each["properties"]["name"])),
    }


def _outline(group: Group, options: Options) -> dict[str, Any]:
    size = options.cell
    squares = [
        shapely.box(east * size, north * size, (east + 1) * size, (north + 1) * size)
        for east, north in sorted(group.cells)
    ]
    # Cells that meet along an edge leave vertices in the middle of straight lines.
    merged = shapely.normalize(shapely.union_all(squares).simplify(0))
    found: dict[str, Any] = json.loads(shapely.to_geojson(merged))
    return found


def _leftover(fits: Sequence[Fit], committed: Sequence[ShiftArea]) -> Iterator[dict[str, Any]]:
    """The shift that the buildings of areas in use still need, which should be next to nothing. It
    is not if the source has since been redrawn there."""
    for area in committed:
        shapely.prepare(area.geometry)
        good = [
            each.shift
            for each in fits
            if each.good and area.geometry.intersects(shapely.Point(each.at))
        ]
        if good:
            east, north = np.median(good, axis=0) - (area.east, area.north)
            # Adding 0 turns a negative zero into a plain one.
            left = [round(float(each), 2) + 0.0 for each in (east, north)]
            yield {"name": area.name, "buildings": len(good), "left": left}


def describe(proposal: Mapping[str, Any]) -> Iterator[str]:
    """A proposal, for a person to read."""
    review = proposal["review"]
    yield (
        f"{review['buildings']} buildings, {review['fitted']} that fit the lidar well, "
        f"{review['in_areas']} in {len(proposal['features'])} areas"
    )
    if review["held_out"]:
        yield f"on buildings held out of the fit: {_describe_check(review['held_out'])}"
    for each in proposal["features"]:
        area = each["properties"]
        fit = area["fit"]
        yield (
            f"{area['name']}: {area['east']:+.2f} east, {area['north']:+.2f} north, from "
            f"{fit['buildings']} buildings with a spread of {fit['spread'][0]:.2f} and "
            f"{fit['spread'][1]:.2f}"
        )
        if "held_out" in fit:
            yield f"  held out: {_describe_check(fit['held_out'])}"
        if "lean" in fit:
            yield (
                f"  the shift grows with height: {fit['lean'][0]:+.2f} east and "
                f"{fit['lean'][1]:+.2f} north for each metre"
            )
    for each in review["refused"]:
        yield f"refused {each['name']}: {'; '.join(each['reasons'])}"
    for each in review["committed"]:
        yield (
            f"in use, {each['name']}: {each['left'][0]:+.2f} east and {each['left'][1]:+.2f} north "
            f"are left over, from {each['buildings']} buildings"
        )


def _describe_check(check: Mapping[str, Any]) -> str:
    off, share, below = check["off"], check["share"], check["below"]
    return (
        f"{off[0]:.2f} m out before and {off[1]:.2f} m after; {share[0]:.1%} then {share[1]:.1%} "
        f"of a footprint on something raised; {below[0]:.1%} then {below[1]:.1%} of buildings "
        "under 80%"
    )


def write(path: Path, collection: Mapping[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    text = json.dumps(collection, indent="\t", ensure_ascii=False) + "\n"
    path.write_text(text, encoding="utf-8")


def accept(proposal: Path, files: Authored, *, overwrite: bool = False) -> tuple[Path, list[str]]:
    """Put a proposal that a person has read among the authored files, without its review. Gives
    where it went, and what changed. Areas that are in use are changed only with `overwrite`."""
    target = files.root / "registration" / proposal.name
    if proposal.suffix != ".geojson":
        raise AuthoredError(f"{proposal.name} must be called after its tile, as in SU14SW.geojson")
    new = {each.name: each for each in read_shift_areas(proposal)}
    old = {each.name: each for each in read_shift_areas(target)} if target.is_file() else {}
    prefix = f"authored/registration/{target.name}#"
    others = [each for each in files.shift_areas() if not each.source.startswith(prefix)]
    check_shift_areas([*others, *read_shift_areas(proposal)])
    changes = [
        *(f"new: {name}" for name in sorted(new.keys() - old.keys())),
        *(f"gone: {name}" for name in sorted(old.keys() - new.keys())),
        *(
            f"changed: {name}, from {old[name].east:+.2f}, {old[name].north:+.2f} to "
            f"{new[name].east:+.2f}, {new[name].north:+.2f}"
            for name in sorted(new.keys() & old.keys())
            if new[name] != old[name]
        ),
    ]
    body = load_json(proposal)
    body.pop("review", None)
    if old and body == load_json(target):
        return target, []
    if old and not changes:
        changes = ["changed: only the evidence"]
    if old and not overwrite:
        listed = "\n".join(f"  {each}" for each in changes)
        raise AuthoredError(f"{target} is in use, and this would change it:\n{listed}")
    write(target, body)
    return target, changes


# Single buildings.


@dataclass(frozen=True)
class Single:
    """When a building is given a shift of its own. Distances are in metres. All provisional."""

    # Shifts are tried up to `reach` each way from where it is, in steps of `step`.
    reach: float = 4.0
    step: float = 0.5
    # What is compared: samples this far around it, with heights cut off at `top`.
    around: float = 3.0
    top: float = 3.0
    # Nothing nearer than this is worth a shift of its own.
    least: float = 1.0
    # The correlation that it has to come to, and by how much that has to be better.
    correlation: float = 0.72
    better: float = 0.08
    # No other place, this far from the best, may do as well as this share of it.
    apart: float = 2.0
    rival: float = 0.93
    # This share of it has to be on something that stands.
    raised: float = 1.5
    standing: float = 0.85
    # It may not come to be over this much more of a road or of another building, in square metres.
    onto: float = 0.5


SINGLE = Single()


def fit_single(
    shape: Any,  # noqa: ANN401
    beside: Any,  # noqa: ANN401
    roads: Any,  # noqa: ANN401
    canopy: Mosaic,
    options: Single = SINGLE,
) -> tuple[float, float, float, float] | None:
    """How far a building, or a row of them, is from where the lidar plainly has it: the shift, and
    the correlation before and after. None if it is where it should be, or that is not plain.

    `beside` is the other buildings around it, which are left out of what is compared, and `roads`
    are the roads, as areas.
    """
    box = Box.around(shape.bounds, options.reach + options.around + 1)
    samples = canopy.read(box)
    if not np.isfinite(samples).all():
        return None
    eastings, northings = (each.ravel() for each in np.meshgrid(*box.positions()))
    heights = samples.ravel().astype(np.float64)
    if beside is not None and not beside.is_empty:
        free = ~shapely.contains_xy(beside.buffer(0.7), eastings, northings)
        eastings, northings, heights = eastings[free], northings[free], heights[free]
    low = np.clip(heights, 0, options.top)
    wide = shape.buffer(options.around)
    shapely.prepare(shape)
    shapely.prepare(wide)
    far = round(options.reach / options.step)
    steps = [k * options.step for k in range(-far, far + 1)]
    found = []
    for east in steps:
        for north in steps:
            x, y = eastings - east, northings - north
            near = shapely.contains_xy(wide, x, y)
            inside = shapely.contains_xy(shape, x[near], y[near])
            if inside.sum() < 9:
                return None
            a, b = inside - inside.mean(), low[near] - low[near].mean()
            spread = float(np.sqrt((a**2).sum() * (b**2).sum()))
            score = round(float((a * b).sum()) / spread, 4) if spread > 0 else 0.0
            share = float((heights[near][inside] > options.raised).mean())
            found.append((score, -round(float(np.hypot(east, north)), 3), east, north, share))
    score, away, east, north, share = max(found)
    before = next(each[0] for each in found if each[2] == each[3] == 0)
    rivals = [e[0] for e in found if np.hypot(e[2] - east, e[3] - north) > options.apart]
    if (
        -away < options.least
        or max(abs(east), abs(north)) >= options.reach
        or score < options.correlation
        or score - before < options.better
        or max(rivals) > options.rival * score
        or share < options.standing
    ):
        return None
    moved = translate(shape, east, north)
    for other in (beside, roads):
        if other is None or other.is_empty:
            continue
        if moved.intersection(other).area > shape.intersection(other).area + options.onto:
            return None
    return east, north, before, score


def singles(
    near: Sequence[Version],
    owned: Collection[str],
    roads: Sequence[Any],
    canopy: Mosaic,
    options: Single = SINGLE,
) -> Iterator[tuple[Version, float, float, float, float]]:
    """The buildings that need a shift of their own, with that and how well it fits. Those that
    touch are fitted as one, and are given by the largest of them, if that is `owned`."""
    shapes = np.array([each.geometry for each in near], dtype=object)
    tree, ways = shapely.STRtree(shapes), shapely.STRtree(roads)
    for group in touching(list(shapes)):
        first = max(group, key=lambda k: (round(shapes[k].area, 6), near[k].feature))
        if near[first].feature not in owned or near[first].basis != "observed":
            continue
        row = shapely.union_all(shapes[sorted(group)])
        area = shapely.box(*row.bounds).buffer(options.reach + options.around)
        others = sorted(set(tree.query(area).tolist()) - set(group))
        under = [roads[k] for k in sorted(ways.query(area).tolist())]
        fit = fit_single(
            row, shapely.union_all(shapes[others]), shapely.union_all(under), canopy, options
        )
        if fit:
            yield near[first], *fit
