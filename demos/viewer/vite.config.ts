import { resolve } from "node:path";
import { cloudflare } from "@cloudflare/vite-plugin";
import { defineConfig } from "vite-plus";
import { worldServer } from "./world-server.ts";

// Published data to serve at /world/, relative to the root of the repository.
// The default is what `pnpm --filter @ascorbic/cursus generate-world` writes.
const root = resolve(import.meta.dirname, "../..");
const directory = resolve(root, process.env.CURSUS_WORLD_DIR ?? "data/synthetic");

export default defineConfig(({ command, isPreview, mode }) => {
	// In "worker" mode the Worker serves /world/ from the simulated bucket. Otherwise the dev and
	// preview servers answer first, from the directory, and the dev server does not run the Worker.
	const useBucket = mode === "worker";
	const useWorker = useBucket || command === "build" || isPreview;
	return {
		plugins: [
			!useBucket && worldServer(directory),
			// Never connects to a Cloudflare account.
			useWorker && cloudflare({ remoteBindings: false }),
		],
		// One copy of three.js, shared with the package.
		resolve: { dedupe: ["three"] },
		worker: { format: "es" },
		build: {
			target: "es2024",
			// three.js and the physics engine are large, and needed from the start.
			chunkSizeWarningLimit: 6000,
		},
	};
});
