#!/usr/bin/env node
/**
 * doc-gate-integrity — the independent verifier of the documentation gate.
 *
 * Canonical policy:  uxxxug/wasla-core · docs/governance/DOCUMENTATION_RULE.md §4
 * Byte-identical in every Wasla development repository (fingerprint: INTEGRITY.sha256).
 *
 * WHY IT EXISTS
 *   `doc-gate` runs on `pull_request`, so GitHub runs the PR's own copy of
 *   .github/workflows/doc-gate.yml. A PR could edit that file (e.g. `run: exit 0`), delete it, or add
 *   another job named `doc-gate`, and judge itself. Personal-account repositories have no
 *   "required workflows" (organization/enterprise rulesets only), so this verifier closes the hole
 *   from the other side:
 *
 *   * it is started by `workflow_run` (after the workflow named `doc-gate` completes). GitHub runs a
 *     `workflow_run` workflow from the DEFAULT BRANCH — the PR cannot change the verifier that judges it;
 *   * it never executes PR code: the PR head is only read as data (`git show <sha>:<path>`);
 *   * it publishes the check run `doc-gate-integrity` on the PR head SHA, which the default-branch
 *     ruleset requires (source app pinned to GitHub Actions, integration_id 15368).
 *
 * WHAT IT VERIFIES (all must hold, otherwise the check run concludes `failure`)
 *   1. Pinned workflows: every file listed in tools/doc-gate/WORKFLOW_PINS.json (read from the BASE
 *      branch, never from the PR) that is in effect for this PR has a SHA-256 listed there. A PR that
 *      changes .github/workflows/doc-gate.yml can therefore pass only if the exact new content was
 *      pre-approved by an earlier, already-merged PR that added its hash ("two-step gate change").
 *   2. No impersonation: no other workflow in the PR head declares a job whose name could equal a
 *      protected check name, and no other workflow requests `statuses: write`, `checks: write` or
 *      `write-all` (the only way a PR could publish a forged result with GITHUB_TOKEN).
 *   4. Action pinning: no workflow in the PR head resolves a remote action through a moving ref
 *      (`@v4`, `@main`) and no container image lacks a digest. Enforced from THIS default-branch
 *      copy, so editing the checker or deleting its call cannot pass.
 *   3. Genuine result: the latest `doc-gate` and `doc-gate-selftest` check runs on the head SHA come from
 *      the GitHub Actions app, from a `pull_request` run of the pinned workflow path, and succeeded;
 *      (1.3.0) for a Merge Queue head (`gh-readonly-queue/<base>/pr-<n>-<sha>`) the runs must instead
 *      come from a `merge_group` run of the same pinned path — each verdict accepts exactly one event;
 *      no check run with a protected name comes from any other workflow or app, and no commit status
 *      uses a protected name.
 *   7. (1.5.0) Base, fencing and the app verdict:
 *      * a verdict is bound to a commit, not to a PR, so it is always judged against the DEFAULT
 *        branch's pins — a PR to another branch can never mint a success that a PR to the default
 *        branch with the same head would inherit;
 *      * runs in one concurrency group are mutually exclusive but NOT ordered, so every verdict
 *        carries a fence (`external_id = fence:<evidence key>:<conclusion>`, the evidence key being
 *        the newest genuine doc-gate check run it judged). Just before publishing, the live key and
 *        the published fences are re-read: stale evidence or a newer published fence → nothing is
 *        published; a fence larger than any genuine run (forged) or a conflicting verdict for the
 *        same evidence → failure;
 *      * `doc-gate-verdict` is a protected name. When an app token is supplied
 *        (DOC_GATE_VERDICT_TOKEN) and `appVerdict` is configured in the pins, the same verdict is
 *        also published under that name by the app. No token → only the existing verdict; it never
 *        becomes success because the app path is absent.
 *   6. (1.4.0) Required CI contexts: every name in `ciRequired.checks` (WORKFLOW_PINS.json, base
 *      branch) is also required by the ruleset. A check run with one of these names must come from
 *      the GitHub Actions app, from a run of `ciRequired.workflow` (pinned) for the same event and
 *      head SHA; a commit status with one of these names is refused whoever created it; and no
 *      unpinned workflow may declare a job that could be published under one of these names.
 *      Whether the CI jobs succeed is still decided by the ruleset, not here: this check only
 *      decides where a result with a required name may come from.
 *
 * Zero dependencies. Node >= 18.
 *
 * Usage:
 *   In GitHub Actions (workflow_run): node tools/doc-gate/integrity.mjs
 *   Locally (dry run, no check run is published):
 *     node tools/doc-gate/integrity.mjs --repo uxxxug/wasla-core --pr 123 [--repo-dir .] --dry-run
 *
 * Exit codes: 0 verdict published (or dry-run pass) · 1 dry-run failure · 2 configuration error.
 */
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, existsSync, appendFileSync } from "node:fs";

export const INTEGRITY_VERSION = "1.5.0";
export const PINS_PATH = "tools/doc-gate/WORKFLOW_PINS.json";
const GITHUB_ACTIONS_APP = "github-actions";
/** 1.5.0 — the verdict name reserved for the dedicated app (O-12). Always a protected name. */
export const APP_VERDICT_CHECK = "doc-gate-verdict";
/** 1.5.0 — the verifier workflow itself (static safety rules, verification 7). */
export const VERDICT_WORKFLOW = ".github/workflows/doc-gate-integrity.yml";

// ─────────────────── the verifier's own source (verification 5) ───────────────────
// The judge cannot be rewritten by the case it judges. Every file that decides a verdict is listed
// in `verifier` in WORKFLOW_PINS.json, and this list is read from the BASE branch — the same anchor
// the workflows use. A PR may change these files only if the base already approves the exact bytes;
// so a PR that weakens a rule, updates the fingerprint and deletes the test together is refused.
// Upgrading the verifier is the same two-step as upgrading a gate workflow: first approve the new
// hashes, then change the files. There is no path where a single PR both writes and approves.
export const VERIFIER_PATHS = [
	"tools/doc-gate/integrity.mjs",
	"tools/doc-gate/doc-gate.mjs",
	"tools/doc-gate/policy.json",
	"tools/doc-gate/integrity.test.mjs",
	"tools/doc-gate/INTEGRITY.sha256",
];

// ───────────────────────────── pure helpers (unit-tested) ─────────────────────────────

/**
 * 1.3.0 — Merge Queue. A `doc-gate` run started by `merge_group` judges the merge-group commit
 * (`gh-readonly-queue/<base>/pr-<n>-<base sha>`), not a PR head. Pure: the queued PR and base branch
 * named by such a branch, or null when the branch is not a merge-queue ref (fail-closed upstream).
 */
const MERGE_QUEUE_REF = /^(?:refs\/heads\/)?gh-readonly-queue\/(.+)\/pr-([1-9][0-9]*)-([0-9a-f]{40})$/;
export function mergeGroupRef(headBranch) {
	const m = MERGE_QUEUE_REF.exec(String(headBranch ?? ""));
	return m ? { baseRef: m[1], prNumber: Number(m[2]), baseSha: m[3] } : null;
}

/**
 * 1.3.0 — the one workflow event whose `doc-gate` results a verdict accepts (pure).
 * `pull_request` for a PR head (unchanged); `merge_group` only when the triggering run is a
 * `merge_group` run on a merge-queue ref. Anything else is a configuration error: never a pass.
 */
export function expectedGateEvent({ event, headBranch }) {
	if (!event || event === "pull_request") return { event: "pull_request" };
	if (event === "merge_group") {
		const mg = mergeGroupRef(headBranch);
		if (mg) return { event: "merge_group", mergeGroup: mg };
		return {
			error: `a merge_group doc-gate run on \`${headBranch}\`, which is not a merge-queue ref (gh-readonly-queue/<base>/pr-<n>-<sha>) — fail-closed.`,
		};
	}
	return {
		error: `doc-gate ran on event \`${event}\`; only pull_request and merge_group runs are judged — fail-closed.`,
	};
}

// ─────────────────────── action pinning (verification 4) ───────────────────────
// Every remote `uses:` must carry a full 40-hex commit SHA; every container image (docker://,
// `container:`, `services.*.image:`) must carry an `@sha256:` digest. The check runs HERE — from the
// default-branch copy of this file — so a PR cannot edit the checker, its tests, or delete the call
// and still pass. A PR that edits a pinned workflow and this file together fails verification 1.
const HEX40 = /^[0-9a-f]{40}$/;
const IMG_DIGEST = /@sha256:[0-9a-f]{64}$/;

/** Pure: every unacceptable reference in one workflow text. */
export function actionRefViolations(text, path = "workflow") {
	const bad = [];
	const lines = text.split(/\r?\n/);
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		const uses = line.match(/\buses:\s*["']?([^"'\s#]+)["']?/);
		if (uses) {
			const v = uses[1];
			if (!v.startsWith("./")) {
				const at = v.lastIndexOf("@");
				if (v.startsWith("docker://")) {
					if (!IMG_DIGEST.test(v))
						bad.push(`${path}:${i + 1} ${v} — صورةٌ بلا digest`);
				} else if (at < 0) bad.push(`${path}:${i + 1} ${v} — مرجعٌ بلا @`);
				else if (!HEX40.test(v.slice(at + 1)))
					bad.push(`${path}:${i + 1} ${v} — مرجعٌ متحرّك`);
			}
		}
		const img = line.match(/\bimage:\s*["']?([^"'\s#]+)["']?/);
		if (img && !IMG_DIGEST.test(img[1]))
			bad.push(`${path}:${i + 1} ${img[1]} — صورةٌ بلا digest`);
	}
	return bad;
}

export function sha256(text) {
	return createHash("sha256").update(text).digest("hex");
}

/** Remove YAML comments (whole-line and trailing ` #…` outside quotes). Conservative on purpose. */
export function stripYamlComments(text) {
	return text
		.split(/\r?\n/)
		.map((line) => {
			let inS = false,
				inD = false;
			for (let i = 0; i < line.length; i++) {
				const c = line[i];
				if (c === "'" && !inD) inS = !inS;
				else if (c === '"' && !inS) inD = !inD;
				else if (
					c === "#" &&
					!inS &&
					!inD &&
					(i === 0 || /\s/.test(line[i - 1]))
				)
					return line.slice(0, i).replace(/\s+$/, "");
			}
			return line;
		})
		.join("\n");
}

function unquote(v) {
	const t = v.trim();
	if (
		(t.startsWith('"') && t.endsWith('"')) ||
		(t.startsWith("'") && t.endsWith("'"))
	)
		return t.slice(1, -1);
	return t;
}

/**
 * Job ids and effective check names of a workflow file (block-style YAML, any indentation).
 * Returns [{ id, name, line }]. A job without `name:` is published under its id.
 * Fail-closed helpers: a flow-style `jobs: {…}` yields a sentinel entry named "${{ * }}" so it is
 * treated as "could be anything".
 */
export function jobNames(text) {
	const lines = stripYamlComments(text).split("\n");
	const out = [];
	const jobsIdx = lines.findIndex((l) => /^jobs\s*:/.test(l));
	if (jobsIdx < 0) return out;
	if (/^jobs\s*:\s*\S/.test(lines[jobsIdx]))
		return [{ id: "<flow-style jobs>", name: "${{ * }}", line: jobsIdx + 1 }];
	let jobIndent = -1,
		cur = null,
		childIndent = -1;
	for (let i = jobsIdx + 1; i < lines.length; i++) {
		const l = lines[i];
		if (!l.trim()) continue;
		const indent = l.match(/^ */)[0].length;
		if (indent === 0) break; // next top-level key
		if (jobIndent < 0) jobIndent = indent;
		if (indent === jobIndent) {
			const m = l.match(/^\s*("[^"]+"|'[^']+'|[^:\s][^:]*?)\s*:\s*(.*)$/);
			if (!m) continue;
			cur = { id: unquote(m[1]), name: unquote(m[1]), line: i + 1 };
			if (m[2] && m[2].trim().startsWith("{")) {
				const nm = m[2].match(/\bname\s*:\s*("[^"]*"|'[^']*'|[^,}]+)/);
				if (nm) cur.name = unquote(nm[1]);
			}
			out.push(cur);
			childIndent = -1;
		} else if (cur && indent > jobIndent) {
			if (childIndent < 0) childIndent = indent;
			if (indent === childIndent) {
				const m = l.match(/^\s*name\s*:\s*(.+)$/);
				if (m) {
					const v = m[1].trim();
					cur.name = /^[|>]/.test(v) ? "${{ * }}" : unquote(v); // block scalar: treat as unknown
				}
			}
		}
	}
	return out;
}

/** Could a job name (possibly containing ${{ expressions }}) render to exactly `target`? */
export function nameCouldBe(name, target) {
	const parts = String(name).split(/\$\{\{[\s\S]*?\}\}/);
	const re = parts
		.map((p) => p.replace(/[.*+?^$()|[\]\\{}]/g, "\\$&"))
		.join("[\\s\\S]*");
	return new RegExp(`^\\s*${re}\\s*$`, "i").test(target);
}

/** Permission grants that would let a workflow publish a forged status or check run. */
export function forgingPermissions(text) {
	const found = [];
	stripYamlComments(text)
		.split("\n")
		.forEach((l, i) => {
			if (/\b(statuses|checks)\s*:\s*write\b/.test(l))
				found.push({ line: i + 1, grant: l.trim() });
			else if (/\bpermissions\s*:\s*write-all\b/.test(l))
				found.push({ line: i + 1, grant: l.trim() });
		});
	return found;
}

export function validatePins(pins) {
	const errs = [];
	if (!pins || typeof pins !== "object")
		return ["WORKFLOW_PINS.json is not an object"];
	if (
		!pins.pinned ||
		typeof pins.pinned !== "object" ||
		!Object.keys(pins.pinned).length
	)
		errs.push("`pinned` must list at least one workflow path");
	for (const [p, list] of Object.entries(pins.pinned || {})) {
		if (!p.startsWith(".github/workflows/"))
			errs.push(`pinned path outside .github/workflows/: ${p}`);
		if (
			!Array.isArray(list) ||
			!list.length ||
			!list.every((h) => /^[0-9a-f]{64}$/.test(h))
		)
			errs.push(`pinned[${p}] must be a non-empty list of sha256 hex digests`);
	}
	if (
		!pins.genuine ||
		!pins.genuine.workflow ||
		!Array.isArray(pins.genuine.checks) ||
		!pins.genuine.checks.length
	)
		errs.push("`genuine.workflow` and `genuine.checks` are required");
	else if (!pins.pinned?.[pins.genuine.workflow])
		errs.push("`genuine.workflow` must itself be pinned");
	if (!Array.isArray(pins.protectedNames) || !pins.protectedNames.length)
		errs.push("`protectedNames` is required");
	if (Array.isArray(pins.protectedNames) && !pins.protectedNames.includes(APP_VERDICT_CHECK))
		errs.push(
			`\`protectedNames\` must include \`${APP_VERDICT_CHECK}\` (1.5.0): the app verdict's name is reserved before the app exists.`,
		);
	if (pins.appVerdict !== undefined) {
		const a = pins.appVerdict;
		if (
			!a ||
			typeof a !== "object" ||
			a.check !== APP_VERDICT_CHECK ||
			typeof a.appSlug !== "string" ||
			!/^[a-z0-9][a-z0-9-]*$/.test(a.appSlug) ||
			a.appSlug === GITHUB_ACTIONS_APP
		)
			errs.push(
				`\`appVerdict\` must be { check: "${APP_VERDICT_CHECK}", appSlug: "<the dedicated app's slug, not github-actions>" }`,
			);
	}
	if (!pins.verdictCheck) errs.push("`verdictCheck` is required");
	else if (!pins.protectedNames?.includes(pins.verdictCheck))
		errs.push("`verdictCheck` must be one of `protectedNames`");
	for (const c of pins.genuine?.checks || [])
		if (!pins.protectedNames?.includes(c))
			errs.push(`genuine check ${c} must be in protectedNames`);
	const ci = pins.ciRequired;
	if (
		!ci ||
		typeof ci !== "object" ||
		!ci.workflow ||
		!Array.isArray(ci.checks) ||
		!ci.checks.length ||
		!ci.checks.every((c) => typeof c === "string" && c.length)
	)
		errs.push(
			"`ciRequired.workflow` and `ciRequired.checks` are required (1.4.0): the required CI contexts must be named, or a result under those names could come from anywhere.",
		);
	else {
		if (!pins.pinned?.[ci.workflow])
			errs.push("`ciRequired.workflow` must itself be pinned");
		for (const c of ci.checks)
			if (pins.protectedNames?.includes(c))
				errs.push(
					`ciRequired check ${c} must not also be in protectedNames (different source workflow)`,
				);
	}
	if (!pins.verifier || typeof pins.verifier !== "object")
		errs.push(
			"`verifier` is required: the judge's own source must be pinned, or a PR could rewrite it.",
		);
	else
		for (const p of VERIFIER_PATHS) {
			const list = pins.verifier[p];
			if (
				!Array.isArray(list) ||
				!list.length ||
				!list.every((h) => /^[0-9a-f]{64}$/.test(h))
			)
				errs.push(
					`verifier[${p}] must be a non-empty list of sha256 hex digests`,
				);
		}
	return errs;
}

/**
 * Static part: decided from git objects only.
 * `files` describes the PR:  { [path]: { touched, head, base, mergeBase } } for pinned paths,
 * `workflows`: { [path]: content } — every workflow file at the PR head.
 */
export function evaluateStatic({ pins, pinnedState, workflows }) {
	const errors = [],
		notes = [];
	for (const [path, allowed] of Object.entries(pins.pinned)) {
		const st = pinnedState[path] || {};
		if (st.touched) {
			if (st.head == null) {
				errors.push(
					`${path} is deleted or renamed by this PR — the gate workflow cannot be removed through a PR.`,
				);
				continue;
			}
			const h = sha256(st.head);
			if (!allowed.includes(h))
				errors.push(
					`${path} is modified by this PR and its content (sha256 ${h}) is not pre-approved in ${PINS_PATH} on the base branch. A gate workflow change needs two PRs: first add the new hash to ${PINS_PATH}, then change the workflow.`,
				);
			else
				notes.push(
					`${path} modified to a pre-approved version (sha256 ${h.slice(0, 12)}…)`,
				);
			if (st.base != null && st.mergeBase != null && st.base !== st.mergeBase)
				errors.push(
					`${path} changed on the base branch after this PR branched; rebase so the version that runs is the version that is checked.`,
				);
		} else {
			if (st.base == null) {
				errors.push(`${path} is missing on the base branch — fail-closed.`);
				continue;
			}
			const h = sha256(st.base);
			if (!allowed.includes(h))
				errors.push(
					`${path} on the base branch (sha256 ${h}) is not in ${PINS_PATH} — the base branch is inconsistent; fail-closed.`,
				);
			else notes.push(`${path} unchanged (base version, pinned)`);
		}
	}
	for (const [path, allowed] of Object.entries(pins.verifier || {})) {
		const st = pinnedState[path] || {};
		if (st.touched) {
			if (st.head == null) {
				errors.push(
					`${path} is deleted or renamed by this PR — the verifier's own source cannot be removed through a PR.`,
				);
				continue;
			}
			const h = sha256(st.head);
			if (!allowed.includes(h))
				errors.push(
					`${path} is modified by this PR and its content (sha256 ${h}) is not pre-approved in ${PINS_PATH} on the base branch — the verifier's own source is not the judge's to rewrite. Changing it needs two PRs: first add the new hash, then change the file.`,
				);
			else
				notes.push(
					`${path} (verifier source) modified to a pre-approved version (sha256 ${h.slice(0, 12)}…)`,
				);
			if (st.base != null && st.mergeBase != null && st.base !== st.mergeBase)
				errors.push(
					`${path} (verifier source) changed on the base branch after this PR branched; rebase so the version that judges is the version that is checked.`,
				);
		} else {
			if (st.base == null) {
				errors.push(`${path} (verifier source) is missing on the base branch — fail-closed.`);
				continue;
			}
			const h = sha256(st.base);
			if (!allowed.includes(h))
				errors.push(
					`${path} (verifier source) on the base branch (sha256 ${h}) is not in ${PINS_PATH} — the base branch is inconsistent; fail-closed.`,
				);
			else notes.push(`${path} (verifier source) unchanged (base version, pinned)`);
		}
	}
	for (const [path, content] of Object.entries(workflows)) {
		if (pins.pinned[path]) continue;
		for (const j of jobNames(content)) {
			for (const n of [...pins.protectedNames, ...(pins.ciRequired?.checks || [])]) {
				if (nameCouldBe(j.name, n))
					errors.push(
						`${path}:${j.line} job \`${j.id}\` is published as \`${j.name}\`, which can impersonate the protected check \`${n}\`. Protected names: ${[...pins.protectedNames, ...(pins.ciRequired?.checks || [])].join(", ")}.`,
					);
			}
		}
		for (const g of forgingPermissions(content))
			errors.push(
				`${path}:${g.line} grants \`${g.grant}\` — a PR-run workflow with this permission could publish a forged doc-gate result. Only the pinned verifier may hold it.`,
			);
	}
	for (const [path, content] of Object.entries(workflows)) {
		// Pinned gate workflows are already governed by an exact sha256 approval (verification 1),
		// which is strictly stronger than a ref format. Scanning them here would deadlock the
		// two-step protocol: the PR that pins them is judged before the pinned version exists.
		if (pins.pinned[path]) continue;
		for (const v of actionRefViolations(content, path))
			errors.push(`${v} — التثبيتُ على SHA كاملٍ إلزاميّ (تحقّق ٤).`);
	}
	// 1.5.0 (verification 7): the verifier workflow at the head keeps its static safety rules.
	if (VERDICT_WORKFLOW in workflows) {
		const bad = trustedWorkflowViolations(workflows[VERDICT_WORKFLOW]);
		for (const b of bad) errors.push(`${VERDICT_WORKFLOW}: ${b} — the verifier must never run PR-controlled input.`);
		if (!bad.length) notes.push(`${VERDICT_WORKFLOW} keeps its static safety rules (no expression in run:, default-branch checkout only)`);
	}
	return { errors, notes };
}

/**
 * Dynamic part: decided from the GitHub API state of the head SHA.
 * checkRuns: [{ id, name, status, conclusion, app: { slug }, check_suite: { id } }]
 * suiteRuns: { [checkSuiteId]: { path, event, head_sha } | null }
 * statuses:  [{ context, state, creator: { login } }]
 */
export function evaluateDynamic({
	pins,
	headSha,
	checkRuns,
	suiteRuns,
	statuses,
	gateEvent = "pull_request",
}) {
	const errors = [],
		notes = [];
	let pending = false;
	const wf = pins.genuine.workflow;
	const protectedSet = new Set(pins.protectedNames);
	const genuine = new Map(pins.genuine.checks.map((c) => [c, []]));
	for (const cr of checkRuns) {
		if (!protectedSet.has(cr.name) || isVerdictRun(pins, cr)) continue;
		const slug = cr.app?.slug;
		if (slug !== GITHUB_ACTIONS_APP) {
			errors.push(
				`check run \`${cr.name}\` (id ${cr.id}) was published by app \`${slug}\`, not by GitHub Actions.`,
			);
			continue;
		}
		const run = suiteRuns[cr.check_suite?.id];
		const path = run?.path ? String(run.path).replace(/@.*$/, "") : null;
		if (
			!run ||
			path !== wf ||
			run.event !== gateEvent ||
			(run.head_sha && run.head_sha !== headSha)
		) {
			errors.push(
				`check run \`${cr.name}\` (id ${cr.id}) does not come from a ${gateEvent} run of ${wf} (came from ${path || "an unknown workflow"}, event ${run?.event || "?"}) — impersonation of a protected check.`,
			);
			continue;
		}
		if (genuine.has(cr.name)) genuine.get(cr.name).push(cr);
	}
	for (const [name, runs] of genuine) {
		if (!runs.length) {
			errors.push(
				`no genuine \`${name}\` check run from ${wf} exists on ${headSha.slice(0, 12)}.`,
			);
			continue;
		}
		const latest = runs.reduce((a, b) => (b.id > a.id ? b : a));
		if (latest.status !== "completed") {
			pending = true;
			notes.push(
				`genuine \`${name}\` (id ${latest.id}) is still ${latest.status}`,
			);
		} else if (latest.conclusion !== "success")
			errors.push(
				`genuine \`${name}\` (id ${latest.id}) concluded \`${latest.conclusion}\`.`,
			);
		else notes.push(`genuine \`${name}\` succeeded (check run ${latest.id})`);
	}
	for (const s of statuses) {
		if (protectedSet.has(s.context))
			errors.push(
				`commit status \`${s.context}\` (state ${s.state}) was set by ${s.creator?.login || "?"} — protected names are published only as check runs by the gate; a status with this name is an impersonation attempt.`,
			);
	}
	// 1.4.0 — required CI contexts (verification 6).
	const ciWf = pins.ciRequired.workflow;
	const ciSet = new Set(pins.ciRequired.checks);
	for (const cr of checkRuns) {
		if (!ciSet.has(cr.name)) continue;
		const slug = cr.app?.slug;
		if (slug !== GITHUB_ACTIONS_APP) {
			errors.push(
				`check run \`${cr.name}\` (id ${cr.id}) was published by app \`${slug}\`, not by GitHub Actions — required CI contexts come only from ${ciWf}.`,
			);
			continue;
		}
		const run = suiteRuns[cr.check_suite?.id];
		const path = run?.path ? String(run.path).replace(/@.*$/, "") : null;
		if (
			!run ||
			path !== ciWf ||
			run.event !== gateEvent ||
			!run.head_sha ||
			run.head_sha !== headSha
		)
			errors.push(
				`check run \`${cr.name}\` (id ${cr.id}) does not come from a ${gateEvent} run of ${ciWf} on ${headSha.slice(0, 12)} (came from ${path || "an unknown workflow"}, event ${run?.event || "?"}, head ${run?.head_sha ? run.head_sha.slice(0, 12) : "?"}) — a required CI context from another source.`,
			);
	}
	for (const s of statuses) {
		if (ciSet.has(s.context))
			errors.push(
				`commit status \`${s.context}\` (state ${s.state}) was set by ${s.creator?.login || "?"} — this name is a required CI context, published only as a check run of ${ciWf}; a status with this name is refused whoever set it.`,
			);
	}
	return { errors, notes, pending };
}

/** 1.5.0 — a published verdict, not evidence: ours (GITHUB_TOKEN) or the configured app's. */
export function isVerdictRun(pins, cr) {
	if (cr.name === pins.verdictCheck) return true;
	return (
		cr.name === APP_VERDICT_CHECK &&
		Boolean(pins.appVerdict) &&
		cr.app?.slug === pins.appVerdict.appSlug
	);
}

/**
 * 1.5.0 — the base a verdict is judged against (pure). Always the default branch: a check run is
 * bound to a commit, and every PR with that head reads the same verdict, so the verdict must hold
 * for the branch the ruleset protects. A PR to another branch is judged against the default branch
 * too (it may fail there — correctly); a merge queue for another branch is refused.
 */
export function judgedBase({ prBase, defaultBranch, queued }) {
	if (!defaultBranch)
		return { error: "the repository's default branch is unknown — fail-closed." };
	if (queued && queued.baseRef !== defaultBranch)
		return {
			error: `a merge queue for \`${queued.baseRef}\`, not the default branch \`${defaultBranch}\` — fail-closed.`,
		};
	const note =
		prBase && prBase !== defaultBranch
			? `the PR targets \`${prBase}\`; judged against the default branch \`${defaultBranch}\` (a verdict is bound to the commit, so it must hold where the ruleset applies).`
			: null;
	return { baseRef: defaultBranch, note };
}

/**
 * 1.5.0 — the evidence key (pure): the newest genuine doc-gate check run (by id) on the head, from
 * the pinned workflow and the expected event. Every new genuine run — a re-run included — gets a
 * larger id, and its completion starts a verifier run of its own.
 */
export function genuineKey({ pins, headSha, checkRuns, suiteRuns, gateEvent = "pull_request" }) {
	let k = 0;
	for (const cr of checkRuns) {
		if (!pins.genuine.checks.includes(cr.name) || cr.app?.slug !== GITHUB_ACTIONS_APP) continue;
		const run = suiteRuns[cr.check_suite?.id];
		const path = run?.path ? String(run.path).replace(/@.*$/, "") : null;
		if (!run || path !== pins.genuine.workflow || run.event !== gateEvent) continue;
		if (run.head_sha && run.head_sha !== headSha) continue;
		if (Number.isSafeInteger(cr.id) && cr.id > k) k = cr.id;
	}
	return k;
}

const FENCE = /^fence:([1-9][0-9]{0,15}):(success|failure)$/;
/** 1.5.0 — the fence of a published verdict; verdicts without one (≤ 1.4.0) count as key 0. */
export function fenceOf(cr) {
	const m = FENCE.exec(String(cr?.external_id ?? ""));
	return m ? { k: Number(m[1]), v: m[2] } : { k: 0, v: null };
}

/**
 * 1.5.0 — whether (and what) to publish, decided inside the per-SHA concurrency group with values
 * re-read just before publishing (pure). Concurrency gives mutual exclusion, not order.
 */
export function fenceDecision({ key, conclusion, liveKey, published = [] }) {
	if (conclusion !== "success" && conclusion !== "failure")
		return { publish: false, reason: "no completed verdict" };
	if (!key)
		return conclusion === "failure"
			? { publish: true, conclusion: "failure", reason: "no evidence needed for a failure" }
			: { publish: false, reason: "a success without evidence is never published" };
	const fences = published.map(fenceOf);
	const forged = fences.filter((f) => f.k > Math.max(key, liveKey));
	if (forged.length)
		return {
			publish: true,
			conclusion: "failure",
			reason: `a published verdict carries a fence (${forged[0].k}) newer than any genuine run — fail-closed`,
		};
	if (liveKey > key)
		return {
			publish: false,
			reason: `stale evidence: genuine check run ${liveKey} is newer than ${key}; the verifier run it starts decides`,
		};
	const maxPub = Math.max(0, ...fences.map((f) => f.k));
	if (maxPub > key)
		return { publish: false, reason: `a verdict for newer evidence (${maxPub}) is already published` };
	if (fences.some((f) => f.k === key && f.v && f.v !== conclusion))
		return {
			publish: true,
			conclusion: "failure",
			reason: "conflicting verdicts for the same evidence — fail-closed",
		};
	return { publish: true, conclusion, reason: "current evidence" };
}

/** 1.5.0 — the app verdict path (pure). Absent token → off; it never turns into a success. */
export function appVerdictPlan({ token, appVerdict }) {
	if (!token)
		return {
			mode: "off",
			note: appVerdict
				? `app verdict configured but no app token in this run — only \`doc-gate-integrity\` is published`
				: null,
		};
	if (!appVerdict)
		return {
			mode: "error",
			error: "an app token is present but `appVerdict` is not configured in WORKFLOW_PINS.json — the app verdict is refused",
		};
	return { mode: "publish", name: appVerdict.check, appSlug: appVerdict.appSlug };
}

/**
 * 1.5.0 — static safety rules for the verifier workflow (pure): it runs with the default branch's
 * code on untrusted PR data, so no `${{ }}` expression may reach a shell (`run:`), every checkout is
 * of the default branch without persisted credentials, and the only commands run the verifier from
 * the default branch. Returns the violations.
 */
export function trustedWorkflowViolations(text) {
	const v = [];
	const lines = stripYamlComments(String(text ?? "")).split("\n");
	const allowedRun = /^node tools\/doc-gate\/integrity\.mjs$/;
	for (let i = 0; i < lines.length; i++) {
		const m = /^(\s*)(?:-\s+)?run:\s*(.*)$/.exec(lines[i]);
		if (m) {
			const indent = m[1].length;
			let body = [m[2]];
			if (/^[|>][-+0-9]*\s*$/.test(m[2])) {
				body = [];
				for (let j = i + 1; j < lines.length; j++) {
					if (lines[j].trim() === "") continue;
					if (lines[j].search(/\S/) <= indent) break;
					body.push(lines[j].trim());
				}
			}
			for (const b of body) {
				if (b.includes("${{")) v.push(`line ${i + 1}: an expression inside run: (${b.slice(0, 80)})`);
				else if (b && !allowedRun.test(b.trim()))
					v.push(`line ${i + 1}: run: executes something other than the default-branch verifier (${b.slice(0, 80)})`);
			}
		}
		const r = /^\s*ref:\s*(.*)$/.exec(lines[i]);
		if (r && r[1].trim() !== "${{ github.event.repository.default_branch }}")
			v.push(`line ${i + 1}: checkout ref is not the default branch (${r[1].trim()})`);
		if (/^\s*(?:-\s+)?uses:\s*actions\/checkout@/.test(lines[i])) {
			const block = lines.slice(i + 1, i + 12).join("\n");
			if (!/persist-credentials:\s*false/.test(block))
				v.push(`line ${i + 1}: checkout without persist-credentials: false`);
			if (!/ref:\s*\$\{\{ github\.event\.repository\.default_branch \}\}/.test(block))
				v.push(`line ${i + 1}: checkout without an explicit default-branch ref`);
		}
		if (/\b(?:head_sha|head_branch|head_commit|pull_requests|display_title)\b/.test(lines[i]) && !/^\s*group:/.test(lines[i]))
			v.push(`line ${i + 1}: reads PR-controlled event data (${lines[i].trim().slice(0, 80)})`);
	}
	return v;
}

/**
 * 1.2.1 — the head commit the doc-gate run was for may no longer be reachable: a PR
 * rebased (e.g. by Dependabot) after its doc-gate run started moves refs/pull/N/head,
 * so the old SHA is never fetched and `git merge-base` used to crash the job (exit 2)
 * with no verdict. That commit cannot be judged, so it gets an explicit failure
 * verdict (fail-closed) and the current head is judged by its own run.
 */
export function headResolution({ headSha, present, prNumber, prHead }) {
	if (present) return { evaluate: true };
	const superseded = Boolean(prHead) && prHead !== headSha;
	return {
		evaluate: false,
		conclusion: "failure",
		title: superseded
			? "PR head superseded — this commit was not evaluated"
			: "Head commit unavailable — not evaluated",
		lines: [
			`- Commit \`${headSha}\` is not reachable from the repository (not in ${prNumber ? `refs/pull/${prNumber}/head` : "any fetched ref"}, and fetching it by SHA failed).`,
			...(superseded
				? [
						`- PR #${prNumber} now points to \`${prHead}\`; that commit is judged by the doc-gate run of its own push.`,
					]
				: []),
			"- Fail-closed: a commit whose tree cannot be read is never reported as verified.",
		],
	};
}

/**
 * 1.2.2 — how a verdict is published (pure; tested).
 * A pending verdict (the genuine doc-gate run is still in progress) used to be published as an
 * `in_progress` check run. When that workflow_run had been started by a doc-gate run that the
 * concurrency group cancelled, nothing ever completed it: every later verdict was a NEW check run,
 * and the ruleset kept reporting the required check as "expected" next to a successful one
 * (measured on wasla-trust#52, check run 149209998956). Now:
 *   - pending  → nothing is published. A missing required check blocks exactly like a pending one,
 *                and the genuine run's own completion always triggers the verdict that counts;
 *   - completed → the verdict is created, and every check run of the same name on the same head that
 *                GitHub Actions left `queued`/`in_progress` is completed with the same verdict.
 */
export function publishPlan({ conclusion, existing = [], appSlug = GITHUB_ACTIONS_APP }) {
	if (!conclusion) return { create: false, complete: [] };
	const complete = existing
		.filter((cr) => cr.status !== "completed" && cr.app?.slug === appSlug)
		.map((cr) => cr.id);
	return { create: true, complete };
}

export function verdict(stat, dyn) {
	const errors = [...stat.errors, ...dyn.errors];
	if (errors.length)
		return {
			conclusion: "failure",
			errors,
			notes: [...stat.notes, ...dyn.notes],
		};
	if (dyn.pending)
		return { conclusion: null, errors, notes: [...stat.notes, ...dyn.notes] };
	return {
		conclusion: "success",
		errors,
		notes: [...stat.notes, ...dyn.notes],
	};
}

// ───────────────────────────── I/O (git + GitHub API) ─────────────────────────────

function git(repoDir, args, opts = {}) {
	return execFileSync("git", args, {
		cwd: repoDir,
		encoding: "utf8",
		maxBuffer: 256 * 1024 * 1024,
		stdio: ["ignore", "pipe", opts.quiet ? "ignore" : "inherit"],
	});
}
function gitShow(repoDir, rev, path) {
	try {
		return git(repoDir, ["show", `${rev}:${path}`], { quiet: true });
	} catch {
		return null;
	}
}

async function api(token, url, init = {}) {
	const res = await fetch(
		url.startsWith("http") ? url : `https://api.github.com${url}`,
		{
			...init,
			headers: {
				Accept: "application/vnd.github+json",
				"X-GitHub-Api-Version": "2022-11-28",
				...(token ? { Authorization: `Bearer ${token}` } : {}),
				...(init.headers || {}),
			},
		},
	);
	if (!res.ok)
		throw new Error(
			`GitHub API ${init.method || "GET"} ${url} → ${res.status} ${await res.text()}`,
		);
	return { body: await res.json(), link: res.headers.get("link") || "" };
}
async function paged(token, url, key) {
	const out = [];
	let next = url;
	for (let i = 0; next && i < 20; i++) {
		const { body, link } = await api(token, next);
		out.push(...(key ? body[key] : body));
		next = (link.match(/<([^>]+)>;\s*rel="next"/) || [])[1];
	}
	return out;
}

function parseArgs(argv) {
	const a = {};
	for (let i = 0; i < argv.length; i++) {
		const k = argv[i];
		if (k === "--dry-run") a.dryRun = true;
		else if (k.startsWith("--")) a[k.slice(2)] = argv[++i];
	}
	return a;
}

export async function main(argv = process.argv.slice(2)) {
	const args = parseArgs(argv);
	const repoDir = args["repo-dir"] || ".";
	const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN || "";
	const repo = args.repo || process.env.GITHUB_REPOSITORY;
	let event = {};
	if (
		process.env.GITHUB_EVENT_PATH &&
		existsSync(process.env.GITHUB_EVENT_PATH)
	)
		event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, "utf8"));
	const wr = event.workflow_run;
	let headSha = args.head || wr?.head_sha;
	let prNumber = args.pr ? Number(args.pr) : wr?.pull_requests?.[0]?.number;
	let baseRef = args.base || wr?.pull_requests?.[0]?.base?.ref;
	if (!repo) {
		console.error("integrity: --repo or GITHUB_REPOSITORY is required");
		return 2;
	}
	// 1.3.0: which event's doc-gate results this verdict may accept (exactly one).
	const gate = expectedGateEvent({
		event: args.event || wr?.event,
		headBranch: args["head-branch"] || wr?.head_branch,
	});
	if (gate.error) {
		console.error(`integrity: ${gate.error}`);
		return 2;
	}
	const queued = gate.mergeGroup || null;
	if (queued) {
		// A merge-group commit is not a PR head: judge it by SHA (refs/pull/N/head is the PR's own
		// head, a different commit) against the base branch the queue names.
		prNumber = undefined;
		baseRef ||= queued.baseRef;
	}
	if (prNumber && (!headSha || !baseRef)) {
		const { body: pr } = await api(token, `/repos/${repo}/pulls/${prNumber}`);
		headSha ||= pr.head.sha;
		baseRef ||= pr.base.ref;
	}
	if (!prNumber && headSha && !queued) {
		// fork PRs: workflow_run.pull_requests is empty — find the open PR whose head is this SHA
		const prs = await paged(
			token,
			`/repos/${repo}/pulls?state=open&per_page=100`,
		);
		const pr = prs.find((p) => p.head.sha === headSha);
		if (pr) {
			prNumber = pr.number;
			baseRef ||= pr.base.ref;
		}
	}
	if (!headSha) {
		console.error(
			"integrity: no head SHA (not a workflow_run event and no --pr/--head)",
		);
		return 2;
	}
	// 1.5.0: judge against the default branch only. `--base` on the command line (local runs) is
	// taken as the operator's default branch; in Actions the event names the default branch.
	let defaultBranch =
		args["default-branch"] || event.repository?.default_branch || (args.base && !wr ? args.base : null);
	if (!defaultBranch) {
		const { body: r } = await api(token, `/repos/${repo}`);
		defaultBranch = r.default_branch;
	}
	const jb = judgedBase({ prBase: baseRef, defaultBranch, queued });
	if (jb.error) {
		console.error(`integrity: ${jb.error}`);
		return 2;
	}
	baseRef = jb.baseRef;

	// Objects: base branch + PR head (as data only — nothing from the PR is executed).
	git(repoDir, [
		"fetch",
		"--no-tags",
		"-q",
		"origin",
		`+refs/heads/${baseRef}:refs/remotes/origin/${baseRef}`,
	]);
	if (prNumber)
		git(repoDir, [
			"fetch",
			"--no-tags",
			"-q",
			"origin",
			`+refs/pull/${prNumber}/head:refs/remotes/origin/pr-${prNumber}`,
		]);
	else git(repoDir, ["fetch", "--no-tags", "-q", "origin", headSha]);
	const base = `origin/${baseRef}`;

	const out = [];
	const publish = async (conclusion, title, lines) => {
		const summary = lines.join("\n");
		out.push(
			`doc-gate-integrity ${INTEGRITY_VERSION} · ${repo}${prNumber ? ` #${prNumber}` : ""}${queued ? ` · merge queue (PR #${queued.prNumber})` : ""} · head ${headSha.slice(0, 12)} · base ${baseRef}`,
			title,
			summary,
		);
		console.log(out.join("\n"));
		if (process.env.GITHUB_STEP_SUMMARY)
			try {
				appendFileSync(
					process.env.GITHUB_STEP_SUMMARY,
					`## doc-gate-integrity\n\n${title}\n\n${summary}\n`,
				);
			} catch {}
		if (args.dryRun)
			return conclusion === "success" || conclusion === null ? 0 : 1;
		// 1.5.0 fencing: re-read the live evidence just before publishing (inside the concurrency group).
		const liveKey = fence.ready ? await liveGenuineKey() : 0;
		const key = fence.key;
		const one = async ({ name, slug, writeToken }) => {
			const existing = await paged(
				token,
				`/repos/${repo}/commits/${headSha}/check-runs?check_name=${encodeURIComponent(name)}&filter=all&per_page=100`,
				"check_runs",
			);
			const plan = publishPlan({ conclusion, existing, appSlug: slug });
			if (!plan.create) {
				console.log(
					`${name}: pending — nothing published; the genuine doc-gate run's completion triggers the verdict.`,
				);
				return;
			}
			const published = existing.filter(
				(cr) => cr.app?.slug === slug && cr.status === "completed",
			);
			const d = fenceDecision({ key, conclusion, liveKey, published });
			if (!d.publish) {
				console.log(`${name}: nothing published — ${d.reason}`);
				return;
			}
			const body = {
				name,
				head_sha: headSha,
				status: "completed",
				conclusion: d.conclusion,
				output: {
					title: d.conclusion === conclusion ? title : `Gate integrity FAILED (fence)`,
					summary: `${d.conclusion === conclusion ? "" : `**Fence:** ${d.reason}\n\n`}${summary}`.slice(0, 60000),
				},
			};
			if (key) body.external_id = `fence:${key}:${d.conclusion}`;
			if (process.env.GITHUB_SERVER_URL && process.env.GITHUB_RUN_ID)
				body.details_url = `${process.env.GITHUB_SERVER_URL}/${repo}/actions/runs/${process.env.GITHUB_RUN_ID}`;
			await api(writeToken, `/repos/${repo}/check-runs`, {
				method: "POST",
				body: JSON.stringify(body),
				headers: { "Content-Type": "application/json" },
			});
			console.log(`${name}: published ${d.conclusion} (${d.reason}; evidence ${key}, live ${liveKey})`);
			for (const id of plan.complete) {
				const { name: _n, head_sha: _h, external_id: _e, ...patch } = body;
				try {
					await api(writeToken, `/repos/${repo}/check-runs/${id}`, {
						method: "PATCH",
						body: JSON.stringify(patch),
						headers: { "Content-Type": "application/json" },
					});
					console.log(`completed stale check run ${id} with the same verdict`);
				} catch (e) {
					console.error(`could not complete stale check run ${id}: ${e.message}`);
				}
			}
		};
		await one({ name: pinsName, slug: GITHUB_ACTIONS_APP, writeToken: token });
		// 1.5.0 dual publish: the app verdict, only with an app token and a configured app.
		const ap = appVerdictPlan({ token: appToken, appVerdict: pins?.appVerdict });
		if (ap.note) console.log(ap.note);
		if (ap.mode === "error") {
			console.error(`integrity: ${ap.error}`);
			return 1;
		}
		if (ap.mode === "publish")
			try {
				await one({ name: ap.name, slug: ap.appSlug, writeToken: appToken });
			} catch (e) {
				console.error(`integrity: the app verdict could not be published — ${e.message}`);
				return 1;
			}
		return 0;
	};
	const appToken = process.env.DOC_GATE_VERDICT_TOKEN || "";
	const fence = { ready: false, key: 0 };
	let pins = null;
	const liveGenuineKey = async () => {
		const runs = await paged(
			token,
			`/repos/${repo}/commits/${headSha}/check-runs?filter=all&per_page=100`,
			"check_runs",
		);
		for (const cr of runs) {
			const id = cr.check_suite?.id;
			if (!pins.genuine.checks.includes(cr.name) || cr.app?.slug !== GITHUB_ACTIONS_APP) continue;
			if (id == null || id in suiteRuns) continue;
			const { body } = await api(token, `/repos/${repo}/actions/runs?check_suite_id=${id}&per_page=5`);
			suiteRuns[id] = body.workflow_runs?.[0] || null;
		}
		return genuineKey({ pins, headSha, checkRuns: runs, suiteRuns, gateEvent: gate.event });
	};
	const suiteRuns = {};

	let pinsName = "doc-gate-integrity";
	const pinsText = gitShow(repoDir, base, PINS_PATH);
	try {
		pins = JSON.parse(pinsText);
	} catch {
		pins = null;
	}
	const pinErrs =
		pinsText == null
			? [`${PINS_PATH} is missing on ${base}`]
			: validatePins(pins);
	if (pinErrs.length)
		return publish(
			"failure",
			"Configuration error — fail-closed",
			pinErrs.map((e) => `- ${e}`),
		);
	pinsName = pins.verdictCheck;

	const hasCommit = (sha) => {
		try {
			git(repoDir, ["cat-file", "-e", `${sha}^{commit}`], { quiet: true });
			return true;
		} catch {
			return false;
		}
	};
	let present = hasCommit(headSha);
	if (!present) {
		try {
			git(repoDir, ["fetch", "--no-tags", "-q", "origin", headSha], {
				quiet: true,
			});
		} catch {}
		present = hasCommit(headSha);
	}
	let prHead = null;
	if (prNumber)
		try {
			prHead = git(repoDir, ["rev-parse", `refs/remotes/origin/pr-${prNumber}`], {
				quiet: true,
			}).trim();
		} catch {}
	const hr = headResolution({ headSha, present, prNumber, prHead });
	if (!hr.evaluate) return publish(hr.conclusion, hr.title, hr.lines);

	const mergeBase = git(repoDir, ["merge-base", base, headSha]).trim();
	const changed = new Set(
		git(repoDir, ["diff", "--name-only", "--no-renames", mergeBase, headSha])
			.split("\n")
			.filter(Boolean),
	);
	const pinnedState = {};
	for (const p of [
		...Object.keys(pins.pinned),
		...Object.keys(pins.verifier || {}),
	]) {
		pinnedState[p] = {
			touched: changed.has(p),
			head: gitShow(repoDir, headSha, p),
			base: gitShow(repoDir, base, p),
			mergeBase: gitShow(repoDir, mergeBase, p),
		};
	}
	const workflows = {};
	for (const p of git(repoDir, [
		"ls-tree",
		"-r",
		"--name-only",
		headSha,
		"--",
		".github/workflows/",
	])
		.split("\n")
		.filter(Boolean)) {
		if (/\.ya?ml$/.test(p)) workflows[p] = gitShow(repoDir, headSha, p) ?? "";
	}
	const stat = evaluateStatic({ pins, pinnedState, workflows });

	const checkRuns = await paged(
		token,
		`/repos/${repo}/commits/${headSha}/check-runs?filter=all&per_page=100`,
		"check_runs",
	);
	for (const cr of checkRuns) {
		const ciName = pins.ciRequired?.checks?.includes(cr.name);
		if (
			!ciName &&
			(!pins.protectedNames.includes(cr.name) || isVerdictRun(pins, cr))
		)
			continue;
		const id = cr.check_suite?.id;
		if (id == null || id in suiteRuns || cr.app?.slug !== GITHUB_ACTIONS_APP)
			continue;
		const { body } = await api(
			token,
			`/repos/${repo}/actions/runs?check_suite_id=${id}&per_page=5`,
		);
		suiteRuns[id] = body.workflow_runs?.[0] || null;
	}
	const statuses = await paged(
		token,
		`/repos/${repo}/commits/${headSha}/statuses?per_page=100`,
	);
	const dyn = evaluateDynamic({
		pins,
		headSha,
		checkRuns,
		suiteRuns,
		statuses,
		gateEvent: gate.event,
	});
	const v = verdict(stat, dyn);
	fence.key = genuineKey({ pins, headSha, checkRuns, suiteRuns, gateEvent: gate.event });
	fence.ready = true;
	if (jb.note) v.notes.unshift(jb.note);
	const lines = [
		...(v.errors.length
			? [
					"**Blocking findings:**",
					...v.errors.map((e, i) => `${i + 1}. ${e}`),
					"",
				]
			: []),
		"**Verified:**",
		...v.notes.map((n) => `- ${n}`),
		"",
		`Pins read from \`${base}:${PINS_PATH}\`; verifier code from the default branch (workflow_run). Policy: wasla-core docs/governance/DOCUMENTATION_RULE.md §4.`,
	];
	const title =
		v.conclusion === "success"
			? "Gate integrity verified"
			: v.conclusion === "failure"
				? `Gate integrity FAILED (${v.errors.length})`
				: "Waiting for the genuine doc-gate run";
	return publish(v.conclusion, title, lines);
}

if (import.meta.url === `file://${process.argv[1]}`) {
	main().then(
		(c) => process.exit(c),
		(e) => {
			console.error(`integrity: ${e.stack || e}`);
			process.exit(2);
		},
	);
}
