// XPIN-02 — CORE pin freshness check is warning-only (owner directive 2026-12-26):
// always exit 0 and name the status. Runs the old / new / missing-data suite on a synthetic CORE.
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("XPIN-02 warn-only CORE pin freshness", () => {
	it("old / new / missing cases (15) pass", () => {
		const r = spawnSync("bash", ["scripts/ci/test-core-pin-freshness-warn.sh"], { encoding: "utf8" });
		expect(r.stdout).toContain("TOTAL pass=15 fail=0");
		expect(r.status).toBe(0);
	});
	it("workflow and script stay warning-only (not fail-closed)", () => {
		const wf = readFileSync(".github/workflows/core-pin-freshness-warn.yml", "utf8");
		expect(wf).toContain("continue-on-error: true");
		expect(wf).toMatch(/permissions:\n {2}contents: read\n/);
		const sh = readFileSync("scripts/ci/core-pin-freshness-warn.sh", "utf8");
		expect(sh).not.toMatch(/\bexit [1-9]/);
	});
	it("trust's core-pin.json agrees with ci.yml (PIN_JSON path)", () => {
		const r = spawnSync("bash", ["scripts/ci/core-pin-freshness-warn.sh"], {
			encoding: "utf8",
			env: { ...process.env, PIN_JSON: "contracts/core-pin.json", CORE_DIR: "" },
		});
		expect(r.status).toBe(0);
		expect(r.stdout.trim().split("\n").at(-1)).toBe("XPIN02_STATUS=MISSING_CORE");
	});
});
