/**
 * الغرض: إثباتُ سلوكِ محرِّكِ كشفِ التباعُد (G-05 · المرحلة ٢) على تركيباتٍ صغيرةٍ
 *   محدَّدةٍ، لا على المخطّطاتِ الحقيقيةِ وحدها: هويّةٌ ⇒ لا فروق، فرقٌ جديدٌ ⇒ إفشال،
 *   فرقٌ مُعلَنٌ في الأساسِ ⇒ تمريرٌ، وتدهورٌ جديدٌ فوقَ الأساسِ ⇒ إفشال.
 * الحالة: منفَّذ. اختبارُ المستودعاتِ الحقيقيةِ يعملُ فقط عندَ ضبطِ
 *   `WASLA_SCHEMA_ROOTS=1` مع مساراتٍ موجودة؛ وإلّا يُتخطّى ويُذكرُ سببُه في التقرير.
 */
import { mkdtemp, mkdir, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  _internals,
  resolveAllowlistPath,
  classify,
  compareTables,
  extractSchema,
  gateVerdict,
  MissingRootError,
  pairsOf,
  run,
  stripComments,
} from "../../tools/schema-drift/drift.mjs";

const BASE = `
create table network_relationships (
  id uuid primary key,
  owner_user_id uuid not null references users(id) on delete cascade,
  counterpart_user_id uuid not null references users(id) on delete cascade,
  state text not null default 'pending',
  created_at timestamptz not null default now(),
  constraint network_relationships_no_self check (owner_user_id <> counterpart_user_id)
);
create unique index network_relationships_pair on network_relationships (owner_user_id, counterpart_user_id);
create trigger network_relationships_touch before update on network_relationships
  for each row execute function touch();
`;

const TABLE = "network_relationships";

const model = (sql: string) => extractSchema([{ file: "0001_init.sql", sql }])[TABLE]!;

describe("schema-drift · التحليل النصّي", () => {
  it("يزيل التعليقات ويحفظ النصوص التي تحتوي شرطتين", () => {
    const sql = "select '--ليس تعليقاً' as x; -- تعليقٌ حقيقي\nselect 2;";
    const clean = stripComments(sql);
    expect(clean).toContain("'--ليس تعليقاً'");
    expect(clean).not.toContain("تعليقٌ حقيقي");
  });

  it("يبني أعمدةً وقيوداً ومفاتيحَ ومشغّلاتٍ من نصِّ الهجرة", () => {
    const t = model(BASE);
    expect(Object.keys(t.columns)).toContain("owner_person_id");
    expect(t.columns.state?.default).toBe("'pending'");
    expect(t.checks.some((c) => c.includes("owner_person_id <> counterpart_person_id"))).toBe(true);
    expect(t.triggers).toHaveLength(1);
    expect(t.primaryKey).toEqual(["pk"]);
  });
});

describe("schema-drift · المقارنة", () => {
  it("مخطّطان متطابقان ⇒ لا فروق", () => {
    expect(compareTables(TABLE, model(BASE), model(BASE))).toEqual([]);
  });

  it("عمودٌ إضافيٌّ غيرُ قابلٍ للعدم ⇒ فرقٌ يغيّر السلوك ويُفشِل البوّابة", () => {
    const widened = model(BASE.replace("created_at", "score int not null,\n  created_at"));
    const findings = compareTables(TABLE, model(BASE), widened);
    const col = findings.find((f) => f.aspect === "column" && f.key === "score");
    expect(col).toBeDefined();
    expect(gateVerdict(classify(findings, null)).ok).toBe(false);
  });

  it("تخفيفُ قيد CHECK ⇒ فرقٌ سلوكيّ يُكشف", () => {
    const relaxed = model(BASE.replace("owner_user_id <> counterpart_user_id", "owner_user_id is not null"));
    const findings = compareTables(TABLE, model(BASE), relaxed);
    expect(findings.some((f) => f.aspect === "check")).toBe(true);
  });

  it("غيابُ مشغّلٍ في أحدِ الطرفين ⇒ فرقٌ سلوكيّ", () => {
    const withoutTrigger = model(BASE.slice(0, BASE.indexOf("create trigger")));
    const findings = compareTables(TABLE, model(BASE), withoutTrigger);
    expect(findings.some((f) => f.aspect === "trigger")).toBe(true);
  });

  it("الفروقُ المُعلَنةُ في الأساسِ تُمرَّر، والجديدةُ تُفشِل", () => {
    const relaxed = model(BASE.replace("owner_user_id <> counterpart_user_id", "owner_user_id is not null"));
    const findings = compareTables(TABLE, model(BASE), relaxed);
    const declared = findings.map((f) => ({
      pair: "core↔move",
      table: f.table,
      aspect: f.aspect,
      key: f.key,
      class: "behavior-changing",
      status: "open-decision",
      reason: "مُعلَنٌ في الأساسِ للاختبار",
      owner: "مالك",
    }));
    const known = classify(findings, { entries: declared });
    expect(known.every((f) => f.declared)).toBe(true);
    expect(gateVerdict(known).ok).toBe(true);

    const extra = model(
      BASE.replace("created_at", "score int not null,\n  created_at").replace(
        "owner_user_id <> counterpart_user_id",
        "owner_user_id is not null",
      ),
    );
    const mixed = gateVerdict(classify(compareTables(TABLE, model(BASE), extra), { entries: declared }));
    expect(mixed.ok).toBe(false);
    expect(mixed.blocking.some((f) => f.key === "score")).toBe(true);
  });

  it("يفصل أسماءَ الأدوار لا الأسماءَ الحرفية (identity_id ↔ user_id)", () => {
    const core = extractSchema([
      { file: "0023_trust_network.sql", sql: `create table trust_relationship (
         relationship_id uuid primary key,
         owner_identity_id uuid not null references identity(id),
         counterpart_identity_id uuid not null references identity(id),
         state text not null
       );` },
    ]).trust_relationship!;
    const move = extractSchema([
      { file: "WR-64.sql", sql: `create table network_relationships (
         id uuid primary key,
         owner_user_id uuid not null references users(id),
         counterpart_user_id uuid not null references users(id),
         state text not null
       );` },
    ]).network_relationships!;
    const findings = compareTables(TABLE, core, move);
    expect(findings.filter((f) => f.aspect === "column")).toEqual([]);
  });
});

describe("schema-drift · التشغيلُ الكاملُ على مجلَّدات", () => {
  it("يقرأُ أربعةَ جذورٍ ويُصنِّفُ ويُصدرُ حكماً", async () => {
    const root = await mkdtemp(join(tmpdir(), "schema-drift-"));
    const write = async (repo: string, sql: string) => {
      await mkdir(join(root, repo), { recursive: true });
      await writeFile(join(root, repo, "0001_init.sql"), sql);
    };
    await write("core", BASE.replace(/users/g, "identity").replace(/user_id/g, "identity_id"));
    await write("move", BASE.replace("created_at", "note text,\n  created_at"));
    const tables = { core: { relationship: "network_relationships" }, move: { relationship: "network_relationships" } };
    const out = await run({
      roots: { core: join(root, "core"), move: join(root, "move") },
      tables,
      allowlist: { entries: [] },
    });
    expect(out.results.length).toBeGreaterThan(0);
    expect(out.results.every((f) => f.pair === "core↔move")).toBe(true);
    expect(_internals.CLASSES).toContain(out.results[0]!.class);
  });
});

describe("schema-drift · خطُّ الأساس الافتراضي", () => {
  it("يستعمل allowlist.json المُلتزَم متى لم يُمرَّر مسارٌ صريح", () => {
    expect(resolveAllowlistPath(null)).toBe("tools/schema-drift/allowlist.json");
    expect(resolveAllowlistPath(undefined)).toBe("tools/schema-drift/allowlist.json");
    expect(resolveAllowlistPath("/tmp/x.json")).toBe("/tmp/x.json");
  });

  it("line الأساس المُلتزَم يحمل سببًا مكتوبًا وتصنيفًا صالحًا لكلِّ مدخل", async () => {
    const raw = JSON.parse(
      await readFile("tools/schema-drift/allowlist.json", "utf8"),
    ) as { entries: Array<Record<string, string>> };
    expect(raw.entries.length).toBeGreaterThanOrEqual(100);
    for (const e of raw.entries) {
      expect(_internals.CLASSES).toContain(e.class);
      expect(e.pair && e.table && e.aspect && e.key).toBeTruthy();
      expect((e.reason ?? "").length).toBeGreaterThanOrEqual(20);
    }
  });
});

describe("schema-drift · F-2: المصدرُ القانونيُّ لهجراتِ Move Pro (2026-12-24)", () => {
  const tablesOf = (repos: string[]) =>
    Object.fromEntries(repos.map((r) => [r, { relationship: "network_relationships" }]));
  const fixture = async (dirs: Record<string, string | null>) => {
    const root = await mkdtemp(join(tmpdir(), "schema-drift-f2-"));
    const roots: Record<string, string> = {};
    for (const [repo, sql] of Object.entries(dirs)) {
      await mkdir(join(root, repo), { recursive: true });
      if (sql !== null) await writeFile(join(root, repo, "0001_init.sql"), sql);
      roots[repo] = join(root, repo);
    }
    return roots;
  };

  it("tables.json الملتزَم لا يذكرُ الأرشيفَ «move»، والأزواجُ المشتقّةُ هي الثلاثةُ نفسُها", async () => {
    const cfg = JSON.parse(await readFile("tools/schema-drift/tables.json", "utf8")) as {
      tables: Record<string, Record<string, string>>;
    };
    expect(Object.keys(cfg.tables)).toEqual(["core", "move-pro", "trust"]);
    expect(pairsOf(Object.keys(cfg.tables)).map(([x, y]) => `${x}↔${y}`)).toEqual([
      "core↔move-pro",
      "core↔trust",
      "move-pro↔trust",
    ]);
  });

  it("الأزواجُ المشتقّةُ تحفظُ ترتيبَ القائمةِ الثابتةِ السابقةِ وأسماءَها (خطُّ الأساسِ يبقى مطابقاً)", () => {
    expect(pairsOf(["core", "move", "move-pro", "trust"]).map(([x, y]) => `${x}↔${y}`)).toEqual([
      "core↔move",
      "core↔move-pro",
      "core↔trust",
      "move↔move-pro",
      "move↔trust",
      "move-pro↔trust",
    ]);
  });

  it("غيابُ جذرِ move-pro يفشلُ مغلقاً ولا يُصدرُ حكماً جزئيّاً", async () => {
    const roots = await fixture({ core: BASE, trust: BASE });
    await expect(
      run({ roots, tables: tablesOf(["core", "move-pro", "trust"]), allowlist: { entries: [] } }),
    ).rejects.toBeInstanceOf(MissingRootError);
    await expect(
      run({ roots, tables: tablesOf(["core", "move-pro", "trust"]), allowlist: { entries: [] } }),
    ).rejects.toThrow(/move-pro/);
  });

  it("غيابُ ملفِّ الهجرةِ المطلوبِ من move-pro يُفشِلُ البوّابة", async () => {
    const roots = await fixture({ core: BASE, "move-pro": null, trust: BASE });
    const out = await run({
      roots,
      tables: tablesOf(["core", "move-pro", "trust"]),
      allowlist: { entries: [] },
    });
    expect(out.verdict.ok).toBe(false);
    expect(out.verdict.blocking.some((f) => (f.pair ?? "").includes("move-pro"))).toBe(true);
  });

  it("جذرٌ زائدٌ غيرُ مذكورٍ (مثل «move» من سيرِ عملٍ قديم) يُتجاهَلُ ولا يُغيّرُ الحكم", async () => {
    const tables = tablesOf(["core", "move-pro", "trust"]);
    const without = await run({
      roots: await fixture({ core: BASE, "move-pro": BASE, trust: BASE }),
      tables,
      allowlist: { entries: [] },
    });
    const withArchive = await run({
      roots: await fixture({ core: BASE, move: BASE.replace("created_at", "note text,\n  created_at"), "move-pro": BASE, trust: BASE }),
      tables,
      allowlist: { entries: [] },
    });
    expect(withArchive.ignoredRoots).toEqual(["move"]);
    expect(without.ignoredRoots).toEqual([]);
    expect(withArchive.results).toEqual(without.results);
    expect(withArchive.verdict).toEqual(without.verdict);
  });
});
