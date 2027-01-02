/**
 * الغرض: ما لا يُثبَتُ إلّا على PostgreSQL لهجرةِ `0009`: سجلُّ إعادةِ الجدولةِ إلحاقيّ، ولا يقبلُ إلّا ميّتاً بمحاولاتِه
 *   وموتِه الفعليَّين بعدَ موتِه ولا طلبَ معلَّقاً؛ والميّتُ يقبلُ محاولةً واحدةً بعدَ طلبٍ أحدثَ وحدَه — ثمَّ أوامرُ التشغيل
 *   `ops:outbox-status` و`ops:outbox-requeue` و`ops:outbox-relay --loop` (الحلقة، الإيقافُ اللطيف، منفذُ الصحّة) أمامَ Core وهميّ.
 * الحالة: منفَّذ. يُتخطّى بلا `DATABASE_URL`؛ وظيفةُ CI «Verify against PostgreSQL» تجعلُ الغيابَ فشلاً.
 */
import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { verificationChangedEvent } from "../../src/events/trust-verification.js";
import { outboxRelayMain } from "../../src/ops/outbox-relay.js";
import { outboxRequeueMain } from "../../src/ops/outbox-requeue.js";
import { outboxStatusMain } from "../../src/ops/outbox-status.js";
import { writeTrustOutbox } from "../../src/verification/contact-pg.js";
import { DATABASE_URL, scratchSchema, type Scratch } from "./harness.js";

const ev = () =>
  verificationChangedEvent({ account_id: randomUUID(), previous: "none", level: "contact_verified", cause: { case_id: randomUUID(), kind: "identity", action: "approve" }, at: "2026-12-13T03:00:00.000Z" });

describe.skipIf(!DATABASE_URL)("trust_outbox_requeue integrity and the outbox ops commands [postgres]", () => {
  let scratch: Scratch;
  let c: pg.Client;
  let server: Server;
  let coreUrl = "";
  let reply = 202;
  const posted: string[] = [];

  beforeAll(async () => {
    scratch = await scratchSchema();
    c = scratch.client;
    server = createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const body = JSON.parse(raw) as { event_id: string };
        posted.push(body.event_id);
        res.writeHead(reply, { "content-type": "application/json" });
        res.end(JSON.stringify({ event_id: body.event_id, accepted: true, first_delivery: true }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    coreUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await scratch?.close();
  });

  async function rejects(sql: string, params: unknown[], message: RegExp) {
    await c.query("savepoint s");
    await expect(c.query(sql, params)).rejects.toThrow(message);
    await c.query("rollback to savepoint s");
  }
  const pc = () => c as unknown as Parameters<typeof writeTrustOutbox>[0];
  async function deadEvent(deadAt = "2026-12-13T04:00:00Z") {
    const e = ev();
    await writeTrustOutbox(pc(), [e]);
    await c.query(
      `insert into trust_outbox_delivery (event_id, attempts, last_attempt_at, next_attempt_at, last_outcome, last_status, dead_at)
       values ($1::uuid, 3, $2::timestamptz, null, 'rejected', 400, $2::timestamptz)`,
      [e.event_id, deadAt],
    );
    return e.event_id;
  }
  const insertRq = (id: string, at: string, attempts = 3, deadAt = "2026-12-13T04:00:00Z", reason = "fixed upstream schema") =>
    c.query(
      `insert into trust_outbox_requeue (event_id, requested_at, actor, reason, attempts_at_requeue, dead_at_requeue)
       values ($1::uuid, $2::timestamptz, 'ops:test', $3, $4, $5::timestamptz)`,
      [id, at, reason, attempts, deadAt],
    );

  it("admits a requeue only for a dead event, after its death, with its real attempts, once while pending", async () => {
    await c.query("begin");
    const live = ev();
    await writeTrustOutbox(pc(), [live]);
    await c.query(
      `insert into trust_outbox_delivery (event_id, attempts, last_attempt_at, next_attempt_at, last_outcome, last_status, dead_at)
       values ($1::uuid, 1, '2026-12-13T04:00:00Z', '2026-12-13T04:00:30Z', 'retry', 503, null)`,
      [live.event_id],
    );
    await rejects(
      `insert into trust_outbox_requeue (event_id, requested_at, actor, reason, attempts_at_requeue, dead_at_requeue) values ($1::uuid, now(), 'ops', 'a valid reason', 1, now())`,
      [live.event_id],
      /only a dead event/,
    );
    const noDelivery = ev();
    await writeTrustOutbox(pc(), [noDelivery]);
    await rejects(`insert into trust_outbox_requeue (event_id, actor, reason, attempts_at_requeue, dead_at_requeue) values ($1::uuid, 'ops', 'a valid reason', 1, now())`, [noDelivery.event_id], /foreign key|no delivery/);

    const dead = await deadEvent();
    await c.query("savepoint s");
    await expect(insertRq(dead, "2026-12-13T03:59:00Z")).rejects.toThrow(/must follow dead_at/);
    await c.query("rollback to savepoint s");
    await c.query("savepoint s");
    await expect(insertRq(dead, "2026-12-13T04:01:00Z", 2)).rejects.toThrow(/must match the delivery record/);
    await c.query("rollback to savepoint s");
    await c.query("savepoint s");
    await expect(insertRq(dead, "2026-12-13T04:01:00Z", 3, "2026-12-13T04:00:00Z", "short")).rejects.toThrow(/check constraint/);
    await c.query("rollback to savepoint s");
    await insertRq(dead, "2026-12-13T04:01:00Z");
    await c.query("savepoint s");
    await expect(insertRq(dead, "2026-12-13T04:02:00Z")).rejects.toThrow(/already pending/);
    await c.query("rollback to savepoint s");

    // إلحاقيّ.
    await rejects("update trust_outbox_requeue set reason = 'rewritten reason' where event_id = $1::uuid", [dead], /append-only/);
    await rejects("delete from trust_outbox_requeue where event_id = $1::uuid", [dead], /append-only/);
    await rejects("truncate trust_outbox_requeue", [], /append-only/);
    await c.query("rollback");
  });

  it("lets a dead row take exactly the next attempt after a newer requeue, and no other update", async () => {
    await c.query("begin");
    const dead = await deadEvent();
    const attempt = (at: string, dead_at: string | null, next: string | null, outcome = "retry") =>
      c.query(
        `update trust_outbox_delivery set attempts = attempts + 1, last_attempt_at = $2::timestamptz, next_attempt_at = $3::timestamptz,
                last_outcome = $4, dead_at = $5::timestamptz where event_id = $1::uuid`,
        [dead, at, next, outcome, dead_at],
      );
    await c.query("savepoint s");
    await expect(attempt("2026-12-13T04:05:00Z", null, "2026-12-13T04:06:00Z")).rejects.toThrow(/a dead event is final/);
    await c.query("rollback to savepoint s");
    await insertRq(dead, "2026-12-13T04:10:00Z");
    // محاولةٌ مؤرَّخةٌ قبلَ الطلبِ لا تُقبَل.
    await c.query("savepoint s");
    await expect(attempt("2026-12-13T04:09:00Z", null, "2026-12-13T04:10:30Z")).rejects.toThrow(/a dead event is final/);
    await c.query("rollback to savepoint s");
    // تموتُ ثانيةً بعدَ الطلب ⇒ نهائيّةٌ من جديد.
    await attempt("2026-12-13T04:11:00Z", "2026-12-13T04:11:00Z", null, "rejected");
    await c.query("savepoint s");
    await expect(attempt("2026-12-13T04:12:00Z", null, "2026-12-13T04:13:00Z")).rejects.toThrow(/a dead event is final/);
    await c.query("rollback to savepoint s");
    await c.query("rollback");
  });

  it("ops:outbox-status reports and exits 0/4/5; ops:outbox-requeue requeues and refuses; the relay then delivers", async () => {
    const io = (out: string[], errs: string[] = []) => ({ out: (l: string) => out.push(l), errOut: (l: string) => errs.push(l), poolExtra: { options: `-c search_path=${scratch.schema},public` } });
    const out: string[] = [];
    const errs: string[] = [];
    const at = (iso: string) => () => new Date(iso);
    // مخطّطٌ نظيف: كلُّ ما سبقَ تراجعَ.
    expect(await outboxStatusMain({ DATABASE_URL }, { ...io(out), now: at("2026-12-13T05:00:00Z") })).toBe(0);
    expect(JSON.parse(out.pop()!)).toMatchObject({ health: "ok", status: { pending: 0 } });

    const e = ev();
    await writeTrustOutbox(pc(), [e]);
    // occurred_at 03:00 ⇒ عمرُه 2h > 15 دقيقة.
    expect(await outboxStatusMain({ DATABASE_URL }, { ...io(out), now: at("2026-12-13T05:00:00Z") })).toBe(4);
    expect(JSON.parse(out.pop()!)).toMatchObject({ health: "degraded", status: { pending: 1, due: 1 } });
    expect(await outboxStatusMain({ DATABASE_URL, TRUST_OUTBOX_STALE_AFTER_MS: "86400000" }, { ...io(out), now: at("2026-12-13T05:00:00Z") })).toBe(0);
    expect(await outboxStatusMain({ DATABASE_URL, TRUST_OUTBOX_STALE_AFTER_MS: "soon" }, io(out, errs))).toBe(2);
    expect(await outboxStatusMain({}, io(out, errs))).toBe(2);

    const on = { DATABASE_URL, TRUST_OUTBOX_RELAY: "on", TRUST_CORE_EVENTS_URL: coreUrl, TRUST_CORE_SERVICE_TOKEN: "t" };
    reply = 400;
    expect(await outboxRelayMain(on, { ...io(out), ingressAdmitted: true, now: at("2026-12-13T05:01:00Z") })).toBe(0);
    expect(JSON.parse(out.pop()!)).toMatchObject({ rejected: 1, dead: 1 });
    expect(await outboxStatusMain({ DATABASE_URL }, { ...io(out), now: at("2026-12-13T05:02:00Z") })).toBe(5);
    expect(JSON.parse(out.pop()!)).toMatchObject({ health: "failing", reasons: ["dead_events:1", expect.stringMatching(/^oldest_pending_age_ms:/)] });

    const args = ["--event", e.event_id, "--actor", "ops:carol", "--reason", "core accepted the fixed schema"];
    expect(await outboxRequeueMain({ DATABASE_URL }, ["--event", e.event_id], io(out, errs))).toBe(2);
    expect(await outboxRequeueMain({ DATABASE_URL }, [...args, "--force", "x"], io(out, errs))).toBe(2);
    expect(await outboxRequeueMain({ DATABASE_URL }, ["--event", randomUUID(), "--actor", "ops", "--reason", "a valid reason"], { ...io(out), now: at("2026-12-13T05:03:00Z") })).toBe(4);
    expect(JSON.parse(out.pop()!)).toEqual({ refused: { code: "REQUEUE_UNKNOWN_EVENT" } });
    expect(await outboxRequeueMain({ DATABASE_URL }, args, { ...io(out), now: at("2026-12-13T05:03:00Z") })).toBe(0);
    expect(JSON.parse(out.pop()!)).toMatchObject({ requeued: { event_id: e.event_id, actor: "ops:carol", attempts_at_requeue: 1 } });
    expect(await outboxRequeueMain({ DATABASE_URL }, args, { ...io(out), now: at("2026-12-13T05:03:30Z") })).toBe(4);
    expect(JSON.parse(out.pop()!)).toEqual({ refused: { code: "REQUEUE_ALREADY_PENDING" } });

    reply = 202;
    posted.length = 0;
    expect(await outboxRelayMain(on, { ...io(out), ingressAdmitted: true, now: at("2026-12-13T05:04:00Z") })).toBe(0);
    expect(posted).toEqual([e.event_id]);
    expect(await outboxStatusMain({ DATABASE_URL }, { ...io(out), now: at("2026-12-13T05:05:00Z") })).toBe(0);
    expect(JSON.parse(out.pop()!)).toMatchObject({ health: "ok", status: { pending: 0, last_delivered_at: "2026-12-13T05:04:00.000Z" } });
    const { rows } = await c.query("select actor, reason from trust_outbox_requeue where event_id = $1::uuid", [e.event_id]);
    expect(rows).toEqual([{ actor: "ops:carol", reason: "core accepted the fixed schema" }]);
  });

  it("ops:outbox-relay --loop delivers continuously, serves loopback health and status, and stops cleanly on signal", async () => {
    const out: string[] = [];
    const errs: string[] = [];
    const io = { out: (l: string) => out.push(l), errOut: (l: string) => errs.push(l), poolExtra: { options: `-c search_path=${scratch.schema},public` } };
    const on = { DATABASE_URL, TRUST_OUTBOX_RELAY: "on", TRUST_CORE_EVENTS_URL: coreUrl, TRUST_CORE_SERVICE_TOKEN: "t", TRUST_OUTBOX_RELAY_INTERVAL_MS: "1000", TRUST_OUTBOX_RELAY_HEALTH_PORT: "0" };
    expect(await outboxRelayMain({ ...on, TRUST_OUTBOX_RELAY_INTERVAL_MS: "10" }, { ...io, ingressAdmitted: true, args: ["--loop"] })).toBe(2);
    expect(await outboxRelayMain({ ...on, TRUST_OUTBOX_RELAY_HEALTH_PORT: "99999" }, { ...io, ingressAdmitted: true, args: ["--loop"] })).toBe(2);
    expect(await outboxRelayMain(on, { ...io, ingressAdmitted: true, args: ["--forever"] })).toBe(2);

    reply = 202;
    posted.length = 0;
    const controller = new AbortController();
    let port = 0;
    const listening = new Promise<void>((r) => {
      const main = outboxRelayMain(on, {
        ...io,
        ingressAdmitted: true,
        args: ["--loop"],
        signal: controller.signal,
        allowEphemeralHealthPort: true,
        onHealthListening: (p) => {
          port = p;
          r();
        },
      });
      void main.then((code) => exits.push(code));
    });
    const exits: number[] = [];
    await listening;
    const a = ev();
    const b = ev();
    await writeTrustOutbox(pc(), [a]);
    // الحلقةُ تلتقطُ ما يُكتَبُ بعدَ بدئِها، دونَ إعادةِ تشغيل.
    await expect.poll(() => posted.includes(a.event_id), { timeout: 5000, interval: 100 }).toBe(true);
    await writeTrustOutbox(pc(), [b]);
    await expect.poll(() => posted.includes(b.event_id), { timeout: 5000, interval: 100 }).toBe(true);
    // وصولُ الطلبِ إلى المستقبِل لا يعني أنّ الدورَ انتهى: الحلقةُ تُثبِتُ التسليمَ بعدَ الردّ ثمّ تسجّلُ الدور (trust#136).
    // انتظارٌ مشروطٌ محدود: حالةٌ معلومة (آخرُ دورٍ ناجح ولا صادرَ معلّق)، حدٌّ أقصى 5 ثوانٍ، ثمّ فشلٌ صريحٌ بآخرِ قيمة.
    const settled = async () => {
      const h = await fetch(`http://127.0.0.1:${port}/healthz`);
      const s = (await (await fetch(`http://127.0.0.1:${port}/status`)).json()) as { status?: { pending?: number } };
      return { healthz: h.status, pending: s.status?.pending };
    };
    await expect.poll(settled, { timeout: 5000, interval: 100 }).toEqual({ healthz: 200, pending: 0 });

    const health = await fetch(`http://127.0.0.1:${port}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ worker: "ok", consecutive_failures: 0 });
    const status = await fetch(`http://127.0.0.1:${port}/status`);
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ health: "ok", status: { pending: 0 } });
    expect((await fetch(`http://127.0.0.1:${port}/other`)).status).toBe(404);

    // Core يرفضُ الاعتماد ⇒ الصحّةُ 503 والانتظارُ يتضاعف.
    reply = 401;
    await writeTrustOutbox(pc(), [ev()]);
    await expect
      .poll(async () => (await fetch(`http://127.0.0.1:${port}/healthz`)).status, { timeout: 5000, interval: 100 })
      .toBe(503);
    const ticks = out.filter((l) => l.startsWith('{"tick"')).map((l) => JSON.parse(l) as { halted?: boolean; next_wait_ms: number });
    expect(ticks.find((t) => t.halted)?.next_wait_ms).toBe(2000);

    controller.abort();
    await expect.poll(() => exits, { timeout: 5000, interval: 50 }).toEqual([0]);
    await expect(fetch(`http://127.0.0.1:${port}/healthz`)).rejects.toThrow();
    expect(errs.filter((l) => !/refused: TRUST_OUTBOX_RELAY|unknown argument/.test(l))).toEqual([]);
  });
});
