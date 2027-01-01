import { defineConfig } from "vite-plus";

export default defineConfig({
	pack: {
		entry: "src/index.ts",
		format: "esm",
		dts: true,
		// Keep .js/.d.ts output, which is what the package's exports point at.
		fixedExtension: false,
	},
});
