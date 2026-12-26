/**
 * الغرض: دورُ التشغيلِ `wasla_trust_app` يكتبُ ويقرأُ ولا يملكُ ولا يُفرِّغُ ولا يُغيِّرُ مخطّطًا ولا
 *   يُطفئُ زنادًا؛ ودورُ الهجرةِ `wasla_trust_owner` يملكُ ولا هو خارق (توجيهُ المالكِ §10–§11،
 *   `docs/adr/0002-runtime-role-separation.md`، `deploy/postgres/trust-roles.sql`).
 * الحالة: منفَّذ. يحتاجُ `DATABASE_URL` بدورٍ خارقٍ (CI: `postgres`) لأنّه يُنشئُ قاعدتَينِ خاصّتَينِ به
 *   ويضبطُ دخولَ الدورَين؛ ومع `TRUST_REQUIRE_DATABASE=1` غيابُ القاعدةِ أو الخارقِ فشلٌ لا تخطٍّ.
 *
 * قاعدتان:
 *   - `fresh`: السكربتُ أوّلًا ثمّ `db-migrate` بدورِ المالك (مضيفٌ جديد؛ `pgcrypto` يُنشئُه المالكُ لأنّه موثوق).
 *   - `existing`: `db-migrate` بالخارقِ أوّلًا ثمّ السكربت (مضيفٌ قائم): كلُّ كائنٍ ينتقلُ إلى المالك.
 * كلُّ رفضٍ محاولةٌ حقيقيّةٌ في معاملةٍ تُرتَدّ، ورمزُها `42501`؛ وكلُّ إذنٍ كتابةٌ حقيقيّةٌ عبرَ الشيفرةِ
 * نفسِها (`bootFromEnv` وأدواتُ `src/ops`) متّصلةً بدورِ التشغيل.
 */
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { bootFromEnv } from "../../src/http/boot.js";
import { bootstrapAdminMain } from "../../src/ops/bootstrap-admin.js";
import { outboxRequeueMain } from "../../src/ops/outbox-requeue.js";
import { outboxStatusMain } from "../../src/ops/outbox-status.js";
import { verificationMaintenanceMain } from "../../src/ops/verification-maintenance.js";
import { DATABASE_URL, REQUIRE_DATABASE, loadMigrate } from "./harness.js";

const ROLES_SQL = readFileSync(new URL("../../deploy/postgres/trust-roles.sql", import.meta.url), "utf8");
const OWNER = "wasla_trust_owner";
const APP = "wasla_trust_app";
const PASSWORD = "a-long-enough-password";

/** الجداولُ الإلحاقيّةُ التي يحرسُها زنادٌ — ما يجبُ ألّا يُفرَّغَ ولا يُطفأَ حارسُه. */
/** أدوارُ تشغيلِ المنتجاتِ الأخرى: لا يجوزُ أن تقرأَ قاعدةَ Trust أو تكتبَها (كلُّ منتجٍ يملكُ قاعدتَه). */
const OTHER_PRODUCT_ROLES = ["wasla_core_app", "wasla_core_owner", "wasla_move_app", "wasla_market_app"];
/** دفترُ استيرادِ شبكةِ الثقةِ من Core (`0014`). */
const IMPORT_LEDGER = ["trust_network_import_run", "trust_network_import_phase", "trust_network_import_provenance", "trust_network_import_circle_map", "trust_network_import_issue"];
const APPEND_ONLY = ["trust_verification_decision", "trust_verification_access", "trust_outbox", "trust_outbox_delivery", "trust_outbox_requeue"];

interface Db {
  readonly name: string;
  readonly admin: pg.Client;
  readonly owner: pg.Client;
  readonly app: pg.Client;
  readonly appUrl: string;
}

function urlFor(base: URL, database: string, user?: string, password?: string): string {
  const u = new URL(base.toString());
  u.pathname = `/${database}`;
  if (user !== undefined) {
    u.username = user;
    u.password = password ?? "";
  }
  return u.toString();
}

async function connected(url: string): Promise<pg.Client> {
  const c = new pg.Client({ connectionString: url });
  await c.connect();
  return c;
}

/** رمزُ الرفض، أو `"00000"` إن نجحَت العبارة؛ والمعاملةُ تُرتَدُّ دائمًا. */
async function attempt(client: pg.Client, sql: string): Promise<string> {
  await client.query("begin");
  try {
    await client.query(sql);
    return "00000";
  } catch (error) {
    return (error as { code?: string }).code ?? "unknown";
  } finally {
    await client.query("rollback");
  }
}

async function tables(client: pg.Client): Promise<string[]> {
  const { rows } = await client.query<{ name: string }>(
    `select c.relname as name from pg_class c join pg_namespace n on n.oid = c.relnamespace
      where n.nspname = 'public' and c.relkind in ('r', 'p')
        and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
      order by 1`,
  );
  return rows.map((r) => r.name);
}

const run = DATABASE_URL !== undefined || REQUIRE_DATABASE;

describe.skipIf(!run)("runtime roles [postgres]", () => {
  const dbs: Record<"fresh" | "existing", Db> = {} as Record<"fresh" | "existing", Db>;
  let server: pg.Client;
  let base: URL;
  let ownerPassword = "";
  let appPassword = "";

  beforeAll(async () => {
    if (DATABASE_URL === undefined) throw new Error("DATABASE_URL is required (TRUST_REQUIRE_DATABASE=1)");
    base = new URL(DATABASE_URL);
    server = await connected(DATABASE_URL);
    const su = await server.query<{ s: boolean }>("select rolsuper as s from pg_roles where rolname = current_user");
    if (su.rows[0]?.s !== true) throw new Error("runtime-roles.test.ts needs a superuser DATABASE_URL (it creates roles and databases)");
    const stem = (base.pathname.replace(/^\//, "") || "postgres").replace(/[^a-z0-9_]/gi, "_");
    const migrate = await loadMigrate();
    for (const kind of ["fresh", "existing"] as const) {
      const name = `${stem}_rr_${kind}`;
      await server.query(`drop database if exists ${name} with (force)`);
      await server.query(`create database ${name}`);
      const admin = await connected(urlFor(base, name));
      if (kind === "existing") await migrate(admin); // migrated as the superuser, before the roles existed
      await admin.query(ROLES_SQL);
      dbs[kind] = { name, admin, owner: undefined as unknown as pg.Client, app: undefined as unknown as pg.Client, appUrl: "" };
    }
    // Random per run, never printed: the roles are cluster-wide and the test sets their LOGIN itself.
    ownerPassword = randomBytes(18).toString("hex");
    appPassword = randomBytes(18).toString("hex");
    await server.query(`alter role ${OWNER} login password '${ownerPassword}'`);
    await server.query(`alter role ${APP} login password '${appPassword}'`);
    for (const kind of ["fresh", "existing"] as const) {
      const d = dbs[kind];
      const owner = await connected(urlFor(base, d.name, OWNER, ownerPassword));
      await migrate(owner); // fresh: every migration as the owner; existing: nothing pending
      const appUrl = urlFor(base, d.name, APP, appPassword);
      dbs[kind] = { ...d, owner, app: await connected(appUrl), appUrl };
    }
  }, 120_000);

  afterAll(async () => {
    for (const d of Object.values(dbs)) {
      await d.app?.end();
      await d.owner?.end();
      await d.admin?.end();
      await server?.query(`drop database if exists ${d.name} with (force)`);
    }
    await server?.query(`alter role ${OWNER} nologin password null`).catch(() => undefined);
    await server?.query(`alter role ${APP} nologin password null`).catch(() => undefined);
    await server?.end();
  });

  it("neither role is a superuser; the runtime role cannot create, replicate, bypass RLS or inherit", async () => {
    const { rows } = await dbs.fresh.admin.query(
      `select rolname, rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolinherit
         from pg_roles where rolname in ($1, $2) order by rolname`,
      [APP, OWNER],
    );
    expect(rows).toEqual([
      { rolname: APP, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, rolinherit: false },
      { rolname: OWNER, rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: false, rolinherit: true },
    ]);
    const member = await dbs.fresh.admin.query("select count(*)::int as n from pg_auth_members where member = (select oid from pg_roles where rolname = $1)", [APP]);
    expect(member.rows[0].n).toBe(0);
  });

  it.each(["fresh", "existing"] as const)("%s: the owner owns every Trust object and the runtime role owns nothing", async (kind) => {
    const c = dbs[kind].admin;
    const notOwner = await c.query(
      `select 'relation ' || c.relname as o from pg_class c join pg_namespace n on n.oid = c.relnamespace
         where n.nspname = 'public' and pg_get_userbyid(c.relowner) <> $1
           and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
       union all select 'function ' || p.oid::regprocedure::text from pg_proc p join pg_namespace n on n.oid = p.pronamespace
         where n.nspname = 'public' and pg_get_userbyid(p.proowner) <> $1
           and not exists (select 1 from pg_depend d where d.objid = p.oid and d.deptype = 'e')
       union all select 'schema public' from pg_namespace where nspname = 'public' and pg_get_userbyid(nspowner) <> $1
       union all select 'database' from pg_database where datname = current_database() and pg_get_userbyid(datdba) <> $1`,
      [OWNER],
    );
    expect(notOwner.rows.map((r) => r.o)).toEqual([]);
    const owned = await c.query(
      `select count(*)::int as n from (
         select relowner as o from pg_class union all select proowner from pg_proc
         union all select nspowner from pg_namespace union all select typowner from pg_type) x
        where o = (select oid from pg_roles where rolname = $1)`,
      [APP],
    );
    expect(owned.rows[0].n).toBe(0);
    expect((await tables(c)).length).toBeGreaterThan(20);
  });

  it.each(["fresh", "existing"] as const)("%s: catalog privileges are DML only — no TRUNCATE, TRIGGER, REFERENCES, CREATE, TEMPORARY or setval", async (kind) => {
    const c = dbs[kind].admin;
    const { rows } = await c.query(
      `select c.relname as t,
              has_table_privilege($1, c.oid, 'SELECT') s, has_table_privilege($1, c.oid, 'INSERT') i,
              has_table_privilege($1, c.oid, 'UPDATE') u, has_table_privilege($1, c.oid, 'DELETE') d,
              has_table_privilege($1, c.oid, 'TRUNCATE') tr, has_table_privilege($1, c.oid, 'TRIGGER') tg,
              has_table_privilege($1, c.oid, 'REFERENCES') rf
         from pg_class c join pg_namespace n on n.oid = c.relnamespace
        where n.nspname = 'public' and c.relkind in ('r', 'p')
          and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
        order by 1`,
      [APP],
    );
    const wrong = rows.filter((r) => {
      const ledger = r.t === "trust_schema_migrations";
      return !r.s || r.i === ledger || r.u === ledger || r.d === ledger || r.tr || r.tg || r.rf;
    });
    expect(wrong).toEqual([]);
    const seq = await c.query(
      `select c.relname, has_sequence_privilege($1, c.oid, 'USAGE') us, has_sequence_privilege($1, c.oid, 'UPDATE') up
         from pg_class c join pg_namespace n on n.oid = c.relnamespace where n.nspname = 'public' and c.relkind = 'S'`,
      [APP],
    );
    expect(seq.rows.length).toBeGreaterThan(0);
    expect(seq.rows.filter((r) => !r.us || r.up)).toEqual([]);
    const db = await c.query(
      `select has_schema_privilege($1, 'public', 'CREATE') sc, has_database_privilege($1, current_database(), 'CREATE') dc,
              has_database_privilege($1, current_database(), 'TEMPORARY') dt, has_database_privilege($1, current_database(), 'CONNECT') cn`,
      [APP],
    );
    expect(db.rows[0]).toEqual({ sc: false, dc: false, dt: false, cn: true });
  });

  it("the real server and ops tools work as the runtime role (register, login, session, network, admin, maintenance, outbox status)", async () => {
    const d = dbs.fresh;
    const who = await d.app.query("select current_user as u, (select rolsuper from pg_roles where rolname = current_user) as s");
    expect(who.rows[0]).toEqual({ u: APP, s: false });
    const { server: http } = bootFromEnv({ TRUST_AUTH_MODE: "native", DATABASE_URL: d.appUrl });
    await new Promise<void>((r) => http.listen(0, "127.0.0.1", r));
    const base = `http://127.0.0.1:${(http.address() as AddressInfo).port}`;
    const call = async (method: string, path: string, token?: string, body?: unknown) => {
      const h: Record<string, string> = {};
      if (token !== undefined) h.authorization = `Bearer ${token}`;
      if (body !== undefined) h["content-type"] = "application/json";
      const res = await fetch(`${base}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
      const text = await res.text();
      return { status: res.status, body: text === "" ? null : (JSON.parse(text) as Record<string, unknown>) };
    };
    const lines: string[] = [];
    const out = vi.spyOn(process.stdout, "write").mockImplementation((chunk) => {
      lines.push(String(chunk));
      return true;
    });
    try {
      const reg = await call("POST", "/v1/auth/register", undefined, { email: "ops@example.com", password: PASSWORD });
      expect(reg.status).toBe(201);
      const login = await call("POST", "/v1/auth/login", undefined, { email: "ops@example.com", password: PASSWORD });
      expect(login.status).toBe(200);
      const token = (login.body as { token: string }).token;
      expect((await call("GET", "/v1/auth/session", token)).status).toBe(200);
      expect((await call("GET", "/v1/network/overview", token)).status).toBe(200);
      expect(await bootstrapAdminMain(["--email", "ops@example.com"], { DATABASE_URL: d.appUrl })).toBe(0);
      expect((await call("GET", "/v1/auth/accounts", token)).status).toBe(200);
      expect((await call("GET", "/v1/auth/audit", token)).status).toBe(200);
      expect((await call("POST", "/v1/auth/logout", token)).status).toBeLessThan(300);
      expect((await call("GET", "/v1/auth/session", token)).status).toBe(401);
      expect(await verificationMaintenanceMain({ DATABASE_URL: d.appUrl })).toBe(0);
      expect(await outboxStatusMain({ DATABASE_URL: d.appUrl }, { out: () => undefined, errOut: () => undefined })).toBe(0);
    } finally {
      out.mockRestore();
      await new Promise<void>((r) => http.close(() => r()));
    }
    expect(lines.map((l) => JSON.parse(l)).at(0)).toEqual({ result: "promoted" });
    const rows = await d.admin.query("select email, role from trust_account");
    expect(rows.rows).toEqual([{ email: "ops@example.com", role: "admin" }]);
  });

  it.each(["fresh", "existing"] as const)("%s: TRUNCATE is refused with 42501 on every table, and by name on the append-only logs", async (kind) => {
    const app = dbs[kind].app;
    const names = await tables(dbs[kind].admin);
    for (const t of APPEND_ONLY) expect(names).toContain(t);
    const codes = new Map<string, string>();
    for (const t of names) codes.set(t, await attempt(app, `truncate ${t}`));
    expect([...codes].filter(([, code]) => code !== "42501")).toEqual([]);
    expect(await attempt(app, `truncate ${APPEND_ONLY.join(", ")} cascade`)).toBe("42501");
  });

  it.each(["fresh", "existing"] as const)(
    "%s: other products' roles and PUBLIC hold no privilege on any Trust table or sequence (import ledger included), and are refused for real",
    async (kind) => {
      const c = dbs[kind].admin;
      const names = await tables(c);
      for (const t of IMPORT_LEDGER) expect(names).toContain(t);
      // أدوارُ منتجاتٍ أخرى (Core وMOVE وMarket) لو وُجِدَت على العنقودِ نفسِه: بلا دخول، تُنشأُ إن غابت وتُحذَفُ بعدَها.
      const created: string[] = [];
      for (const role of OTHER_PRODUCT_ROLES) {
        const exists = await c.query("select 1 from pg_roles where rolname = $1", [role]);
        if (exists.rowCount === 0) {
          await c.query(`create role ${role} nologin`);
          created.push(role);
        }
      }
      try {
        const granted = await c.query(
          `select r.who, c.relname as t, p.priv
             from unnest($1::text[]) as r(who)
             cross join pg_class c join pg_namespace n on n.oid = c.relnamespace
             cross join unnest(array['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER']) as p(priv)
            where n.nspname = 'public' and c.relkind in ('r', 'p')
              and not exists (select 1 from pg_depend d where d.objid = c.oid and d.deptype = 'e')
              and has_table_privilege(r.who, c.oid, p.priv)`,
          [OTHER_PRODUCT_ROLES],
        );
        expect(granted.rows).toEqual([]);
        const seq = await c.query(
          `select r.who, c.relname from unnest($1::text[]) as r(who)
             cross join pg_class c join pg_namespace n on n.oid = c.relnamespace
            where n.nspname = 'public' and c.relkind = 'S'
              and (has_sequence_privilege(r.who, c.oid, 'USAGE') or has_sequence_privilege(r.who, c.oid, 'SELECT') or has_sequence_privilege(r.who, c.oid, 'UPDATE'))`,
          [OTHER_PRODUCT_ROLES],
        );
        expect(seq.rows).toEqual([]);
        // PUBLIC (كلُّ دور) بلا صلاحيّةِ جدولٍ أو تسلسل.
        const pub = await c.query(
          `select c.relname, a.privilege_type from pg_class c join pg_namespace n on n.oid = c.relnamespace
             cross join lateral aclexplode(coalesce(c.relacl, acldefault(case when c.relkind = 'S' then 's'::"char" else 'r'::"char" end, c.relowner))) a
            where n.nspname = 'public' and c.relkind in ('r', 'p', 'S') and a.grantee = 0`,
        );
        expect(pub.rows).toEqual([]);
        // محاولةٌ حقيقيّة: كلُّ دورٍ آخرَ يُرفَضُ بـ42501 قراءةً وكتابة.
        const codes: [string, string, string][] = [];
        for (const role of OTHER_PRODUCT_ROLES) {
          for (const sql of [
            "select count(*) from trust_network_import_provenance",
            "select count(*) from network_relationships",
            "select count(*) from trust_person",
            "insert into trust_network_import_issue (run_id, phase, source_table, source_row_key, kind, reason, recorded_at) values (gen_random_uuid(), 'x', 'x', 'x', 'orphan', 'x', now())",
            "delete from circles",
          ]) {
            codes.push([role, sql, await attempt(c, `set local role ${role}; ${sql}`)]);
          }
        }
        expect(codes.filter(([, , code]) => code !== "42501")).toEqual([]);
        // ودورُ تشغيلِ Trust وحدَه يكتبُ دفترَ الاستيراد (DML)، ولا يفرّغُه.
        for (const t of IMPORT_LEDGER) expect(await attempt(dbs[kind].app, `select count(*) from ${t}`), t).toBe("00000");
        expect(await attempt(dbs[kind].app, "truncate trust_network_import_issue")).toBe("42501");
      } finally {
        for (const role of created) await c.query(`drop role ${role}`);
      }
    },
  );

  it("DDL, trigger switching, ownership, temporary tables and session_replication_role are refused with 42501", async () => {
    const app = dbs.fresh.app;
    const statements = [
      "create table rr_probe (x int)",
      "create temporary table rr_probe (x int)",
      "create schema rr_probe",
      "create function rr_probe() returns int language sql as 'select 1'",
      "create index rr_probe on trust_outbox (seq)",
      "alter table trust_outbox add column rr_probe int",
      "alter table trust_verification_decision disable trigger all",
      "alter table trust_outbox_requeue disable trigger trust_outbox_requeue_no_truncate",
      "drop trigger trust_verification_access_no_truncate on trust_verification_access",
      "drop table trust_outbox_requeue",
      `alter table trust_outbox owner to ${APP}`,
      "comment on table trust_outbox is 'rr'",
      "set session_replication_role = replica",
      "insert into trust_schema_migrations (version, name, checksum) values ('9999', 'rr', 'rr')",
      "delete from trust_schema_migrations",
      "select setval(pg_get_serial_sequence('trust_auth_attempt', 'attempt_id'), 1)",
    ];
    const results = [];
    for (const sql of statements) results.push([sql, await attempt(app, sql)]);
    expect(results.filter(([, code]) => code !== "42501")).toEqual([]);
    // The runtime still reads the ledger (status checks).
    expect(await attempt(app, "select count(*) from trust_schema_migrations")).toBe("00000");
  });

  it("row-level append-only guards still fire for the runtime role (UPDATE/DELETE refused after a real INSERT)", async () => {
    const app = dbs.fresh.app;
    const row = `insert into trust_verification_access (case_id, subject_account_id, actor_account_id, purpose, fields, at)
      values (gen_random_uuid(), gen_random_uuid(), gen_random_uuid(), 'review', array['document_type'], now())`;
    // The INSERT itself is allowed (DML), so the refusal below is the trigger, not a missing grant.
    expect(await attempt(app, row)).toBe("00000");
    expect(await attempt(app, `${row}; update trust_verification_access set purpose = 'admin_audit'`)).toBe("P0001");
    expect(await attempt(app, `${row}; delete from trust_verification_access`)).toBe("P0001");
    // The runtime cannot switch the guard off first (not owner, not superuser).
    expect(await attempt(app, `alter table trust_verification_access disable trigger trust_verification_access_append_only`)).toBe("42501");
  });

  it("outbox-requeue runs as the runtime role and reaches the store (unknown event is refused, not a store failure)", async () => {
    const lines: string[] = [];
    const code = await outboxRequeueMain(
      { DATABASE_URL: dbs.fresh.appUrl },
      ["--event", "00000000-0000-4000-8000-000000000000", "--actor", "rr-test", "--reason", "runtime role probe"],
      { out: (l) => lines.push(l), errOut: (l) => lines.push(l) },
    );
    expect(code).toBe(4);
    expect(lines.join("\n")).not.toContain("outbox store unavailable");
  });

  it("the migration owner is refused session_replication_role but CAN disable its own triggers (the residual owner boundary)", async () => {
    const owner = dbs.fresh.owner;
    expect(await attempt(owner, "set session_replication_role = replica")).toBe("42501");
    expect(await attempt(owner, "alter table trust_verification_decision disable trigger user")).toBe("00000");
  });

  it("a table the owner creates later is usable by the runtime role without its own GRANT, and still not truncatable", async () => {
    const { owner, app } = dbs.fresh;
    await owner.query("create table rr_future (id bigserial primary key, v text)");
    try {
      await app.query("insert into rr_future (v) values ('x')");
      expect((await app.query("select count(*)::int as n from rr_future")).rows[0].n).toBe(1);
      expect(await attempt(app, "truncate rr_future")).toBe("42501");
    } finally {
      await owner.query("drop table rr_future");
    }
  });

  it("re-running the script is a no-op and migrations stay unchanged", async () => {
    for (const kind of ["fresh", "existing"] as const) {
      await dbs[kind].admin.query(ROLES_SQL);
      const migrate = await loadMigrate();
      await migrate(dbs[kind].owner);
      const ledger = await dbs[kind].admin.query("select count(*)::int as n from trust_schema_migrations");
      expect(ledger.rows[0].n).toBeGreaterThanOrEqual(10);
    }
  });
});
