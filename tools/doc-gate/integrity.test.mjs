// Tests for the doc-gate integrity verifier. Identical in every Wasla repository.
// Run: node --test tools/doc-gate/
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import {
	sha256,
	stripYamlComments,
	jobNames,
	nameCouldBe,
	forgingPermissions,
	validatePins,
	evaluateStatic,
	evaluateDynamic,
	verdict,
	PINS_PATH,
	actionRefViolations,
	VERIFIER_PATHS,
	headResolution,
	publishPlan,
	mergeGroupRef,
	expectedGateEvent,
	main,
	APP_VERDICT_CHECK,
	VERDICT_WORKFLOW,
	isVerdictRun,
	judgedBase,
	genuineKey,
	fenceOf,
	fenceDecision,
	appVerdictPlan,
	trustedWorkflowViolations,
} from "./integrity.mjs";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..", "..");
const GATE = ".github/workflows/doc-gate.yml";
const VERIFIER = ".github/workflows/doc-gate-integrity.yml";
const CI = ".github/workflows/ci.yml";
const GOOD =
	"name: doc-gate\non: pull_request\njobs:\n  doc-gate:\n    runs-on: x\n";
const PINS = {
	pinned: { [GATE]: [sha256(GOOD)], [VERIFIER]: [sha256("v")] },
	genuine: { workflow: GATE, checks: ["doc-gate", "doc-gate-selftest"] },
	protectedNames: ["doc-gate", "doc-gate-selftest", "doc-gate-integrity", "doc-gate-verdict"],
	verdictCheck: "doc-gate-integrity",
	ciRequired: { workflow: CI, checks: ["CI one", "CI two"] },
};
const untouched = {
	[GATE]: { touched: false, base: GOOD, mergeBase: GOOD, head: GOOD },
	[VERIFIER]: { touched: false, base: "v", mergeBase: "v", head: "v" },
};

// ── parsing ──
test("jobNames: ids, explicit names, quoting, comments, any indentation", () => {
	const y =
		"name: w\njobs:\n    a:\n        name: \"doc-gate\"   # c\n        steps: []\n    'b-c':\n        runs-on: x\n    d: { name: inline, runs-on: x }\non: push\n";
	assert.deepEqual(
		jobNames(y).map((j) => [j.id, j.name]),
		[
			["a", "doc-gate"],
			["b-c", "b-c"],
			["d", "inline"],
		],
	);
});
test("jobNames: nested `name:` of a step is not the job name", () => {
	const y =
		"jobs:\n  build:\n    steps:\n      - name: doc-gate\n        run: true\n";
	assert.deepEqual(
		jobNames(y).map((j) => j.name),
		["build"],
	);
});
test("jobNames: flow-style jobs and block-scalar names are treated as unknown (fail-closed)", () => {
	assert.equal(jobNames("jobs: { x: { runs-on: y } }\n")[0].name, "${{ * }}");
	assert.equal(
		jobNames("jobs:\n  x:\n    name: >-\n      doc-gate\n")[0].name,
		"${{ * }}",
	);
});
test("stripYamlComments keeps # inside quotes", () => {
	assert.equal(stripYamlComments("a: '#x' # y"), "a: '#x'");
});
test("nameCouldBe: literal, case, expressions", () => {
	assert.ok(nameCouldBe("doc-gate", "doc-gate"));
	assert.ok(nameCouldBe("Doc-Gate", "doc-gate"));
	assert.ok(nameCouldBe("${{ matrix.n }}", "doc-gate"));
	assert.ok(nameCouldBe("doc-${{ x }}", "doc-gate"));
	assert.ok(!nameCouldBe("doc-gate-selftest", "doc-gate"));
	assert.ok(!nameCouldBe("${{ inputs.mode }} on production", "doc-gate"));
	assert.ok(!nameCouldBe("verify gate integrity", "doc-gate-integrity"));
});
test("forgingPermissions: block, flow, write-all; ignores comments and read", () => {
	assert.equal(
		forgingPermissions("permissions:\n  statuses: write\n").length,
		1,
	);
	assert.equal(
		forgingPermissions("permissions: { checks: write }\n").length,
		1,
	);
	assert.equal(forgingPermissions("permissions: write-all\n").length, 1);
	assert.equal(
		forgingPermissions(
			"# checks: write\npermissions:\n  checks: read\n  contents: write\n",
		).length,
		0,
	);
});

// ── static verdicts ──
test("untouched pinned workflow + clean workflows → pass", () => {
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: untouched,
		workflows: { "ci.yml": "jobs:\n  test:\n    runs-on: x\n" },
	});
	assert.deepEqual(r.errors, []);
});
test("PROBE: PR edits doc-gate.yml to always pass → fail (hash not pre-approved)", () => {
	const evil = GOOD + "    steps:\n      - run: exit 0\n";
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: {
			...untouched,
			[GATE]: { touched: true, head: evil, base: GOOD, mergeBase: GOOD },
		},
		workflows: {},
	});
	assert.match(r.errors.join("\n"), /not pre-approved/);
});
test("PR changes doc-gate.yml to a pre-approved hash → pass (two-step change)", () => {
	const next = GOOD + "# v2\n";
	const pins = {
		...PINS,
		pinned: { ...PINS.pinned, [GATE]: [sha256(GOOD), sha256(next)] },
	};
	const r = evaluateStatic({
		pins,
		pinnedState: {
			...untouched,
			[GATE]: { touched: true, head: next, base: GOOD, mergeBase: GOOD },
		},
		workflows: {},
	});
	assert.deepEqual(r.errors, []);
});
test("pre-approved change but base moved since branch point → fail (rebase)", () => {
	const next = GOOD + "# v2\n";
	const pins = {
		...PINS,
		pinned: {
			...PINS.pinned,
			[GATE]: [sha256(GOOD), sha256(next), sha256("other")],
		},
	};
	const r = evaluateStatic({
		pins,
		pinnedState: {
			...untouched,
			[GATE]: { touched: true, head: next, base: "other", mergeBase: GOOD },
		},
		workflows: {},
	});
	assert.match(r.errors.join("\n"), /rebase/);
});
test("PR deletes doc-gate.yml → fail", () => {
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: {
			...untouched,
			[GATE]: { touched: true, head: null, base: GOOD, mergeBase: GOOD },
		},
		workflows: {},
	});
	assert.match(r.errors.join("\n"), /deleted/);
});
test("PR adds another job named doc-gate / doc-gate-integrity → fail", () => {
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: untouched,
		workflows: {
			".github/workflows/ci.yml":
				"jobs:\n  fake:\n    name: doc-gate\n    runs-on: x\n",
			".github/workflows/x.yml":
				"jobs:\n  doc-gate-integrity:\n    runs-on: x\n",
		},
	});
	assert.equal(r.errors.filter((e) => /impersonate/.test(e)).length, 2);
});
test("PR adds a workflow with statuses/checks write → fail", () => {
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: untouched,
		workflows: {
			".github/workflows/x.yml":
				"permissions:\n  statuses: write\njobs:\n  a:\n    runs-on: x\n",
		},
	});
	assert.match(r.errors.join("\n"), /forged/);
});

// ── dynamic verdicts ──

// ── the verifier's own source (verification 5) ──
const VSRC = "tools/doc-gate/integrity.mjs";
const VPOLICY = "tools/doc-gate/policy.json";
const verifierPins = {
	...PINS,
	verifier: { [VSRC]: [sha256("judge-v1")], [VPOLICY]: [sha256("policy-v1")] },
};
const verifierState = (over = {}) => ({
	...untouched,
	[VSRC]: { touched: false, base: "judge-v1", mergeBase: "judge-v1", head: "judge-v1" },
	[VPOLICY]: { touched: false, base: "policy-v1", mergeBase: "policy-v1", head: "policy-v1" },
	...over,
});

test("PROBE: weakened verifier + updated fingerprint + deleted test → fail (verifier's own source)", () => {
	const r = evaluateStatic({
		pins: verifierPins,
		pinnedState: verifierState({
			[VSRC]: {
				touched: true,
				base: "judge-v1",
				mergeBase: "judge-v1",
				head: "judge-weakened",
			},
		}),
		workflows: { [GATE]: GOOD, [VERIFIER]: "v", ".github/workflows/other.yml": "name: o\n" },
	});
	assert.ok(r.errors.length > 0);
	assert.ok(r.errors.filter((e) => /verifier's own source/.test(e)).length >= 1);
});

test("verifier source change to a pre-approved hash → pass (two-step upgrade)", () => {
	const pins = { ...verifierPins, verifier: { [VSRC]: [sha256("judge-v1"), sha256("judge-v2")], [VPOLICY]: [sha256("policy-v1")] } };
	const r = evaluateStatic({
		pins,
		pinnedState: verifierState({
			[VSRC]: { touched: true, base: "judge-v1", mergeBase: "judge-v1", head: "judge-v2" },
		}),
		workflows: { [GATE]: GOOD, [VERIFIER]: "v" },
	});
	assert.deepEqual(r.errors, []);
});

test("verifier source deleted → fail", () => {
	const r = evaluateStatic({
		pins: verifierPins,
		pinnedState: verifierState({ [VSRC]: { touched: true, deleted: true } }),
		workflows: { [GATE]: GOOD, [VERIFIER]: "v" },
	});
	assert.ok(r.errors.length > 0);
	assert.ok(r.errors.some((e) => /verifier's own source/.test(e)));
});

test("verifier map missing a component → configuration error", () => {
	const pins = { ...PINS, verifier: { [VSRC]: [sha256("judge-v1")] } };
	assert.ok(validatePins(pins).some((e) => /verifier/.test(e)));
});

test("no verifier map at all → configuration error", () => {
	assert.ok(validatePins(PINS).some((e) => /verifier/.test(e)));
});

const ok = (id, name, suite = 1) => ({
	id,
	name,
	status: "completed",
	conclusion: "success",
	app: { slug: "github-actions" },
	check_suite: { id: suite },
});
const genuineSuite = {
	1: { path: GATE, event: "pull_request", head_sha: "h".repeat(40) },
};
test("genuine successful runs → pass", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")],
		suiteRuns: genuineSuite,
		statuses: [],
	});
	assert.equal(verdict({ errors: [], notes: [] }, d).conclusion, "success");
});
test("latest genuine doc-gate failed → fail even if an older one passed", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [
			ok(1, "doc-gate"),
			{ ...ok(5, "doc-gate"), conclusion: "failure" },
			ok(2, "doc-gate-selftest"),
		],
		suiteRuns: genuineSuite,
		statuses: [],
	});
	assert.equal(verdict({ errors: [], notes: [] }, d).conclusion, "failure");
});
test("a `doc-gate` check run from another workflow → fail (impersonation)", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [
			ok(1, "doc-gate"),
			ok(2, "doc-gate-selftest"),
			ok(3, "doc-gate", 9),
		],
		suiteRuns: {
			...genuineSuite,
			9: { path: ".github/workflows/ci.yml", event: "pull_request" },
		},
		statuses: [],
	});
	assert.match(d.errors.join("\n"), /impersonation/);
});
test("a commit status named doc-gate (e.g. set by a user token) → fail", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")],
		suiteRuns: genuineSuite,
		statuses: [
			{ context: "doc-gate", state: "success", creator: { login: "someone" } },
		],
	});
	assert.match(d.errors.join("\n"), /commit status/);
});
test("no genuine run (gate workflow deleted or renamed) → fail", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [],
		suiteRuns: {},
		statuses: [],
	});
	assert.equal(d.errors.length, 2);
});
test("genuine run still in progress → pending (no success)", () => {
	const d = evaluateDynamic({
		pins: PINS,
		headSha: "h".repeat(40),
		checkRuns: [
			{ ...ok(7, "doc-gate"), status: "in_progress", conclusion: null },
			ok(2, "doc-gate-selftest"),
		],
		suiteRuns: genuineSuite,
		statuses: [],
	});
	assert.equal(verdict({ errors: [], notes: [] }, d).conclusion, null);
});

// ── 1.4.0: required CI contexts (verification 6) ──
const H40 = "h".repeat(40);
const ciSuite = { ...genuineSuite, 5: { path: CI, event: "pull_request", head_sha: H40 } };
const ciDyn = (extra = {}) =>
	evaluateDynamic({
		pins: PINS,
		headSha: H40,
		checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest"), ok(10, "CI one", 5), ok(11, "CI two", 5)],
		suiteRuns: ciSuite,
		statuses: [],
		...extra,
	});
test("required CI contexts: check runs from the pinned CI workflow on the same head → pass", () => {
	assert.deepEqual(ciDyn().errors, []);
});
test("required CI contexts: a commit status with a required CI name → fail, whoever set it", () => {
	for (const login of ["github-actions[bot]", "someone", undefined]) {
		const d = ciDyn({ statuses: [{ context: "CI one", state: "success", creator: login ? { login } : undefined }] });
		assert.match(d.errors.join("\n"), /required CI context/, String(login));
	}
});
test("required CI contexts: a status for an unrelated context is not judged", () => {
	assert.deepEqual(ciDyn({ statuses: [{ context: "something else", state: "success", creator: { login: "x" } }] }).errors, []);
});
test("required CI contexts: a check run from another workflow → fail", () => {
	const d = ciDyn({
		checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest"), ok(10, "CI one", 6)],
		suiteRuns: { ...ciSuite, 6: { path: ".github/workflows/other.yml", event: "pull_request", head_sha: H40 } },
	});
	assert.match(d.errors.join("\n"), /another source/);
});
test("required CI contexts: a check run from the CI workflow for another event → fail", () => {
	for (const event of ["push", "workflow_dispatch", "pull_request_target", "merge_group"]) {
		const d = ciDyn({
			checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest"), ok(10, "CI one", 6)],
			suiteRuns: { ...ciSuite, 6: { path: CI, event, head_sha: H40 } },
		});
		assert.match(d.errors.join("\n"), /another source/, event);
	}
});
test("required CI contexts: a check run whose run is for another head, or has no head → fail", () => {
	for (const head_sha of ["0".repeat(40), undefined]) {
		const d = ciDyn({
			checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest"), ok(10, "CI one", 6)],
			suiteRuns: { ...ciSuite, 6: { path: CI, event: "pull_request", head_sha } },
		});
		assert.match(d.errors.join("\n"), /another source/, String(head_sha));
	}
});
test("required CI contexts: an unknown suite or another app → fail", () => {
	assert.match(ciDyn({ checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest"), ok(10, "CI one", 99)] }).errors.join("\n"), /another source/);
	const other = { ...ok(10, "CI one", 5), app: { slug: "some-app" } };
	assert.match(ciDyn({ checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest"), other] }).errors.join("\n"), /not by GitHub Actions/);
});
test("required CI contexts: the pinned workflow path with a ref suffix is the same workflow", () => {
	const d = ciDyn({ suiteRuns: { ...genuineSuite, 5: { path: `${CI}@refs/pull/7/merge`, event: "pull_request", head_sha: H40 } } });
	assert.deepEqual(d.errors, []);
});
test("required CI contexts: on a merge-queue head the CI runs must come from merge_group", () => {
	const mq = { 1: { path: GATE, event: "merge_group", head_sha: H40 }, 5: { path: CI, event: "merge_group", head_sha: H40 } };
	assert.deepEqual(ciDyn({ suiteRuns: mq, gateEvent: "merge_group" }).errors, []);
	const mixed = { ...mq, 5: { path: CI, event: "pull_request", head_sha: H40 } };
	assert.match(ciDyn({ suiteRuns: mixed, gateEvent: "merge_group" }).errors.join("\n"), /another source/);
});
test("required CI contexts: a pending or failed CI job is left to the ruleset (no verdict change here)", () => {
	const pend = { ...ok(10, "CI one", 5), status: "in_progress", conclusion: null };
	const fail = { ...ok(11, "CI two", 5), conclusion: "failure" };
	const d = ciDyn({ checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest"), pend, fail] });
	assert.deepEqual(d.errors, []);
	assert.equal(d.pending, false);
});
test("required CI contexts: an unpinned workflow declaring a job with a required CI name → fail", () => {
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: untouched,
		workflows: { [GATE]: GOOD, [VERIFIER]: "v", ".github/workflows/x.yml": "on: pull_request\njobs:\n  a:\n    name: CI one\n    runs-on: x\n" },
	});
	assert.match(r.errors.join("\n"), /impersonate the protected check `CI one`/);
});
test("validatePins: ciRequired is required, its workflow pinned, and disjoint from protectedNames", () => {
	const base = { ...PINS, pinned: { ...PINS.pinned, [CI]: [sha256("c")] } };
	const { ciRequired, ...noCi } = base;
	assert.ok(validatePins(noCi).some((e) => /ciRequired/.test(e)));
	assert.ok(validatePins({ ...base, ciRequired: { workflow: CI, checks: [] } }).some((e) => /ciRequired/.test(e)));
	assert.ok(validatePins({ ...PINS }).some((e) => /ciRequired.workflow` must itself be pinned/.test(e)));
	assert.ok(validatePins({ ...base, ciRequired: { workflow: CI, checks: ["doc-gate"] } }).some((e) => /must not also be in protectedNames/.test(e)));
	assert.ok(!validatePins(base).some((e) => /ciRequired/.test(e)));
});
test("PROBE: main() looks up the run of every required CI check run and refuses a status with that name", async () => {
	const src = readFileSync(join(HERE, "integrity.mjs"), "utf8");
	assert.match(src, /const ciName = pins\.ciRequired\?\.checks\?\.includes\(cr\.name\)/);
});

// ── this repository ──
test(`${PINS_PATH}: every required CI context is a job name in the pinned CI workflow`, () => {
	const pins = JSON.parse(readFileSync(join(ROOT, PINS_PATH), "utf8"));
	const names = jobNames(readFileSync(join(ROOT, pins.ciRequired.workflow), "utf8")).map((j) => j.name);
	for (const c of pins.ciRequired.checks) assert.ok(names.includes(c), `${c} is a job of ${pins.ciRequired.workflow}`);
});
test(`${PINS_PATH}: valid, and the workflows in this tree are pinned`, () => {
	const pins = JSON.parse(readFileSync(join(ROOT, PINS_PATH), "utf8"));
	assert.deepEqual(validatePins(pins), []);
	for (const [p, list] of Object.entries(pins.pinned)) {
		assert.ok(existsSync(join(ROOT, p)), `${p} exists`);
		assert.ok(
			list.includes(sha256(readFileSync(join(ROOT, p), "utf8"))),
			`${p} content is pinned — add its sha256 to ${PINS_PATH} in an earlier PR`,
		);
	}
});
test("no workflow in this repository can impersonate a protected check or forge a result", () => {
	const pins = JSON.parse(readFileSync(join(ROOT, PINS_PATH), "utf8"));
	const dir = join(ROOT, ".github/workflows");
	const workflows = {};
	for (const f of readdirSync(dir))
		if (/\.ya?ml$/.test(f))
			workflows[`.github/workflows/${f}`] = readFileSync(join(dir, f), "utf8");
	// Pinned gate workflows are governed by verification 1 (exact sha256), not by ref format.
	const state = Object.fromEntries(
		Object.keys(pins.pinned).map((p) => [
			p,
			{
				touched: false,
				base: workflows[p],
				mergeBase: workflows[p],
				head: workflows[p],
			},
		]),
	);
	for (const p of VERIFIER_PATHS) {
		const body = readFileSync(join(ROOT, p), "utf8");
		state[p] = { touched: false, base: body, mergeBase: body, head: body };
	}
	assert.deepEqual(
		evaluateStatic({ pins, pinnedState: state, workflows }).errors,
		[],
	);
});

// ── action pinning (verification 4): negative cases that prove the check bites ──
test("actionRefViolations: moving refs, branches, digests, reusable workflows, local actions", () => {
	const D = (c) => "a".repeat(64).replace(/a/g, c);
	assert.equal(
		actionRefViolations("      - uses: actions/checkout@v4\n").length,
		1,
	);
	assert.equal(
		actionRefViolations(
			"      - uses: actions/checkout@11d5960a326750d5838078e36cf38b85af677262 # v4\n",
		).length,
		0,
	);
	assert.equal(
		actionRefViolations("      - uses: actions/setup-node@main\n").length,
		1,
	);
	assert.equal(actionRefViolations("      - uses: ./local/action\n").length, 0);
	assert.equal(
		actionRefViolations("    container:\n      image: node:20\n").length,
		1,
	);
	assert.equal(
		actionRefViolations(`    container:\n      image: node@sha256:${D("b")}\n`)
			.length,
		0,
	);
	assert.equal(
		actionRefViolations(
			"    services:\n      db:\n        image: postgres:17\n",
		).length,
		1,
	);
	assert.equal(
		actionRefViolations(
			`    services:\n      db:\n        image: postgres:17@sha256:${D("c")}\n`,
		).length,
		0,
	);
	assert.equal(
		actionRefViolations("      - uses: docker://alpine:3.19\n").length,
		1,
	);
	assert.equal(
		actionRefViolations(`      - uses: docker://alpine@sha256:${D("d")}\n`)
			.length,
		0,
	);
	assert.equal(
		actionRefViolations(
			"    uses: uxxxug/wasla-core/.github/workflows/x.yml@main\n",
		).length,
		1,
	);
	assert.equal(
		actionRefViolations(
			"    uses: uxxxug/wasla-core/.github/workflows/x.yml@3d3c42e5aac5ba805825da76410c181273ba90b1\n",
		).length,
		0,
	);
	assert.equal(
		actionRefViolations("      - uses: actions/checkout\n").length,
		1,
	);
});
test("actionRefViolations: a workflow cannot hide an unpinned ref from the verdict", () => {
	const r = evaluateStatic({
		pins: PINS,
		pinnedState: untouched,
		workflows: {
			".github/workflows/ci.yml":
				"jobs:\n  t:\n    runs-on: x\n    steps:\n      - uses: actions/checkout@v4\n",
		},
	});
	assert.ok(
		r.errors.some((e) => e.includes("تحقّق ٤")),
		"unpinned ref must fail the static verdict",
	);
});

// ── 1.2.1: head commit no longer reachable (PR rebased after its doc-gate run) ──

test("headResolution: present head → evaluate", () => {
	assert.deepEqual(
		headResolution({ headSha: "a", present: true, prNumber: 7, prHead: "b" }),
		{ evaluate: true },
	);
});

test("headResolution: unreachable head of a moved PR → failure verdict, names the new head", () => {
	const r = headResolution({ headSha: "a".repeat(40), present: false, prNumber: 7, prHead: "b".repeat(40) });
	assert.equal(r.evaluate, false);
	assert.equal(r.conclusion, "failure");
	assert.match(r.title, /superseded/);
	assert.ok(r.lines.some((l) => l.includes("b".repeat(40))));
});

test("headResolution: unreachable head with no PR ref → failure, never success", () => {
	const r = headResolution({ headSha: "a".repeat(40), present: false, prNumber: undefined, prHead: null });
	assert.equal(r.conclusion, "failure");
	assert.match(r.title, /unavailable/);
});

test("PROBE: main() on a rebased PR's old head publishes a failure verdict instead of crashing", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { execFileSync } = await import("node:child_process");
	const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	const root = mkdtempSync(join(tmpdir(), "integrity-superseded-"));
	const work = join(root, "work");
	mkdirSync(join(work, "tools/doc-gate"), { recursive: true });
	g(root, "init", "-q", "-b", "main", work);
	g(work, "config", "user.email", "t@example.invalid");
	g(work, "config", "user.name", "t");
	copyFileSync(join(HERE, "WORKFLOW_PINS.json"), join(work, "tools/doc-gate/WORKFLOW_PINS.json"));
	g(work, "add", "-A");
	g(work, "commit", "-qm", "base");
	g(work, "checkout", "-qb", "pr");
	writeFileSync(join(work, "a.txt"), "old\n");
	g(work, "add", "-A");
	g(work, "commit", "-qm", "old head");
	const oldHead = g(work, "rev-parse", "HEAD");
	g(work, "reset", "-q", "--hard", "main");
	writeFileSync(join(work, "a.txt"), "new\n");
	g(work, "add", "-A");
	g(work, "commit", "-qm", "rebased head");
	const newHead = g(work, "rev-parse", "HEAD");
	const origin = join(root, "origin.git");
	g(root, "clone", "-q", "--bare", "--no-local", work, origin);
	g(origin, "update-ref", "refs/pull/7/head", newHead);
	const clone = join(root, "clone");
	g(root, "clone", "-q", "--no-local", origin, clone);
	const logs = [];
	const orig = console.log;
	console.log = (m) => logs.push(String(m));
	let code;
	try {
		code = await main(["--dry-run", "--repo-dir", clone, "--repo", "o/r", "--pr", "7", "--head", oldHead, "--base", "main"]);
	} finally {
		console.log = orig;
	}
	assert.equal(code, 1, "failure verdict (dry-run exit 1), not a crash");
	const out = logs.join("\n");
	assert.match(out, /PR head superseded/);
	assert.ok(out.includes(newHead));
});

// ── 1.2.2: a pending verdict is never published; stale in-progress verdicts are completed ──

test("publishPlan: pending verdict publishes nothing (a missing required check blocks the same way)", () => {
	assert.deepEqual(
		publishPlan({ conclusion: null, existing: [{ id: 1, status: "in_progress", app: { slug: "github-actions" } }] }),
		{ create: false, complete: [] },
	);
});

test("publishPlan: completed verdict completes every stale GitHub Actions run of the same name", () => {
	const existing = [
		{ id: 1, status: "in_progress", app: { slug: "github-actions" } },
		{ id: 2, status: "completed", conclusion: "success", app: { slug: "github-actions" } },
		{ id: 3, status: "queued", app: { slug: "github-actions" } },
		{ id: 4, status: "in_progress", app: { slug: "some-other-app" } },
	];
	for (const conclusion of ["success", "failure"])
		assert.deepEqual(publishPlan({ conclusion, existing }), { create: true, complete: [1, 3] });
});

test("publishPlan: another app's run is never touched (it cannot be, and it is not ours to settle)", () => {
	assert.deepEqual(
		publishPlan({ conclusion: "success", existing: [{ id: 9, status: "in_progress", app: { slug: "evil" } }] }),
		{ create: true, complete: [] },
	);
});

test("PROBE: main() publishes a completed verdict and completes the stale in-progress run left on the head", async () => {
	const { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { execFileSync } = await import("node:child_process");
	const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	const root = mkdtempSync(join(tmpdir(), "integrity-stale-"));
	const work = join(root, "work");
	mkdirSync(join(work, "tools/doc-gate"), { recursive: true });
	g(root, "init", "-q", "-b", "main", work);
	g(work, "config", "user.email", "t@example.invalid");
	g(work, "config", "user.name", "t");
	copyFileSync(join(HERE, "WORKFLOW_PINS.json"), join(work, "tools/doc-gate/WORKFLOW_PINS.json"));
	g(work, "add", "-A");
	g(work, "commit", "-qm", "base");
	g(work, "checkout", "-qb", "pr");
	writeFileSync(join(work, "a.txt"), "old\n");
	g(work, "add", "-A");
	g(work, "commit", "-qm", "old head");
	const oldHead = g(work, "rev-parse", "HEAD");
	g(work, "reset", "-q", "--hard", "main");
	writeFileSync(join(work, "a.txt"), "new\n");
	g(work, "add", "-A");
	g(work, "commit", "-qm", "rebased head");
	const newHead = g(work, "rev-parse", "HEAD");
	const origin = join(root, "origin.git");
	g(root, "clone", "-q", "--bare", "--no-local", work, origin);
	g(origin, "update-ref", "refs/pull/7/head", newHead);
	const clone = join(root, "clone");
	g(root, "clone", "-q", "--no-local", origin, clone);
	const calls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		calls.push({ url: String(url), method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
		const json = String(url).includes("/check-runs?check_name=")
			? { check_runs: [
					{ id: 41, name: "doc-gate-integrity", status: "in_progress", app: { slug: "github-actions" } },
					{ id: 42, name: "doc-gate-integrity", status: "completed", conclusion: "success", app: { slug: "github-actions" } },
				] }
			: {};
		return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
	};
	const orig = console.log;
	console.log = () => {};
	let code;
	try {
		code = await main(["--repo-dir", clone, "--repo", "o/r", "--pr", "7", "--head", oldHead, "--base", "main"]);
	} finally {
		console.log = orig;
		globalThis.fetch = origFetch;
	}
	assert.equal(code, 0);
	const posts = calls.filter((c) => c.method === "POST");
	assert.equal(posts.length, 1, "exactly one verdict is created");
	assert.equal(posts[0].body.status, "completed");
	assert.equal(posts[0].body.conclusion, "failure", "an unreadable head is still fail-closed");
	const patches = calls.filter((c) => c.method === "PATCH");
	assert.deepEqual(patches.map((c) => c.url.replace(/^.*check-runs\//, "")), ["41"], "only the stale run is completed");
	assert.equal(patches[0].body.status, "completed");
	assert.equal(patches[0].body.conclusion, "failure");
	assert.ok(!("head_sha" in patches[0].body) && !("name" in patches[0].body));
	assert.ok(!calls.some((c) => c.body?.status === "in_progress"), "no in_progress check run is ever written");
});

test("SOURCE: the verifier never writes an in_progress check run", () => {
	const src = readFileSync(join(HERE, "integrity.mjs"), "utf8");
	assert.ok(!/status\s*=\s*"in_progress"|status:\s*"in_progress"/.test(src));
});

// ── 1.3.0: Merge Queue (merge_group) ──
const MG_BASE = "b".repeat(40);
const MG_REF = `gh-readonly-queue/main/pr-7-${MG_BASE}`;
test("mergeGroupRef: a merge-queue ref names its base and PR; anything else is null", () => {
	assert.deepEqual(mergeGroupRef(MG_REF), { baseRef: "main", prNumber: 7, baseSha: MG_BASE });
	assert.deepEqual(mergeGroupRef(`refs/heads/${MG_REF}`), { baseRef: "main", prNumber: 7, baseSha: MG_BASE });
	assert.deepEqual(mergeGroupRef(`gh-readonly-queue/release/x/pr-12-${MG_BASE}`).baseRef, "release/x");
	for (const bad of ["main", "feat/x", `gh-readonly-queue/main/pr-0-${MG_BASE}`, `gh-readonly-queue/main/pr-7-${"b".repeat(39)}`, `gh-readonly-queue/main/pr-7`, `x/gh-readonly-queue/main/pr-7-${MG_BASE}`, "", null, undefined])
		assert.equal(mergeGroupRef(bad), null, String(bad));
});
test("expectedGateEvent: pull_request stays pull_request; merge_group only on a merge-queue ref; others refused", () => {
	assert.deepEqual(expectedGateEvent({ event: "pull_request", headBranch: "feat/x" }), { event: "pull_request" });
	assert.deepEqual(expectedGateEvent({ event: undefined }), { event: "pull_request" });
	assert.equal(expectedGateEvent({ event: "merge_group", headBranch: MG_REF }).event, "merge_group");
	assert.match(expectedGateEvent({ event: "merge_group", headBranch: "feat/x" }).error, /not a merge-queue ref/);
	for (const e of ["push", "workflow_dispatch", "pull_request_target", "schedule"])
		assert.match(expectedGateEvent({ event: e, headBranch: MG_REF }).error, /fail-closed/, e);
});
const mgSuite = { 1: { path: GATE, event: "merge_group", head_sha: "h".repeat(40) } };
test("merge-group verdict: genuine merge_group runs of the pinned workflow → pass", () => {
	const d = evaluateDynamic({ pins: PINS, headSha: "h".repeat(40), checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")], suiteRuns: mgSuite, statuses: [], gateEvent: "merge_group" });
	assert.equal(verdict({ errors: [], notes: [] }, d).conclusion, "success");
});
test("PROBE: merge-group verdict refuses pull_request-run results, and a PR verdict refuses merge_group-run results", () => {
	const a = evaluateDynamic({ pins: PINS, headSha: "h".repeat(40), checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")], suiteRuns: genuineSuite, statuses: [], gateEvent: "merge_group" });
	assert.equal(verdict({ errors: [], notes: [] }, a).conclusion, "failure");
	assert.match(a.errors.join("\n"), /does not come from a merge_group run/);
	const b = evaluateDynamic({ pins: PINS, headSha: "h".repeat(40), checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")], suiteRuns: mgSuite, statuses: [] });
	assert.equal(verdict({ errors: [], notes: [] }, b).conclusion, "failure");
	assert.match(b.errors.join("\n"), /does not come from a pull_request run/);
});
test("PROBE: merge-group verdict — a doc-gate run from another workflow on the queue head → fail", () => {
	const d = evaluateDynamic({ pins: PINS, headSha: "h".repeat(40), checkRuns: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest"), ok(3, "doc-gate", 9)], suiteRuns: { ...mgSuite, 9: { path: ".github/workflows/ci.yml", event: "merge_group", head_sha: "h".repeat(40) } }, statuses: [], gateEvent: "merge_group" });
	assert.match(d.errors.join("\n"), /impersonation/);
});

async function mergeGroupMain(suiteEvent, headBranchFn) {
	const { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { execFileSync } = await import("node:child_process");
	const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	const root = mkdtempSync(join(tmpdir(), "integrity-mq-"));
	const work = join(root, "work");
	const pins = JSON.parse(readFileSync(join(HERE, "WORKFLOW_PINS.json"), "utf8"));
	g(root, "init", "-q", "-b", "main", work);
	g(work, "config", "user.email", "t@example.invalid");
	g(work, "config", "user.name", "t");
	for (const p of [PINS_PATH, ...Object.keys(pins.pinned), ...Object.keys(pins.verifier)]) {
		mkdirSync(dirname(join(work, p)), { recursive: true });
		copyFileSync(join(ROOT, p), join(work, p));
	}
	g(work, "add", "-A");
	g(work, "commit", "-qm", "base");
	const base = g(work, "rev-parse", "HEAD");
	writeFileSync(join(work, "a.txt"), "queued change\n");
	g(work, "add", "-A");
	g(work, "commit", "-qm", "merge group");
	const head = g(work, "rev-parse", "HEAD");
	g(work, "reset", "-q", "--hard", base);
	const origin = join(root, "origin.git");
	g(root, "clone", "-q", "--bare", "--no-local", work, origin);
	const headBranch = headBranchFn(base);
	g(work, "push", "-q", origin, `${head}:refs/heads/${headBranch}`);
	const clone = join(root, "clone");
	g(root, "clone", "-q", "--no-local", origin, clone);
	const calls = [];
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		const u = String(url);
		calls.push({ url: u, method: init.method || "GET", body: init.body ? JSON.parse(init.body) : null });
		let json = {};
		if (u.includes("/check-runs?check_name=")) json = { check_runs: [] };
		else if (u.includes(`/commits/${head}/check-runs`)) json = { check_runs: [ok(1, "doc-gate"), ok(2, "doc-gate-selftest")] };
		else if (u.includes("/actions/runs?check_suite_id=1")) json = { workflow_runs: [{ path: GATE, event: suiteEvent, head_sha: head }] };
		else if (u.includes("/statuses")) json = [];
		else if (u.endsWith("/repos/o/r")) json = { default_branch: "main" };
		return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
	};
	const orig = console.log, origErr = console.error;
	console.log = () => {};
	console.error = () => {};
	let code;
	try {
		code = await main(["--repo-dir", clone, "--repo", "o/r", "--head", head, "--event", "merge_group", "--head-branch", headBranch]);
	} finally {
		console.log = orig;
		console.error = origErr;
		globalThis.fetch = origFetch;
	}
	return { code, posts: calls.filter((c) => c.method === "POST"), calls };
}
test("PROBE: main() on a merge_group run publishes success on the queue head only for merge_group results", async () => {
	const good = await mergeGroupMain("merge_group", (b) => `gh-readonly-queue/main/pr-7-${b}`);
	assert.equal(good.code, 0);
	assert.equal(good.posts.length, 1);
	assert.equal(good.posts[0].body.conclusion, "success", JSON.stringify(good.posts[0].body.output));
	assert.ok(!good.calls.some((c) => /\/pulls\?state=open/.test(c.url)), "a queue head is never matched to an open PR by SHA");
	const forged = await mergeGroupMain("pull_request", (b) => `gh-readonly-queue/main/pr-7-${b}`);
	assert.equal(forged.posts.length, 1);
	assert.equal(forged.posts[0].body.conclusion, "failure");
});
test("PROBE: main() refuses a merge_group run on a branch that is not a merge-queue ref (no verdict, exit 2)", async () => {
	const r = await mergeGroupMain("merge_group", () => "feat/not-a-queue");
	assert.equal(r.code, 2);
	assert.equal(r.posts.length, 0);
});

// ── 1.5.0: default-branch base, fencing, app verdict, verifier workflow safety ──
const H = "c".repeat(40);
const gsuite = { 1: { path: GATE, event: "pull_request", head_sha: H }, 2: { path: ".github/workflows/x.yml", event: "pull_request", head_sha: H } };
const gr = (id, name, suite = 1, extra = {}) => ({ id, name, status: "completed", conclusion: "success", app: { slug: "github-actions" }, check_suite: { id: suite }, ...extra });

test("validatePins (1.5.0): the app verdict name must be reserved in protectedNames", () => {
	const p = { ...PINS, protectedNames: PINS.protectedNames.filter((n) => n !== APP_VERDICT_CHECK) };
	assert.match(validatePins(p).join("\n"), /must include `doc-gate-verdict`/);
	assert.doesNotMatch(validatePins(PINS).join("\n"), /doc-gate-verdict/);
});
test("validatePins (1.5.0): appVerdict, when present, names the reserved check and a non-Actions app", () => {
	assert.deepEqual(validatePins({ ...PINS, appVerdict: { check: APP_VERDICT_CHECK, appSlug: "wasla-verdict" } }), validatePins(PINS));
	for (const bad of [null, {}, { check: "doc-gate-integrity", appSlug: "a" }, { check: APP_VERDICT_CHECK, appSlug: "github-actions" }, { check: APP_VERDICT_CHECK, appSlug: "Bad Slug" }])
		assert.match(validatePins({ ...PINS, appVerdict: bad }).join("\n"), /appVerdict/, JSON.stringify(bad));
});
test("judgedBase: a PR to the default branch is judged there", () => {
	assert.deepEqual(judgedBase({ prBase: "main", defaultBranch: "main" }), { baseRef: "main", note: null });
});
test("judgedBase: a PR to another branch is still judged against the default branch, with a note", () => {
	const j = judgedBase({ prBase: "gates/side", defaultBranch: "main" });
	assert.equal(j.baseRef, "main");
	assert.match(j.note, /targets `gates\/side`/);
});
test("judgedBase: unknown default branch or a queue for another branch → refused", () => {
	assert.ok(judgedBase({ prBase: "main" }).error);
	assert.ok(judgedBase({ defaultBranch: "main", queued: { baseRef: "release" } }).error);
	assert.equal(judgedBase({ defaultBranch: "main", queued: { baseRef: "main" } }).baseRef, "main");
});
test("genuineKey: the newest genuine run of the pinned workflow; impostors, other apps and other events never count", () => {
	const runs = [gr(5, "doc-gate"), gr(9, "doc-gate-selftest"), gr(50, "doc-gate", 2), gr(60, "doc-gate", 1, { app: { slug: "evil" } }), gr(70, "CI one")];
	assert.equal(genuineKey({ pins: PINS, headSha: H, checkRuns: runs, suiteRuns: gsuite }), 9);
	assert.equal(genuineKey({ pins: PINS, headSha: H, checkRuns: runs, suiteRuns: gsuite, gateEvent: "merge_group" }), 0);
	assert.equal(genuineKey({ pins: PINS, headSha: "d".repeat(40), checkRuns: runs, suiteRuns: gsuite }), 0);
});
test("fenceOf: only a well-formed fence counts; anything else is key 0", () => {
	assert.deepEqual(fenceOf({ external_id: "fence:42:success" }), { k: 42, v: "success" });
	for (const e of [undefined, "", "fence:0:success", "fence:42:neutral", "fence:042:success", "fence:42:success\n", "x fence:42:success", "fence:99999999999999999:success"])
		assert.deepEqual(fenceOf({ external_id: e }), { k: 0, v: null }, String(e));
});
test("fenceDecision: current evidence publishes; stale evidence or a newer published verdict publishes nothing", () => {
	assert.deepEqual(fenceDecision({ key: 9, conclusion: "success", liveKey: 9 }).publish, true);
	assert.equal(fenceDecision({ key: 9, conclusion: "success", liveKey: 12 }).publish, false);
	assert.equal(fenceDecision({ key: 9, conclusion: "failure", liveKey: 12 }).publish, false);
	assert.equal(fenceDecision({ key: 9, conclusion: "success", liveKey: 12, published: [{ external_id: "fence:12:failure" }] }).publish, false);
	assert.equal(fenceDecision({ key: 12, conclusion: "success", liveKey: 12, published: [{ external_id: "fence:9:failure" }] }).conclusion, "success");
});
test("fenceDecision: same evidence, conflicting verdicts → failure", () => {
	const d = fenceDecision({ key: 9, conclusion: "success", liveKey: 9, published: [{ external_id: "fence:9:failure" }] });
	assert.deepEqual([d.publish, d.conclusion], [true, "failure"]);
});
test("fenceDecision: a published fence newer than every genuine run cannot silence the verdict → failure", () => {
	const d = fenceDecision({ key: 9, conclusion: "success", liveKey: 9, published: [{ external_id: "fence:999999:success" }] });
	assert.deepEqual([d.publish, d.conclusion], [true, "failure"]);
	const f = fenceDecision({ key: 9, conclusion: "failure", liveKey: 9, published: [{ external_id: "fence:999999:success" }] });
	assert.deepEqual([f.publish, f.conclusion], [true, "failure"]);
});
test("fenceDecision: no completed verdict publishes nothing; a failure needs no evidence; a success always does", () => {
	assert.equal(fenceDecision({ key: 9, conclusion: null, liveKey: 9 }).publish, false);
	assert.deepEqual(fenceDecision({ key: 0, conclusion: "failure", liveKey: 0 }).conclusion, "failure");
	assert.equal(fenceDecision({ key: 0, conclusion: "success", liveKey: 0 }).publish, false);
});

// Two or three verifier runs on one head, serialised by the concurrency group in ANY order (it gives
// exclusion, not order), while the genuine doc-gate result changes in between: every ordering ends
// on the verdict of the newest genuine evidence.
function raceAll({ first, then, runs }) {
	const results = [];
	const orders = (xs) => (xs.length <= 1 ? [xs] : xs.flatMap((x, i) => orders([...xs.slice(0, i), ...xs.slice(i + 1)]).map((r) => [x, ...r])));
	// run 0 observed the first genuine result; runs 1.. were started by the second one
	for (const order of orders([...Array(runs).keys()])) {
		for (let evAt = 0; evAt <= 3; evAt++) {
			// evAt: the second genuine result lands before run 0's observe (0), recheck (1), publish (2), or after (3)
			if (order[0] !== 0 && evAt < 3) continue; // when run 0 is not first, the result already landed
			const genuine = [{ id: 1, c: first }];
			const published = [];
			let landed = false;
			const land = () => { if (!landed) { genuine.push({ id: 2, c: then }); landed = true; } };
			const live = () => genuine[genuine.length - 1];
			for (const r of order) {
				if (r !== 0) land();
				if (r === 0 && evAt === 0) land();
				const obs = live();
				if (r === 0 && evAt === 1) land();
				const liveKey = live().id;
				if (r === 0 && evAt === 2) land();
				const d = fenceDecision({ key: obs.id, conclusion: obs.c, liveKey, published });
				if (d.publish) published.push({ external_id: `fence:${obs.id}:${d.conclusion}`, id: published.length + 1 });
			}
			land();
			const last = published[published.length - 1];
			results.push({ order: order.join(","), evAt, final: last ? fenceOf(last).v : null, landed: live().c });
		}
	}
	return results;
}
for (const [first, then] of [["success", "failure"], ["failure", "success"], ["success", "success"], ["failure", "failure"]])
	for (const runs of [2, 3])
		test(`concurrent verifier runs (${runs}) on one head, ${first} then ${then}: every ordering ends on the newest genuine result`, () => {
			const all = raceAll({ first, then, runs });
			assert.ok(all.length >= runs);
			for (const r of all) assert.equal(r.final, then, JSON.stringify(r));
		});

test("appVerdictPlan: no app token → off (only the existing verdict); token without configuration → refused", () => {
	assert.equal(appVerdictPlan({ token: "", appVerdict: undefined }).mode, "off");
	assert.equal(appVerdictPlan({ token: "", appVerdict: { check: APP_VERDICT_CHECK, appSlug: "a" } }).mode, "off");
	assert.equal(appVerdictPlan({ token: "t", appVerdict: undefined }).mode, "error");
	assert.deepEqual(appVerdictPlan({ token: "t", appVerdict: { check: APP_VERDICT_CHECK, appSlug: "a" } }), { mode: "publish", name: APP_VERDICT_CHECK, appSlug: "a" });
});
test("isVerdictRun: the app verdict is a verdict only from the configured app", () => {
	const p = { ...PINS, appVerdict: { check: APP_VERDICT_CHECK, appSlug: "wasla-verdict" } };
	assert.equal(isVerdictRun(p, { name: APP_VERDICT_CHECK, app: { slug: "wasla-verdict" } }), true);
	assert.equal(isVerdictRun(p, { name: APP_VERDICT_CHECK, app: { slug: "github-actions" } }), false);
	assert.equal(isVerdictRun(PINS, { name: APP_VERDICT_CHECK, app: { slug: "wasla-verdict" } }), false);
});
test("PROBE: a doc-gate-verdict check run from GitHub Actions, or from an unconfigured app, is an impersonation", () => {
	const base = [gr(1, "doc-gate"), gr(2, "doc-gate-selftest")];
	for (const [cr, p] of [[gr(3, APP_VERDICT_CHECK, 2), PINS], [gr(3, APP_VERDICT_CHECK, 1, { app: { slug: "other" } }), PINS], [gr(3, APP_VERDICT_CHECK, 1, { app: { slug: "other" } }), { ...PINS, appVerdict: { check: APP_VERDICT_CHECK, appSlug: "wasla-verdict" } }]]) {
		const d = evaluateDynamic({ pins: p, headSha: H, checkRuns: [...base, cr], suiteRuns: gsuite, statuses: [] });
		assert.ok(d.errors.length, JSON.stringify(cr));
	}
	const ok = evaluateDynamic({ pins: { ...PINS, appVerdict: { check: APP_VERDICT_CHECK, appSlug: "wasla-verdict" } }, headSha: H, checkRuns: [...base, gr(3, APP_VERDICT_CHECK, 1, { app: { slug: "wasla-verdict" } })], suiteRuns: gsuite, statuses: [] });
	assert.deepEqual(ok.errors, []);
});
test("PROBE: a commit status named doc-gate-verdict is refused whoever set it", () => {
	const d = evaluateDynamic({ pins: PINS, headSha: H, checkRuns: [gr(1, "doc-gate"), gr(2, "doc-gate-selftest")], suiteRuns: gsuite, statuses: [{ context: APP_VERDICT_CHECK, state: "success", creator: { login: "x" } }] });
	assert.match(d.errors.join("\n"), /doc-gate-verdict/);
});
test("verifier workflow in this tree keeps the static safety rules", () => {
	assert.deepEqual(trustedWorkflowViolations(readFileSync(join(ROOT, VERDICT_WORKFLOW), "utf8")), []);
});
const SAFE_WF = readFileSync(join(ROOT, VERDICT_WORKFLOW), "utf8");
for (const [label, mutate] of [
	["an event expression inside run:", (t) => t.replace("run: node tools/doc-gate/integrity.mjs", "run: node tools/doc-gate/integrity.mjs ${{ github.event.workflow_run.head_branch }}")],
	["a multi-line run: with an expression", (t) => t.replace("run: node tools/doc-gate/integrity.mjs", "run: |\n          echo \"${{ github.event.workflow_run.display_title }}\"\n          node tools/doc-gate/integrity.mjs")],
	["running a file from the PR head", (t) => t.replace("run: node tools/doc-gate/integrity.mjs", "run: node pr/tools/doc-gate/integrity.mjs")],
	["a shell command beside the verifier", (t) => t.replace("run: node tools/doc-gate/integrity.mjs", "run: node tools/doc-gate/integrity.mjs && sh x.sh")],
	["checking out the PR head", (t) => t.replace("ref: ${{ github.event.repository.default_branch }}", "ref: ${{ github.event.workflow_run.head_sha }}")],
	["persisting credentials", (t) => t.replace("persist-credentials: false", "persist-credentials: true")],
]) test(`verifier workflow static rule refuses ${label}`, () => {
	const t = mutate(SAFE_WF);
	assert.notEqual(t, SAFE_WF, "fixture applies");
	assert.ok(trustedWorkflowViolations(t).length > 0);
	const st = evaluateStatic({ pins: PINS, pinnedState: {}, workflows: { [VERDICT_WORKFLOW]: t } });
	assert.match(st.errors.join("\n"), /never run PR-controlled input/);
});

async function verifierMain({ initial, live, existing = {}, env = {}, failPostFor = null, pinsPatch = (p) => p, side = null, headFiles = {}, event = null, suitePaths = {} }) {
	const { mkdtempSync, mkdirSync, writeFileSync, copyFileSync } = await import("node:fs");
	const { tmpdir } = await import("node:os");
	const { execFileSync } = await import("node:child_process");
	const g = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
	const root = mkdtempSync(join(tmpdir(), "integrity-fence-"));
	const work = join(root, "work");
	const pins = JSON.parse(readFileSync(join(HERE, "WORKFLOW_PINS.json"), "utf8"));
	g(root, "init", "-q", "-b", "main", work);
	g(work, "config", "user.email", "t@example.invalid");
	g(work, "config", "user.name", "t");
	for (const p of [PINS_PATH, ...Object.keys(pins.pinned), ...Object.keys(pins.verifier)]) {
		mkdirSync(dirname(join(work, p)), { recursive: true });
		copyFileSync(join(ROOT, p), join(work, p));
	}
	writeFileSync(join(work, PINS_PATH), JSON.stringify(pinsPatch(pins), null, 2));
	g(work, "add", "-A");
	g(work, "commit", "-qm", "base");
	if (side) {
		// a side branch carrying its own (more permissive) pins; the PR is opened against it
		g(work, "checkout", "-qb", "side");
		writeFileSync(join(work, PINS_PATH), JSON.stringify(side(pinsPatch(pins)), null, 2));
		g(work, "add", "-A");
		g(work, "commit", "-q", "--allow-empty", "-m", "side pins");
	}
	g(work, "checkout", "-qb", "pr");
	writeFileSync(join(work, "a.txt"), "change\n");
	for (const [p, c] of Object.entries(headFiles)) {
		mkdirSync(dirname(join(work, p)), { recursive: true });
		writeFileSync(join(work, p), c);
	}
	g(work, "add", "-A");
	g(work, "commit", "-qm", "head");
	const head = g(work, "rev-parse", "HEAD");
	g(work, "checkout", "-q", "main");
	const origin = join(root, "origin.git");
	g(root, "clone", "-q", "--bare", "--no-local", work, origin);
	g(work, "push", "-q", origin, `${head}:refs/heads/pr`);
	g(work, "push", "-q", origin, `${head}:refs/pull/7/head`);
	if (side) g(work, "push", "-q", origin, "side:refs/heads/side");
	const clone = join(root, "clone");
	g(root, "clone", "-q", "--no-local", origin, clone);
	const calls = [];
	let listCalls = 0;
	const origFetch = globalThis.fetch;
	globalThis.fetch = async (url, init = {}) => {
		const u = String(url);
		const method = init.method || "GET";
		const body = init.body ? JSON.parse(init.body) : null;
		calls.push({ url: u, method, body, auth: init.headers?.Authorization || "" });
		if (method === "POST" && failPostFor && body?.name === failPostFor) return new Response("{}", { status: 403 });
		let json = {};
		const m = /check-runs\?check_name=([^&]+)/.exec(u);
		if (m) json = { check_runs: existing[decodeURIComponent(m[1])] || [] };
		else if (u.includes(`/commits/${head}/check-runs`)) json = { check_runs: listCalls++ === 0 ? initial : live };
		else if (u.includes("/actions/runs?check_suite_id=1&")) json = { workflow_runs: [{ path: GATE, event: "pull_request", head_sha: head }] };
		else if (/check_suite_id=(\d+)&/.test(u) && suitePaths[/check_suite_id=(\d+)&/.exec(u)[1]])
			json = { workflow_runs: [{ path: suitePaths[/check_suite_id=(\d+)&/.exec(u)[1]], event: "pull_request", head_sha: head }] };
		else if (u.includes("/statuses")) json = [];
		else if (u.includes("/pulls?state=open")) json = [];
		else if (u.endsWith("/repos/o/r")) json = { default_branch: "main" };
		return new Response(JSON.stringify(json), { status: 200, headers: { "content-type": "application/json" } });
	};
	const saved = {};
	if (event) {
		const ep = join(root, "event.json");
		writeFileSync(ep, JSON.stringify(event(head)));
		env = { ...env, GITHUB_EVENT_PATH: ep };
	}
	for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
	const orig = console.log, origErr = console.error;
	const logs = [];
	console.log = (x) => logs.push(String(x));
	console.error = (x) => logs.push(String(x));
	let code;
	try {
		code = await main(event ? ["--repo-dir", clone, "--repo", "o/r"] : ["--repo-dir", clone, "--repo", "o/r", "--head", head, "--base", "main"]);
	} finally {
		console.log = orig;
		console.error = origErr;
		globalThis.fetch = origFetch;
		for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
	}
	return { code, posts: calls.filter((c) => c.method === "POST"), calls, logs: logs.join("\n") };
}
const G2 = [gr(1, "doc-gate"), gr(2, "doc-gate-selftest")];
test("PROBE: main() publishes a fenced verdict when the evidence is still the newest", async () => {
	const r = await verifierMain({ initial: G2, live: G2 });
	assert.equal(r.code, 0);
	assert.equal(r.posts.length, 1);
	assert.equal(r.posts[0].body.conclusion, "success");
	assert.equal(r.posts[0].body.external_id, "fence:2:success");
});
test("PROBE: main() publishes nothing when a newer genuine run appeared before publishing (late success)", async () => {
	const r = await verifierMain({ initial: G2, live: [...G2, gr(3, "doc-gate", 1, { conclusion: "failure" })] });
	assert.equal(r.code, 0);
	assert.equal(r.posts.length, 0, r.logs);
	assert.match(r.logs, /stale evidence/);
});
test("PROBE: main() does not overwrite a verdict already published for newer evidence", async () => {
	const r = await verifierMain({ initial: G2, live: G2, existing: { "doc-gate-integrity": [{ id: 77, status: "completed", conclusion: "failure", external_id: "fence:2:failure", app: { slug: "github-actions" } }] } });
	assert.equal(r.posts.length, 1);
	assert.equal(r.posts[0].body.conclusion, "failure", "same evidence, conflicting verdict → failure");
});
test("PROBE: main() answers a forged fence with a failure verdict", async () => {
	const r = await verifierMain({ initial: G2, live: G2, existing: { "doc-gate-integrity": [{ id: 78, status: "completed", conclusion: "success", external_id: "fence:999999:success", app: { slug: "github-actions" } }] } });
	assert.equal(r.posts.length, 1);
	assert.equal(r.posts[0].body.conclusion, "failure");
});
test("PROBE: main() a PR to another branch is judged against the default branch", async () => {
	const r = await verifierMain({ initial: G2, live: G2 });
	assert.match(JSON.stringify(r.posts[0].body.output), /base \(|origin\/main/);
});
test("PROBE: main() without an app token publishes only doc-gate-integrity (dual publish off)", async () => {
	const r = await verifierMain({ initial: G2, live: G2, env: { DOC_GATE_VERDICT_TOKEN: "" } });
	assert.deepEqual(r.posts.map((p) => p.body.name), ["doc-gate-integrity"]);
	assert.equal(r.code, 0);
});
test("PROBE: main() with an app token but no appVerdict configuration → exit 1, existing verdict unaffected", async () => {
	const r = await verifierMain({ initial: G2, live: G2, env: { DOC_GATE_VERDICT_TOKEN: "app-token-value" } });
	assert.equal(r.code, 1);
	assert.deepEqual(r.posts.map((p) => p.body.name), ["doc-gate-integrity"]);
});
const withApp = (p) => ({ ...p, appVerdict: { check: APP_VERDICT_CHECK, appSlug: "wasla-verdict" } });
test("PROBE: main() dual publish — the app verdict is written with the app token, the existing one with GITHUB_TOKEN", async () => {
	const r = await verifierMain({ initial: G2, live: G2, env: { DOC_GATE_VERDICT_TOKEN: "app-token-value", GITHUB_TOKEN: "gh-token-value" }, pinsPatch: withApp });
	assert.equal(r.code, 0, r.logs);
	assert.deepEqual(r.posts.map((p) => [p.body.name, p.body.conclusion, p.auth]), [
		["doc-gate-integrity", "success", "Bearer gh-token-value"],
		[APP_VERDICT_CHECK, "success", "Bearer app-token-value"],
	]);
	assert.ok(!r.calls.some((c) => c.method === "GET" && c.auth === "Bearer app-token-value"), "the app token only writes");
});
test("PROBE: main() app publish failure (403) → exit 1, never a success under the app name", async () => {
	const r = await verifierMain({ initial: G2, live: G2, env: { DOC_GATE_VERDICT_TOKEN: "app-token-value" }, pinsPatch: withApp, failPostFor: APP_VERDICT_CHECK });
	assert.equal(r.code, 1);
	assert.match(r.logs, /app verdict could not be published/);
});
test("PROBE: main() app token issuance failed upstream (no token) → existing verdict only, exit 0", async () => {
	const r = await verifierMain({ initial: G2, live: G2, env: { DOC_GATE_VERDICT_TOKEN: "" }, pinsPatch: withApp });
	assert.equal(r.code, 0);
	assert.deepEqual(r.posts.map((p) => p.body.name), ["doc-gate-integrity"]);
	assert.match(r.logs, /no app token/);
});
test("PROBE: main() the existing verdict's publish failure is an error exit, never a success", async () => {
	const r = await verifierMain({ initial: G2, live: G2, failPostFor: "doc-gate-integrity" }).catch((e) => ({ thrown: e }));
	assert.ok(r.thrown || r.code !== 0);
});

// ── base of the judgement: the default branch, never the PR's base ──
const prEvent = (base, extra = {}) => (head) => ({
	repository: { default_branch: extra.defaultBranch || "main" },
	workflow_run: { head_sha: head, event: extra.event || "pull_request", head_branch: "pr", path: extra.path || GATE, pull_requests: [{ number: 7, base: { ref: base } }] },
});
const sideAllowsHead = (headText) => (p) => {
	const q = structuredClone(p);
	q.pinned[GATE] = [...q.pinned[GATE], sha256(headText)];
	return q;
};
const editedGate = () => `${readFileSync(join(ROOT, GATE), "utf8")}\n# edited on the PR head\n`;
test("PROBE: main() a PR based on a side branch with permissive pins is judged by the default branch's pins → failure", async () => {
	const t = editedGate();
	const r = await verifierMain({ initial: G2, live: G2, side: sideAllowsHead(t), headFiles: { [GATE]: t }, event: prEvent("side") });
	assert.equal(r.code, 0, r.logs);
	assert.equal(r.posts.length, 1);
	assert.equal(r.posts[0].body.conclusion, "failure");
	assert.match(r.posts[0].body.output.summary, /side/);
});
test("PROBE: control — the same side-branch pins would accept the head, so the failure above comes from the default branch", async () => {
	const t = editedGate();
	const r = await verifierMain({ initial: G2, live: G2, side: sideAllowsHead(t), headFiles: { [GATE]: t }, event: prEvent("side", { defaultBranch: "side" }) });
	assert.equal(r.posts[0]?.body.conclusion, "success", r.logs);
});
test("PROBE: main() the verdict is the same whatever the PR's base (retargeting changes nothing)", async () => {
	const a = await verifierMain({ initial: G2, live: G2, side: (p) => p, event: prEvent("side") });
	const b = await verifierMain({ initial: G2, live: G2, side: (p) => p, event: prEvent("main") });
	assert.equal(a.posts[0].body.conclusion, b.posts[0].body.conclusion);
	assert.equal(a.posts[0].body.external_id, b.posts[0].body.external_id);
});
test("doc-gate re-runs when the PR base changes (`edited` is a pull_request type of the gate workflow)", () => {
	const m = /pull_request:\s*\n\s*types:\s*\[([^\]]*)\]/.exec(readFileSync(join(ROOT, GATE), "utf8"));
	assert.ok(m && m[1].split(",").map((x) => x.trim()).includes("edited"));
});
// ── a workflow added by a PR and named `doc-gate`: it can only change WHEN the verifier runs ──
test("PROBE: main() triggered by a PR-added workflow named doc-gate reaches the same verdict as the genuine trigger", async () => {
	const evil = ".github/workflows/x.yml";
	const imp = gr(9, "doc-gate", 9);
	const a = await verifierMain({ initial: [...G2, imp], live: [...G2, imp], suitePaths: { 9: evil }, event: prEvent("main", { path: evil }) });
	const b = await verifierMain({ initial: [...G2, imp], live: [...G2, imp], suitePaths: { 9: evil }, event: prEvent("main") });
	assert.equal(a.posts.length, 1, a.logs);
	assert.deepEqual([a.posts[0].body.conclusion, a.posts[0].body.external_id], [b.posts[0].body.conclusion, b.posts[0].body.external_id]);
	assert.equal(a.posts[0].body.external_id, "fence:2:failure", "an impostor run is never evidence and is itself a failure");
});
test("PROBE: main() a doc-gate-named run on another event publishes nothing (the last genuine verdict stands)", async () => {
	const r = await verifierMain({ initial: G2, live: G2, event: prEvent("main", { event: "push" }) });
	assert.equal(r.code, 2);
	assert.equal(r.posts.length, 0);
});
