/**
 * الغرض: استيرادُ شبكةِ الثقةِ المجمَّدةِ في Core إلى قاعدةِ Trust (خطّةُ النقل، الخطوة 4؛ توجيهُ المالك 2026-12-26 §5).
 * الحالة: منفَّذ ومُختبَرٌ على قواعدَ مؤقّتةٍ فقط (`tests/pg/trust-network-import.test.ts`،
 *   `tests/core-live/trust-network-migration.test.ts`). لم يُشغَّل على أيِّ قاعدةٍ مشتركةٍ أو إنتاجيّة.
 * ينتمي إلى: migration
 *
 * المدخل: دفعةٌ `wasla.trust-network-export.v1` يكتبُها مُصدِّرُ Core (`core:scripts/trust-network-export.mjs`).
 * Core وحدَه يترجمُ `identity_id` إلى حسابِ Trust عبرَ `account_link` (`wasla-trust`، `active`)؛ فالدفعةُ لا تحملُ
 * إلّا معرّفاتِ حساباتِ Trust ومعرّفاتِ دوائرِ Core وسجلِّ موافقتِه. الخريطةُ الكاملة:
 * `docs/migration/TRUST_NETWORK_IMPORT_MAPPING.md`.
 *
 * الضمانات:
 *   - **عدمُ التكرار:** كلُّ كتابةٍ في جدولِ وجهةٍ تُلتزَمُ في المعاملةِ نفسِها مع صفِّ `trust_network_import_provenance`
 *     الفريدِ بـ(المصدر، الجدول، مفتاحِ الصفّ)، وكلُّ إدراجٍ `on conflict`؛ لا إدراجَ أعمى. إعادةُ التشغيلِ تجدُ المفتاحَ فلا تكتب.
 *   - **الاستئناف:** الدفعةُ تُعرَّفُ بـsha256 بايتاتِها؛ تشغيلٌ مفتوحٌ (`running`/`failed`) للدفعةِ نفسِها يُستأنَفُ ولا يُكرَّر،
 *     والقطعُ (chunks) الملتزَمةُ قبلَ الانقطاعِ لا تُعادُ كتابتُها. قفلٌ استشاريٌّ يمنعُ مستورِدَين متزامنَين.
 *   - **الوجهةُ وحدَها:** المستورِدُ لا يتّصلُ بـCore أبداً؛ فشلُ الوجهةِ لا يمسُّ المصدر.
 *   - **التشغيلُ الجافّ:** كلُّ المراحلِ في معاملةٍ واحدةٍ تُرتَدُّ في آخرِها، فالتقريرُ دقيقٌ ولا شيءَ يبقى.
 *   - **الإثبات:** مرحلةُ `verify` تقارنُ بصمةَ المحتوى المتوقَّعِ من الدفعةِ ببصمةِ ما في الوجهة، وتعدُّ كلَّ صفٍّ في الدفعة:
 *     إمّا له أثرُ مصدرٍ أو مشكلةٌ مسجَّلةٌ في هذا التشغيل — صفرُ صفوفٍ بلا حساب.
 */
import { createHash, randomUUID } from "node:crypto";

/** ما يحتاجُه المستورِدُ من `pg.Client`: اتّصالٌ واحدٌ (القفلُ الاستشاريُّ والمعاملةُ على الجلسةِ نفسِها). */
export interface ImportClient {
  query<R = Record<string, unknown>>(text: string, params?: readonly unknown[]): Promise<{ rows: R[]; rowCount: number | null }>;
}

export const BATCH_FORMAT = "wasla.trust-network-export.v1";
export const REPORT_FORMAT = "wasla.trust-network-import-report.v1";
export const ACTION_PREFIX = "migrated:core:";

export type BatchTable = "relationships" | "circles" | "circle_members" | "consent_log" | "endorsements";
export const BATCH_TABLES: readonly BatchTable[] = ["relationships", "circles", "circle_members", "consent_log", "endorsements"];
export type Phase = "validate" | "accounts" | BatchTable | "verify";
export const PHASES: readonly Phase[] = ["validate", "accounts", ...BATCH_TABLES, "verify"];

/** ترتيبُ الحقولِ القانونيّ — نفسُه في `core:scripts/lib/trust-network-export.mjs` (`FIELDS`). */
export const FIELDS: Readonly<Record<BatchTable, readonly string[]>> = {
  relationships: ["owner_account_id", "counterpart_account_id", "state", "created_at", "updated_at"],
  circles: ["source_circle_id", "owner_account_id", "circle_type", "name", "created_at"],
  circle_members: [
    "source_circle_id",
    "member_account_id",
    "status",
    "invited_by_account_id",
    "note",
    "hidden_from_member",
    "invited_at",
    "expires_at",
    "joined_at",
    "notification_policy",
  ],
  consent_log: ["source_consent_id", "source_circle_id", "circle_deleted", "actor_account_id", "subject_account_id", "action", "created_at"],
  endorsements: [
    "endorser_account_id",
    "subject_account_id",
    "endorser_consented_at",
    "subject_consented_at",
    "endorser_revoked_at",
    "subject_revoked_at",
    "updated_at",
  ],
};

export const SOURCE_TABLE: Readonly<Record<BatchTable, string>> = {
  relationships: "trust_relationship",
  circles: "trust_circle",
  circle_members: "trust_circle_member",
  consent_log: "trust_consent_log",
  endorsements: "trust_endorsement",
};
export const DEST_TABLE: Readonly<Record<BatchTable, string>> = {
  relationships: "network_relationships",
  circles: "circles",
  circle_members: "circle_members",
  consent_log: "circle_consent_log",
  endorsements: "network_endorsements",
};

type Row = Record<string, string | boolean | null>;
export interface Batch {
  format: string;
  source_system: "core";
  export_id: string;
  exported_at: string;
  as_of: string;
  accounts: { account_id: string; account_link_id: string }[];
  counts: Record<BatchTable, number>;
  checksums: Record<BatchTable, string>;
  relationships: Row[];
  circles: Row[];
  circle_members: Row[];
  consent_log: Row[];
  endorsements: Row[];
}

export class BatchRefused extends Error {
  constructor(readonly problems: string[]) {
    super(`batch refused: ${problems.slice(0, 5).join("; ")}${problems.length > 5 ? ` (+${problems.length - 5})` : ""}`);
    this.name = "BatchRefused";
  }
}
export class ImportBusy extends Error {
  constructor() {
    super("another trust-network import holds the lock on this database");
    this.name = "ImportBusy";
  }
}
/** حقنُ عطلٍ للاختبار: `crash` يقطعُ الاتّصالَ كما يموتُ المسار (لا تحديثَ للدفتر)، و`throw` فشلٌ عاديٌّ في الوجهة. */
export class SimulatedCrash extends Error {
  constructor() {
    super("simulated crash");
    this.name = "SimulatedCrash";
  }
}
export interface Fault {
  readonly phase: Phase;
  readonly afterChunks: number;
  readonly mode: "crash" | "throw";
  /** لِـ`crash`: ما يقطعُ الاتّصالَ فعلاً (في المسارِ المنفصل: `process.kill(process.pid, "SIGKILL")`). */
  readonly kill?: () => Promise<never> | never;
}

export interface ImportOptions {
  /**
   * بصمةُ `sha256` للدفعة كما أعلنَها Core (`batch_sha256` في مخرَجِ المُصدِّرِ وتقريرِه). إلزاميّة (مراجعةُ trust#128، 128-M1):
   * بصماتُ الجداولِ داخلَ الدفعةِ تكشفُ تغييرَ المحتوى لا تبديلَ الملفِّ كلِّه، فهذه تربطُ الاستيرادَ بالملفِّ الذي أخرجَه Core بايتاً ببايت.
   */
  readonly expectBatchSha256: string;
  /** دفعةٌ كلُّ جداولِها فارغةٌ مرفوضةٌ ما لم يُصرَّحْ بها (128-L1)؛ التصريحُ يُسجَّلُ في `trust_network_import_run.allow_empty`. */
  readonly allowEmpty?: boolean;
  readonly dryRun?: boolean;
  /** مرجعُ انتهاءِ الدعوات عندَ الاستيراد (الافتراضيّ: الآن). الدعوةُ المنتهيةُ عندَه لا تُنقَل. */
  readonly asOf?: Date;
  readonly chunkSize?: number;
  readonly now?: () => Date;
  readonly fault?: Fault;
  readonly log?: (line: string) => void;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const TS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/;
const HEX64 = /^[0-9a-f]{64}$/;

export function sha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
export function canonicalLine(table: BatchTable, row: Row): string {
  return JSON.stringify(FIELDS[table].map((f) => (row[f] === undefined ? null : row[f])));
}
export function checksumOfLines(lines: string[]): string {
  return sha256([...lines].sort().join("\n"));
}
export function tableChecksum(table: BatchTable, rows: Row[]): string {
  return checksumOfLines(rows.map((r) => canonicalLine(table, r)));
}
export function sourceRowKey(table: BatchTable, row: Row): string {
  switch (table) {
    case "relationships":
      return `${row.owner_account_id}:${row.counterpart_account_id}`;
    case "circles":
      return String(row.source_circle_id);
    case "circle_members":
      return `${row.source_circle_id}:${row.member_account_id}`;
    case "consent_log":
      return String(row.source_consent_id);
    case "endorsements":
      return `${row.endorser_account_id}:${row.subject_account_id}`;
  }
}

// ── التحقّقُ البنيويّ ──────────────────────────────────────────────────────────

type Check = (v: unknown) => boolean;
const uuid: Check = (v) => typeof v === "string" && UUID.test(v);
const uuidOrNull: Check = (v) => v === null || uuid(v);
const ts: Check = (v) => typeof v === "string" && TS.test(v);
const tsOrNull: Check = (v) => v === null || ts(v);
const oneOf =
  (...xs: string[]): Check =>
  (v) => typeof v === "string" && xs.includes(v);
const bool: Check = (v) => typeof v === "boolean";
const text =
  (min: number, max: number): Check =>
  (v) => typeof v === "string" && v.trim().length >= min && v.length <= max;
const textOrNull =
  (max: number): Check =>
  (v) => v === null || (typeof v === "string" && v.length <= max);

const SHAPE: Record<BatchTable, Record<string, Check>> = {
  relationships: { owner_account_id: uuid, counterpart_account_id: uuid, state: oneOf("saved", "restricted", "blocked"), created_at: ts, updated_at: ts },
  circles: { source_circle_id: uuid, owner_account_id: uuid, circle_type: oneOf("personal_group"), name: text(1, 40), created_at: ts },
  circle_members: {
    source_circle_id: uuid,
    member_account_id: uuid,
    status: oneOf("invited", "active"),
    invited_by_account_id: uuidOrNull,
    note: textOrNull(140),
    hidden_from_member: bool,
    invited_at: ts,
    expires_at: tsOrNull,
    joined_at: tsOrNull,
    notification_policy: oneOf("all", "important", "none"),
  },
  consent_log: {
    source_consent_id: uuid,
    source_circle_id: uuidOrNull,
    circle_deleted: bool,
    actor_account_id: uuidOrNull,
    subject_account_id: uuidOrNull,
    action: text(1, 200),
    created_at: ts,
  },
  endorsements: {
    endorser_account_id: uuid,
    subject_account_id: uuid,
    endorser_consented_at: ts,
    subject_consented_at: ts,
    endorser_revoked_at: tsOrNull,
    subject_revoked_at: tsOrNull,
    updated_at: ts,
  },
};

/** أعمدةُ الحساباتِ في كلِّ جدول: كلُّ قيمةٍ فيها يجبُ أن تكونَ في `accounts` الدفعة. */
const ACCOUNT_FIELDS: Record<BatchTable, string[]> = {
  relationships: ["owner_account_id", "counterpart_account_id"],
  circles: ["owner_account_id"],
  circle_members: ["member_account_id", "invited_by_account_id"],
  consent_log: ["actor_account_id", "subject_account_id"],
  endorsements: ["endorser_account_id", "subject_account_id"],
};

export interface InBatchIssue {
  readonly table: BatchTable;
  readonly key: string;
  readonly kind: "duplicate" | "conflict";
  readonly reason: string;
  readonly copies: number;
}

/** يرفضُ الدفعةَ المعيبةَ كلَّها (لا كتابةَ جزئيّة)، ويُعيدُ الصفوفَ الصالحةَ بعدَ إزالةِ المكرَّر. */
export function parseBatch(batchText: string): { batch: Batch; rows: Record<BatchTable, Row[]>; inBatch: InBatchIssue[]; declared: Record<BatchTable, { declared: string; recomputed: string }> } {
  let raw: unknown;
  try {
    raw = JSON.parse(batchText);
  } catch {
    throw new BatchRefused(["not JSON"]);
  }
  const problems: string[] = [];
  const b = raw as Partial<Batch>;
  if (typeof raw !== "object" || raw === null) throw new BatchRefused(["not an object"]);
  if (b.format !== BATCH_FORMAT) problems.push(`format must be ${BATCH_FORMAT}`);
  if (b.source_system !== "core") problems.push("source_system must be core");
  if (!uuid(b.export_id)) problems.push("export_id");
  if (!ts(b.as_of)) problems.push("as_of");
  if (!Array.isArray(b.accounts)) problems.push("accounts");
  if (typeof b.checksums !== "object" || b.checksums === null) problems.push("checksums");
  const accounts = new Set<string>();
  for (const a of Array.isArray(b.accounts) ? b.accounts : []) {
    if (!uuid(a?.account_id) || !uuid(a?.account_link_id)) problems.push("accounts: malformed entry");
    else if (accounts.has(a.account_id)) problems.push(`accounts: ${a.account_id} listed twice`);
    else accounts.add(a.account_id);
  }
  const declared = {} as Record<BatchTable, { declared: string; recomputed: string }>;
  const rows = {} as Record<BatchTable, Row[]>;
  const inBatch: InBatchIssue[] = [];
  for (const t of BATCH_TABLES) {
    const list = (b as Record<string, unknown>)[t];
    if (!Array.isArray(list)) {
      problems.push(`${t}: missing`);
      rows[t] = [];
      continue;
    }
    const shape = SHAPE[t];
    list.forEach((r: unknown, i) => {
      if (typeof r !== "object" || r === null) return problems.push(`${t}[${i}]: not an object`);
      const keys = Object.keys(r).sort();
      const want = Object.keys(shape).sort();
      if (keys.join(",") !== want.join(",")) return problems.push(`${t}[${i}]: fields ${keys.join(",")} (want ${want.join(",")})`);
      for (const [f, ok] of Object.entries(shape)) if (!ok((r as Row)[f])) problems.push(`${t}[${i}].${f}`);
      for (const f of ACCOUNT_FIELDS[t]) {
        const v = (r as Row)[f];
        if (typeof v === "string" && !accounts.has(v)) problems.push(`${t}[${i}].${f}: account not listed in accounts`);
      }
      return undefined;
    });
    const recomputed = tableChecksum(t, list as Row[]);
    const d = (b.checksums as Record<string, unknown> | undefined)?.[t];
    declared[t] = { declared: typeof d === "string" ? d : "", recomputed };
    if (typeof d !== "string" || !HEX64.test(d) || d !== recomputed) problems.push(`${t}: checksum does not match the rows`);
    if (b.counts?.[t] !== list.length) problems.push(`${t}: count does not match the rows`);
    // المكرَّر: نسخٌ متطابقةٌ تُستورَدُ مرّةً وتُسجَّل؛ نسخٌ مختلفةٌ لا يُستورَدُ منها شيء (تعارض).
    const byKey = new Map<string, Row[]>();
    for (const r of list as Row[]) {
      const k = sourceRowKey(t, r);
      byKey.set(k, [...(byKey.get(k) ?? []), r]);
    }
    rows[t] = [];
    for (const [k, copies] of byKey) {
      const first = copies[0]!;
      if (copies.length === 1) {
        rows[t].push(first);
        continue;
      }
      const same = new Set(copies.map((c) => canonicalLine(t, c))).size === 1;
      inBatch.push({ table: t, key: k, kind: same ? "duplicate" : "conflict", reason: same ? "identical_copies_in_batch" : "different_copies_in_batch", copies: copies.length });
      if (same) rows[t].push(first);
    }
  }
  if (problems.length > 0) throw new BatchRefused(problems);
  return { batch: b as Batch, rows, inBatch, declared };
}

// ── التقرير ──────────────────────────────────────────────────────────────────

export interface TableReport {
  in_batch: number;
  inserted: number;
  already_present: number;
  merged: number;
  kept_destination: number;
  orphan: number;
  expired: number;
  duplicate: number;
  conflict_in_batch: number;
  drift: number;
  batch_checksum: { declared: string; recomputed: string; match: boolean };
  destination_checksum: { expected: string; actual: string; rows: number; match: boolean };
}
export interface Issue {
  phase: string;
  source_table: string;
  source_row_key: string;
  kind: "orphan" | "conflict" | "expired" | "duplicate" | "drift";
  reason: string;
  detail: Record<string, unknown>;
}
export interface ImportReport {
  format: typeof REPORT_FORMAT;
  mode: "dry_run" | "apply";
  run_id: string;
  resumed: boolean;
  attempts: number;
  state: "completed" | "dry_run";
  batch_sha256: string;
  /** صُرِّحَ بدفعةٍ فارغة (`--allow-empty`)؛ مسجَّلٌ في الدفترِ أيضاً. */
  allow_empty: boolean;
  export_id: string;
  export_as_of: string;
  import_as_of: string;
  accounts: { in_batch: number; usable: number; unusable: Record<string, number> };
  tables: Record<BatchTable, TableReport>;
  checks: {
    unaccounted_rows: number;
    missing_destination_rows: number;
    imported_rows_on_unlinked_accounts: number;
    circles_without_map: number;
    ok: boolean;
  };
  invited_by_nulled: number;
  issues: Issue[];
  phases: { phase: string; state: string; attempts: number; counts: Record<string, number> }[];
}

// ── التشغيل ──────────────────────────────────────────────────────────────────

const RANK: Record<string, number> = { saved: 1, restricted: 2, blocked: 3 };
const LOCK = `hashtext('wasla.trust-network-import:' || current_schema())`;
const short = (e: unknown) => (e instanceof Error ? e.message : String(e)).replace(/\s+/g, " ").slice(0, 300);

interface Ctx {
  readonly c: ImportClient;
  readonly runId: string;
  readonly dry: boolean;
  readonly now: () => Date;
  readonly asOf: Date;
  readonly usable: Set<string>;
  readonly fault: Fault | undefined;
  /** القطعُ الملتزَمةُ في المرحلةِ الجارية (لحقنِ العطل). */
  chunks: number;
  invitedByNulled: number;
}

async function issue(ctx: Ctx, i: Issue): Promise<void> {
  await ctx.c.query(
    `insert into trust_network_import_issue (run_id, phase, source_table, source_row_key, kind, reason, detail, recorded_at)
     values ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)
     on conflict (run_id, source_table, source_row_key, kind) do nothing`,
    [ctx.runId, i.phase, i.source_table, i.source_row_key, i.kind, i.reason, JSON.stringify(i.detail), ctx.now()],
  );
}

/** معاملةٌ لكلِّ قطعة (تطبيق) أو نقطةُ حفظٍ داخلَ المعاملةِ الكبرى (تشغيلٌ جافّ). */
async function unit<T>(ctx: Ctx, phase: Phase, fn: () => Promise<T>): Promise<T> {
  await ctx.c.query(ctx.dry ? "savepoint trust_import_chunk" : "begin");
  try {
    const out = await fn();
    const f = ctx.fault;
    if (f && f.phase === phase && f.mode === "throw" && ctx.chunks + 1 === f.afterChunks) {
      throw new Error(`injected destination failure in ${phase} chunk ${f.afterChunks}`);
    }
    await ctx.c.query(ctx.dry ? "release savepoint trust_import_chunk" : "commit");
    ctx.chunks += 1;
    if (f && f.phase === phase && f.mode === "crash" && ctx.chunks === f.afterChunks) {
      if (f.kill) await f.kill();
      throw new SimulatedCrash();
    }
    return out;
  } catch (error) {
    if (!(error instanceof SimulatedCrash)) {
      await ctx.c.query(ctx.dry ? "rollback to savepoint trust_import_chunk" : "rollback").catch(() => undefined);
    }
    throw error;
  }
}

/** كتابةُ الدفترِ خارجَ القطع: معاملتُها الخاصّة في التطبيق، ومباشرةٌ في الجافّ. */
async function ledger(ctx: Ctx, sql: string, params: readonly unknown[]): Promise<void> {
  if (ctx.dry) {
    await ctx.c.query(sql, params);
    return;
  }
  await ctx.c.query("begin");
  try {
    await ctx.c.query(sql, params);
    await ctx.c.query("commit");
  } catch (error) {
    await ctx.c.query("rollback").catch(() => undefined);
    throw error;
  }
}

async function phaseStart(ctx: Ctx, phase: Phase): Promise<void> {
  ctx.chunks = 0;
  await ledger(
    ctx,
    `insert into trust_network_import_phase (run_id, phase, state, started_at)
     values ($1, $2, 'running', $3)
     on conflict (run_id, phase) do update
       set state = 'running', attempts = trust_network_import_phase.attempts + 1, started_at = excluded.started_at, finished_at = null`,
    [ctx.runId, phase, ctx.now()],
  );
}
async function phaseEnd(ctx: Ctx, phase: Phase, counts: Record<string, number>): Promise<void> {
  await ledger(
    ctx,
    `update trust_network_import_phase set state = 'completed', finished_at = $3, counts = $4::jsonb where run_id = $1 and phase = $2`,
    [ctx.runId, phase, ctx.now(), JSON.stringify(counts)],
  );
}

type Outcome = "inserted" | "already_present" | "merged" | "kept_destination" | "orphan" | "expired" | "drift";

async function provenance(
  ctx: Ctx,
  table: BatchTable,
  key: string,
  destKey: Record<string, unknown>,
  content: string,
  outcome: "inserted" | "merged" | "kept_destination",
  prior: Record<string, unknown> | null = null,
): Promise<void> {
  const r = await ctx.c.query(
    `insert into trust_network_import_provenance
       (source_system, source_table, source_row_key, dest_table, dest_key, content_sha256, outcome, prior, run_id, recorded_at)
     values ('core', $1, $2, $3, $4::jsonb, $5, $6, $7::jsonb, $8, $9)
     on conflict (source_system, source_table, source_row_key) do nothing`,
    [SOURCE_TABLE[table], key, DEST_TABLE[table], JSON.stringify(destKey), content, outcome, prior === null ? null : JSON.stringify(prior), ctx.runId, ctx.now()],
  );
  // لا يحدثُ إلّا إن سبقَنا كاتبٌ آخرُ إلى المفتاحِ نفسِه داخلَ القفل — أي عيبٌ؛ تُرتَدُّ القطعةُ ولا تُكتَبُ الوجهةُ مرّتين.
  if (r.rowCount !== 1) throw new Error(`provenance for ${SOURCE_TABLE[table]} ${key} already exists`);
}

async function circleFor(ctx: Ctx, sourceCircleId: string): Promise<string | null> {
  const r = await ctx.c.query<{ id: string }>(
    `select circle_id::text as id from trust_network_import_circle_map where source_system = 'core' and source_circle_id = $1::uuid`,
    [sourceCircleId],
  );
  return r.rows[0]?.id ?? null;
}

async function applyRow(ctx: Ctx, phase: BatchTable, row: Row): Promise<Outcome> {
  const key = sourceRowKey(phase, row);
  const content = sha256(canonicalLine(phase, row));
  const st = SOURCE_TABLE[phase];
  const seen = await ctx.c.query<{ content_sha256: string }>(
    `select content_sha256 from trust_network_import_provenance where source_system = 'core' and source_table = $1 and source_row_key = $2`,
    [st, key],
  );
  if (seen.rows[0]) {
    if (seen.rows[0].content_sha256 === content) return "already_present";
    await issue(ctx, { phase, source_table: st, source_row_key: key, kind: "drift", reason: "source_row_changed_since_import", detail: {} });
    return "drift";
  }
  const orphan = async (reason: string, detail: Record<string, unknown>): Promise<Outcome> => {
    await issue(ctx, { phase, source_table: st, source_row_key: key, kind: "orphan", reason, detail });
    return "orphan";
  };
  const unusable = (...fields: string[]) => fields.find((f) => row[f] !== null && !ctx.usable.has(String(row[f])));

  switch (phase) {
    case "relationships": {
      const bad = unusable("owner_account_id", "counterpart_account_id");
      if (bad) return orphan("account_unusable", { field: bad, account_id: row[bad] });
      const ins = await ctx.c.query(
        `insert into network_relationships (owner_identity_id, counterpart_identity_id, state, created_at, updated_at)
         values ($1::uuid, $2::uuid, $3, $4::timestamptz, $5::timestamptz)
         on conflict (owner_identity_id, counterpart_identity_id) do nothing`,
        [row.owner_account_id, row.counterpart_account_id, row.state, row.created_at, row.updated_at],
      );
      const destKey = { owner_identity_id: row.owner_account_id, counterpart_identity_id: row.counterpart_account_id };
      if (ins.rowCount === 1) {
        await provenance(ctx, phase, key, destKey, content, "inserted");
        return "inserted";
      }
      // علاقةٌ أصيلةٌ في Trust للزوجِ نفسِه: الأشدُّ تقييداً يغلب (§٤)، ويُحفَظُ ما كانَ للتراجع.
      const cur = await ctx.c.query<{ state: string; updated_at: string }>(
        `select state, to_char(updated_at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as updated_at
           from network_relationships where owner_identity_id = $1::uuid and counterpart_identity_id = $2::uuid for update`,
        [row.owner_account_id, row.counterpart_account_id],
      );
      const prior = cur.rows[0]!;
      if ((RANK[String(row.state)] ?? 0) > (RANK[prior.state] ?? 0)) {
        await ctx.c.query(
          `update network_relationships set state = $3, updated_at = greatest(updated_at, $4::timestamptz)
            where owner_identity_id = $1::uuid and counterpart_identity_id = $2::uuid`,
          [row.owner_account_id, row.counterpart_account_id, row.state, row.updated_at],
        );
        await provenance(ctx, phase, key, destKey, content, "merged", { state: prior.state, updated_at: prior.updated_at });
        await issue(ctx, { phase, source_table: st, source_row_key: key, kind: "conflict", reason: "more_restrictive_source_applied", detail: { destination_state: prior.state, source_state: row.state } });
        return "merged";
      }
      await provenance(ctx, phase, key, destKey, content, "kept_destination");
      await issue(ctx, { phase, source_table: st, source_row_key: key, kind: "conflict", reason: "destination_kept", detail: { destination_state: prior.state, source_state: row.state } });
      return "kept_destination";
    }
    case "circles": {
      const bad = unusable("owner_account_id");
      if (bad) return orphan("account_unusable", { field: bad, account_id: row[bad] });
      const ins = await ctx.c.query<{ id: string }>(
        `insert into circles (owner_identity_id, circle_type, name, created_at, updated_at)
         values ($1::uuid, $2, $3, $4::timestamptz, $4::timestamptz) returning id::text as id`,
        [row.owner_account_id, row.circle_type, row.name, row.created_at],
      );
      const id = ins.rows[0]!.id;
      await ctx.c.query(
        `insert into trust_network_import_circle_map (source_system, source_circle_id, circle_id, run_id) values ('core', $1::uuid, $2::uuid, $3)`,
        [row.source_circle_id, id, ctx.runId],
      );
      await provenance(ctx, phase, key, { circle_id: id }, content, "inserted");
      return "inserted";
    }
    case "circle_members": {
      const circleId = await circleFor(ctx, String(row.source_circle_id));
      if (circleId === null) return orphan("circle_not_imported", { source_circle_id: row.source_circle_id });
      if (row.status === "invited" && row.expires_at !== null && new Date(String(row.expires_at)) <= ctx.asOf) {
        await issue(ctx, { phase, source_table: st, source_row_key: key, kind: "expired", reason: "invite_expired_at_import", detail: { expires_at: row.expires_at } });
        return "expired";
      }
      const bad = unusable("member_account_id");
      if (bad) return orphan("account_unusable", { field: bad, account_id: row[bad] });
      let invitedBy = row.invited_by_account_id;
      if (invitedBy !== null && !ctx.usable.has(String(invitedBy))) {
        invitedBy = null;
        ctx.invitedByNulled += 1;
      }
      const ins = await ctx.c.query(
        `insert into circle_members (circle_id, member_identity_id, status, invited_by_identity_id, note, hidden_from_member,
                                     invited_at, expires_at, joined_at, notification_policy)
         values ($1::uuid, $2::uuid, $3, $4::uuid, $5, $6, $7::timestamptz, $8::timestamptz, $9::timestamptz, $10)
         on conflict (circle_id, member_identity_id) do nothing`,
        [circleId, row.member_account_id, row.status, invitedBy, row.note, row.hidden_from_member, row.invited_at, row.expires_at, row.joined_at, row.notification_policy],
      );
      const destKey = { circle_id: circleId, member_identity_id: row.member_account_id };
      if (ins.rowCount === 1) {
        await provenance(ctx, phase, key, destKey, content, "inserted");
        return "inserted";
      }
      await provenance(ctx, phase, key, destKey, content, "kept_destination");
      await issue(ctx, { phase, source_table: st, source_row_key: key, kind: "conflict", reason: "destination_kept", detail: {} });
      return "kept_destination";
    }
    case "consent_log": {
      let circleId: string | null = null;
      if (row.source_circle_id !== null && row.circle_deleted !== true) {
        circleId = await circleFor(ctx, String(row.source_circle_id));
        if (circleId === null) return orphan("circle_not_imported", { source_circle_id: row.source_circle_id });
      }
      const bad = unusable("actor_account_id", "subject_account_id");
      if (bad) return orphan("account_unusable", { field: bad, account_id: row[bad] });
      const ins = await ctx.c.query<{ id: string }>(
        `insert into circle_consent_log (circle_id, actor_identity_id, subject_identity_id, action, created_at)
         values ($1::uuid, $2::uuid, $3::uuid, $4, $5::timestamptz) returning id::text as id`,
        [circleId, row.actor_account_id, row.subject_account_id, `${ACTION_PREFIX}${row.action}`, row.created_at],
      );
      await provenance(ctx, phase, key, { id: ins.rows[0]!.id }, content, "inserted");
      return "inserted";
    }
    case "endorsements": {
      const bad = unusable("endorser_account_id", "subject_account_id");
      if (bad) return orphan("account_unusable", { field: bad, account_id: row[bad] });
      const ins = await ctx.c.query(
        `insert into network_endorsements (endorser_identity_id, subject_identity_id, endorser_consented_at, subject_consented_at,
                                           endorser_revoked_at, subject_revoked_at, created_at, updated_at)
         values ($1::uuid, $2::uuid, $3::timestamptz, $4::timestamptz, $5::timestamptz, $6::timestamptz, $3::timestamptz, $7::timestamptz)
         on conflict (endorser_identity_id, subject_identity_id) do nothing`,
        [row.endorser_account_id, row.subject_account_id, row.endorser_consented_at, row.subject_consented_at, row.endorser_revoked_at, row.subject_revoked_at, row.updated_at],
      );
      const destKey = { endorser_identity_id: row.endorser_account_id, subject_identity_id: row.subject_account_id };
      if (ins.rowCount === 1) {
        await provenance(ctx, phase, key, destKey, content, "inserted");
        return "inserted";
      }
      // لا تُركَّبُ موافقةٌ من مصدرَين: التزكيةُ الأصيلةُ في Trust تبقى كما هي.
      await provenance(ctx, phase, key, destKey, content, "kept_destination");
      await issue(ctx, { phase, source_table: st, source_row_key: key, kind: "conflict", reason: "destination_kept", detail: {} });
      return "kept_destination";
    }
  }
}

async function usableAccounts(ctx: Ctx, batch: Batch): Promise<{ usable: Set<string>; unusable: Record<string, number> }> {
  const r = await ctx.c.query<{ id: string; account: boolean; person: boolean; erased: boolean; link_status: string | null; link_id: string | null }>(
    `select x.id::text as id, a.account_id is not null as account, p.identity_id is not null as person,
            coalesce(p.erased_at is not null, false) as erased, l.status as link_status, l.account_link_id::text as link_id
       from unnest($1::uuid[]) as x(id)
       left join trust_account a on a.account_id = x.id
       left join trust_person p on p.identity_id = x.id
       left join trust_core_link l on l.account_id = x.id`,
    [batch.accounts.map((a) => a.account_id)],
  );
  const want = new Map(batch.accounts.map((a) => [a.account_id, a.account_link_id]));
  const usable = new Set<string>();
  const unusable: Record<string, number> = {};
  for (const a of r.rows) {
    const reason = !a.account
      ? "account_missing"
      : !a.person
        ? "person_missing"
        : a.erased
          ? "person_erased"
          : a.link_status === null
            ? "core_link_missing"
            : a.link_status !== "linked"
              ? "core_link_conflict"
              : a.link_id !== want.get(a.id)
                ? "core_link_mismatch"
                : null;
    if (reason === null) {
      usable.add(a.id);
      continue;
    }
    unusable[reason] = (unusable[reason] ?? 0) + 1;
    await issue(ctx, { phase: "accounts", source_table: "account", source_row_key: a.id, kind: "orphan", reason, detail: {} });
  }
  return { usable, unusable };
}

// ── الإثبات ──────────────────────────────────────────────────────────────────

const F = (col: string) => `to_char(${col} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/** إسقاطُ الوجهةِ المتوقَّع من صفِّ الدفعة — ما يجبُ أن يُقرأَ من الوجهةِ بعدَ إرجاعِ الخريطة. */
export function expectedProjection(table: BatchTable, row: Row): string {
  if (table === "consent_log") {
    return JSON.stringify([
      row.source_consent_id,
      row.circle_deleted === true ? null : row.source_circle_id,
      row.actor_account_id,
      row.subject_account_id,
      `${ACTION_PREFIX}${row.action}`,
      row.created_at,
    ]);
  }
  if (table === "endorsements") return JSON.stringify([...JSON.parse(canonicalLine(table, row)), row.endorser_consented_at]);
  return canonicalLine(table, row);
}

/** الإسقاطُ نفسُه مقروءاً من الوجهة، لكلِّ صفٍّ أُدرِجَ (`inserted`) من هذا المصدر، بمفتاحِ مصدرِه. */
const ACTUAL_SQL: Record<BatchTable, string> = {
  relationships: `select p.source_row_key as k, json_build_array(r.owner_identity_id, r.counterpart_identity_id, r.state, ${F("r.created_at")}, ${F("r.updated_at")})::text as line
      from trust_network_import_provenance p
      join network_relationships r on r.owner_identity_id = (p.dest_key->>'owner_identity_id')::uuid and r.counterpart_identity_id = (p.dest_key->>'counterpart_identity_id')::uuid
     where p.source_system = 'core' and p.source_table = 'trust_relationship' and p.outcome = 'inserted' and p.source_row_key = any($1)`,
  circles: `select p.source_row_key as k, json_build_array(m.source_circle_id, c.owner_identity_id, c.circle_type, c.name, ${F("c.created_at")})::text as line
      from trust_network_import_provenance p
      join circles c on c.id = (p.dest_key->>'circle_id')::uuid
      join trust_network_import_circle_map m on m.circle_id = c.id and m.source_system = 'core'
     where p.source_system = 'core' and p.source_table = 'trust_circle' and p.outcome = 'inserted' and p.source_row_key = any($1)`,
  circle_members: `select p.source_row_key as k, json_build_array(m.source_circle_id, cm.member_identity_id, cm.status, cm.invited_by_identity_id, cm.note, cm.hidden_from_member,
              ${F("cm.invited_at")}, ${F("cm.expires_at")}, ${F("cm.joined_at")}, cm.notification_policy)::text as line,
              (cm.invited_by_identity_id is null) as by_null
      from trust_network_import_provenance p
      join circle_members cm on cm.circle_id = (p.dest_key->>'circle_id')::uuid and cm.member_identity_id = (p.dest_key->>'member_identity_id')::uuid
      join trust_network_import_circle_map m on m.circle_id = cm.circle_id and m.source_system = 'core'
     where p.source_system = 'core' and p.source_table = 'trust_circle_member' and p.outcome = 'inserted' and p.source_row_key = any($1)`,
  consent_log: `select p.source_row_key as k, json_build_array(p.source_row_key, m.source_circle_id, l.actor_identity_id, l.subject_identity_id, l.action, ${F("l.created_at")})::text as line
      from trust_network_import_provenance p
      join circle_consent_log l on l.id = (p.dest_key->>'id')::bigint
      left join trust_network_import_circle_map m on m.circle_id = l.circle_id and m.source_system = 'core'
     where p.source_system = 'core' and p.source_table = 'trust_consent_log' and p.outcome = 'inserted' and p.source_row_key = any($1)`,
  endorsements: `select p.source_row_key as k, json_build_array(e.endorser_identity_id, e.subject_identity_id, ${F("e.endorser_consented_at")}, ${F("e.subject_consented_at")},
              ${F("e.endorser_revoked_at")}, ${F("e.subject_revoked_at")}, ${F("e.updated_at")}, ${F("e.created_at")})::text as line
      from trust_network_import_provenance p
      join network_endorsements e on e.endorser_identity_id = (p.dest_key->>'endorser_identity_id')::uuid and e.subject_identity_id = (p.dest_key->>'subject_identity_id')::uuid
     where p.source_system = 'core' and p.source_table = 'trust_endorsement' and p.outcome = 'inserted' and p.source_row_key = any($1)`,
};

/** `json_build_array` يكتبُ بمسافاتٍ بعدَ الفواصل؛ يُعادُ ترميزُه بـJSON.stringify ليطابقَ الإسقاطَ المتوقَّع. */
const normal = (line: string) => JSON.stringify(JSON.parse(line));

export interface VerifyResult {
  tables: Record<BatchTable, { expected: string; actual: string; rows: number; match: boolean; missing: number }>;
  unaccounted_rows: number;
  imported_rows_on_unlinked_accounts: number;
  circles_without_map: number;
  ok: boolean;
}

/** يُثبتُ الوجهةَ أمامَ الدفعة. `runId` يحدّدُ أيَّ مشكلاتٍ تُحتسَبُ تفسيراً للصفوفِ غيرِ المستورَدة. */
export async function verifyImport(c: ImportClient, rows: Record<BatchTable, Row[]>, runId: string | null): Promise<VerifyResult> {
  const tables = {} as VerifyResult["tables"];
  let unaccounted = 0;
  for (const t of BATCH_TABLES) {
    const keys = rows[t].map((r) => sourceRowKey(t, r));
    const prov = await c.query<{ k: string; outcome: string }>(
      `select source_row_key as k, outcome from trust_network_import_provenance where source_system = 'core' and source_table = $1 and source_row_key = any($2)`,
      [SOURCE_TABLE[t], keys],
    );
    const outcome = new Map(prov.rows.map((r) => [r.k, r.outcome]));
    const explained = new Set(
      runId === null
        ? []
        : (
            await c.query<{ k: string }>(
              `select distinct source_row_key as k from trust_network_import_issue where run_id = $1 and source_table = $2 and source_row_key = any($3)`,
              [runId, SOURCE_TABLE[t], keys],
            )
          ).rows.map((r) => r.k),
    );
    unaccounted += keys.filter((k) => !outcome.has(k) && !explained.has(k)).length;
    const inserted = rows[t].filter((r) => outcome.get(sourceRowKey(t, r)) === "inserted");
    const actual = await c.query<{ k: string; line: string; by_null?: boolean }>(ACTUAL_SQL[t], [inserted.map((r) => sourceRowKey(t, r))]);
    // دعوةٌ نُقِلَت بداعٍ غيرِ صالحٍ في Trust: الإسقاطُ المتوقَّعُ يحملُ `null` مكانَه (مسجَّلٌ ومعدود).
    const byNull = new Set(actual.rows.filter((r) => r.by_null).map((r) => r.k));
    const expectedLines = inserted.map((r) => {
      if (t === "circle_members" && r.invited_by_account_id !== null && byNull.has(sourceRowKey(t, r))) {
        return expectedProjection(t, { ...r, invited_by_account_id: null });
      }
      return expectedProjection(t, r);
    });
    const actualLines = actual.rows.map((r) => normal(r.line));
    const expected = checksumOfLines(expectedLines);
    const act = checksumOfLines(actualLines);
    tables[t] = { expected, actual: act, rows: actualLines.length, match: expected === act, missing: inserted.length - actualLines.length };
  }
  const onUnlinked = await c.query<{ n: number }>(
    `select count(*)::int as n from trust_network_import_provenance p
      cross join lateral (values (p.dest_key->>'owner_identity_id'), (p.dest_key->>'counterpart_identity_id'), (p.dest_key->>'member_identity_id'),
                                 (p.dest_key->>'endorser_identity_id'), (p.dest_key->>'subject_identity_id')) as v(id)
      where p.source_system = 'core' and p.outcome = 'inserted' and v.id is not null
        and not exists (select 1 from trust_core_link l where l.account_id = v.id::uuid and l.status = 'linked')`,
  );
  const noMap = await c.query<{ n: number }>(
    `select count(*)::int as n from trust_network_import_provenance p
      where p.source_system = 'core' and p.source_table = 'trust_circle' and p.outcome = 'inserted'
        and not exists (select 1 from trust_network_import_circle_map m where m.circle_id = (p.dest_key->>'circle_id')::uuid)`,
  );
  const result: VerifyResult = {
    tables,
    unaccounted_rows: unaccounted,
    imported_rows_on_unlinked_accounts: onUnlinked.rows[0]!.n,
    circles_without_map: noMap.rows[0]!.n,
    ok: false,
  };
  result.ok =
    unaccounted === 0 &&
    result.imported_rows_on_unlinked_accounts === 0 &&
    result.circles_without_map === 0 &&
    BATCH_TABLES.every((t) => tables[t].match && tables[t].missing === 0);
  return result;
}

/** يفتحُ تشغيلاً جديداً أو يستأنفُ المفتوحَ للدفعةِ نفسِها. */
async function openRun(c: ImportClient, dry: boolean, batch: Batch, batchSha: string, now: Date, allowEmpty: boolean): Promise<{ runId: string; resumed: boolean; attempts: number }> {
  const open = await c.query<{ run_id: string; attempts: number }>(
    `select run_id::text as run_id, attempts from trust_network_import_run where batch_sha256 = $1 and state in ('running', 'failed') for update`,
    [batchSha],
  );
  if (open.rows[0]) {
    const r = await c.query<{ attempts: number }>(
      `update trust_network_import_run set state = 'running', attempts = attempts + 1, updated_at = $2, last_error = null,
              allow_empty = allow_empty or $3 where run_id = $1 returning attempts`,
      [open.rows[0].run_id, now, allowEmpty],
    );
    return { runId: open.rows[0].run_id, resumed: true, attempts: r.rows[0]!.attempts };
  }
  const runId = randomUUID();
  await c.query(
    `insert into trust_network_import_run (run_id, source_system, batch_format, batch_sha256, export_id, as_of, state, started_at, updated_at, allow_empty)
     values ($1, 'core', $2, $3, $4, $5::timestamptz, 'running', $6, $6, $7)`,
    [runId, BATCH_FORMAT, batchSha, batch.export_id, batch.as_of, now, allowEmpty],
  );
  void dry;
  return { runId, resumed: false, attempts: 1 };
}

/**
 * 128-M1: يربطُ الدفعةَ بالبصمةِ التي أعلنَها Core قبلَ أيِّ قراءةٍ أو كتابة، ويُعيدُ البصمة. غيابُ البصمةِ أو صيغتُها الخاطئةُ رفضٌ أيضاً.
 */
export function assertExpectedBatch(batchText: string, expected: string | undefined): string {
  if (typeof expected !== "string" || !HEX64.test(expected)) {
    throw new BatchRefused(["--expect-batch-sha256 is required: the 64-hex batch_sha256 CORE's exporter printed for this batch"]);
  }
  const actual = sha256(batchText);
  if (actual !== expected) throw new BatchRefused([`batch sha256 ${actual} does not match the expected ${expected}: this is not the batch CORE exported`]);
  return actual;
}

/** 128-L1: دفعةٌ كلُّ جداولِها فارغةٌ غالباً قاعدةٌ أو دورٌ أو `as_of` خاطئ في Core، لا شبكةٌ فارغةٌ فعلاً. */
export function assertNotEmpty(batch: Batch, allowEmpty: boolean): void {
  if (!allowEmpty && BATCH_TABLES.every((t) => batch[t].length === 0)) {
    throw new BatchRefused(["batch is empty (every table has zero rows); pass --allow-empty if that is expected"]);
  }
}

function emptyTable(): Omit<TableReport, "batch_checksum" | "destination_checksum"> {
  return { in_batch: 0, inserted: 0, already_present: 0, merged: 0, kept_destination: 0, orphan: 0, expired: 0, duplicate: 0, conflict_in_batch: 0, drift: 0 };
}

/**
 * يستوردُ دفعةً واحدة. `c` اتّصالٌ واحدٌ مفتوحٌ بقاعدةِ Trust (لا Core). يرمي `BatchRefused` لدفعةٍ معيبةٍ قبلَ أيِّ كتابة،
 * و`ImportBusy` إن كانَ مستورِدٌ آخرُ يعمل. عندَ فشلِ الوجهة: القطعةُ الجاريةُ تُرتَدّ، ويُعلَّمُ التشغيلُ `failed`، ويُعادُ الرمي.
 */
export async function importTrustNetwork(c: ImportClient, batchText: string, options: ImportOptions): Promise<ImportReport> {
  const now = options.now ?? (() => new Date());
  const dry = options.dryRun === true;
  const chunkSize = options.chunkSize ?? 200;
  const log = options.log ?? (() => undefined);
  const allowEmpty = options.allowEmpty === true;
  const batchSha = assertExpectedBatch(batchText, options.expectBatchSha256);
  const { batch, rows, inBatch, declared } = parseBatch(batchText);
  assertNotEmpty(batch, allowEmpty);
  const asOf = options.asOf ?? now();

  const lock = await c.query<{ ok: boolean }>(`select pg_try_advisory_lock(${LOCK}) as ok`);
  if (!lock.rows[0]?.ok) throw new ImportBusy();
  let crashed = false;
  try {
    if (dry) await c.query("begin");
    let opened: { runId: string; resumed: boolean; attempts: number };
    if (dry) opened = await openRun(c, dry, batch, batchSha, now(), allowEmpty);
    else {
      await c.query("begin");
      try {
        opened = await openRun(c, dry, batch, batchSha, now(), allowEmpty);
        await c.query("commit");
      } catch (error) {
        await c.query("rollback").catch(() => undefined);
        throw error;
      }
    }
    const ctx: Ctx = { c, runId: opened.runId, dry, now, asOf, usable: new Set(), fault: options.fault, chunks: 0, invitedByNulled: 0 };
    log(`run ${ctx.runId} ${opened.resumed ? `resumed (attempt ${opened.attempts})` : "started"}${dry ? " [dry-run]" : ""}`);

    const tables = {} as Record<BatchTable, Omit<TableReport, "batch_checksum" | "destination_checksum">>;
    for (const t of BATCH_TABLES) tables[t] = { ...emptyTable(), in_batch: batch[t].length };
    let accounts = { in_batch: batch.accounts.length, usable: 0, unusable: {} as Record<string, number> };
    let verified: VerifyResult | undefined;

    let current: Phase = "validate";
    try {
      // validate: البنيةُ والبصماتُ فُحِصَت في parseBatch؛ هنا يُسجَّلُ المكرَّرُ داخلَ الدفعة.
      await phaseStart(ctx, "validate");
      await unit(ctx, "validate", async () => {
        for (const i of inBatch) {
          await issue(ctx, { phase: "validate", source_table: SOURCE_TABLE[i.table], source_row_key: i.key, kind: i.kind, reason: i.reason, detail: { copies: i.copies } });
          if (i.kind === "duplicate") tables[i.table].duplicate += 1;
          else tables[i.table].conflict_in_batch += 1;
        }
      });
      await phaseEnd(ctx, "validate", { duplicate: inBatch.filter((i) => i.kind === "duplicate").length, conflict: inBatch.filter((i) => i.kind === "conflict").length });

      current = "accounts";
      await phaseStart(ctx, "accounts");
      const acc = await unit(ctx, "accounts", () => usableAccounts(ctx, batch));
      for (const a of acc.usable) ctx.usable.add(a);
      accounts = { in_batch: batch.accounts.length, usable: acc.usable.size, unusable: acc.unusable };
      await phaseEnd(ctx, "accounts", { usable: acc.usable.size, ...acc.unusable });

      for (const t of BATCH_TABLES) {
        current = t;
        await phaseStart(ctx, t);
        const list = rows[t];
        for (let i = 0; i < list.length; i += chunkSize) {
          const outcomes = await unit(ctx, t, async () => {
            const out: Outcome[] = [];
            for (const r of list.slice(i, i + chunkSize)) out.push(await applyRow(ctx, t, r));
            return out;
          });
          for (const o of outcomes) tables[t][o] += 1;
          log(`${t}: ${Math.min(i + chunkSize, list.length)}/${list.length}`);
        }
        const { in_batch: _ignored, ...counts } = tables[t];
        void _ignored;
        await phaseEnd(ctx, t, counts);
      }

      current = "verify";
      await phaseStart(ctx, "verify");
      verified = await verifyImport(c, rows, ctx.runId);
      await phaseEnd(ctx, "verify", { ok: verified.ok ? 1 : 0, unaccounted_rows: verified.unaccounted_rows });
    } catch (error) {
      if (error instanceof SimulatedCrash) {
        crashed = true;
        throw error;
      }
      if (!dry) {
        const msg = short(error);
        await ledger(ctx, `update trust_network_import_phase set state = 'failed' where run_id = $1 and phase = $2 and state = 'running'`, [ctx.runId, current]).catch(() => undefined);
        await ledger(ctx, `update trust_network_import_run set state = 'failed', updated_at = $2, last_error = $3 where run_id = $1`, [ctx.runId, now(), msg]).catch(() => undefined);
      }
      throw error;
    }

    const issues = (
      await c.query<Issue>(
        `select phase, source_table, source_row_key, kind, reason, detail from trust_network_import_issue where run_id = $1 order by id`,
        [ctx.runId],
      )
    ).rows;
    const phases = (
      await c.query<{ phase: string; state: string; attempts: number; counts: Record<string, number> }>(
        `select phase, state, attempts, counts from trust_network_import_phase where run_id = $1 order by started_at, phase`,
        [ctx.runId],
      )
    ).rows;
    const report: ImportReport = {
      format: REPORT_FORMAT,
      mode: dry ? "dry_run" : "apply",
      run_id: ctx.runId,
      resumed: opened.resumed,
      attempts: opened.attempts,
      state: dry ? "dry_run" : "completed",
      batch_sha256: batchSha,
      allow_empty: allowEmpty,
      export_id: batch.export_id,
      export_as_of: batch.as_of,
      import_as_of: asOf.toISOString(),
      accounts,
      tables: Object.fromEntries(
        BATCH_TABLES.map((t) => [
          t,
          {
            ...tables[t],
            batch_checksum: { ...declared[t], match: declared[t].declared === declared[t].recomputed },
            destination_checksum: { expected: verified!.tables[t].expected, actual: verified!.tables[t].actual, rows: verified!.tables[t].rows, match: verified!.tables[t].match },
          },
        ]),
      ) as Record<BatchTable, TableReport>,
      checks: {
        unaccounted_rows: verified!.unaccounted_rows,
        missing_destination_rows: BATCH_TABLES.reduce((n, t) => n + verified!.tables[t].missing, 0),
        imported_rows_on_unlinked_accounts: verified!.imported_rows_on_unlinked_accounts,
        circles_without_map: verified!.circles_without_map,
        ok: verified!.ok,
      },
      invited_by_nulled: ctx.invitedByNulled,
      issues,
      phases,
    };
    if (dry) {
      await c.query("rollback");
    } else {
      await ledger(
        ctx,
        `update trust_network_import_run set state = 'completed', finished_at = $2, updated_at = $2,
                summary = $3::jsonb where run_id = $1`,
        [ctx.runId, now(), JSON.stringify({ tables: report.tables, accounts, checks: report.checks })],
      );
    }
    return report;
  } catch (error) {
    if (dry && !crashed) await c.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    if (!crashed) await c.query(`select pg_advisory_unlock(${LOCK})`).catch(() => undefined);
  }
}

/**
 * التراجعُ عن تشغيل (خطّةُ النقل §٧: «حذفُ المستورَدِ المُعلَّم بالمصدر»): يحذفُ ما أدرجَه التشغيلُ في الوجهة، ويعيدُ
 * العلاقةَ المدموجةَ إلى حالتِها السابقة، ويحذفُ أثرَ المصدرِ وخريطةَ الدوائر، ويعلِّمُ التشغيلَ `rolled_back`. معاملةٌ واحدة.
 * المشكلاتُ المسجَّلةُ تبقى (إلحاقيّة).
 */
export async function rollbackRun(c: ImportClient, runId: string, now: () => Date = () => new Date()): Promise<Record<string, number>> {
  const lock = await c.query<{ ok: boolean }>(`select pg_try_advisory_lock(${LOCK}) as ok`);
  if (!lock.rows[0]?.ok) throw new ImportBusy();
  await c.query("begin");
  try {
    const run = await c.query<{ state: string }>(`select state from trust_network_import_run where run_id = $1 for update`, [runId]);
    if (!run.rows[0]) throw new Error(`no run ${runId}`);
    if (run.rows[0].state === "rolled_back") {
      await c.query("rollback");
      return {};
    }
    const counts: Record<string, number> = {};
    const del = async (name: string, sql: string) => {
      const r = await c.query(sql, [runId]);
      counts[name] = r.rowCount ?? 0;
    };
    await del(
      "network_endorsements",
      `delete from network_endorsements e using trust_network_import_provenance p
        where p.run_id = $1 and p.source_table = 'trust_endorsement' and p.outcome = 'inserted'
          and e.endorser_identity_id = (p.dest_key->>'endorser_identity_id')::uuid and e.subject_identity_id = (p.dest_key->>'subject_identity_id')::uuid`,
    );
    await del(
      "circle_consent_log",
      `delete from circle_consent_log l using trust_network_import_provenance p
        where p.run_id = $1 and p.source_table = 'trust_consent_log' and p.outcome = 'inserted' and l.id = (p.dest_key->>'id')::bigint
          and l.action like 'migrated:core:%'`,
    );
    await del(
      "circle_members",
      `delete from circle_members m using trust_network_import_provenance p
        where p.run_id = $1 and p.source_table = 'trust_circle_member' and p.outcome = 'inserted'
          and m.circle_id = (p.dest_key->>'circle_id')::uuid and m.member_identity_id = (p.dest_key->>'member_identity_id')::uuid`,
    );
    await del(
      "circles",
      `delete from circles c using trust_network_import_provenance p
        where p.run_id = $1 and p.source_table = 'trust_circle' and p.outcome = 'inserted' and c.id = (p.dest_key->>'circle_id')::uuid`,
    );
    await del(
      "network_relationships",
      `delete from network_relationships r using trust_network_import_provenance p
        where p.run_id = $1 and p.source_table = 'trust_relationship' and p.outcome = 'inserted'
          and r.owner_identity_id = (p.dest_key->>'owner_identity_id')::uuid and r.counterpart_identity_id = (p.dest_key->>'counterpart_identity_id')::uuid`,
    );
    await del(
      "network_relationships_restored",
      `update network_relationships r set state = p.prior->>'state', updated_at = (p.prior->>'updated_at')::timestamptz
         from trust_network_import_provenance p
        where p.run_id = $1 and p.source_table = 'trust_relationship' and p.outcome = 'merged'
          and r.owner_identity_id = (p.dest_key->>'owner_identity_id')::uuid and r.counterpart_identity_id = (p.dest_key->>'counterpart_identity_id')::uuid`,
    );
    await del("circle_map", `delete from trust_network_import_circle_map where run_id = $1`);
    await del("provenance", `delete from trust_network_import_provenance where run_id = $1`);
    await c.query(`insert into trust_network_import_phase (run_id, phase, state, started_at, finished_at, counts) values ($1, 'rollback', 'completed', $2, $2, $3::jsonb)
                   on conflict (run_id, phase) do update set state = 'completed', attempts = trust_network_import_phase.attempts + 1, finished_at = excluded.finished_at, counts = excluded.counts`,
      [runId, now(), JSON.stringify(counts)]);
    await c.query(`update trust_network_import_run set state = 'rolled_back', finished_at = $2, updated_at = $2 where run_id = $1`, [runId, now()]);
    await c.query("commit");
    return counts;
  } catch (error) {
    await c.query("rollback").catch(() => undefined);
    throw error;
  } finally {
    await c.query(`select pg_advisory_unlock(${LOCK})`).catch(() => undefined);
  }
}

/** التقريرُ النصّيُّ للمراجعة: فرقُ المصدرِ والوجهةِ جدولاً جدولاً، ثمّ كلُّ مشكلة. */
export function renderText(r: ImportReport): string {
  const lines: string[] = [];
  lines.push(`trust-network import — ${r.mode} — run ${r.run_id}${r.resumed ? ` (resumed, attempt ${r.attempts})` : ""}`);
  lines.push(`batch sha256 ${r.batch_sha256} · export ${r.export_id} as of ${r.export_as_of} · import as of ${r.import_as_of}${r.allow_empty ? " · empty batch allowed (--allow-empty)" : ""}`);
  lines.push(`accounts: ${r.accounts.usable}/${r.accounts.in_batch} usable${Object.keys(r.accounts.unusable).length ? ` · unusable ${JSON.stringify(r.accounts.unusable)}` : ""}`);
  lines.push("");
  lines.push("table           in_batch inserted present merged kept orphan expired dup conflict drift  batch-sum  dest-sum");
  for (const t of BATCH_TABLES) {
    const x = r.tables[t];
    const cell = (n: number, w: number) => String(n).padStart(w);
    lines.push(
      `${t.padEnd(15)} ${cell(x.in_batch, 8)} ${cell(x.inserted, 8)} ${cell(x.already_present, 7)} ${cell(x.merged, 6)} ${cell(x.kept_destination, 4)} ${cell(x.orphan, 6)} ${cell(x.expired, 7)} ${cell(x.duplicate, 3)} ${cell(x.conflict_in_batch, 8)} ${cell(x.drift, 5)}  ${x.batch_checksum.match ? "match   " : "MISMATCH"}  ${x.destination_checksum.match ? "match" : "MISMATCH"} ${x.destination_checksum.actual.slice(0, 12)}`,
    );
  }
  lines.push("");
  lines.push(
    `checks: unaccounted ${r.checks.unaccounted_rows} · missing in destination ${r.checks.missing_destination_rows} · on unlinked accounts ${r.checks.imported_rows_on_unlinked_accounts} · circles without map ${r.checks.circles_without_map} · invited_by nulled ${r.invited_by_nulled} → ${r.checks.ok ? "OK" : "FAILED"}`,
  );
  if (r.issues.length > 0) {
    lines.push("");
    lines.push(`issues (${r.issues.length}):`);
    for (const i of r.issues) lines.push(`  ${i.kind.padEnd(9)} ${i.reason.padEnd(32)} ${i.source_table}:${i.source_row_key}${Object.keys(i.detail).length ? ` ${JSON.stringify(i.detail)}` : ""}`);
  }
  return `${lines.join("\n")}\n`;
}
