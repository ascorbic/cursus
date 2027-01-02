import { describe, expect, it } from "vite-plus/test";
import { chooseFirefox } from "../scripts/choose-firefox.ts";

const inside = "Contents/MacOS/firefox";
const release = `/Applications/Firefox.app/${inside}`;
const developer = `/Applications/Firefox Developer Edition.app/${inside}`;
const nightly = `/Applications/Firefox Nightly.app/${inside}`;

describe("choosing a Firefox to look in", () => {
	it("takes the first that is not running", () => {
		expect(chooseFirefox([release, developer], [])).toBe(release);
		expect(chooseFirefox([release, developer], [release])).toBe(developer);
	});

	it("refuses if all of them are running", () => {
		expect(() => chooseFirefox([developer], [developer])).toThrow("CURSUS_FIREFOX");
		expect(() => chooseFirefox([release, developer], [developer, release])).toThrow(
			"CURSUS_FIREFOX",
		);
	});

	it("knows one by any of the programs inside it", () => {
		const helper =
			"/Applications/Firefox Nightly.app/Contents/MacOS/gpu-helper.app/Contents/MacOS/GPU Helper";
		expect(() => chooseFirefox([nightly], [helper])).toThrow("running");
	});

	it("does not mistake another application for it", () => {
		expect(chooseFirefox([release], [developer])).toBe(release);
	});

	it("says so if there is none", () => {
		expect(() => chooseFirefox([], [])).toThrow("No Firefox was found");
	});
});
