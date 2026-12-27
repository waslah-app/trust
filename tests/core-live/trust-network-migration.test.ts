/**
 * الغرض: الخطوة 4 من خطّةِ النقل طرفاً لطرف على قاعدتَين **مؤقّتتَين**: صفوفٌ اصطناعيّةٌ في جداولِ Core (`0023`) وروابطُ
 *   `account_link` (`wasla-trust`)، ثمّ مُصدِّرُ Core **الحقيقيّ** (`<core>/scripts/trust-network-export.mjs`) يترجمُ
 *   الهويّات، ثمّ مستورِدُ Trust يكتبُ في مخطّطٍ مؤقّتٍ من قاعدةِ Trust المؤقّتة. يتحقّقُ من: الأعداد والبصمات، إعادةِ التشغيلِ
 *   بلا تكرار، فشلِ الوجهةِ ثمّ الاستئناف، وأنّ صفوفَ المصدرِ لم تتغيّر بعدَ كلِّ ذلك. ومعه: Core يرفضُ الكتابةَ القديمة
 *   `POST /v1/trust/commands` بـ`410 TRUST_MOVED` (ADR 0039 في Core).
 * الحالة: منفَّذ. يحتاجُ `CORE_LIVE_DATABASE_URL` و`CORE_LIVE_TRUST_DATABASE_URL` (`scripts/ci/core-live/up.sh`).
 *   المُصدِّرُ يُؤخَذُ من `TRUST_CORE_EXPORTER_DIR` أو `CORE_LIVE_DIR`؛ إن لم يكن في تلك النسخةِ من Core (كما كان الـpin
 *   `da9e2c5e`؛ الـpin الحاليّ `e5b93e68` يحملُه) تُتخطّى حالاتُ الاستيرادِ **بسببٍ مكتوب**. وحالةُ `410` تُتخطّى كذلك إن سبقَت النسخةُ ADR 0039.
 *   هذه قواعدُ اختبارٍ يُنشئُها `up.sh`؛ لا قاعدةَ مشتركةٌ ولا إنتاجيّة.
 */
import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importTrustNetwork, renderText, type ImportReport } from "../../src/migration/trust-network-import.js";
import { loadMigrate } from "../pg/harness.js";

const run = promisify(execFile);
const CORE_DB = process.env.CORE_LIVE_DATABASE_URL;
const TRUST_DB = process.env.CORE_LIVE_TRUST_DATABASE_URL;
const CORE_URL = process.env.CORE_LIVE_URL;
const OPERATOR = process.env.CORE_LIVE_OPERATOR_TOKEN;
const CORE_DIR = process.env.TRUST_CORE_EXPORTER_DIR ?? process.env.CORE_LIVE_DIR;
const EXPORTER = CORE_DIR === undefined ? undefined : join(CORE_DIR, "scripts", "trust-network-export.mjs");
const HAS_EXPORTER = EXPORTER !== undefined && existsSync(EXPORTER);
const HAS_ADR_0039 = process.env.CORE_LIVE_DIR !== undefined && existsSync(join(process.env.CORE_LIVE_DIR, "docs", "adr", "0039-freeze-legacy-trust-writes.md"));
const LIVE = CORE_DB !== undefined && TRUST_DB !== undefined;

const SKIP_EXPORT = !LIVE
  ? "no CORE_LIVE_DATABASE_URL / CORE_LIVE_TRUST_DATABASE_URL (scripts/ci/core-live/up.sh not run)"
  : !HAS_EXPORTER
    ? `the Core checkout at ${CORE_DIR ?? "(unset)"} has no scripts/trust-network-export.mjs (the pinned Core predates the exporter; set TRUST_CORE_EXPORTER_DIR to a Core checkout that has it)`
    : null;
const SKIP_410 = CORE_URL === undefined || OPERATOR === undefined ? "no CORE_LIVE_URL / operator token" : !HAS_ADR_0039 ? "the Core under test predates ADR 0039 (docs/adr/0039-freeze-legacy-trust-writes.md absent)" : null;

it("reports why the end-to-end migration cases run or are skipped", () => {
  // سطرٌ في سجلِّ CI يقولُ صراحةً ما الذي اختُبِرَ وما الذي تُخطّي ولماذا.
  process.stdout.write(`[trust-network-migration] export/import: ${SKIP_EXPORT ?? `running with ${EXPORTER}`}\n`);
  process.stdout.write(`[trust-network-migration] legacy write 410: ${SKIP_410 ?? "running"}\n`);
  expect(true).toBe(true);
});

// ── العالمُ الاصطناعيّ (معرّفاتٌ عشوائيّةٌ لكلِّ تشغيل؛ لا يُفرَّغُ شيءٌ في Core المشترك بينَ ملفّاتِ الاختبار) ──
const u = () => randomUUID();
const ident = { A: u(), B: u(), C: u(), D: u() };
const acct = { A: u(), B: u(), C: u() };
const link = { A: u(), B: u(), C: u() };
const circle = { X: u(), Y: u() };
const consent = { invite: u(), frozen: u() };

async function seedCore(c: pg.Client): Promise<void> {
  for (const v of Object.values(ident)) {
    await c.query(`insert into identity (identity_id, source_system, created_at, updated_at) values ($1, 'core', now(), now())`, [v]);
  }
  for (const k of ["A", "B", "C"] as const) {
    await c.query(
      `insert into account_link (account_link_id, identity_id, system, account_id, basis_channel_type, basis_external_id, basis_verified_at, status, linked_at)
       values ($1, $2, 'wasla-trust', $3, 'email', $4, now(), 'active', now())`,
      [link[k], ident[k], acct[k], `synthetic-${link[k]}@example.invalid`],
    );
  }
  const rel = (o: string, p: string, s: string) =>
    c.query(`insert into trust_relationship values ($1, $2, $3, '2026-11-01T10:00:00.123456Z', '2026-11-02T10:00:00.654321Z')`, [o, p, s]);
  await rel(ident.A, ident.B, "saved");
  await rel(ident.B, ident.A, "blocked");
  await rel(ident.C, ident.A, "restricted");
  await rel(ident.A, ident.D, "saved"); // D غيرُ مربوط ⇒ يبقى مجمَّداً في Core
  await c.query(`insert into trust_circle (circle_id, owner_identity_id, name, created_at) values ($1, $2, 'العائلة', '2026-11-03T08:00:00.000001Z'), ($3, $4, 'frozen', '2026-11-03T08:00:00Z')`, [circle.X, ident.A, circle.Y, ident.D]);
  await c.query(
    `insert into trust_circle_member (circle_id, member_identity_id, status, invited_by_identity_id, note, hidden_from_member, invited_at, expires_at, joined_at, notification_policy)
     values ($1, $2, 'active', $3, 'ملاحظة', false, '2026-12-15T09:00:00.000002Z', null, '2026-12-15T10:00:00.000003Z', 'important'),
            ($1, $4, 'invited', $3, null, false, '2026-12-15T09:00:00.000002Z', '2099-01-01T00:00:00Z', null, 'all')`,
    [circle.X, ident.B, ident.A, ident.C],
  );
  await c.query(`insert into trust_consent_log values ($1, $2, $3, $4, 'circle.invite', '2026-12-15T09:00:00.000009Z'), ($5, $6, $7, $3, 'circle.invite', '2026-12-15T09:00:00Z')`, [
    consent.invite,
    circle.X,
    ident.A,
    ident.B,
    consent.frozen,
    circle.Y,
    ident.D,
  ]);
  await c.query(`insert into trust_endorsement values ($1, $2, '2026-12-01T00:00:00.000100Z', '2026-12-01T12:00:00.000300Z', null, null, '2026-12-02T00:00:00.000200Z')`, [ident.A, ident.B]);
}

/** صفوفُ هذا العالَمِ وحدَه في Core (row_to_json)، لإثباتِ أنّ المصدرَ لم يتغيّر. */
async function coreSnapshot(c: pg.Client): Promise<string[]> {
  const ids = Object.values(ident);
  const r = await c.query<{ j: string }>(
    `select 'rel ' || row_to_json(x)::text as j from trust_relationship x where owner_identity_id = any($1)
     union all select 'circle ' || row_to_json(x)::text from trust_circle x where owner_identity_id = any($1)
     union all select 'member ' || row_to_json(x)::text from trust_circle_member x where member_identity_id = any($1)
     union all select 'consent ' || row_to_json(x)::text from trust_consent_log x where actor_identity_id = any($1)
     union all select 'endorse ' || row_to_json(x)::text from trust_endorsement x where endorser_identity_id = any($1)
     union all select 'link ' || row_to_json(x)::text from account_link x where identity_id = any($1)`,
    [ids],
  );
  return r.rows.map((x) => x.j).sort();
}

async function seedTrust(c: pg.Client): Promise<void> {
  for (const [i, k] of (["A", "B", "C"] as const).entries()) {
    await c.query(`insert into trust_account (account_id, email, password_hash, created_at, updated_at) values ($1, $2, 'scrypt$16384$8$1$c2FsdA$aGFzaA', now(), now())`, [acct[k], `e2e${i}@example.com`]);
    await c.query(`insert into trust_person (identity_id, wasla_code, full_name, identity_verified) values ($1, $2, 'x', false)`, [acct[k], `WSL-000${i}-0000-0`]);
    await c.query(`insert into trust_core_link (account_id, status, channel, account_link_id, updated_at) values ($1, 'linked', 'email', $2, now())`, [acct[k], link[k]]);
  }
}

describe.skipIf(SKIP_EXPORT !== null)("trust-network migration: real Core exporter → Trust importer (disposable databases)", () => {
  let core: pg.Client;
  let trust: pg.Client;
  let schema: string;
  let dir: string;
  let batch: string;
  /** `batch_sha256` كما طبعَه مُصدِّرُ Core: المستورِدُ مربوطٌ به (128-M1). */
  let coreSha: string;
  let sourceBefore: string[];

  beforeAll(async () => {
    core = new pg.Client({ connectionString: CORE_DB });
    await core.connect();
    await seedCore(core);
    sourceBefore = await coreSnapshot(core);
    schema = `trust_e2e_${Math.random().toString(36).slice(2, 10)}`;
    trust = new pg.Client({ connectionString: TRUST_DB });
    await trust.connect();
    await trust.query(`create schema ${schema}`);
    await trust.query(`set search_path to ${schema}, public`);
    await (await loadMigrate())(trust);
    await seedTrust(trust);
    dir = mkdtempSync(join(tmpdir(), "trust-e2e-"));
    const out = await run(process.execPath, [EXPORTER!, "export", "--batch", join(dir, "batch.json"), "--report", join(dir, "core-report.json"), "--as-of", "2026-12-26T00:00:00Z"], {
      env: { ...process.env, DATABASE_URL: CORE_DB },
    });
    process.stdout.write(out.stdout);
    batch = readFileSync(join(dir, "batch.json"), "utf8");
    coreSha = (JSON.parse(out.stdout) as { batch_sha256: string }).batch_sha256;
  }, 120_000);

  afterAll(async () => {
    await trust?.query(`drop schema if exists ${schema} cascade`).catch(() => undefined);
    await trust?.end();
    await core?.end();
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  it("the batch carries Trust account ids only — no Core identity id of this world appears in it", () => {
    for (const v of Object.values(ident)) expect(batch).not.toContain(v);
    for (const v of Object.values(acct)) expect(batch).toContain(v);
    const report = JSON.parse(readFileSync(join(dir, "core-report.json"), "utf8")) as { frozen?: unknown };
    expect(JSON.stringify(report.frozen)).toContain(ident.D); // يبقى في Core ويُبلَّغُ هناك بمفتاحِ Core
  });

  it("a destination failure leaves the source untouched; the resumed run imports this world with matching checksums; a re-run writes nothing", async () => {
    await trust.query(`create function e2e_fail() returns trigger language plpgsql as $$ begin raise exception 'destination down (test)'; end $$`);
    await trust.query(`create trigger e2e_fail before insert on circles for each row execute function e2e_fail()`);
    await expect(importTrustNetwork(trust, batch, { expectBatchSha256: coreSha })).rejects.toThrow(/destination down/);
    expect(await coreSnapshot(core)).toEqual(sourceBefore);
    await trust.query(`drop trigger e2e_fail on circles`);

    const first: ImportReport = await importTrustNetwork(trust, batch, { expectBatchSha256: coreSha });
    process.stdout.write(renderText(first));
    expect(first.resumed).toBe(true);
    expect(first.checks.ok).toBe(true);
    for (const t of Object.values(first.tables)) {
      expect(t.batch_checksum.match).toBe(true);
      expect(t.destination_checksum.match).toBe(true);
    }
    // هذا العالَمُ تحديداً: A↔B وC→A، دائرةٌ بعضوَين، موافقةٌ واحدة، تزكيةٌ متبادلة. A→D ودائرةُ D لم تخرجا من Core.
    const rel = await trust.query(`select owner_identity_id as o, counterpart_identity_id as p, state from network_relationships order by state`);
    expect(rel.rows).toEqual(
      expect.arrayContaining([
        { o: acct.B, p: acct.A, state: "blocked" },
        { o: acct.C, p: acct.A, state: "restricted" },
        { o: acct.A, p: acct.B, state: "saved" },
      ]),
    );
    expect(rel.rows).toHaveLength(3);
    const members = await trust.query(
      `select cm.member_identity_id as m, cm.status from circle_members cm join trust_network_import_circle_map m on m.circle_id = cm.circle_id where m.source_circle_id = $1 order by 2`,
      [circle.X],
    );
    expect(members.rows).toEqual([
      { m: acct.B, status: "active" },
      { m: acct.C, status: "invited" },
    ]);
    const log = await trust.query(`select action, to_char(created_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at from circle_consent_log`);
    expect(log.rows).toEqual([{ action: "migrated:core:circle.invite", at: "2026-12-15T09:00:00.000009Z" }]);
    expect((await trust.query(`select count(*)::int as n from network_endorsements`)).rows[0].n).toBe(1);
    expect((await trust.query(`select count(*)::int as n from trust_network_import_provenance where source_row_key like $1`, [`%${circle.Y}%`])).rows[0].n).toBe(0);

    const before = await trust.query(`select (select count(*) from network_relationships) + (select count(*) from circles) + (select count(*) from circle_members) + (select count(*) from circle_consent_log) + (select count(*) from network_endorsements) + (select count(*) from trust_network_import_provenance) as n`);
    const again = await importTrustNetwork(trust, batch, { expectBatchSha256: coreSha });
    expect(again.checks.ok).toBe(true);
    for (const t of Object.values(again.tables)) expect(t.inserted + t.merged + t.kept_destination).toBe(0);
    const after = await trust.query(`select (select count(*) from network_relationships) + (select count(*) from circles) + (select count(*) from circle_members) + (select count(*) from circle_consent_log) + (select count(*) from network_endorsements) + (select count(*) from trust_network_import_provenance) as n`);
    expect(after.rows[0].n).toBe(before.rows[0].n);

    expect(await coreSnapshot(core)).toEqual(sourceBefore);
  });
});

describe.skipIf(SKIP_410 !== null)("Core refuses legacy trust writes (ADR 0039 in Core)", () => {
  it("POST /v1/trust/commands answers 410 TRUST_MOVED to an authenticated person and writes nothing", async () => {
    const call = async (path: string, token: string | undefined, body: unknown) => {
      const res = await fetch(new URL(path, CORE_URL), {
        method: "POST",
        headers: { "content-type": "application/json", "x-correlation-id": `trust-410-${randomUUID()}`, ...(token ? { authorization: `Bearer ${token}` } : {}) },
        body: JSON.stringify(body),
      });
      const text = await res.text();
      return { status: res.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
    };
    const reg = await call("/v1/identities", undefined, { channel_type: "telegram", external_id: `trust-410-${randomUUID()}`, display_name: "Legacy writer" });
    expect(reg.status).toBe(201);
    const session = await call("/v1/sessions", OPERATOR, { principal_id: reg.body.principal_id, channel_type: "telegram" });
    expect(session.status).toBe(201);
    const token = String(session.body.access_token);
    for (const body of [{ command: "circle.create", name: "One" }, { command: "relationship.set", wasla_code: "WSL-nope", state: "saved" }, {}]) {
      const answer = await call("/v1/trust/commands", token, body);
      expect(answer.status, JSON.stringify(answer.body)).toBe(410);
      expect(answer.body).toMatchObject({ code: "TRUST_MOVED", owner: "wasla-trust", retryable: false });
    }
    expect((await call("/v1/trust/commands", undefined, { command: "circle.create", name: "x" })).status).toBe(401);
    if (CORE_DB) {
      const c = new pg.Client({ connectionString: CORE_DB });
      await c.connect();
      try {
        const n = await c.query(`select count(*)::int as n from trust_circle where name = 'One' and owner_identity_id = (select identity_id from principal where principal_id = $1)`, [reg.body.principal_id]);
        expect(n.rows[0].n).toBe(0);
      } finally {
        await c.end();
      }
    }
  });
});
