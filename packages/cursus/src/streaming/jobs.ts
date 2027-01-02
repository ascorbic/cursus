import type { ShrubDetail } from "./shrubs.ts";
import { type BackdropLayout, decodeBackdrop } from "../data/backdrop.ts";
import {
	TileDecodeError,
	decodeSamples,
	type DecodedSamples,
	type TileLayout,
} from "../data/tile.ts";
import type { TreeKinds } from "../data/manifest.ts";
import { decodeTrees, type TreeChunk } from "../data/trees.ts";
import {
	type BlockRecord,
	type BuildingRecord,
	decodeVectors,
	type VectorChunk,
	type WayRecord,
} from "../data/vectors.ts";
import type { BackdropGrid } from "../data/manifest.ts";
import { type BeyondData, decodeBeyondLines } from "../data/land-beyond.ts";
import type { BackdropData } from "./backdrop.ts";
import { buildBackdropMesh } from "./backdrop-mesh.ts";
import { buildBeyondLines } from "./beyond-lines.ts";
import { buildWaterMesh, type WaterLattice, type WaterMeshData } from "./water-mesh.ts";
import { type BeyondPictureInput, buildBeyondPicture } from "./beyond-picture.ts";
import {
	type BarrierDetail,
	type BarrierDetailInput,
	type BarrierMeshData,
	buildBarrierDetail,
	buildBarrierMesh,
	buildGardenMeshes,
} from "./barrier-mesh.ts";
import { buildDetailTextures } from "./detail-textures.ts";
import { buildGroundCover, buildShrubs, type CoverData, type CoverInput } from "./ground-cover.ts";
import {
	buildGroundSurfaces,
	type GroundSurfaceInput,
	type GroundSurfaces,
} from "./ground-surfaces.ts";
import { buildTraitPicture, type TraitPictureInput } from "./ground-traits.ts";
import { type BarrierPlan, isGarden, planBarriers } from "./hedge-styles.ts";
import { buildHouseMesh, type HouseMeshData } from "./house-mesh.ts";
import { buildHouseTextures } from "./house-textures.ts";
import { buildPlainRoads, type PlainRoadInput, type RoadMeshData } from "./road-mesh.ts";
import { buildSoftStones, type SoftStoneData } from "./soft-stones.ts";
import { buildSolidMesh, type SolidMeshData } from "./solid-mesh.ts";
import { buildContact, type ContactInput } from "./stone-contact.ts";
import { swardSheet } from "./sward.ts";
import { buildTerrainMesh, type TerrainMeshData, type TerrainMeshInput } from "./terrain-mesh.ts";
import { buildTreeLayout, type TreeLayout, type TreeLayoutInput } from "./tree-forms.ts";
import { buildTreeInstances, type TreeInstances } from "./tree-instances.ts";
import { buildTreeKit, type TreeKit, type TreeKitInput } from "./tree-textures.ts";

/** A chunk's features, and its buildings and blocks ready to draw. */
export interface VectorChunkData {
	records: VectorChunk;
	mesh: SolidMeshData | undefined;
	/** Its hedges and walls, ready to draw. */
	barriers: BarrierMeshData | undefined;
	/** The boundaries of gardens, in squares. */
	gardens: BarrierMeshData[];
	/** What is made up about them, for what is drawn near the viewer. */
	plan: BarrierPlan;
	/** Its water. */
	water: WaterMeshData | undefined;
}

/** A chunk's trees, and the same ready to draw. */
export interface TreeChunkData {
	trees: TreeChunk;
	/** What the codes in `trees.kind` mean, if the world says. */
	kinds?: TreeKinds | undefined;
	instances: TreeInstances | undefined;
}

/** Work that can run off the main thread, with the type of each result. */
export interface TerrainJobs {
	decode: { input: { buffer: ArrayBuffer; layout: TileLayout }; output: DecodedSamples };
	mesh: { input: TerrainMeshInput; output: TerrainMeshData };
	vectors: {
		input: { buffer: ArrayBuffer; chunkSize: number; lattice?: WaterLattice | undefined };
		output: VectorChunkData;
	};
	trees: {
		input: { buffer: ArrayBuffer; kinds?: TreeKinds | undefined };
		output: TreeChunkData;
	};
	backdrop: {
		input: {
			edge: ArrayBuffer;
			land: ArrayBuffer;
			layout: BackdropLayout;
			cover?: {
				near: ArrayBuffer;
				far: ArrayBuffer;
				grids: { near: BackdropGrid; far: BackdropGrid };
			};
			lines?: ArrayBuffer;
		};
		output: BackdropData;
	};
	"beyond-picture": { input: BeyondPictureInput; output: Uint8Array<ArrayBuffer> };
	cover: { input: CoverInput; output: CoverData | undefined };
	shrubs: { input: CoverInput; output: ShrubDetail | undefined };
	surfaces: { input: GroundSurfaceInput; output: GroundSurfaces };
	"plain-roads": { input: PlainRoadInput; output: RoadMeshData | undefined };
	stones: {
		input: { blocks: BlockRecord[]; chunkSize: number };
		output: SoftStoneData | undefined;
	};
	houses: {
		input: { buildings: BuildingRecord[]; ways: WayRecord[]; chunkSize: number };
		output: HouseMeshData | undefined;
	};
	"house-textures": { input: { size: number }; output: Uint8Array<ArrayBuffer> };
	"barrier-detail": { input: BarrierDetailInput; output: BarrierDetail | undefined };
	contact: { input: ContactInput; output: Uint8Array<ArrayBuffer> };
	"detail-textures": { input: { size: number }; output: Uint8Array<ArrayBuffer> };
	traits: { input: TraitPictureInput; output: Uint8Array<ArrayBuffer> };
	"sward-sheet": { input: undefined; output: Uint8Array<ArrayBuffer> };
	"tree-kit": { input: TreeKitInput; output: TreeKit };
	"tree-layout": { input: TreeLayoutInput; output: TreeLayout | undefined };
}

export type TerrainJobName = keyof TerrainJobs;

export type JobRequest = {
	[Name in TerrainJobName]: { id: number; name: Name; input: TerrainJobs[Name]["input"] };
}[TerrainJobName];

export type JobResponse =
	| { id: number; output: TerrainJobs[TerrainJobName]["output"] }
	| { id: number; error: string };

/** Runs a job and lists the buffers in its result that can be transferred. */
export function runJob(request: Pick<JobRequest, "name" | "input">): {
	output: TerrainJobs[TerrainJobName]["output"];
	transfer: ArrayBuffer[];
} {
	const job = request as JobRequest;
	switch (job.name) {
		case "decode": {
			const output = decodeSamples(job.input.buffer, job.input.layout);
			return { output, transfer: [output.samples.buffer] };
		}
		case "mesh": {
			const output = buildTerrainMesh(job.input);
			const transfer = [output.heights.buffer, output.normals.buffer, output.blocks.buffer];
			if (output.index) transfer.push(output.index.buffer);
			if (output.ground) transfer.push(output.ground.buffer);
			return { output, transfer };
		}
		case "vectors": {
			const records = decodeVectors(job.input.buffer);
			const mesh = buildSolidMesh(records, job.input.chunkSize);
			const plan = planBarriers(records);
			const standing = records.barriers.flatMap((each, k) => (isGarden(each) ? [] : [k]));
			const barriers = buildBarrierMesh(
				standing.map((k) => records.barriers[k]!),
				{ hedges: standing.map((k) => plan.hedges[k]), gates: [] },
			);
			const gardens = buildGardenMeshes(records.barriers, plan);
			const { lattice } = job.input;
			const water = lattice && buildWaterMesh(records.waters, lattice);
			const transfer = [
				...(mesh ? [mesh.positions, mesh.surfaces, mesh.index] : []),
				...(water ? [water.positions, water.looks, water.index] : []),
				...[...(barriers ? [barriers] : []), ...gardens].flatMap((each) => [
					each.positions,
					each.surfaces,
					each.looks,
					each.near,
					each.far,
				]),
			].map(({ buffer }) => buffer);
			return { output: { records, mesh, barriers, gardens, plan, water }, transfer };
		}
		case "backdrop": {
			const { edge, land, layout, cover, lines } = job.input;
			const backdrop = decodeBackdrop(edge, land, layout);
			const grid = (name: "near" | "far") => {
				if (!cover) return undefined;
				const { spacing, start, columns, rows } = cover.grids[name];
				const codes = new Uint8Array(cover[name]);
				if (codes.length !== columns * rows) {
					throw new TileDecodeError(`The ${name} ground of the backdrop is the wrong size`);
				}
				return { spacing, start, columns, rows, codes };
			};
			const [near, far] = [grid("near"), grid("far")];
			const beyond: BeyondData = {
				backdrop,
				...(near && { near }),
				...(far && { far }),
				lines: lines ? decodeBeyondLines(lines) : [],
			};
			const ribbons = buildBeyondLines(beyond);
			const output = { ...buildBackdropMesh(backdrop), lines: ribbons, beyond };
			return {
				output,
				transfer: [
					...output.sides.flatMap(({ positions, normals, index }) => [positions, normals, index]),
					...(ribbons ? [ribbons.positions, ribbons.normals, ribbons.grounds, ribbons.index] : []),
					...[near, far].flatMap((each) => (each ? [each.codes] : [])),
					backdrop.edge,
					backdrop.land,
				].map(({ buffer }) => buffer),
			};
		}
		case "beyond-picture": {
			const output = buildBeyondPicture(job.input);
			return { output, transfer: [output.buffer] };
		}
		case "cover": {
			const output = buildGroundCover(job.input);
			const transfer = output
				? [output.feet, output.ground, output.kinds, output.slopes, output.counts]
				: [];
			return { output, transfer: transfer.map(({ buffer }) => buffer) };
		}
		case "surfaces": {
			const output = buildGroundSurfaces(job.input);
			const { pictures, strokes, setting, yards } = output;
			const transfer = [pictures, strokes, setting.edge, setting.woods];
			if (setting.splay) transfer.push(setting.splay);
			if (yards) transfer.push(yards);
			const shapes = output.pavements ? Object.values(output.pavements) : [];
			return { output, transfer: [...transfer, ...shapes].map(({ buffer }) => buffer) };
		}
		case "plain-roads": {
			const output = buildPlainRoads(job.input);
			const transfer = output ? Object.values(output).map(({ buffer }) => buffer) : [];
			return { output, transfer };
		}
		case "stones": {
			const output = buildSoftStones(job.input.blocks, job.input.chunkSize);
			const transfer = output
				? [output.positions, output.surfaces, output.places, output.index]
				: [];
			return { output, transfer: transfer.map(({ buffer }) => buffer) };
		}
		case "houses": {
			const { buildings, ways, chunkSize } = job.input;
			const output = buildHouseMesh(buildings, ways, chunkSize);
			const { positions, normals, places, fabrics, openings, index } = output ?? {};
			const transfer = [positions, normals, places, fabrics, openings, index];
			return { output, transfer: transfer.flatMap((each) => (each ? [each.buffer] : [])) };
		}
		case "house-textures": {
			const output = buildHouseTextures(job.input.size);
			return { output, transfer: [output.buffer] };
		}
		case "shrubs":
		case "barrier-detail": {
			const output = job.name === "shrubs" ? buildShrubs(job.input) : buildBarrierDetail(job.input);
			const transfer = [output?.leaves, output?.pieces].flatMap((part) =>
				part ? [part.columns.first, part.columns.second, part.columns.look] : [],
			);
			return { output, transfer: transfer.map(({ buffer }) => buffer) };
		}
		case "contact": {
			const output = buildContact(job.input);
			return { output, transfer: [output.buffer] };
		}
		case "detail-textures": {
			const output = buildDetailTextures(job.input.size);
			return { output, transfer: [output.buffer] };
		}
		case "traits": {
			const output = buildTraitPicture(job.input);
			return { output, transfer: [output.buffer] };
		}
		case "sward-sheet": {
			// A copy, as the worker goes on using its own.
			const output = swardSheet().slice();
			return { output, transfer: [output.buffer] };
		}
		case "tree-kit": {
			const output = buildTreeKit(job.input);
			const { models, leaves, cards } = output;
			const arrays = models.flatMap((model) => [
				model.centres,
				model.corners,
				model.normals,
				model.uvs,
				model.index,
			]);
			const transfer = [...arrays, leaves, cards.looks, cards.normals].map(({ buffer }) => buffer);
			return { output, transfer };
		}
		case "tree-layout": {
			const output = buildTreeLayout(job.input);
			const transfer = output
				? [output.feet, output.shapes, output.looks, output.woods].map(({ buffer }) => buffer)
				: [];
			return { output, transfer };
		}
		case "trees": {
			const { buffer, kinds } = job.input;
			const trees = decodeTrees(buffer);
			const instances = buildTreeInstances(trees, kinds);
			return {
				output: { trees, kinds, instances },
				transfer: instances ? [instances.feet.buffer, instances.shapes.buffer] : [],
			};
		}
	}
}
