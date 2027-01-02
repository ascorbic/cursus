"""Where signs stand, from bearings taken in street-level photographs.

Nothing here touches the network or a model: it is the geometry, and the rules, of the survey that
`signs_survey.py` runs. A photograph gives a direction to a sign and not its distance, so a place
is where the directions from several photographs cross.

Two kinds of direction are used. Those of boxes that someone else's detector drew only decide which
photographs show one thing, so that its best few can be looked at. The place that is published
comes only from where our own reading of a crop found the sign.
"""

import heapq
import itertools
import math
from collections import defaultdict
from collections.abc import Callable, Iterable, Mapping, Sequence
from dataclasses import dataclass, field, replace
from typing import Any

import numpy as np
import numpy.typing as npt
import shapely

type Array = npt.NDArray[np.float64]
type Box = tuple[float, float, float, float]  # left, top, right, bottom, as shares of the picture

# A car keeps left, this far from the middle of a road that is wide enough.
LANE = 1.8
# A recorded position further than this from any road is not moved onto one.
STRAY = 30.0
# Signs are looked for, and crossings believed, up to this far from a camera.
REACH = 70.0
# How many crossings are tried for each sighting.
TRIED = 120
# How wrong a bearing is taken to be: the reading and the heading, then the camera's place.
ANGLE_ERROR = math.radians(1.2)
PLACE_ERROR = 1.5
# No position is claimed to be better than this. On the 3.5 km that was also surveyed by eye, half
# of the signs came out within 4.3 m of where that survey put them.
LEAST_ERROR = 4.5

# A drive's errors are about the same for this far, in metres.
STRETCH = 150.0


# Roads


@dataclass(frozen=True)
class Road:
    id: str
    line: shapely.LineString
    width: float


def along(line: shapely.LineString, distance: float) -> tuple[float, float, float, float]:
    """The point at a distance along a line, and the unit vector of its direction there."""
    here = min(max(distance, 0.0), line.length)
    before = line.interpolate(max(here - 2.0, 0.0))
    after = line.interpolate(min(here + 2.0, line.length))
    east, north = after.x - before.x, after.y - before.y
    length = math.hypot(east, north) or 1.0
    at = line.interpolate(here)
    return at.x, at.y, east / length, north / length


def offset(line: shapely.LineString, east: float, north: float) -> tuple[float, float]:
    """How far along a line a point is, and how far to the right of it (to the left, negative)."""
    distance = line.project(shapely.Point(east, north))
    x, y, ux, uy = along(line, distance)
    return distance, (east - x) * uy - (north - y) * ux


def beside(line: shapely.LineString, distance: float, right: float) -> tuple[float, float]:
    x, y, ux, uy = along(line, distance)
    return x + uy * right, y - ux * right


def nearest_road(
    roads: Sequence[Road], east: float, north: float, heading: float | None = None
) -> tuple[Road, float] | None:
    """The road that a point is on, and its distance. With a heading, a road that runs across it
    has to be much nearer to be chosen."""
    best: tuple[float, Road, float] | None = None
    point = shapely.Point(east, north)
    for road in roads:
        away = road.line.distance(point)
        if away > STRAY:
            continue
        cost = away
        if heading is not None:
            _, _, ux, uy = along(road.line, road.line.project(point))
            cost += 20.0 * (1.0 - abs(ux * math.sin(heading) + uy * math.cos(heading)))
        if best is None or cost < best[0]:
            best = (cost, road, away)
    return None if best is None else (best[1], best[2])


def route(
    lines: Iterable[shapely.LineString], start: tuple[float, float], end: tuple[float, float]
) -> shapely.LineString:
    """The shortest way along the lines between the points of them nearest to two places."""
    links: dict[tuple[float, float], dict[tuple[float, float], float]] = defaultdict(dict)
    for line in lines:
        points = [(round(x, 1), round(y, 1)) for x, y in shapely.get_coordinates(line)]
        for one, other in itertools.pairwise(points):
            links[one][other] = links[other][one] = math.dist(one, other)
    if not links:
        raise ValueError("there are no roads here")
    first = min(links, key=lambda point: math.dist(point, start))
    last = min(links, key=lambda point: math.dist(point, end))
    far, came = {first: 0.0}, {first: first}
    waiting = [(0.0, first)]
    while waiting:
        distance, point = heapq.heappop(waiting)
        if point == last:
            break
        if distance > far[point]:
            continue
        for other, length in links[point].items():
            total = distance + length
            if total < far.get(other, math.inf):
                far[other], came[other] = total, point
                heapq.heappush(waiting, (total, other))
    if last not in came or first == last:
        raise ValueError("no road joins the two places")
    path = [last]
    while path[-1] != first:
        path.append(came[path[-1]])
    return shapely.LineString(path[::-1])


# Cameras


@dataclass(frozen=True)
class Camera:
    """A photograph's camera: the model that OpenSfM calls `perspective`, or a full sphere."""

    id: str
    sequence: str
    captured: int  # milliseconds since 1970
    east: float
    north: float
    width: int
    height: int
    # Focal length as a share of the longer side, and two terms of radial distortion.
    lens: tuple[float, float, float] | None
    rotation: tuple[float, float, float]
    # Grid north is this far clockwise of true north, in radians.
    convergence: float = 0.0
    # The bearing that the car was going in, where it is known to be on a road.
    travel: float | None = None
    # How far its recorded position was from where it must have been in its lane.
    astray: float | None = None

    def ray(self, across: float, down: float) -> tuple[float, float]:
        """The grid bearing, clockwise from north, and the elevation of a point of the picture."""
        if self.lens is None:
            turn, tilt = (across - 0.5) * 2 * math.pi, (0.5 - down) * math.pi
            direction = np.array(
                [math.cos(tilt) * math.sin(turn), -math.sin(tilt), math.cos(tilt) * math.cos(turn)]
            )
        else:
            focal, k1, k2 = self.lens
            longest = max(self.width, self.height)
            x = (across - 0.5) * self.width / longest / focal
            y = (down - 0.5) * self.height / longest / focal
            bent = math.hypot(x, y)
            straight = bent
            for _ in range(50):
                square = straight * straight
                slope = max(0.2, 1 + 3 * k1 * square + 5 * k2 * square * square)
                straight -= (straight * (1 + k1 * square + k2 * square * square) - bent) / slope
            scale = straight / bent if bent else 1.0
            direction = np.array([x * scale, y * scale, 1.0])
        east, north, up = rotation_matrix(self.rotation).T @ direction
        bearing = math.atan2(east, north) - self.convergence
        return bearing % (2 * math.pi), math.atan2(up, math.hypot(east, north))


def rotation_matrix(vector: Sequence[float]) -> Array:
    """From an axis whose length is the angle (Rodrigues's formula)."""
    axis = np.array(vector, dtype=np.float64)
    angle = float(np.linalg.norm(axis))
    if angle < 1e-9:
        return np.eye(3)
    x, y, z = axis / angle
    cross = np.array([[0, -z, y], [z, 0, -x], [-y, x, 0]])
    turned: Array = np.eye(3) + math.sin(angle) * cross + (1 - math.cos(angle)) * cross @ cross
    return turned


def turned(angle: Any) -> Any:  # noqa: ANN401
    """An angle, or an array of them, from minus pi to pi."""
    return (angle + math.pi) % (2 * math.pi) - math.pi


def in_lane(cameras: Sequence[Camera], roads: Sequence[Road]) -> list[Camera]:
    """Cameras moved to where the car must have been: in its lane, going the way it went.

    That mends a position across the road. Along it, `settle` does.
    """
    drives: dict[str, list[Camera]] = defaultdict(list)
    for camera in cameras:
        drives[camera.sequence].append(camera)
    tree = shapely.STRtree([road.line for road in roads])
    moved = []
    for drive in drives.values():
        drive.sort(key=lambda each: each.captured)
        for index, camera in enumerate(drive):
            before, after = drive[max(index - 2, 0)], drive[min(index + 2, len(drive) - 1)]
            east, north = after.east - before.east, after.north - before.north
            if not 2.0 < math.hypot(east, north) < 200.0:
                moved.append(camera)
                continue
            around = shapely.Point(camera.east, camera.north).buffer(STRAY)
            near = [roads[int(each)] for each in tree.query(around)]
            heading = math.atan2(east, north)
            found = nearest_road(near, camera.east, camera.north, heading)
            if found is None:
                moved.append(camera)
                continue
            road = found[0]
            distance, _ = offset(road.line, camera.east, camera.north)
            _, _, ux, uy = along(road.line, distance)
            forward = ux * east + uy * north
            if abs(forward) < 0.7 * math.hypot(east, north):
                moved.append(camera)
                continue
            side = -min(LANE, road.width / 4) * math.copysign(1.0, forward)
            x, y = beside(road.line, distance, side)
            way = math.atan2(ux, uy) if forward > 0 else math.atan2(-ux, -uy)
            off = math.dist((x, y), (camera.east, camera.north))
            moved.append(replace(camera, east=x, north=y, travel=way, astray=off))
    return moved


def part_of(seen: "Camera | Sighting") -> tuple[str, int, int]:
    """The part of a drive that something was seen from."""
    return seen.sequence, int(seen.east // STRETCH), int(seen.north // STRETCH)


# Boxes, and which of them are one thing


@dataclass(frozen=True)
class Sighting:
    """Something like a sign, in one photograph."""

    photo: str
    sequence: str
    east: float
    north: float
    bearing: float
    elevation: float
    size: float  # its height as an angle, in radians
    box: Box
    name: str = ""


def assemblies(boxes: Sequence[Box]) -> list[Box]:
    """Boxes of one photograph with those that hang on one post joined: overlapping across, and
    closer up and down than the taller of them is high."""
    joined = [tuple(box) for box in boxes]
    changed = True
    while changed:
        changed = False
        for i in range(len(joined)):
            for j in range(i + 1, len(joined)):
                a, b = joined[i], joined[j]
                across = min(a[2], b[2]) - max(a[0], b[0])
                gap = max(a[1], b[1]) - min(a[3], b[3])
                tall = max(a[3] - a[1], b[3] - b[1])
                if across > 0.5 * min(a[2] - a[0], b[2] - b[0]) and gap < 0.7 * tall:
                    joined[i] = (
                        min(a[0], b[0]),
                        min(a[1], b[1]),
                        max(a[2], b[2]),
                        max(a[3], b[3]),
                    )
                    del joined[j]
                    changed = True
                    break
            if changed:
                break
    return [(a, b, c, d) for a, b, c, d in joined]


@dataclass
class Group:
    """Sightings that are taken to be of one thing, and roughly where it is."""

    east: float
    north: float
    sightings: list[Sighting] = field(default_factory=list)


def cross(
    east: Array, north: Array, bearing: Array, rounds: int = 8, misplaced: float = PLACE_ERROR
) -> tuple[float, float, Array, float]:
    """Where bearings cross: the place, each bearing's error in radians, and the place's error.

    Least squares on the angles, and the further off a bearing is the less it counts. A camera's
    own misplacement counts for more the nearer it is.
    """
    ux, uy = np.sin(bearing), np.cos(bearing)
    weight = np.ones(len(bearing))
    place = np.array([east.mean() + ux.mean(), north.mean() + uy.mean()])
    normal = np.eye(2)
    for _ in range(rounds):
        a = np.column_stack([uy, -ux]) * weight[:, None]
        b = (uy * east - ux * north) * weight
        normal = a.T @ a
        place = np.linalg.lstsq(a, b, rcond=None)[0]
        away = np.hypot(place[0] - east, place[1] - north)
        expected = np.hypot(ANGLE_ERROR * away, misplaced)
        miss = np.abs(uy * (place[0] - east) - ux * (place[1] - north)) / expected
        weight = 1 / expected / np.sqrt(1 + (miss / 1.5) ** 2)
    error = turned(np.arctan2(place[0] - east, place[1] - north) - bearing)
    smallest = float(np.linalg.eigvalsh(normal)[0])
    spread = math.sqrt(1 / smallest) if smallest > 1e-6 else math.inf
    return float(place[0]), float(place[1]), error, spread


type Likeness = Callable[[int, npt.NDArray[np.int64]], Array]


def group(
    sightings: Sequence[Sighting],
    likeness: Likeness | None = None,
    misplaced: float = PLACE_ERROR,
) -> tuple[list[Group], list[Sighting]]:
    """Sightings of one thing put together, and those that fit with no others.

    `likeness` says how well the kind of one sighting goes with those of others, from 0 to 1, where
    that is known: 0 is for two that cannot be one thing. `misplaced` is how far off a camera's
    place may be.

    The largest sighting is paired with every other near it. Each pair crosses somewhere, and the
    crossing that most photographs agree on, in bearing, in height above the road and in size, is
    taken. What agrees with it is used up, and the next largest is tried.
    """
    order = sorted(range(len(sightings)), key=lambda i: -sightings[i].size)
    east = np.array([each.east for each in sightings])
    north = np.array([each.north for each in sightings])
    bearing = np.array([each.bearing for each in sightings])
    slope = np.tan(np.array([each.elevation for each in sightings]))
    size = np.array([each.size for each in sightings])
    photos = np.array([each.photo for each in sightings])
    ux, uy = np.sin(bearing), np.cos(bearing)
    free = np.ones(len(sightings), dtype=bool)
    groups, alone = [], []

    def agreeing(x: Array, y: Array, seed: int, near: npt.NDArray[np.int64]) -> Any:  # noqa: ANN401
        """For each crossing, which of the sightings near it agree, and by how much they miss."""
        dx, dy = x[:, None] - east[near], y[:, None] - north[near]
        away = np.hypot(dx, dy)
        ahead = dx * ux[near] + dy * uy[near]
        miss = np.abs(dx * uy[near] - dy * ux[near]) / np.hypot(ANGLE_ERROR * away, misplaced)
        from_seed = np.hypot(x - east[seed], y - north[seed])[:, None]
        level = np.abs(slope[near] * away - slope[seed] * from_seed)
        scale = np.abs(np.log(size[near] * away / (size[seed] * from_seed)))
        fits = (miss < 1.5) & (ahead > 1) & (away < REACH) & (level < 1.3) & (scale < math.log(2.2))
        return fits, miss

    for seed in order:
        if not free[seed]:
            continue
        close = np.hypot(east - east[seed], north - north[seed]) < 2 * REACH
        near = np.flatnonzero(free & close & (photos != photos[seed]))
        turn = ux[seed] * uy[near] - uy[seed] * ux[near]
        pairs = near[np.abs(turn) > math.sin(math.radians(3))]
        # Enough crossings to find the right one, of the sightings that are largest.
        pairs = pairs[np.argsort(-size[pairs], kind="stable")[:TRIED]]
        if len(pairs):
            dx, dy = east[pairs] - east[seed], north[pairs] - north[seed]
            turn = ux[seed] * uy[pairs] - uy[seed] * ux[pairs]
            reach = (dx * uy[pairs] - dy * ux[pairs]) / turn
            reach = reach[(reach > 2) & (reach < REACH)]
        else:
            reach = np.empty(0)
        if not len(reach):
            alone.append(sightings[seed])
            free[seed] = False
            continue
        x, y = east[seed] + reach * ux[seed], north[seed] + reach * uy[seed]
        alike = likeness(seed, near) if likeness else np.ones(len(near))
        fits, miss = agreeing(x, y, seed, near)
        fits &= alike > 0
        best = int(np.argmax((np.where(fits, 1.5 - miss, 0) * alike).sum(axis=1)))
        members = np.append(near[fits[best]], seed)
        px, py = float(x[best]), float(y[best])
        for _ in range(2):
            if len(set(photos[members])) < 2:
                break
            px, py, _, _ = cross(
                east[members], north[members], bearing[members], misplaced=misplaced
            )
            fits, _ = agreeing(np.array([px]), np.array([py]), seed, near)
            fits &= alike > 0
            members = np.append(near[fits[0]], seed)
        free[seed] = False
        if len(set(photos[members])) < 2:
            alone.append(sightings[seed])
            continue
        free[members] = False
        groups.append(Group(px, py, [sightings[int(each)] for each in members]))
    return groups, alone


# Drives, and what each of them saw


CELL = 100.0
# How many drives are wanted that look each way along each `CELL` metres of road, and what the
# first, the second and so on are worth.
WANTED = (1.0, 0.8, 0.7, 0.6, 0.5, 0.4)


def choose_drives(
    cameras: Sequence[Camera], lines: Sequence[shapely.LineString], newest: int | None = None
) -> dict[str, float]:
    """A few good drives that between them look both ways along every road, and how good each is.

    Many drives that disagree by some metres are worse than a few: what each sees has to be matched
    with what the others do, and how far out a drive is can only be found if it saw many signs. Good
    is recent, steady on the road before it was put in its lane, with a lens that is likely, and
    with a picture that is large.
    """
    drives: dict[str, list[Camera]] = defaultdict(list)
    for camera in cameras:
        if camera.travel is not None:
            drives[camera.sequence].append(camera)
    newest = newest or max((camera.captured for camera in cameras), default=0)
    good: dict[str, float] = {}
    shows: dict[str, dict[tuple[int, int, bool], float]] = {}
    for name, drive in drives.items():
        years = (newest - float(np.median([each.captured for each in drive]))) / 3.156e10
        astray = float(np.median([each.astray or 0.0 for each in drive]))
        lens = 1.0 if all(c.lens is None or 0.35 < c.lens[0] < 1.3 for c in drive) else 0.3
        width = min(1.0, drive[0].width / 1900)
        good[name] = 0.6**years / (1 + (astray / 4) ** 2) * lens * math.sqrt(width)
        cells: dict[tuple[int, int, bool], int] = defaultdict(int)
        for camera in drive:
            at = shapely.Point(camera.east, camera.north)
            number = min(range(len(lines)), key=lambda each: lines[each].distance(at))
            if lines[number].distance(at) > 10:
                continue
            distance = lines[number].project(at)
            _, _, ux, uy = along(lines[number], distance)
            axis = camera.ray(0.5, 0.5)[0]
            ahead = ux * math.sin(axis) + uy * math.cos(axis)
            if abs(ahead) > 0.5 or camera.lens is None:
                cells[number, int(distance // CELL), ahead > 0] += 1
            if camera.lens is None:
                cells[number, int(distance // CELL), ahead <= 0] += 1
        # A photograph every 25 m or so shows all there is.
        shows[name] = {cell: min(1.0, count / 4) for cell, count in cells.items()}
    chosen: dict[str, float] = {}
    have: dict[tuple[int, int, bool], float] = defaultdict(float)
    while True:

        def adds(name: str) -> float:
            return good[name] * sum(
                share
                * (WANTED[int(have[cell])] if have[cell] < len(WANTED) - 0.3 else 0.0)
                # A road that no other drive shows is worth a short one, or a poor one.
                * (4.0 if have[cell] < 0.3 else 1.0)
                for cell, share in shows[name].items()
            )

        left = [name for name in shows if name not in chosen]
        best = max(left, key=lambda name: (adds(name), name), default=None)
        if best is None or adds(best) < 0.5:
            return chosen
        chosen[best] = good[best]
        for cell, share in shows[best].items():
            have[cell] += share


def choose_views(track: Group, resolution: Mapping[str, float], most: int = 4) -> list[Sighting]:
    """The few sightings of one drive's track to look at: the largest, and then others that are
    large and from another direction, so that their bearings cross well. `resolution` is each
    photograph's pixels to the radian."""

    def pixels(view: Sighting) -> float:
        return view.size * resolution[view.photo]

    largest: dict[str, Sighting] = {}
    for view in track.sightings:
        if view.photo not in largest or pixels(view) > pixels(largest[view.photo]):
            largest[view.photo] = view
    rest = sorted(largest.values(), key=lambda view: (-pixels(view), view.photo))
    chosen = [rest.pop(0)]
    while rest and len(chosen) < most:

        def worth(view: Sighting) -> float:
            turn = min(abs(float(turned(view.bearing - each.bearing))) for each in chosen)
            # Beyond about 60 pixels a larger picture of it says little more.
            clear = math.sqrt(min(pixels(view), 60.0))
            return clear * (0.05 + min(turn, math.radians(20)))

        chosen.append(max(rest, key=worth))
        rest.remove(chosen[-1])
    return chosen


@dataclass(frozen=True)
class Track:
    """One thing that one drive saw, from one side, and where that drive alone would put it."""

    drive: str
    east: float
    north: float
    # The bearing that the camera looked in, on average.
    looked: float
    # The direction of the road there.
    road: float
    names: tuple[str, ...]
    # How far out it can be, in metres, going by how well its bearings cross.
    error: float = 0.0


def gap(one: Track, other: Track) -> tuple[float, float]:
    """How far apart two tracks are along the road and across it."""
    east, north = other.east - one.east, other.north - one.north
    ux, uy = math.sin(one.road), math.cos(one.road)
    return abs(east * ux + north * uy), abs(east * uy - north * ux)


def same_way(one: Track, other: Track) -> bool:
    return abs(float(turned(one.looked - other.looked))) < math.pi / 2


# How far apart across the road two drives can put one sign.
ACROSS = 4.0
# The most that is allowed along it for bearings that cross badly.
LOOSE = 10.0


def link(
    tracks: Sequence[Track],
    alike: Callable[[Track, Track], float],
    reach: float,
    apart: Callable[[Track, Track], bool] = lambda one, other: True,
) -> list[list[int]]:
    """Which tracks of different drives are of one face of one sign.

    A drive is out along the road by more than it is across it, so tracks up to `reach` apart along
    it can be one, if they are of one kind. But what one drive saw in two places is two signs, if
    `apart` says that they are. That is what keeps signs that are alike apart, and it is why tracks
    are made for each drive alone first. The pairs that fit best are joined first.
    """
    pairs = []
    likenesses: dict[tuple[int, int], float] = {}
    for i, one in enumerate(tracks):
        for j in range(i + 1, len(tracks)):
            other = tracks[j]
            far = 2 * reach + LOOSE
            if abs(one.east - other.east) > far or abs(one.north - other.north) > far:
                continue
            if not same_way(one, other):
                continue
            length, width = gap(one, other)
            # A drive that saw it from nearly one direction only places it badly along the road.
            room = reach + min(LOOSE, one.error + other.error)
            if length > 1.5 * room or width > 1.5 * ACROSS:
                continue
            fit = likenesses[i, j] = alike(one, other)
            # What does not read alike has to be as near as the drives can tell.
            allowed = room if fit >= 1 else 0.6 * room
            if one.drive == other.drive or fit < 0.3 or length > allowed or width > ACROSS:
                continue
            pairs.append((length / room + width / ACROSS + (1 - fit), i, j))
    of = list(range(len(tracks)))
    members = {i: [i] for i in of}

    def middle(some: Sequence[int]) -> Track:
        weights = [1 / (1 + tracks[each].error) ** 2 for each in some]
        east = sum(w * tracks[each].east for w, each in zip(weights, some, strict=True))
        north = sum(w * tracks[each].north for w, each in zip(weights, some, strict=True))
        return replace(tracks[some[0]], east=east / sum(weights), north=north / sum(weights))

    for _, i, j in sorted(pairs):
        mine, yours = of[i], of[j]
        if mine == yours:
            continue
        if any(
            tracks[a].drive == tracks[b].drive and apart(tracks[a], tracks[b])
            for a in members[mine]
            for b in members[yours]
        ):
            continue
        fits = [
            likenesses[pair]
            for a in members[mine]
            for b in members[yours]
            if (pair := (min(a, b), max(a, b))) in likenesses
        ]
        if sum(fits) / len(fits) < 0.3:
            continue
        # By their middles, as the members of each can be a little way apart themselves.
        length, width = gap(middle(members[mine]), middle(members[yours]))
        if length > reach + LOOSE / 2 or width > ACROSS:
            continue
        members[mine] += members.pop(yours)
        for each in members[mine]:
            of[each] = mine
    return sorted(members.values())


def posts(
    places: Sequence[Track], backs: Sequence[bool], twins: Callable[[int, int], bool]
) -> list[list[int]]:
    """Which faces are on one post: those seen from opposite ways, in almost one place.

    Each way puts things some metres beyond where they are, so the two can be up to 18 m apart
    (measured on boards that are printed on both sides). That much is allowed if they are `twins`,
    which are two faces that say one thing, and a little less if only the back was seen of one,
    which is then likely to be the other's. `backs` says of which.
    """
    pairs = []
    for i, one in enumerate(places):
        for j in range(i + 1, len(places)):
            if same_way(one, places[j]):
                continue
            length, width = gap(one, places[j])
            reach = 18.0 if twins(i, j) else 10.0 if backs[i] != backs[j] else 5.0
            if width < 3.0 and length < reach:
                pairs.append((length / reach + width / 3.0, i, j))
    joined: list[list[int]] = []
    used: set[int] = set()
    for _, i, j in sorted(pairs):
        if not {i, j} & used:
            used |= {i, j}
            joined.append([i, j])
    return joined + [[i] for i in range(len(places)) if i not in used]


# Crops


@dataclass(frozen=True)
class Crop:
    """A square cut from a photograph, in shares of its width and height, and its size as sent."""

    photo: str
    left: float
    top: float
    right: float
    bottom: float
    pixels: int

    def across(self, x: float) -> float:
        """Where a pixel column of the crop is, as a share of the photograph's width."""
        return self.left + (self.right - self.left) * x / self.pixels

    def down(self, y: float) -> float:
        return self.top + (self.bottom - self.top) * y / self.pixels


def crop_for(
    photo: str, box: Box, width: int, height: int, pixels: int, room: float = 2.2, least: int = 90
) -> Crop:
    """The square around a box: `room` times as large as it, and at least `least` pixels."""
    middle = ((box[0] + box[2]) / 2 * width, (box[1] + box[3]) / 2 * height)
    longest = max((box[2] - box[0]) * width, (box[3] - box[1]) * height)
    side = min(max(longest * room, least), width, height)
    left = min(max(middle[0] - side / 2, 0), width - side)
    top = min(max(middle[1] - side / 2, 0), height - side)
    return Crop(
        photo,
        left / width,
        top / height,
        (left + side) / width,
        (top + side) / height,
        pixels,
    )


# Places


def faces(to_camera: float, roads: Sequence[Road], east: float, north: float) -> float:
    """The bearing that a sign's front looks towards, in degrees, from that to a camera which saw
    its front. A sign by a road nearly always faces along it, so it is turned to the road if it is
    already within 50 degrees."""
    found = nearest_road(roads, east, north)
    if found is not None:
        _, _, ux, uy = along(found[0].line, found[0].line.project(shapely.Point(east, north)))
        for bearing in (math.atan2(ux, uy), math.atan2(-ux, -uy)):
            if abs(float(turned(bearing - to_camera))) < math.radians(50):
                return round(math.degrees(bearing)) % 360
    return round(math.degrees(to_camera)) % 360


@dataclass(frozen=True)
class Settled:
    """Places for signs, and how the drives that saw them were mended."""

    # For each sign its easting, northing, error, and how many bearings it has.
    places: Mapping[int, tuple[float, float, float, int]]
    # For each part of a drive, how far forward its cameras were moved.
    slips: Mapping[tuple[str, int, int], float]

    def mended(self, camera: Camera) -> Camera:
        """The camera moved along its road, by what that part of its drive was out."""
        slip = self.slips.get(part_of(camera), 0.0)
        if camera.travel is None:
            return camera
        return replace(
            camera,
            east=camera.east + slip * math.sin(camera.travel),
            north=camera.north + slip * math.cos(camera.travel),
        )


# What a drive's own errors are taken to be: how far its positions lag or lead, and how far its
# headings are turned, as a whole, and then in each `STRETCH` metres of it. Measured on 30 drives
# of one road: most are within 3 m along it, and the error drifts along a drive.
SLIPS = (2.0, math.radians(1.0), 3.0, math.radians(2.0))


def settle(
    bearings: Sequence[tuple[int, Camera, float]],
    rounds: int = 15,
    misplaced: float = 1.0,
    slips: tuple[float, float, float, float] = SLIPS,
) -> Settled:
    """Places for all signs at once. `bearings` are a sign's number, the camera and the bearing.

    The positions of a drive are some metres ahead of the truth or behind it, by about the same for
    a while. One drive cannot show that, as it agrees with itself. But drives that see the same
    signs have to agree with each other, so the slip of each is found together with the places.
    """
    number = np.array([each[0] for each in bearings])
    cameras = [each[1] for each in bearings]
    east = np.array([each.east for each in cameras])
    north = np.array([each.north for each in cameras])
    bearing = np.array([each[2] for each in bearings])
    going = np.array([each.travel is not None for each in cameras])
    way = np.array([each.travel or 0.0 for each in cameras])
    forward = np.column_stack([np.sin(way), np.cos(way)]) * going[:, None]
    rows_of = {int(each): np.flatnonzero(number == each) for each in np.unique(number)}
    rows_of = {each: rows for each, rows in rows_of.items() if len(rows) > 1}
    drives: dict[str, int] = {}
    parts: dict[tuple[str, int, int], int] = {}
    drive = np.array([drives.setdefault(each.sequence, len(drives)) for each in cameras], int)
    part = np.array(
        [parts.setdefault(part_of(each), len(parts)) for each in cameras],
        int,
    )
    # The unknowns of the drives: slips and turns of each, then slips and turns of each part.
    starts = np.cumsum([0, len(drives), len(drives), len(parts), len(parts)])
    columns = np.column_stack([drive, drive, part, part]) + starts[:4]
    held = np.concatenate(
        [np.full(size, 1 / slip**2) for size, slip in zip(np.diff(starts), slips, strict=True)]
    )
    unknown = np.zeros(int(starts[-1]))
    places = {
        each: np.array(cross(east[rows], north[rows], bearing[rows], misplaced=misplaced)[:2])
        for each, rows in rows_of.items()
    }
    spreads: dict[int, float] = {}
    for _ in range(rounds):
        slip = unknown[columns[:, 0]] + unknown[columns[:, 2]]
        turn = unknown[columns[:, 1]] + unknown[columns[:, 3]]
        x, y = east + slip * forward[:, 0], north + slip * forward[:, 1]
        normal, side = np.diag(held), -held * unknown
        eliminated = {}
        for each, rows in rows_of.items():
            dx, dy = places[each][0] - x[rows], places[each][1] - y[rows]
            away = np.maximum(np.hypot(dx, dy), 2.0)
            miss = turned(np.arctan2(dx, dy) - bearing[rows] - turn[rows])
            expected = np.hypot(ANGLE_ERROR, misplaced / away)
            weight = 1 / expected / np.sqrt(1 + (miss / expected / 1.5) ** 2)
            # How the misses change with the sign's place, and with the drive's slip and turn.
            by_place = np.column_stack([dy, -dx]) / away[:, None] ** 2
            by_slip = -(by_place * forward[rows]).sum(axis=1)
            by_drive = np.column_stack([by_slip, -np.ones(len(rows)), by_slip, -np.ones(len(rows))])
            a, b = by_place * weight[:, None], by_drive * weight[:, None]
            off = miss * weight
            used, index = np.unique(columns[rows], return_inverse=True)
            wide = np.zeros((len(rows), len(used)))
            np.add.at(wide, (np.arange(len(rows))[:, None], index.reshape(len(rows), 4)), b)
            own = a.T @ a + np.eye(2) * 1e-4
            inverse = np.linalg.inv(own)
            both = a.T @ wide
            normal[np.ix_(used, used)] += wide.T @ wide - both.T @ inverse @ both
            side[used] += -wide.T @ off + both.T @ inverse @ (a.T @ off)
            eliminated[each] = (inverse, both, a.T @ off, used)
        spread_of_drives = np.linalg.inv(normal)
        step = spread_of_drives @ side
        unknown += step
        for each, (inverse, both, off, used) in eliminated.items():
            change = -inverse @ (off + both @ step[used])
            places[each] = places[each] + change * min(1.0, 20.0 / max(np.hypot(*change), 1e-9))
            # How sure a place is depends on its bearings, and on how sure the drives' slips are.
            carried = inverse @ both
            whole = inverse + carried @ spread_of_drives[np.ix_(used, used)] @ carried.T
            spreads[each] = math.sqrt(float(np.linalg.eigvalsh(whole)[-1]))
    return Settled(
        {
            each: (
                float(place[0]),
                float(place[1]),
                max(LEAST_ERROR, 1.5 * spreads[each]),
                len(rows_of[each]),
            )
            for each, place in places.items()
        },
        {
            name: float(unknown[drives[name[0]]] + unknown[starts[2] + at])
            for name, at in parts.items()
        },
    )
