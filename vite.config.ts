import { defineConfig } from "vite-plus";

const ignorePatterns = ["**/dist/**", "data/**"];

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
