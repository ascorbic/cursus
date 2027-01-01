import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { defineConfig } from "vite-plus";

// Tests for the Worker, which run inside workerd with the bindings and compatibility
// settings from cloudflare.config.ts. The root vite.config.ts includes this project.
export default defineConfig({
	plugins: [
		cloudflareTest({
			config: "../cloudflare.config.ts",
			// Stands in for the built viewer, so that the tests do not need a build.
			miniflare: { assets: { directory: "./test/assets", binding: "ASSETS" } },
		}),
	],
	test: { name: "worker" },
});
