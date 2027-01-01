import { type JobRequest, type JobResponse, runJob } from "./streaming/jobs.ts";

/** The part of a worker's global scope used here; the DOM types describe a window. */
interface WorkerScope {
	addEventListener(type: "message", listener: (event: MessageEvent<JobRequest>) => void): void;
	postMessage(message: JobResponse, transfer?: Transferable[]): void;
}

const scope = globalThis as unknown as WorkerScope;

scope.addEventListener("message", (event) => {
	const { id } = event.data;
	try {
		const { output, transfer } = runJob(event.data);
		scope.postMessage({ id, output }, transfer);
	} catch (error) {
		scope.postMessage({ id, error: error instanceof Error ? error.message : String(error) });
	}
});
