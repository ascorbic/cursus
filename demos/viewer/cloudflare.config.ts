import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "cursus-viewer",
		entrypoint,
		compatibilityDate: "2026-12-17",
		// One public address. Cloudflare creates the DNS record and certificate on deploy.
		domains: ["cursus.mk.gg"],
		workersDev: false,
		// Keeps World's responses at the edge, as their CDN-Cache-Control headers say. The default
		// entrypoint is not cached: it must check each request before the cache is consulted.
		cache: {
			enabled: true,
			// Keep files across deployments, since most are immutable. To discard every cached
			// response, deploy once with this set to false.
			crossVersionCache: true,
		},
		exports: {
			default: exports.worker({ cache: { enabled: false } }),
			World: exports.worker({ cache: { enabled: true } }),
		},
		assets: {
			notFoundHandling: "single-page-application",
			// The Worker adds headers to every response, and must see /world/ first.
			runWorkerFirst: true,
		},
		env: {
			ASSETS: bindings.assets(),
			// Private bucket. The Worker serves only the objects under public/.
			BUCKET: bindings.r2({
				name: "cursus-data",
				dev: {
					// Not secrets: these only open the simulated bucket, for scripts/seed-bucket.ts.
					experimentalS3Credentials: { accessKeyId: "local", secretAccessKey: "local" },
				},
			}),
		},
		observability: {
			enabled: true,
		},
	},
});
