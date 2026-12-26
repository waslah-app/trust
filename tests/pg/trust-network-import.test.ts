/**
 * الغرض: مستورِدُ شبكةِ الثقةِ من Core (خطّةُ النقل، الخطوة 4) على PostgreSQL حقيقيٍّ مؤقّت: دفعةٌ **اصطناعيّة**
 *   بقواعدِ المصدِّرِ القانونيّة نفسِها، تُستورَدُ إلى مخطّطٍ مؤقّت، ثمّ: الأعداد والبصمات والعلاقات، إعادةُ التشغيلِ بلا
 *   تكرار، التشغيلُ الجافُّ لا يكتب، الانقطاعُ في المنتصفِ (اتّصالٌ مقطوعٌ داخلَ العمليّة، وSIGKILL حقيقيٌّ لمسارٍ منفصل)
 *   ثمّ الاستئناف، فشلُ الوجهة يرتدُّ ويُستأنَف، التعارضُ واليتيمُ والمكرَّرُ والانجراف، والتراجعُ عن التشغيل.
 * الحالة: منفَّذ. قاعدةٌ مؤقّتةٌ فقط (`DATABASE_URL`، مخطّطٌ عشوائيٌّ يُحذَفُ بعدَها).
 */
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  BATCH_FORMAT,
  BATCH_TABLES,
  BatchRefused,
  ImportBusy,
  SimulatedCrash,
  importTrustNetwork as importRaw,
  parseBatch,
  renderText,
  rollbackRun,
  sha256,
  tableChecksum,
  type BatchTable,
  type ImportOptions,
} from "../../src/migration/trust-network-import.js";
import { parseFault, trustNetworkImportMain } from "../../src/ops/trust-network-import.js";
import { DATABASE_URL, REQUIRE_DATABASE, scratchSchema, type Scratch } from "./harness.js";

const ROOT = fileURLToPath(new URL("../..", import.meta.url));

/** الحالاتُ العامّةُ تستوردُ الدفعةَ التي «أخرجَها Core» نفسَها: البصمةُ المتوقَّعةُ بصمةُ النصِّ ذاتِه. حالاتُ 128-M1 تستعملُ `importRaw`. */
const importTrustNetwork = (c: pg.Client, text: string, o: Omit<ImportOptions, "expectBatchSha256"> = {}) => importRaw(c, text, { expectBatchSha256: sha256(text), ...o });

// ── عالمٌ اصطناعيّ ──────────────────────────────────────────────────────────
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const A = id(1), B = id(2), C = id(3), D = id(4);
const ERASED = id(5); // شخصٌ ممحوّ
const CONFLICT = id(6); // ربطُ Core في حالةِ تعارض
const MISMATCH = id(7); // ربطٌ بمعرّفِ account_link غيرِ الذي في الدفعة
const MISSING = id(8); // لا حسابَ في Trust
const LINK = (n: number) => `11111111-0000-4000-8000-${String(n).padStart(12, "0")}`;
const CIRCLE1 = "22222222-0000-4000-8000-000000000001";
const CIRCLE2 = "22222222-0000-4000-8000-000000000002";
const CONSENT = (n: number) => `33333333-0000-4000-8000-${String(n).padStart(12, "0")}`;
const T0 = "2026-01-10T08:00:00.123456Z";
const T1 = "2026-02-11T09:30:00.000001Z";
const IMPORT_AS_OF = new Date("2026-12-26T00:00:00.000Z");

type Row = Record<string, string | boolean | null>;
type Rows = Record<BatchTable, Row[]>;

function syntheticRows(): Rows {
  return {
    relationships: [
      { owner_account_id: A, counterpart_account_id: B, state: "saved", created_at: T0, updated_at: T1 },
      { owner_account_id: A, counterpart_account_id: B, state: "saved", created_at: T0, updated_at: T1 }, // نسخةٌ مطابقة
      { owner_account_id: A, counterpart_account_id: C, state: "blocked", created_at: T0, updated_at: T1 }, // يغلبُ saved الأصيل
      { owner_account_id: B, counterpart_account_id: A, state: "restricted", created_at: T0, updated_at: T1 }, // الأصيلُ blocked يبقى
      { owner_account_id: A, counterpart_account_id: MISSING, state: "saved", created_at: T0, updated_at: T1 }, // يتيم
      { owner_account_id: C, counterpart_account_id: D, state: "saved", created_at: T0, updated_at: T1 }, // نسختانِ مختلفتان
      { owner_account_id: C, counterpart_account_id: D, state: "blocked", created_at: T0, updated_at: T1 },
      { owner_account_id: D, counterpart_account_id: A, state: "restricted", created_at: T0, updated_at: T0 },
    ],
    circles: [
      { source_circle_id: CIRCLE1, owner_account_id: A, circle_type: "personal_group", name: "العائلة", created_at: T0 },
      { source_circle_id: CIRCLE2, owner_account_id: ERASED, circle_type: "personal_group", name: "Old", created_at: T0 },
    ],
    circle_members: [
      { source_circle_id: CIRCLE1, member_account_id: B, status: "active", invited_by_account_id: A, note: "أخي", hidden_from_member: false, invited_at: T0, expires_at: null, joined_at: T1, notification_policy: "important" },
      { source_circle_id: CIRCLE1, member_account_id: C, status: "invited", invited_by_account_id: MISMATCH, note: null, hidden_from_member: true, invited_at: T0, expires_at: "2027-03-01T00:00:00.000000Z", joined_at: null, notification_policy: "all" },
      { source_circle_id: CIRCLE1, member_account_id: D, status: "invited", invited_by_account_id: A, note: null, hidden_from_member: false, invited_at: T0, expires_at: "2026-02-01T00:00:00.000000Z", joined_at: null, notification_policy: "all" },
      { source_circle_id: CIRCLE2, member_account_id: A, status: "active", invited_by_account_id: null, note: null, hidden_from_member: false, invited_at: T0, expires_at: null, joined_at: T0, notification_policy: "none" },
    ],
    consent_log: [
      { source_consent_id: CONSENT(1), source_circle_id: CIRCLE1, circle_deleted: false, actor_account_id: A, subject_account_id: B, action: "circle.invite", created_at: T0 },
      { source_consent_id: CONSENT(2), source_circle_id: id(99), circle_deleted: true, actor_account_id: A, subject_account_id: C, action: "circle.remove", created_at: T1 },
      { source_consent_id: CONSENT(3), source_circle_id: CIRCLE2, circle_deleted: false, actor_account_id: A, subject_account_id: null, action: "circle.create", created_at: T0 },
      { source_consent_id: CONSENT(4), source_circle_id: null, circle_deleted: false, actor_account_id: B, subject_account_id: null, action: "endorsement.consent", created_at: T1 },
    ],
    endorsements: [
      { endorser_account_id: A, subject_account_id: B, endorser_consented_at: T0, subject_consented_at: T1, endorser_revoked_at: null, subject_revoked_at: null, updated_at: T1 },
      { endorser_account_id: B, subject_account_id: C, endorser_consented_at: T0, subject_consented_at: T1, endorser_revoked_at: null, subject_revoked_at: null, updated_at: T1 }, // أصيلٌ موجود
      { endorser_account_id: C, subject_account_id: MISSING, endorser_consented_at: T0, subject_consented_at: T1, endorser_revoked_at: null, subject_revoked_at: null, updated_at: T1 },
    ],
  };
}

const BATCH_ACCOUNTS = [A, B, C, D, ERASED, CONFLICT, MISMATCH, MISSING].map((a, i) => ({ account_id: a, account_link_id: LINK(i + 1) }));

function batchText(rows: Rows = syntheticRows(), patch: (b: Record<string, unknown>) => void = () => undefined): string {
  const b: Record<string, unknown> = {
    format: BATCH_FORMAT,
    source_system: "core",
    export_id: "44444444-0000-4000-8000-000000000001",
    exported_at: "2026-12-26T00:00:00.000000Z",
    as_of: "2026-12-25T23:59:59.000000Z",
    accounts: BATCH_ACCOUNTS,
    counts: Object.fromEntries(BATCH_TABLES.map((t) => [t, rows[t].length])),
    checksums: Object.fromEntries(BATCH_TABLES.map((t) => [t, tableChecksum(t, rows[t])])),
    ...rows,
  };
  patch(b);
  return JSON.stringify(b, null, 2);
}

async function seedTrust(c: pg.Client): Promise<void> {
  const all = [A, B, C, D, ERASED, CONFLICT, MISMATCH];
  for (const [i, a] of all.entries()) {
    await c.query(
      `insert into trust_account (account_id, email, password_hash, created_at, updated_at)
       values ($1, $2, 'scrypt$16384$8$1$c2FsdA$aGFzaA', now(), now())`,
      [a, `p${i}@example.com`],
    );
    await c.query(
      `insert into trust_person (identity_id, wasla_code, full_name, identity_verified, erased_at) values ($1, $2, 'x', false, $3)`,
      [a, `WSL-000${i}-0000-0`, a === ERASED ? new Date() : null],
    );
    if (a === CONFLICT) {
      await c.query(`insert into trust_core_link (account_id, status, channel, updated_at) values ($1, 'conflict', 'email', now())`, [a]);
    } else {
      const link = a === MISMATCH ? LINK(70) : LINK(all.indexOf(a) + 1);
      await c.query(`insert into trust_core_link (account_id, status, channel, account_link_id, updated_at) values ($1, 'linked', 'email', $2, now())`, [a, link]);
    }
  }
  // بياناتٌ أصيلةٌ في Trust (كُتِبَت بعدَ تشغيلِ Trust) يجبُ أن تصمدَ أمامَ الاستيراد.
  await c.query(`insert into network_relationships (owner_identity_id, counterpart_identity_id, state, created_at, updated_at) values ($1, $2, 'saved', $3, $3), ($2, $1, 'saved', $3, $3), ($4, $1, 'blocked', $3, $3)`, [A, C, "2026-06-01T00:00:00Z", B]);
  await c.query(`insert into network_endorsements (endorser_identity_id, subject_identity_id, endorser_consented_at, subject_consented_at, created_at, updated_at) values ($1, $2, $3, null, $3, $3)`, [B, C, "2026-06-01T00:00:00Z"]);
}

const DEST = ["network_relationships", "circles", "circle_members", "circle_consent_log", "network_endorsements"];
const LEDGER = ["trust_network_import_run", "trust_network_import_phase", "trust_network_import_provenance", "trust_network_import_circle_map", "trust_network_import_issue"];

async function snapshot(c: pg.Client, tables: string[] = DEST): Promise<Record<string, string[]>> {
  const out: Record<string, string[]> = {};
  for (const t of tables) {
    const r = await c.query<{ j: string }>(`select row_to_json(x)::text as j from ${t} x`);
    out[t] = r.rows.map((x) => x.j).sort();
  }
  return out;
}
async function count(c: pg.Client, t: string): Promise<number> {
  return (await c.query<{ n: number }>(`select count(*)::int as n from ${t}`)).rows[0]!.n;
}

const EXPECTED = {
  relationships: { in_batch: 8, inserted: 2, merged: 1, kept_destination: 1, orphan: 1, duplicate: 1, conflict_in_batch: 1 },
  circles: { in_batch: 2, inserted: 1, orphan: 1 },
  circle_members: { in_batch: 4, inserted: 2, expired: 1, orphan: 1 },
  consent_log: { in_batch: 4, inserted: 3, orphan: 1 },
  endorsements: { in_batch: 3, inserted: 1, kept_destination: 1, orphan: 1 },
} as const;

function expectCounts(report: Awaited<ReturnType<typeof importTrustNetwork>>, fresh = true) {
  for (const t of BATCH_TABLES) {
    const zero: Record<string, number> = { inserted: 0, already_present: 0, merged: 0, kept_destination: 0, orphan: 0, expired: 0, duplicate: 0, conflict_in_batch: 0, drift: 0 };
    const want = { ...zero, ...EXPECTED[t] };
    const got = report.tables[t];
    if (fresh) {
      expect({ ...got, batch_checksum: undefined, destination_checksum: undefined }, t).toEqual({ ...want, batch_checksum: undefined, destination_checksum: undefined });
    }
    expect(got.batch_checksum.match, t).toBe(true);
    expect(got.destination_checksum.match, t).toBe(true);
  }
  expect(report.checks).toEqual({ unaccounted_rows: 0, missing_destination_rows: 0, imported_rows_on_unlinked_accounts: 0, circles_without_map: 0, ok: true });
}

describe("trust-network-import fault spec", () => {
  it("parses crash/throw specs and refuses them in production", () => {
    expect(parseFault(undefined, {})).toBeUndefined();
    expect(parseFault("crash:circles:2", {})).toMatchObject({ mode: "crash", phase: "circles", afterChunks: 2 });
    expect(parseFault("throw:relationships:1", {})).toMatchObject({ mode: "throw", phase: "relationships", afterChunks: 1 });
    expect(parseFault("crash:circles:2", { NODE_ENV: "production" })).toBe("invalid");
    expect(parseFault("explode:circles:2", {})).toBe("invalid");
    expect(parseFault("crash:nowhere:2", {})).toBe("invalid");
  });
});

describe.skipIf(!DATABASE_URL && !REQUIRE_DATABASE)("trust-network-import [postgres]", () => {
  let scratch: Scratch;
  let c: pg.Client;
  beforeEach(async () => {
    scratch = await scratchSchema();
    c = scratch.client;
    await seedTrust(c);
  });
  afterEach(async () => {
    await scratch?.close();
  });

  /** يشغّلُ واجهةَ العمليّاتِ داخلَ العمليّة ويلتقطُ المخرَجات. */
  async function cli(argv: string[], env: Record<string, string | undefined> = { DATABASE_URL }): Promise<{ code: number; stderr: string; stdout: string }> {
    let stdout = "";
    let stderr = "";
    const out = vi.spyOn(process.stdout, "write").mockImplementation((b) => ((stdout += String(b)), true));
    const err = vi.spyOn(process.stderr, "write").mockImplementation((b) => ((stderr += String(b)), true));
    try {
      const code = await trustNetworkImportMain(argv, env, { options: `-c search_path=${scratch.schema},public` });
      return { code, stdout, stderr };
    } finally {
      out.mockRestore();
      err.mockRestore();
    }
  }

  it("128-M1: binds the import to CORE's batch_sha256; a batch altered by one byte is refused before any write", async () => {
    const before = await snapshot(c, [...DEST, ...LEDGER]);
    const text = batchText();
    const exported = sha256(text);
    // بايتٌ واحدٌ زائد (مسافةٌ في JSON): المحتوى وبصماتُ الجداولِ كما هي، فلا يكشفُه إلّا ربطُ البصمة.
    const altered = text.replace('\n  "source_system"', '\n   "source_system"');
    expect(Buffer.byteLength(altered) - Buffer.byteLength(text)).toBe(1);
    expect(() => parseBatch(altered)).not.toThrow();
    await expect(importRaw(c, altered, { expectBatchSha256: exported, asOf: IMPORT_AS_OF })).rejects.toThrow(/does not match the expected/);
    await expect(importRaw(c, text, { expectBatchSha256: undefined as unknown as string })).rejects.toThrow(/--expect-batch-sha256 is required/);
    await expect(importRaw(c, text, { expectBatchSha256: exported.toUpperCase() })).rejects.toBeInstanceOf(BatchRefused);

    const dir = mkdtempSync(join(tmpdir(), "trust-import-sha-"));
    try {
      writeFileSync(join(dir, "altered.json"), altered);
      writeFileSync(join(dir, "batch.json"), text);
      const missing = await cli(["import", "--batch", join(dir, "batch.json")]);
      expect(missing.code).toBe(2);
      expect(missing.stderr).toMatch(/--expect-batch-sha256 <64 hex> is required/);
      const mismatch = await cli(["import", "--batch", join(dir, "altered.json"), "--expect-batch-sha256", exported]);
      expect(mismatch.code).toBe(2);
      expect(mismatch.stderr).toMatch(/does not match the expected/);
      const verifyAltered = await cli(["verify", "--batch", join(dir, "altered.json"), "--expect-batch-sha256", exported]);
      expect(verifyAltered.code).toBe(2);
      expect(await snapshot(c, [...DEST, ...LEDGER])).toEqual(before);
      // والدفعةُ الصحيحةُ ببصمتِها تُستورَد.
      const ok = await cli(["import", "--batch", join(dir, "batch.json"), "--expect-batch-sha256", exported, "--as-of", IMPORT_AS_OF.toISOString()]);
      expect(ok.code, ok.stderr).toBe(0);
      const run = await c.query<{ batch_sha256: string }>(`select batch_sha256 from trust_network_import_run`);
      expect(run.rows).toEqual([{ batch_sha256: exported }]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("128-L1: an empty batch is refused (non-zero exit) unless --allow-empty, and the allowance is recorded in the ledger", async () => {
    const before = await snapshot(c, [...DEST, ...LEDGER]);
    const empty: Rows = { relationships: [], circles: [], circle_members: [], consent_log: [], endorsements: [] };
    const text = batchText(empty, (b) => (b.accounts = []));
    await expect(importTrustNetwork(c, text, { asOf: IMPORT_AS_OF })).rejects.toThrow(/batch is empty/);
    const dir = mkdtempSync(join(tmpdir(), "trust-import-empty-"));
    try {
      writeFileSync(join(dir, "empty.json"), text);
      const refused = await cli(["import", "--batch", join(dir, "empty.json"), "--expect-batch-sha256", sha256(text)]);
      expect(refused.code).toBe(2);
      expect(refused.stderr).toMatch(/batch is empty .*--allow-empty/);
      expect(await snapshot(c, [...DEST, ...LEDGER])).toEqual(before);

      const allowed = await cli(["import", "--batch", join(dir, "empty.json"), "--expect-batch-sha256", sha256(text), "--allow-empty", "--report-json", join(dir, "r.json")]);
      expect(allowed.code, allowed.stderr).toBe(0);
      expect(allowed.stdout).toContain("empty batch allowed (--allow-empty)");
      const run = await c.query<{ state: string; allow_empty: boolean }>(`select state, allow_empty from trust_network_import_run`);
      expect(run.rows).toEqual([{ state: "completed", allow_empty: true }]);
      expect(await snapshot(c, DEST)).toEqual(Object.fromEntries(DEST.map((t) => [t, before[t]])));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    // دفعةٌ غيرُ فارغةٍ تُسجَّلُ allow_empty = false.
    const full = batchText();
    await importTrustNetwork(c, full, { asOf: IMPORT_AS_OF });
    const runs = await c.query<{ allow_empty: boolean }>(`select allow_empty from trust_network_import_run where batch_sha256 = $1`, [sha256(full)]);
    expect(runs.rows).toEqual([{ allow_empty: false }]);
  });

  it("128-M2: the CLI refuses any database host outside the allow-list, including ?host=, before connecting", async () => {
    const before = await snapshot(c, [...DEST, ...LEDGER]);
    const text = batchText();
    const dir = mkdtempSync(join(tmpdir(), "trust-import-host-"));
    try {
      writeFileSync(join(dir, "batch.json"), text);
      const sep = DATABASE_URL!.includes("?") ? "&" : "?";
      const args = ["import", "--batch", join(dir, "batch.json"), "--expect-batch-sha256", sha256(text)];
      for (const [url, pattern] of [
        [`${DATABASE_URL}${sep}host=db.prod.example.invalid`, "host 'db.prod.example.invalid': not in the allow-list"],
        [`${DATABASE_URL}${sep}hostaddr=10.0.0.5`, "hostaddr '10.0.0.5'"],
        [DATABASE_URL!.replace(/@([^/:?]+)/, "@$1,db.prod.example.invalid"), "db.prod.example.invalid"],
        [`${DATABASE_URL}${sep}host=%2Fcloudsql%2Fproj`, "unix-socket"],
        ["postgres://u:p@db.prod.example.invalid:5432/trust", "db.prod.example.invalid"],
      ] as const) {
        const r = await cli(args, { DATABASE_URL: url });
        expect(r.code, url).toBe(2);
        expect(r.stderr, url).toContain(pattern);
      }
      for (const cmd of [["status"], ["rollback", "--run", "00000000-0000-4000-8000-000000000000"]]) {
        expect((await cli(cmd, { DATABASE_URL: `${DATABASE_URL}${sep}host=db.prod.example.invalid` })).code).toBe(2);
      }
      // قائمةُ السماحِ صريحة: اسمٌ مضافٌ يُقبَلُ هو وحدَه، والإضافةُ لا تفتحُ غيرَه.
      const allowOther = await cli(args, { DATABASE_URL: `${DATABASE_URL}${sep}host=db.prod.example.invalid`, TRUST_IMPORT_ALLOWED_HOSTS: "trust-db.internal" });
      expect(allowOther.code).toBe(2);
      expect(await snapshot(c, [...DEST, ...LEDGER])).toEqual(before);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("refuses a malformed or tampered batch before writing anything", async () => {
    const before = await snapshot(c, [...DEST, ...LEDGER]);
    const rows = syntheticRows();
    const tampered = batchText(rows, (b) => {
      (b.relationships as Row[])[0]!.state = "blocked"; // البصمةُ المعلنةُ لم تتغيّر
    });
    await expect(importTrustNetwork(c, tampered)).rejects.toThrow(/relationships: checksum does not match/);
    await expect(importTrustNetwork(c, batchText(rows, (b) => (b.format = "other")))).rejects.toBeInstanceOf(BatchRefused);
    // صفٌّ يذكرُ حساباً غيرَ مدرجٍ في `accounts` (مثلاً معرّفُ هويّةِ Core تسرّب): مرفوض.
    const leaked = syntheticRows();
    leaked.relationships.push({ owner_account_id: A, counterpart_account_id: id(500), state: "saved", created_at: T0, updated_at: T0 });
    await expect(importTrustNetwork(c, batchText(leaked))).rejects.toThrow(/account not listed in accounts/);
    // حقلٌ زائد (مثلاً identity_id) مرفوض.
    const extra = syntheticRows();
    (extra.circles[0] as Row).owner_identity_id = A;
    await expect(importTrustNetwork(c, batchText(extra))).rejects.toThrow(/fields/);
    expect(await snapshot(c, [...DEST, ...LEDGER])).toEqual(before);
  });

  it("dry-run reports the exact outcome and leaves destination and ledger untouched", async () => {
    const before = await snapshot(c, [...DEST, ...LEDGER]);
    const report = await importTrustNetwork(c, batchText(), { dryRun: true, asOf: IMPORT_AS_OF, chunkSize: 2 });
    expect(report.mode).toBe("dry_run");
    expectCounts(report);
    expect(await snapshot(c, [...DEST, ...LEDGER])).toEqual(before);
  });

  it("imports with provenance, keeps ids/timestamps, resolves conflicts, and re-runs with zero duplicates", async () => {
    const text = batchText();
    const native = await snapshot(c);
    const first = await importTrustNetwork(c, text, { asOf: IMPORT_AS_OF, chunkSize: 2 });
    expectCounts(first);
    expect(first.accounts).toEqual({ in_batch: 8, usable: 4, unusable: { person_erased: 1, core_link_conflict: 1, core_link_mismatch: 1, account_missing: 1 } });
    expect(first.invited_by_nulled).toBe(1);
    expect(first.phases.map((p) => [p.phase, p.state])).toEqual(
      ["validate", "accounts", "relationships", "circles", "circle_members", "consent_log", "endorsements", "verify"].map((p) => [p, "completed"]),
    );
    const text1 = renderText(first);
    expect(text1).toContain("→ OK");
    expect(text1).toMatch(/orphan\s+account_unusable/);

    // العلاقات: الأشدُّ يغلب، والأصيلُ الأشدُّ يبقى، والسابقُ محفوظٌ للتراجع.
    const rel = await c.query(`select owner_identity_id as o, counterpart_identity_id as p, state from network_relationships order by 1, 2`);
    expect(rel.rows).toEqual([
      { o: A, p: B, state: "saved" },
      { o: A, p: C, state: "blocked" },
      { o: B, p: A, state: "blocked" },
      { o: C, p: A, state: "saved" },
      { o: D, p: A, state: "restricted" },
    ]);
    const merged = await c.query(`select prior from trust_network_import_provenance where outcome = 'merged'`);
    expect(merged.rows).toEqual([{ prior: { state: "saved", updated_at: "2026-06-01T00:00:00.000000Z" } }]);
    const ts = await c.query<{ c: string; u: string }>(
      `select to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as c, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as u
         from network_relationships where owner_identity_id = $1 and counterpart_identity_id = $2`,
      [A, B],
    );
    expect(ts.rows[0]).toEqual({ c: T0, u: T1 });

    // الدوائر: معرّفٌ جديدٌ وخريطةٌ إليه.
    const map = await c.query<{ s: string; n: string }>(`select source_circle_id as s, circle_id as n from trust_network_import_circle_map`);
    expect(map.rows).toHaveLength(1);
    expect(map.rows[0]!.s).toBe(CIRCLE1);
    expect(map.rows[0]!.n).not.toBe(CIRCLE1);
    const members = await c.query(`select member_identity_id as m, status, invited_by_identity_id as by from circle_members where circle_id = $1 order by 1`, [map.rows[0]!.n]);
    expect(members.rows).toEqual([
      { m: B, status: "active", by: A },
      { m: C, status: "invited", by: null },
    ]);

    // سجلُّ الموافقة: إلحاقٌ بالأوقاتِ الأصليّة، والإجراءُ معلَّمٌ بالمصدر.
    const log = await c.query(
      `select circle_id, actor_identity_id as a, subject_identity_id as s, action, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at from circle_consent_log order by id`,
    );
    expect(log.rows).toEqual([
      { circle_id: map.rows[0]!.n, a: A, s: B, action: "migrated:core:circle.invite", at: T0 },
      { circle_id: null, a: A, s: C, action: "migrated:core:circle.remove", at: T1 },
      { circle_id: null, a: B, s: null, action: "migrated:core:endorsement.consent", at: T1 },
    ]);

    // التزكية الأصيلة B→C (موافقةُ طرفٍ واحد) لم تُركَّب مع موافقةِ المصدر.
    const bc = await c.query(`select subject_consented_at from network_endorsements where endorser_identity_id = $1 and subject_identity_id = $2`, [B, C]);
    expect(bc.rows).toEqual([{ subject_consented_at: null }]);

    // أثرُ المصدر: صفٌّ لكلِّ صفٍّ طُبِّق، ولا معرّفَ هويّةٍ من Core (المفاتيحُ حساباتُ Trust ومعرّفاتُ دوائر/موافقاتِ Core).
    const prov = await c.query<{ n: number }>(`select count(*)::int as n from trust_network_import_provenance where run_id = $1`, [first.run_id]);
    expect(prov.rows[0]!.n).toBe(2 + 1 + 1 + 1 + 2 + 3 + 1 + 1);

    // إعادةُ التشغيل: تشغيلٌ جديدٌ لا يكتبُ صفّاً واحداً.
    const afterFirst = await snapshot(c, [...DEST, "trust_network_import_provenance", "trust_network_import_circle_map"]);
    const second = await importTrustNetwork(c, text, { asOf: IMPORT_AS_OF });
    expect(second.run_id).not.toBe(first.run_id);
    expect(second.resumed).toBe(false);
    expectCounts(second, false);
    for (const t of BATCH_TABLES) {
      expect(second.tables[t].inserted + second.tables[t].merged + second.tables[t].kept_destination, t).toBe(0);
      expect(second.tables[t].already_present, t).toBe(first.tables[t].inserted + first.tables[t].merged + first.tables[t].kept_destination);
    }
    expect(await snapshot(c, [...DEST, "trust_network_import_provenance", "trust_network_import_circle_map"])).toEqual(afterFirst);

    // تشغيلٌ ثالثٌ عبرَ واجهةِ العمليّات (نفسُ المسار الذي يستعملُه المشغّل).
    const dir = mkdtempSync(join(tmpdir(), "trust-import-"));
    try {
      writeFileSync(join(dir, "batch.json"), text);
      const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
      const err = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
      try {
        const code = await trustNetworkImportMain(
          ["import", "--batch", join(dir, "batch.json"), "--expect-batch-sha256", sha256(text), "--as-of", IMPORT_AS_OF.toISOString(), "--report-json", join(dir, "r.json"), "--report-text", join(dir, "r.txt")],
          { DATABASE_URL },
          { options: `-c search_path=${scratch.schema},public` },
        );
        expect(code).toBe(0);
        expect(await trustNetworkImportMain(["verify", "--batch", join(dir, "batch.json"), "--expect-batch-sha256", sha256(text), "--run", first.run_id], { DATABASE_URL }, { options: `-c search_path=${scratch.schema},public` })).toBe(0);
      } finally {
        out.mockRestore();
        err.mockRestore();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    expect(await snapshot(c, [...DEST, "trust_network_import_provenance", "trust_network_import_circle_map"])).toEqual(afterFirst);

    // انجراف: صفُّ مصدرٍ تغيّرَ بعدَ استيرادِه يُبلَّغُ ولا يُكتَب.
    const drifted = syntheticRows();
    drifted.relationships[0]!.state = "restricted";
    drifted.relationships[1]!.state = "restricted";
    const third = await importTrustNetwork(c, batchText(drifted), { asOf: IMPORT_AS_OF });
    expect(third.tables.relationships.drift).toBe(1);
    expect(third.issues.filter((i) => i.kind === "drift")).toEqual([
      expect.objectContaining({ source_table: "trust_relationship", source_row_key: `${A}:${B}`, reason: "source_row_changed_since_import" }),
    ]);
    expect(third.checks.ok).toBe(false);
    expect(await snapshot(c, DEST)).toEqual(Object.fromEntries(DEST.map((t) => [t, afterFirst[t]])));

    // التراجعُ عن التشغيلِ الأوّل يعيدُ الوجهةَ إلى بياناتِها الأصيلةِ تماماً، ثمّ يمكنُ الاستيرادُ من جديد.
    const rolled = await rollbackRun(c, first.run_id);
    expect(rolled).toMatchObject({ network_relationships: 2, network_relationships_restored: 1, circles: 1, circle_members: 2, circle_consent_log: 3, network_endorsements: 1 });
    expect(await snapshot(c)).toEqual(native);
    expect(await rollbackRun(c, first.run_id)).toEqual({});
    const again = await importTrustNetwork(c, text, { asOf: IMPORT_AS_OF });
    expectCounts(again);
  });

  it("refuses a second concurrent importer on the same schema", async () => {
    const other = new pg.Client({ connectionString: DATABASE_URL, options: `-c search_path=${scratch.schema},public` });
    await other.connect();
    try {
      await other.query(`select pg_advisory_lock(hashtext('wasla.trust-network-import:' || current_schema()))`);
      await expect(importTrustNetwork(c, batchText(), { asOf: IMPORT_AS_OF })).rejects.toBeInstanceOf(ImportBusy);
    } finally {
      await other.end();
    }
    expect(await count(c, "trust_network_import_run")).toBe(0);
  });

  it("a destination failure rolls back the chunk, marks the run failed, and the re-run resumes it", async () => {
    // فشلٌ حقيقيٌّ من القاعدة: زنادٌ يرفضُ أوّلَ إدراجٍ في circle_members (مثلُ قيدٍ أو قرصٍ ممتلئ).
    await c.query(`create function fail_members() returns trigger language plpgsql as $$ begin raise exception 'disk full (test)'; end $$`);
    await c.query(`create trigger fail_members before insert on circle_members for each row execute function fail_members()`);
    const text = batchText();
    await expect(importTrustNetwork(c, text, { asOf: IMPORT_AS_OF, chunkSize: 1 })).rejects.toThrow(/disk full/);
    const run = await c.query(`select run_id, state, last_error from trust_network_import_run`);
    expect(run.rows).toEqual([expect.objectContaining({ state: "failed", last_error: expect.stringContaining("disk full") })]);
    const phases = await c.query(`select phase, state from trust_network_import_phase order by started_at, phase`);
    expect(phases.rows.at(-1)).toEqual({ phase: "circle_members", state: "failed" });
    expect(await count(c, "circle_members")).toBe(0);
    expect(await count(c, "trust_network_import_provenance where source_table = 'trust_circle_member'")).toBe(0);

    // حقنُ فشلٍ في القطعةِ الثانيةِ من سجلِّ الموافقة بعدَ إصلاحِ القاعدة: ما سبقَها ملتزَم، وهي مرتدّة.
    await c.query(`drop trigger fail_members on circle_members`);
    await expect(importTrustNetwork(c, text, { asOf: IMPORT_AS_OF, chunkSize: 1, fault: { phase: "consent_log", afterChunks: 2, mode: "throw" } })).rejects.toThrow(/injected/);
    expect(await count(c, "circle_consent_log")).toBe(1);

    const resumed = await importTrustNetwork(c, text, { asOf: IMPORT_AS_OF, chunkSize: 1 });
    expect(resumed.resumed).toBe(true);
    expect(resumed.attempts).toBe(3);
    expect(resumed.run_id).toBe(run.rows[0].run_id);
    expectCounts(resumed, false);
    expect(await count(c, "circle_consent_log")).toBe(3);
    expect(await count(c, "trust_network_import_run")).toBe(1);
    const state = await c.query(`select state from trust_network_import_run`);
    expect(state.rows).toEqual([{ state: "completed" }]);
  });

  it("a connection cut mid-run (process death) leaves committed chunks only, and the re-run resumes with no duplicates", async () => {
    const text = batchText();
    const victim = new pg.Client({ connectionString: DATABASE_URL, options: `-c search_path=${scratch.schema},public` });
    await victim.connect();
    victim.on("error", () => undefined);
    const kill = () => {
      // ما يراهُ PostgreSQL حينَ يموتُ المسار: المقبسُ يُغلَقُ بلا إنهاءِ معاملة.
      (victim as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
      throw new SimulatedCrash();
    };
    await expect(importTrustNetwork(victim, text, { asOf: IMPORT_AS_OF, chunkSize: 1, fault: { phase: "relationships", afterChunks: 2, mode: "crash", kill } })).rejects.toBeInstanceOf(SimulatedCrash);
    // علاقتان ملتزَمتان. ينتظرُ حتّى يُنهيَ الخادمُ جلسةَ الضحيّة (فيتحرّرَ قفلُها الاستشاريّ).
    await expect
      .poll(async () => {
        const r = await c.query<{ ok: boolean }>(`select pg_try_advisory_lock(hashtext('wasla.trust-network-import:' || current_schema())) as ok`);
        if (r.rows[0]!.ok) await c.query(`select pg_advisory_unlock(hashtext('wasla.trust-network-import:' || current_schema()))`);
        return r.rows[0]!.ok;
      })
      .toBe(true);
    expect(await count(c, "trust_network_import_provenance")).toBe(2);
    const open = await c.query(`select state from trust_network_import_run`);
    expect(open.rows).toEqual([{ state: "running" }]);

    const resumed = await importTrustNetwork(c, text, { asOf: IMPORT_AS_OF, chunkSize: 1 });
    expect(resumed.resumed).toBe(true);
    expect(resumed.tables.relationships.already_present).toBe(2);
    expectCounts(resumed, false);
    const dup = await c.query<{ n: number }>(`select count(*)::int as n from (select owner_identity_id, counterpart_identity_id from network_relationships group by 1, 2 having count(*) > 1) d`);
    expect(dup.rows[0]!.n).toBe(0);
    expect(await count(c, "circle_consent_log")).toBe(3);
    expect(await count(c, "circles")).toBe(1);
  });

  describe("SIGKILL of a separate importer process", () => {
    let outDir: string;
    beforeAll(() => {
      // يُبنى المصدرُ داخلَ المستودع (لتجدَ الوحداتُ `pg`) في مجلّدٍ مؤقّتٍ تحتَ node_modules/.cache.
      outDir = join(ROOT, "node_modules", ".cache", `trust-import-test-${process.pid}`);
      execFileSync(process.execPath, [join(ROOT, "node_modules", "typescript", "bin", "tsc"), "-p", join(ROOT, "tsconfig.build.json"), "--outDir", outDir], { cwd: ROOT, stdio: "pipe" });
    }, 120_000);
    afterAll(() => {
      if (outDir) rmSync(outDir, { recursive: true, force: true });
    });

    it("is resumed by the next run to the same result as an uninterrupted run", async () => {
      const dir = mkdtempSync(join(tmpdir(), "trust-import-kill-"));
      try {
        const file = join(dir, "batch.json");
        const text = batchText();
        writeFileSync(file, text);
        const env = { ...process.env, DATABASE_URL, PGOPTIONS: `-c search_path=${scratch.schema},public`, TRUST_IMPORT_FAULT: "crash:circle_members:1", NODE_ENV: "test" };
        const child = spawnSync(process.execPath, [join(outDir, "ops", "trust-network-import.js"), "import", "--batch", file, "--expect-batch-sha256", sha256(text), "--as-of", IMPORT_AS_OF.toISOString(), "--chunk-size", "1"], { env, encoding: "utf8" });
        expect(child.signal, child.stderr).toBe("SIGKILL");
        expect(await count(c, "circles")).toBe(1);
        expect(await count(c, "circle_members")).toBe(1);
        expect(await count(c, "circle_consent_log")).toBe(0);
        const { TRUST_IMPORT_FAULT: _f, ...clean } = env;
        void _f;
        const done = spawnSync(process.execPath, [join(outDir, "ops", "trust-network-import.js"), "import", "--batch", file, "--expect-batch-sha256", sha256(text), "--as-of", IMPORT_AS_OF.toISOString(), "--report-json", join(dir, "r.json")], { env: clean, encoding: "utf8" });
        expect(done.status, done.stderr).toBe(0);
        expect(done.stdout).toContain("→ OK");
        expect(done.stderr).toMatch(/resumed \(attempt 2\)/);
        expect(await count(c, "circle_members")).toBe(2);
        expect(await count(c, "circle_consent_log")).toBe(3);
        expect(await count(c, "trust_network_import_run")).toBe(1);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  });
});
