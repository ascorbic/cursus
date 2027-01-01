import { defineConfig } from "vite-plus";

export default defineConfig({
	pack: {
		entry: [
			"src/index.ts",
			"src/data.ts",
			"src/streaming.ts",
			"src/rendering.ts",
			"src/physics.ts",
			// Started by URL from streaming, so it must be a file next to it.
			"src/worker.ts",
		],
		format: "esm",
		dts: true,
		// Keep .js/.d.ts output, which is what the package's exports point at.
		fixedExtension: false,
	},
});
