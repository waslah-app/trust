/**
 * Review notes 121-N1 / 121-N2: the CLI's operator-facing behaviour.
 *  - a configured repository with no --root, or a --root path that does not
 *    exist: one diagnostic line on stderr, exit 1, no stack trace;
 *  - --json carries `ignoredRoots`, so the evidence file says which roots were
 *    passed but not read.
 */
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { rootFailure } from "../../tools/schema-drift/drift.mjs";

const cli = join(__dirname, "../../tools/schema-drift/drift.mjs");
const run = (args: string[]) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });

describe("schema-drift CLI (121-N1, 121-N2)", () => {
  it("a configured repository without --root: one line, exit 1, no stack trace", async () => {
    const d = await mkdtemp(join(tmpdir(), "drift-cli-"));
    const r = run(["--root", `core=${d}`, "--root", `trust=${d}`]);
    expect(r.status).toBe(1);
    const lines = r.stderr.trim().split("\n");
    expect(lines).toEqual(["schema-drift: FAIL (fail-closed): no --root for configured repositories: move-pro"]);
    expect(r.stderr).not.toMatch(/\n\s+at |Node\.js v/);
  });

  it("a --root path that does not exist: one line naming it, exit 1", async () => {
    const d = await mkdtemp(join(tmpdir(), "drift-cli-"));
    const missing = join(d, "nope");
    const r = run(["--root", `core=${d}`, "--root", `move-pro=${missing}`, "--root", `trust=${d}`]);
    expect(r.status).toBe(1);
    expect(r.stderr.trim().split("\n")).toEqual([`schema-drift: FAIL (fail-closed): root path not found: ${missing}`]);
  });

  it("--json records ignoredRoots (a root passed but not in tables.json)", async () => {
    const d = await mkdtemp(join(tmpdir(), "drift-cli-"));
    const out = join(d, "out.json");
    run(["--root", `core=${d}`, "--root", `move=${d}`, "--root", `move-pro=${d}`, "--root", `trust=${d}`, "--json", out]);
    const j = JSON.parse(await readFile(out, "utf8"));
    expect(j.ignoredRoots).toEqual(["move"]);
    expect(Array.isArray(j.results)).toBe(true);
  });

  it("--json with no ignored root records an empty list, not a missing key", async () => {
    const d = await mkdtemp(join(tmpdir(), "drift-cli-"));
    const out = join(d, "out.json");
    run(["--root", `core=${d}`, "--root", `move-pro=${d}`, "--root", `trust=${d}`, "--json", out]);
    expect(JSON.parse(await readFile(out, "utf8")).ignoredRoots).toEqual([]);
  });

  it("123-N1: ENOENT on a file under a root is not reported as a missing root", () => {
    const enoent = (path: string, code = "ENOENT") => Object.assign(new Error(`${code}: ${path}`), { code, path });
    const roots = ["/r/core", "/r/move-pro"];
    expect(rootFailure(enoent("/r/move-pro"), roots)).toBe("schema-drift: FAIL (fail-closed): root path not found: /r/move-pro");
    expect(rootFailure(enoent("/r/core/", "ENOTDIR"), roots)).toMatch(/root path not found/);
    expect(rootFailure(enoent("/r/move-pro/0001_init.sql"), roots)).toBeNull();
    expect(rootFailure(enoent("/elsewhere"), roots)).toBeNull();
    expect(rootFailure(new Error("boom"), roots)).toBeNull();
  });
});
