import { defineConfig } from "vite-plus";

const ignorePatterns = [
	"**/dist/**",
	"data/**",
	"**/.venv/**",
	"**/__pycache__/**",
	"**/.mypy_cache/**",
	"**/.pytest_cache/**",
	"**/.ruff_cache/**",
];

export default defineConfig({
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
