import { defineConfig } from "vite-plus";

const ignorePatterns = [
	"**/dist/**",
	"**/.cloudflare/**",
	"**/.wrangler/**",
	"data/**",
	".claude/worktrees/**",
	"**/.venv/**",
	"**/__pycache__/**",
	"**/.mypy_cache/**",
	"**/.pytest_cache/**",
	"**/.ruff_cache/**",
	// Published files, named by the hash of their contents. The pipeline writes them.
	"packages/cursus/test/fixtures/**",
];

export default defineConfig({
	test: {
		projects: [
			{
				extends: true,
				// The package's source, so that tests of the viewer do not need it to be built first.
				resolve: {
					alias: [
						{
							find: /^@ascorbic\/cursus\/(\w+)$/,
							replacement: `${import.meta.dirname}/packages/cursus/src/$1.ts`,
						},
					],
				},
				test: {
					name: "node",
					exclude: [
						"**/node_modules/**",
						"**/dist/**",
						"**/.venv/**",
						// Agent worktrees are whole copies of the repository; their tests are not this checkout's.
						".claude/worktrees/**",
						// Run in workerd instead, by the project below.
						"demos/viewer/worker/**",
					],
				},
			},
			"demos/viewer/worker/vite.config.ts",
		],
	},
	lint: {
		ignorePatterns,
		options: {
			typeAware: true,
			typeCheck: true,
		},
	},
	fmt: {
		useTabs: true,
		ignorePatterns: [...ignorePatterns, "**/CHANGELOG.md"],
	},
});
