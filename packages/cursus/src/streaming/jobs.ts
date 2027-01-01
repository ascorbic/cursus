import { decodeSamples, type DecodedSamples, type TileLayout } from "../data/tile.ts";
import { buildTerrainMesh, type TerrainMeshData, type TerrainMeshInput } from "./terrain-mesh.ts";

/** Work that can run off the main thread, with the type of each result. */
export interface TerrainJobs {
	decode: { input: { buffer: ArrayBuffer; layout: TileLayout }; output: DecodedSamples };
	mesh: { input: TerrainMeshInput; output: TerrainMeshData };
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
	if (job.name === "decode") {
		const output = decodeSamples(job.input.buffer, job.input.layout);
		return { output, transfer: [output.samples.buffer] };
	}
	const output = buildTerrainMesh(job.input);
	const transfer = [output.heights.buffer, output.normals.buffer];
	if (output.index) transfer.push(output.index.buffer);
	return { output, transfer };
}
