"""The commands of `cursus` for whole worlds: features, derived layers and releases of them all."""

import argparse
from collections.abc import Callable
from functools import partial
from pathlib import Path
from typing import TYPE_CHECKING

from cursus_pipeline import identity, registration
from cursus_pipeline.authored import DIRECTORY, Authored, AuthoredError, load_json
from cursus_pipeline.config import open_store
from cursus_pipeline.public_bucket import check
from cursus_pipeline.publish import publish_release
from cursus_pipeline.store import LayeredStore
from cursus_pipeline.terrain import holes_in
from cursus_pipeline.terrain_cli import (
    build_options,
    destination_options,
    open_destination,
    print_findings,
    print_holes,
    print_published,
    public_bucket,
    report,
    runner_options,
    storing,
    tile_options,
    transfer_options,
)
from cursus_pipeline.tiles import Tile
from cursus_pipeline.world import GAME, World

if TYPE_CHECKING:
    from cursus_pipeline.terrain_cli import Commands

BAKED = ("heights", "classes", "vectors", "trees", "backdrop", "redirects")


def add_commands(commands: "Commands", stages: "dict[str, Commands]") -> None:
    """Add a command for each layer to the stages there are, and some of their own."""
    files = argparse.ArgumentParser(add_help=False)
    files.add_argument(
        "--authored-dir",
        type=Path,
        default=DIRECTORY,
        help="directory of hand-made inputs (default: authored/ in the repository)",
    )
    named = argparse.ArgumentParser(add_help=False)
    named.add_argument(
        "--reconstruction",
        default="present",
        help="name of a file in reconstructions/ of the hand-made inputs (default: present)",
    )
    tiles, runner, build = tile_options(), runner_options(), build_options(GAME)

    def add(
        stage: str,
        layer: str,
        summary: str,
        run: Callable[[argparse.Namespace], int],
        *parents: argparse.ArgumentParser,
    ) -> argparse.ArgumentParser:
        parser = stages[stage].add_parser(
            layer,
            parents=[files, tiles, *parents],
            help=summary,
            description=f"{summary[0].upper()}{summary[1:]}. Runs whatever it needs first.",
        )
        parser.set_defaults(command=run)
        return parser

    def each_tile(make: Callable[[World, Tile], object]) -> Callable[[argparse.Namespace], int]:
        def run(options: argparse.Namespace) -> int:
            world = _world(options)
            for tile in world.tiles:
                make(world, tile)
            return 0

        return run

    def once(make: Callable[[World], object]) -> Callable[[argparse.Namespace], int]:
        def run(options: argparse.Namespace) -> int:
            make(_world(options))
            return 0

        return run

    add("observe", "osm", "OpenStreetMap features and their roles", once(World.observe_osm), runner)
    add(
        "observe",
        "cover",
        "habitats, land cover, crops, types of wood and bare ground",
        once(World.observe_covers),
        runner,
    )
    add(
        "observe",
        "canopy",
        "canopy height model, from two lidar surfaces",
        each_tile(World.observe_canopy),
        runner,
    )
    add("observe", "hedges", "hedges, found in lidar", once(World.observe_hedges), runner)
    for layer, summary, run in (
        ("features", "selected versions of features, with overrides", once(World.features)),
        ("graph", "where ways join", once(World.graph)),
        ("shaped", "terrain after restorations and landforms", each_tile(World.shaped)),
        ("decks", "gaps under ways where the survey has no bridge", each_tile(World.decks)),
        ("centrelines", "heights along ways", each_tile(World.centrelines)),
        ("slabs", "surfaces of decks", each_tile(World.slabs)),
        ("ground", "finished terrain, smoothed along ways", each_tile(World.ground)),
        ("solids", "heights of buildings and stones", each_tile(World.solids)),
        ("barriers", "hedges, fences and walls on the ground", each_tile(World.barriers)),
        ("wires", "overhead lines, and what holds them up", each_tile(World.wires)),
        ("things", "gates, pylons and other single objects", each_tile(World.things)),
        ("plots", "gardens and yards, and what bounds them", each_tile(World.gardens)),
        ("classes", "ground classes", each_tile(World.classes)),
        ("trees", "trees, detected or generated", each_tile(World.trees)),
    ):
        add("reconstruct", layer, summary, run, named, runner)

    bake = add("bake", "world", "runtime files of a whole world", _bake, named, build, runner)
    bake.add_argument(
        "--layer", nargs="+", choices=BAKED, default=BAKED, help="only these (default: all)"
    )
    add(
        "publish",
        "world",
        "a finished bake of every layer, as one release",
        _publish,
        named,
        build,
        destination_options(),
        transfer_options(),
    ).description = (
        "Publish a finished bake of every layer as one release. Refuses if an override conflicts, "
        "or if a feature has appeared or gone that the identity ledger does not account for."
    )
    add(
        "check",
        "world",
        "every file of a world, in the bucket",
        _check,
        named,
        build,
        transfer_options(),
    ).description = (
        "Compare the files published in the bucket with the local bake, by their sizes, recorded "
        "hashes and headers. Exits with status 1 if anything is missing or wrong."
    )

    world = commands.add_parser(
        "world",
        parents=[
            files,
            tiles,
            named,
            build,
            destination_options(),
            transfer_options(),
            runner,
        ],
        help="run the whole path to a published world: every layer, in every stage",
        description="Take mirrored sources all the way to a published world with every layer.",
        epilog="example: cursus world --tile SU14SW --reconstruction present",
    )
    world.set_defaults(command=_whole)

    ledger = commands.add_parser("identity", help="the ledger of published feature IDs")
    actions = ledger.add_subparsers(title="commands", required=True, metavar="COMMAND")
    review = actions.add_parser(
        "review",
        parents=[files],
        help="compare two snapshots of OpenStreetMap, and propose what to put in the ledger",
        description="Compare two snapshots of OpenStreetMap: what is gone, what overlaps it, and "
        "what has changed suspiciously. Proposes rows for the ledger, but never changes it.",
        epilog="example: cursus identity review --to 2027-06-01 --proposals proposals.jsonl",
    )
    review.add_argument("--from", dest="before", metavar="DATE", help="default: the pinned one")
    review.add_argument("--to", dest="after", metavar="DATE", required=True)
    review.add_argument(
        "--proposals", type=Path, metavar="FILE", help="write the proposed rows here, to edit"
    )
    review.set_defaults(command=_review)
    apply = actions.add_parser(
        "apply",
        parents=[files],
        help="put reviewed rows into the ledger, in place of those of the same features",
        description="Put rows into the ledger, in place of those of the same features. Read every "
        "one of them first: this is what makes them decisions.",
    )
    apply.add_argument("rows", type=Path, metavar="FILE", help="rows in the form of the ledger")
    apply.set_defaults(command=_apply)
    match = actions.add_parser(
        "match",
        parents=[files],
        help="find scheduled monuments that are sites which the ledger has already",
        description="Find scheduled monuments that look like sites which the ledger has already, "
        "and propose rows that give each such site the monument as another observation. Read every "
        "one, and then use `apply`. Never changes the ledger.",
    )
    match.add_argument(
        "--proposals", type=Path, metavar="FILE", help="write the proposed rows here, to edit"
    )
    match.set_defaults(command=_match)
    for name, summary, action in (
        ("append", "add new features to the ledger, for review in git", _append),
        ("check", "list what has to be decided before publishing", _problems),
    ):
        parser = actions.add_parser(
            name, parents=[files, tiles], help=summary, description=f"{summary}."
        )
        parser.set_defaults(command=action)
        if name == "append":
            parser.add_argument(
                "--apart",
                action="store_true",
                help="even if `match` still proposes something: what is left is a new feature",
            )

    shifts = commands.add_parser(
        "registration", help="areas whose buildings are shifted to fit the lidar"
    )
    actions = shifts.add_subparsers(title="commands", required=True, metavar="COMMAND")
    proposing = actions.add_parser(
        "propose",
        parents=[files, tiles, runner],
        help="fit OpenStreetMap's buildings to the lidar, and propose areas to shift",
        description="Fit OpenStreetMap's buildings to the lidar, and write a file of proposed "
        "areas for each tile. Never changes what is in use, but says how well it still fits.",
        epilog="example: cursus registration propose --tile SU14SW --into proposals",
    )
    proposing.add_argument("--into", type=Path, required=True, metavar="DIRECTORY")
    proposing.set_defaults(command=_propose)
    singles = actions.add_parser(
        "buildings",
        parents=[files, tiles, runner],
        help="propose shifts for single buildings that their area's leaves out of place",
        description="Find the buildings that the lidar plainly has somewhere else, once the areas "
        "in use have shifted them, and write a file of shifts for each tile. Read it before it "
        "goes among the hand-made inputs, in building-shifts/.",
    )
    singles.add_argument("--into", type=Path, required=True, metavar="DIRECTORY")
    singles.set_defaults(command=_propose_singles)
    accepting = actions.add_parser(
        "accept",
        parents=[files],
        help="put a reviewed proposal among the hand-made inputs",
        description="Put a proposal among the hand-made inputs. Read it first, and take out any "
        "area that is not right: this is what makes it a decision.",
    )
    accepting.add_argument("proposal", type=Path, metavar="FILE")
    accepting.add_argument(
        "--replace", action="store_true", help="even if that changes areas that are in use"
    )
    accepting.set_defaults(command=_accept)


def _world(
    options: argparse.Namespace, store: LayeredStore | None = None, *, make: bool = True
) -> World:
    store = store or open_store(options.data_dir)
    if make:
        print(storing(store))
    return World(
        store,
        Authored(options.authored_dir),
        getattr(options, "reconstruction", "present"),
        report if make else lambda *_: None,
        tell=(lambda line: print(f"  {line}", flush=True)) if make else lambda _: None,
        tiles=getattr(options, "tile", None),
        game=getattr(options, "game", GAME),
        style=getattr(options, "style", "plain"),
        make=make,
        force=getattr(options, "force", False),
        verify=getattr(options, "verify", False),
    )


def _bake(options: argparse.Namespace) -> int:
    world = _world(options)
    for layer in options.layer:
        getattr(world, f"bake_{layer}")()
    return 0


def _publish(options: argparse.Namespace, *, make: bool = False) -> int:
    # First, so that a bucket that is not configured is noticed before the work is done.
    store, destination = open_destination(options)
    release, files = _world(options, store, make=make).release()
    published = publish_release(release, files, store, destination, workers=options.workers)
    print_published(published, destination, "files")
    return 0


_whole = partial(_publish, make=True)


def _check(options: argparse.Namespace) -> int:
    opened = open_store(options.data_dir)
    bucket = public_bucket(opened.remote, options)
    # With the remote store, looking up a bake can upload the work that it was made from.
    store = LayeredStore(opened.local)
    world = _world(options, store, make=False)
    release, _ = world.release()
    found = print_findings(check(release, store, bucket, workers=options.workers), bucket)
    return max(found, print_holes(holes_in(store, world.build, world.tiles)))


def _review(options: argparse.Namespace) -> int:
    world = _world(options)
    before, after = options.before or world.snapshot, options.after
    found = world.review(before, after)
    print(f"{before} compared with {after}:")
    for line in found.lines():
        print(line)
    if options.proposals:
        rows = found.rows().values()
        options.proposals.write_text("".join(f"{each.line()}\n" for each in rows), "utf-8")
        print(f"wrote {len(rows)} rows to {options.proposals}: edit them, then use `apply`")
    return 0


def _match(options: argparse.Namespace) -> int:
    found = _world(options).match()
    for each in found.matches:
        print(f'{each.row.feature}: {each.monument.obs_id} "{each.monument.attrs["name"]}"')
        print(f"  is {each.site.obs_id}: {each.why}")
    print(f"not matched, but with sites in or near them: {len(found.others)}")
    for line in found.others:
        print(f"  {line}")
    if options.proposals:
        rows = "".join(f"{each.row.line()}\n" for each in found.matches)
        options.proposals.write_text(rows, "utf-8")
        print(f"wrote {len(found.matches)} rows to {options.proposals}: edit, then use `apply`")
    return 0


def _write_ledger(path: Path, ledger: identity.Ledger) -> None:
    identity.check_ledger(ledger, path.name)
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(ledger.text(), encoding="utf-8")


def _apply(options: argparse.Namespace) -> int:
    path = Authored(options.authored_dir).ledger
    before = identity.read_ledger(path)
    after = before.with_rows(identity.read_rows(options.rows))
    changed = [each for each in after.entries if after.entries[each] != before.entries.get(each)]
    _write_ledger(path, after)
    print(f"changed {len(changed)} features in {path}")
    return 0


def _append(options: argparse.Namespace) -> int:
    world = _world(options)
    ledger, known = world.known_features()
    # A new observation may turn out to stand for a feature that is missing. Once it has an ID of
    # its own, that can no longer be recorded.
    if waiting := identity.undecided(ledger, known, {tile.ea_name for tile in world.mapped}):
        listed = "\n".join(f"  {each}" for each in waiting)
        raise identity.IdentityError(f"settle these before adding new features:\n{listed}")
    if not options.apart and (found := world.match().matches):
        listed = "\n".join(f"  {each.monument.obs_id} is {each.site.obs_id}" for each in found)
        raise identity.IdentityError(
            "these look like features that the ledger has. Use `cursus identity match` and then "
            f"`apply`, or say that the ones left are new with --apart:\n{listed}"
        )
    ledger, added = identity.append(ledger, known)
    if added:
        _write_ledger(world.authored.ledger, ledger)
    print(f"added {len(added)} features to {world.authored.ledger}")
    return 0


def _problems(options: argparse.Namespace) -> int:
    world = _world(options)
    ledger, known = world.known_features()
    found = world.problems(ledger, known)
    print(f"{len(known)} features, {len(ledger.entries)} in the ledger, {len(found)} problems")
    for each in found:
        print(f"  {each}")
    return 1 if found else 0


def _propose(options: argparse.Namespace) -> int:
    in_use = Authored(options.authored_dir).root / "registration"
    if options.into.resolve() == in_use.resolve():
        raise AuthoredError(f"{in_use} is for areas in use: propose into another directory")
    world = _world(options)
    for tile in world.tiles:
        target = options.into / f"{tile.os_name}.geojson"
        proposal = world.propose_shifts(tile)
        registration.write(target, proposal)
        print(f"{tile.os_name}:")
        for line in registration.describe(proposal):
            print(f"  {line}")
        print(f"wrote {target}: review it, then use `accept`")
    return 0


def _propose_singles(options: argparse.Namespace) -> int:
    world = _world(options)
    for tile in world.tiles:
        found = world.propose_singles(tile)
        target = options.into / f"{tile.os_name}.json"
        # One that is in use stays as it is, unless it is out again.
        new = {each["feature"] for each in found}
        in_use = Authored(options.authored_dir).root / "building-shifts" / target.name
        kept = load_json(in_use)["buildings"] if in_use.is_file() else []
        found += [each for each in kept if each["feature"] not in new]
        found.sort(key=lambda each: str(each["feature"]))
        registration.write(target, {"buildings": found})
        print(f"{tile.os_name}: {len(new)} proposed, {len(found)} in all; wrote {target}")
    return 0


def _accept(options: argparse.Namespace) -> int:
    target, changes = registration.accept(
        options.proposal, Authored(options.authored_dir), overwrite=options.replace
    )
    for line in changes or ["nothing changed"]:
        print(line)
    if changes:
        print(f"wrote {target}: run `pnpm fix` before committing it")
    return 0
