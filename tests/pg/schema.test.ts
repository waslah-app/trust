/**
 * الغرض: إثباتُ أنّ مخطّطَ Trust (`migrations/`) يُطبَّقُ على PostgreSQL حقيقيٍّ وأنّ قيودَه تعمل.
 * الحالة: منفَّذ — أوّلُ اختبارٍ على قاعدةٍ حقيقيّةٍ في هذا المستودع؛ ومنذ TR-2 يُثبتُ أنّ `0002` أزالَ
 *   مفرداتِ Move من `trust_person`. لا يختبرُ المخزنَ `pg.ts`:
 *   ذلكَ ينتظرُ دُفعةَ المخزنِ (ROADMAP · TR-3).
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { DATABASE_URL, REQUIRE_DATABASE, loadMigrate, scratchSchema, type Scratch } from "./harness.js";

const TABLES = [
  "circle_consent_log",
  "circle_members",
  "circles",
  "network_endorsements",
  "network_relationships",
  "trust_account",
  "trust_account_audit",
  "trust_account_recovery_token",
  "trust_account_session",
  "trust_auth_attempt",
  "trust_contact_channel",
  "trust_contact_otp",
  "trust_core_erasure",
  "trust_core_erasure_event",
  "trust_core_link",
  "trust_engagement",
  "trust_identity_verification",
  "trust_inbound_event",
  "trust_network_import_circle_map",
  "trust_network_import_issue",
  "trust_network_import_phase",
  "trust_network_import_provenance",
  "trust_network_import_run",
  "trust_otp_issue_source",
  "trust_otp_limit_event",
  "trust_outbox",
  "trust_outbox_delivery",
  "trust_outbox_requeue",
  "trust_person",
  "trust_verification_access",
  "trust_verification_case",
  "trust_verification_decision",
  "wasla_code_tombstones",
];

const A = "00000000-0000-4000-8000-00000000000a";
const B = "00000000-0000-4000-8000-00000000000b";

describe("database requirement", () => {
  it("is present whenever the job demands it", () => {
    if (REQUIRE_DATABASE) expect(DATABASE_URL, "TRUST_REQUIRE_DATABASE=1 without DATABASE_URL").toBeTruthy();
  });
});

describe.skipIf(!DATABASE_URL)("trust schema on PostgreSQL", () => {
  let db: Scratch;
  beforeAll(async () => {
    db = await scratchSchema();
  });
  afterAll(async () => {
    await db?.close();
  });

  const fails = async (sql: string, params: unknown[] = []) => {
    await db.client.query("savepoint s");
    let error: unknown = null;
    try {
      await db.client.query(sql, params);
    } catch (e) {
      error = e;
    }
    await db.client.query("rollback to savepoint s");
    return error as { code?: string } | null;
  };

  it("creates exactly the listed trust tables", async () => {
    const { rows } = await db.client.query(
      "select table_name from information_schema.tables where table_schema = $1 and table_name <> 'trust_schema_migrations' order by 1",
      [db.schema],
    );
    expect(rows.map((r) => r.table_name)).toEqual(TABLES);
  });

  it("records each migration with a checksum and is idempotent", async () => {
    const migrate = await loadMigrate();
    await migrate(db.client);
    const { rows } = await db.client.query("select version, checksum from trust_schema_migrations order by 1");
    expect(rows.map((r) => r.version)).toEqual(["0001", "0002", "0003", "0004", "0005", "0006", "0007", "0008", "0009", "0010", "0011", "0012", "0013", "0014"]);
    expect(rows[0].checksum).toMatch(/^[0-9a-f]{64}$/);
  });

  it("0003: one inbox row per event_id, a closed verification vocabulary, and no FK to trust_person", async () => {
    const E = "00000000-0000-4000-8000-0000000000e1";
    const sha = "a".repeat(64);
    await db.client.query("begin");
    await db.client.query(
      `insert into trust_inbound_event (event_id, event_type, version, entity_id, occurred_at, body_sha256, outcome)
       values ($1, 'core.identity.verified', 1, $2, now(), $3, 'applied')`,
      [E, A, sha],
    );
    expect(
      (await fails(
        `insert into trust_inbound_event (event_id, event_type, version, entity_id, occurred_at, body_sha256, outcome)
         values ($1, 'core.identity.verified', 1, $2, now(), $3, 'applied')`,
        [E, A, sha],
      ))?.code,
    ).toBe("23505");
    // A verification may precede the person (no FK), but never invent a status or a channel.
    await db.client.query(
      `insert into trust_identity_verification (identity_id, principal_id, status, channel_type, verified_at, source_event_id, source_occurred_at)
       values ($1, $2, 'verified', 'telegram', now(), $3, now())`,
      [A, B, E],
    );
    for (const [status, channel] of [["pending", "telegram"], ["verified", "sms"]]) {
      expect(
        (await fails(
          `insert into trust_identity_verification (identity_id, principal_id, status, channel_type, verified_at, source_event_id, source_occurred_at)
           values ($1, $2, $3, $4, now(), $5, now())`,
          [B, A, status, channel, E],
        ))?.code,
      ).toBe("23514");
    }
    // The trigger: a person inserted after the event takes the durable state.
    await db.client.query(
      "insert into trust_person (identity_id, wasla_code, full_name, identity_verified) values ($1, 'WSL-AAAA-AAAA-A', 'x', false)",
      [A],
    );
    const { rows } = await db.client.query("select identity_verified from trust_person where identity_id = $1", [A]);
    expect(rows).toEqual([{ identity_verified: true }]);
    await db.client.query("rollback");
  });

  it("0004: native accounts are constrained, unlinked from Core, and audit is append-only", async () => {
    const C = "00000000-0000-4000-8000-0000000000c1";
    const S = "00000000-0000-4000-8000-0000000000c2";
    const hash = "scrypt$16384$8$1$c2FsdA$aGFzaA";
    await db.client.query("begin");
    await db.client.query(
      `insert into trust_account (account_id, email, password_hash, role, status, created_at, updated_at)
       values ($1, 'person@example.com', $2, 'member', 'active', now(), now())`,
      [C, hash],
    );
    // بريدٌ غيرُ موحَّد، أو تجزئةٌ ليست scrypt، أو دورٌ أو حالةٌ خارجَ المفردات: كلُّها مرفوضةٌ في القاعدة.
    for (const [email, passwordHash, role, status] of [
      ["Mixed@Example.com", hash, "member", "active"],
      ["other@example.com", "plaintext", "member", "active"],
      ["other@example.com", hash, "owner", "active"],
      ["other@example.com", hash, "member", "deleted"],
    ]) {
      expect(
        (await fails(
          `insert into trust_account (account_id, email, password_hash, role, status, created_at, updated_at)
           values ($1, $2, $3, $4, $5, now(), now())`,
          [B, email, passwordHash, role, status],
        ))?.code,
      ).toBe("23514");
    }
    // سقفُ عمرِ الجلسةِ صريح: لا جلسةَ تنتهي قبلَ أن تبدأ.
    expect(
      (await fails(
        `insert into trust_account_session (session_id, account_id, token_hash, created_at, expires_at)
         values ($1, $2, $3, now(), now())`,
        [S, C, "b".repeat(64)],
      ))?.code,
    ).toBe("23514");
    // المحاولاتُ لا تعرفُ إلّا نطاقاتٍ مغلقةً (`0004` ثمّ `0005`) ولا مفتاحاً إلّا مجزّأً.
    for (const [scope, keyHash] of [["signup", "b".repeat(64)], ["login", "not-a-hash"]]) {
      expect(
        (await fails(
          `insert into trust_auth_attempt (scope, key_hash, result, created_at) values ($1, $2, 'failed', now())`,
          [scope, keyHash],
        ))?.code,
      ).toBe("23514");
    }
    await db.client.query(
      `insert into trust_account_audit (account_id, actor_account_id, event, detail, created_at)
       values ($1, null, 'account.registered', null, now())`,
      [C],
    );
    expect(
      (await fails(
        `insert into trust_account_audit (account_id, event, detail, created_at)
         values ($1, 'account.registered', $2, now())`,
        [C, "x".repeat(201)],
      ))?.code,
    ).toBe("23514");
    for (const statement of [
      "update trust_account_audit set event = 'account.suspended' where account_id = $1",
      "delete from trust_account_audit where account_id = $1",
    ]) {
      const error = (await fails(statement, [C])) as { code?: string; message?: string } | null;
      expect(error?.message).toContain("append-only");
    }
    // الاستقلالُ عن Core: لا عمودَ هويّةٍ في أيِّ جدولِ حساب.
    const { rows } = await db.client.query(
      "select table_name, column_name from information_schema.columns where table_schema = $1 and column_name = 'identity_id' and (table_name like 'trust_account%' or table_name = 'trust_auth_attempt')",
      [db.schema],
    );
    expect(rows).toEqual([]);
    await db.client.query("rollback");
  });

  it("0005: per-client attempt scopes are accepted, the vocabulary stays closed", async () => {
    await db.client.query("begin");
    for (const scope of ["login", "recovery", "login_client", "register_client"]) {
      await db.client.query(
        `insert into trust_auth_attempt (scope, key_hash, result, created_at) values ($1, $2, 'failed', now())`,
        [scope, "c".repeat(64)],
      );
    }
    for (const scope of ["signup", "client", "login_ip"]) {
      expect(
        (await fails(
          `insert into trust_auth_attempt (scope, key_hash, result, created_at) values ($1, $2, 'failed', now())`,
          [scope, "c".repeat(64)],
        ))?.code,
      ).toBe("23514");
    }
    await db.client.query("rollback");
  });

  it("keeps a neutral person: no Move vocabulary, identity verification from Core", async () => {
    const { rows } = await db.client.query(
      "select column_name, data_type, is_nullable, column_default from information_schema.columns where table_schema = $1 and table_name = 'trust_person' order by ordinal_position",
      [db.schema],
    );
    const names = rows.map((r) => r.column_name as string);
    expect(names).toEqual([
      "identity_id",
      "wasla_code",
      "full_name",
      "qr_token_version",
      "erased_at",
      "is_blocked",
      "is_staff",
      "created_at",
      "updated_at",
      "identity_verified",
    ]);
    for (const banned of ["role", "driver_verified", "vehicle_type", "rating_average", "rating_count", "city_id", "city_name_ar", "city_name_en"]) {
      expect(names).not.toContain(banned);
    }
    const verified = rows.find((r) => r.column_name === "identity_verified");
    expect(verified).toMatchObject({ data_type: "boolean", is_nullable: "NO", column_default: "false" });
  });

  it("refuses a non-canonical wasla code and accepts a canonical one", async () => {
    await db.client.query("begin");
    const bad = await fails(
      "insert into trust_person (identity_id, wasla_code) values ($1, 'WSL-ABCD')",
      [A],
    );
    expect(bad?.code).toBe("23514");
    await db.client.query(
      "insert into trust_person (identity_id, wasla_code) values ($1, 'WSL-0000-0000-0'), ($2, 'WSL-0000-0001-1')",
      [A, B],
    );
    const self = await fails(
      "insert into network_relationships (owner_identity_id, counterpart_identity_id, state) values ($1, $1, 'saved')",
      [A],
    );
    expect(self?.code).toBe("23514");
    const state = await fails(
      "insert into network_relationships (owner_identity_id, counterpart_identity_id, state) values ($1, $2, 'friend')",
      [A, B],
    );
    expect(state?.code).toBe("23514");
    const endorseSelf = await fails(
      "insert into network_endorsements (endorser_identity_id, subject_identity_id) values ($1, $1)",
      [A],
    );
    expect(endorseSelf?.code).toBe("23514");
    await db.client.query("rollback");
  });

  it("enforces the invitation shape on circle_members", async () => {
    await db.client.query("begin");
    await db.client.query(
      "insert into trust_person (identity_id, wasla_code) values ($1, 'WSL-0000-0000-0'), ($2, 'WSL-0000-0001-1')",
      [A, B],
    );
    const { rows } = await db.client.query("insert into circles (owner_identity_id, name) values ($1, 'أسرة') returning id", [A]);
    const circle = rows[0].id as string;
    const noExpiry = await fails(
      "insert into circle_members (circle_id, member_identity_id, status) values ($1, $2, 'invited')",
      [circle, B],
    );
    expect(noExpiry?.code).toBe("23514");
    await db.client.query(
      "insert into circle_members (circle_id, member_identity_id, status, expires_at) values ($1, $2, 'invited', now() + interval '7 days')",
      [circle, B],
    );
    const emptyName = await fails("insert into circles (owner_identity_id, name) values ($1, '   ')", [A]);
    expect(emptyName?.code).toBe("23514");
    await db.client.query("rollback");
  });
});
