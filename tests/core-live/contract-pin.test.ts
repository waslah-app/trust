/**
 * الغرض: أمامَ Core الحقيقيِّ الذي سحبَته الوظيفة (`CORE_LIVE_DIR`، عند `WASLA_CORE_SHA`): كلُّ ملفٍّ في
 *   `contracts/core-pin.json` يطابقُ بصمتَه بايتاً ببايت، والحقولُ الإلزاميّةُ التي يشترطُها مُحلِّلُ Trust هي نفسُها
 *   `required:` في core-v1.yaml لـ`AccountLink` و`AccountLinkResult` و`AccountLinkReviewCase`.
 * الحالة: منفَّذ. بلا `CORE_LIVE_DIR` يُتخطّى، و`TRUST_REQUIRE_CORE_LIVE=1` يجعلُ التخطّي فشلاً.
 */
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { ACCOUNT_LINK_REQUIRED, ACCOUNT_LINK_RESULT_REQUIRED, REVIEW_CASE_REQUIRED, CORE_REVIEW_STATUSES, CORE_CONFLICT_KINDS } from "../../src/verification/core-links.js";
import { ACCOUNT_BASIS_ERASURE_REQUIRED, CHANNEL_TYPES, CORE_ERASE_PATH, RETAINED_REASONS } from "../../src/verification/core-erasure.js";

const DIR = process.env.CORE_LIVE_DIR;
const REQUIRED = process.env.TRUST_REQUIRE_CORE_LIVE === "1";
const pin = JSON.parse(readFileSync(new URL("../../contracts/core-pin.json", import.meta.url), "utf8")) as { core_sha: string; capabilities: { trust_event_ingress: boolean }; files: Record<string, string> };

it("CORE_LIVE_DIR is set when the job requires real Core", () => {
  if (REQUIRED) expect(DIR, "TRUST_REQUIRE_CORE_LIVE=1 without CORE_LIVE_DIR").toBeTruthy();
});

/** يستخرجُ `required: [...]` و`enum` من مخطّطٍ مسمّى في components/schemas (YAML بنمطِ Core المضغوط). */
function schemaBlock(yaml: string, name: string): string {
  const start = yaml.indexOf(`\n    ${name}:\n`);
  if (start < 0) throw new Error(`no schema ${name}`);
  const rest = yaml.slice(start + 1);
  const next = rest.slice(1).search(/\n    [A-Za-z]+:\n/);
  return next < 0 ? rest : rest.slice(0, next + 1);
}
const list = (s: string) => s.split(",").map((x) => x.trim()).filter(Boolean);
function requiredOf(block: string): string[] {
  return [...block.matchAll(/required: \[([^\]]*)\]/g)].flatMap((m) => list(m[1]!));
}
function enumOf(block: string, field: string): string[] {
  const m = new RegExp(`\\n\\s+${field}: \\{[^}]*enum: \\[([^\\]]*)\\]`).exec(block);
  if (!m) throw new Error(`no enum for ${field}`);
  return list(m[1]!);
}

/** `required:` كقائمةٍ كتليّةٍ (`- x`) على مستوى المخطّطِ نفسِه (ستُّ مسافات)، كما في `AccountBasisErasure`. */
function topRequiredList(block: string): string[] {
  const m = /\n      required:\n((?:        - [^\n]+\n)+)/.exec(block);
  if (!m) throw new Error("no block-style required list");
  return m[1]!.split("\n").map((l) => l.replace(/^\s*- /, "").trim()).filter(Boolean);
}

describe.skipIf(!DIR)("Core contract pin against the real Core checkout", () => {
  it("the checkout is the pinned commit", () => {
    expect(execFileSync("git", ["-C", DIR!, "rev-parse", "HEAD"], { encoding: "utf8" }).trim()).toBe(pin.core_sha);
  });

  it("every fingerprinted file matches byte for byte", () => {
    for (const [file, digest] of Object.entries(pin.files)) {
      const actual = `sha256:${createHash("sha256").update(readFileSync(join(DIR!, file))).digest("hex")}`;
      expect(actual, file).toBe(digest);
    }
  });

  it("Trust's parser requires exactly the fields core-v1.yaml requires, and knows its enums", () => {
    const yaml = readFileSync(join(DIR!, "contracts/openapi/core-v1.yaml"), "utf8");
    expect(requiredOf(schemaBlock(yaml, "AccountLink"))).toEqual([...ACCOUNT_LINK_REQUIRED]);
    expect([...requiredOf(schemaBlock(yaml, "AccountLink")), ...requiredOf(schemaBlock(yaml, "AccountLinkResult"))]).toEqual([...ACCOUNT_LINK_RESULT_REQUIRED]);
    const review = schemaBlock(yaml, "AccountLinkReviewCase");
    expect(requiredOf(review)).toEqual([...REVIEW_CASE_REQUIRED]);
    expect(enumOf(review, "status")).toEqual([...CORE_REVIEW_STATUSES]);
    expect(enumOf(review, "conflict_kind")).toEqual([...CORE_CONFLICT_KINDS]);
    expect(enumOf(review, "system")).toContain("wasla-trust");
  });

  it("the erase parser requires exactly AccountBasisErasure's fields and knows its enums (Core #153)", () => {
    const yaml = readFileSync(join(DIR!, "contracts/openapi/core-v1.yaml"), "utf8");
    expect(yaml).toContain(`\n  ${CORE_ERASE_PATH}:\n`);
    const erasure = schemaBlock(yaml, "AccountBasisErasure");
    expect(topRequiredList(erasure)).toEqual([...ACCOUNT_BASIS_ERASURE_REQUIRED]);
    expect(enumOf(erasure, "system")).toContain("wasla-trust");
    expect(enumOf(erasure, "channel_type")).toEqual([...CHANNEL_TYPES]);
    // `reason` بالنمطِ الكتليّ (`type:` ثمَّ `enum:` في سطرَين)، لا بالمضغوط.
    const reason = /\n\s+reason:\n\s+type: string\n\s+enum: \[([^\]]*)\]/.exec(erasure);
    expect(reason, "no enum for reason").not.toBeNull();
    // The pin includes core #179/#181: Core no longer carries the retired legacy-identity reason.
    // Trust now requires exact equality with the reasons it retains (fail closed on any unknown reason).
    const core = list(reason![1]!);
    expect(core).toEqual([...RETAINED_REASONS]);
  });

  it("capabilities.trust_event_ingress is true exactly when the pinned Core admits wasla-trust and holds Trust's contract byte for byte", () => {
    // Core #128 (0453cb3) قبلَ `trust.*` في الحافّةِ دونَ توسيعِ ملفِّ `envelope.schema.json` المنشور (توسيعُه كسرٌ بقاعدةِ
    // R-6/C1 وقرارُ مالك): فالقبولُ يُقرأُ من السجلّ — عقدٌ مالكُه `wasla-trust` ونسختُه في Core مطابقةٌ لملفِّ Trust بايتاً
    // ببايت (قاعدةُ X3 في Core) — أو من ظرفٍ منشورٍ يقبلُه. والبرهانُ التشغيليُّ في `events-ingress.test.ts`.
    const envelope = JSON.parse(readFileSync(join(DIR!, "contracts/events/envelope.schema.json"), "utf8")) as {
      properties: { producer: { enum: string[] }; event_type: { pattern: string } };
    };
    const envelopeAdmits =
      envelope.properties.producer.enum.includes("wasla-trust") && new RegExp(envelope.properties.event_type.pattern).test("trust.verification.changed");
    const registry = JSON.parse(readFileSync(join(DIR!, "contracts/registry.json"), "utf8")) as {
      contracts: Array<{ id: string; owner: string; file: string }>;
      vendored?: Array<{ repo: string; path: string; core: string }>;
    };
    const FILE = "contracts/events/trust.verification.changed.v1.schema.json";
    const entry = registry.contracts.find((c) => c.id === "trust.verification.changed.v1");
    const held = registry.vendored?.some((v) => v.repo === "wasla-trust" && v.path === FILE) ?? false;
    let identical = false;
    if (entry !== undefined) {
      const ours = readFileSync(new URL(`../../${FILE}`, import.meta.url));
      identical = Buffer.compare(ours, readFileSync(join(DIR!, entry.file))) === 0;
      // Core يحملُ نسختَنا: أيُّ تعديلٍ هنا يحتاجُ البايتاتِ نفسَها في Core، وإلّا فشلَت X3 هناك.
      expect(identical, `${FILE} differs from CORE's held copy`).toBe(true);
      expect(entry.owner).toBe("wasla-trust");
    }
    const registryAdmits = entry !== undefined && held && identical;
    expect(pin.capabilities.trust_event_ingress).toBe(envelopeAdmits || registryAdmits);
  });
});
