import { describe, expect, it } from "vite-plus/test";
import cursus from "../src/index.ts";

describe("cursus", () => {
	it("has a default export", () => {
		expect(cursus).toBeDefined();
	});
});
