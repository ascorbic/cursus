import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./worker/index.ts" with { type: "cf-worker" };

export default defineConfig({
	worker: {
		name: "cursus-viewer",
		entrypoint,
		compatibilityDate: "2026-12-17",
		// One public address. Cloudflare creates the DNS record and certificate on deploy.
		domains: ["cursus.mk.gg"],
		workersDev: false,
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
