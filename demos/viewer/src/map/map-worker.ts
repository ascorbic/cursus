import { World } from "@ascorbic/cursus/data";
import { MapEngine } from "./engine.ts";
import type { FromWorker, ToWorker } from "./messages.ts";

/** The part of a worker's global scope used here; the DOM types describe a window. */
interface WorkerScope {
	addEventListener(type: "message", listener: (event: MessageEvent<ToWorker>) => void): void;
	postMessage(message: FromWorker): void;
}

const scope = globalThis as unknown as WorkerScope;
let engine: MapEngine | undefined;

scope.addEventListener("message", ({ data }) => {
	if (data.type === "start") {
		engine = new MapEngine(new World(data.manifest, data.baseUrl), data.still);
		return;
	}
	if (!engine) return;
	switch (data.type) {
		case "canvas":
			return engine.setCanvas(data.map, data.canvas);
		case "view":
			return engine.setView(data.map, data.view, data.ratio, data.viewer);
		case "hide":
			return engine.hide(data.map);
		case "pick":
			return scope.postMessage({
				type: "picked",
				id: data.id,
				picked: engine.pick(data.map, data.at),
			});
		case "stats":
			return scope.postMessage({ type: "stats", id: data.id, stats: engine.stats });
		case "land": {
			const { id } = data;
			void engine.land(data.spot).then((spot) => scope.postMessage({ type: "landing", id, spot }));
		}
	}
});
