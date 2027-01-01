import { defineConfig } from "vite-plus";

const ignorePatterns = [
	"**/dist/**",
	"data/**",
	".claude/worktrees/**",
	"**/.venv/**",
	"**/__pycache__/**",
	"**/.mypy_cache/**",
	"**/.pytest_cache/**",
	"**/.ruff_cache/**",
];

export default defineConfig({
	test: {
		// Agent worktrees are whole copies of the repository; their tests are not this checkout's.
		exclude: ["**/node_modules/**", "**/dist/**", "**/.venv/**", ".claude/worktrees/**"],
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
