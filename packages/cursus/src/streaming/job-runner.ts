import {
	type JobRequest,
	type JobResponse,
	runJob,
	type TerrainJobName,
	type TerrainJobs,
} from "./jobs.ts";

/** Runs terrain jobs. Implementations may take ownership of `transfer`. */
export interface JobRunner {
	run<Name extends TerrainJobName>(
		name: Name,
		input: TerrainJobs[Name]["input"],
		transfer?: Transferable[],
	): Promise<TerrainJobs[Name]["output"]>;
	dispose(): void;
}

/** Runs jobs on the calling thread, for tests and scripts. */
export class InlineJobRunner implements JobRunner {
	async run<Name extends TerrainJobName>(
		name: Name,
		input: TerrainJobs[Name]["input"],
	): Promise<TerrainJobs[Name]["output"]> {
		return runJob({ name, input } as JobRequest).output;
	}

	dispose(): void {}
}

export interface WorkerJobRunnerOptions {
	/** Defaults to 2, or 1 on machines with fewer than 4 logical processors. */
	workers?: number;
	/** Starts a worker that runs `@ascorbic/cursus/worker`. */
	createWorker?: () => Worker;
}

interface Waiting {
	worker: number;
	resolve(output: never): void;
	reject(error: Error): void;
}

/** Spreads jobs over a few web workers, giving each job to the least busy. */
export class WorkerJobRunner implements JobRunner {
	readonly #workers: Worker[] = [];
	readonly #load: number[] = [];
	readonly #waiting = new Map<number, Waiting>();
	#nextId = 0;
	#disposed = false;

	constructor(options: WorkerJobRunnerOptions = {}) {
		const count = options.workers ?? (navigator.hardwareConcurrency < 4 ? 1 : 2);
		const create =
			options.createWorker ??
			(() => new Worker(new URL("./worker.js", import.meta.url), { type: "module" }));
		for (let k = 0; k < count; k++) {
			const worker = create();
			worker.addEventListener("message", (event: MessageEvent<JobResponse>) => {
				this.#settle(event.data);
			});
			worker.addEventListener("error", (event) => {
				this.#failWorker(k, new Error(`A terrain worker failed: ${event.message}`));
			});
			this.#workers.push(worker);
			this.#load.push(0);
		}
	}

	run<Name extends TerrainJobName>(
		name: Name,
		input: TerrainJobs[Name]["input"],
		transfer: Transferable[] = [],
	): Promise<TerrainJobs[Name]["output"]> {
		if (this.#disposed) return Promise.reject(new Error("The job runner has been disposed"));
		let worker = 0;
		for (let k = 1; k < this.#load.length; k++) {
			if (this.#load[k]! < this.#load[worker]!) worker = k;
		}
		if (this.#load[worker] === Infinity) {
			return Promise.reject(new Error("Every terrain worker has failed"));
		}
		const id = this.#nextId++;
		return new Promise((resolve, reject) => {
			this.#waiting.set(id, { worker, resolve, reject });
			this.#load[worker]!++;
			this.#workers[worker]!.postMessage({ id, name, input }, transfer);
		});
	}

	dispose(): void {
		this.#disposed = true;
		for (const worker of this.#workers) worker.terminate();
		for (const waiting of this.#waiting.values()) {
			waiting.reject(new Error("The job runner has been disposed"));
		}
		this.#waiting.clear();
	}

	#settle(response: JobResponse): void {
		const waiting = this.#waiting.get(response.id);
		if (!waiting) return;
		this.#waiting.delete(response.id);
		this.#load[waiting.worker]!--;
		if ("error" in response) waiting.reject(new Error(response.error));
		else waiting.resolve(response.output as never);
	}

	#failWorker(worker: number, error: Error): void {
		for (const [id, waiting] of this.#waiting) {
			if (waiting.worker !== worker) continue;
			this.#waiting.delete(id);
			waiting.reject(error);
		}
		// A worker whose script failed to load never answers, so stop using it.
		this.#load[worker] = Infinity;
	}
}
