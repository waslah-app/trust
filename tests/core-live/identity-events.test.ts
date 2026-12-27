/**
 * TR-7 against a **real** WASLA CORE: `core.identity.verified` v1 produced by CORE's own
 * `POST /v1/identities`, carried by CORE's transactional outbox and relay (`node dist/relay.js`),
 * signed with the subscription secret, and delivered over https to Trust's receiver backed by
 * Trust's PostgreSQL store. Nothing here builds an event by hand: every event is CORE's.
 *
 * `scripts/ci/core-live/up.sh` provides CORE, the relay (trusting a throw-away certificate through
 * NODE_EXTRA_CA_CERTS — CORE's https-only rule is kept), Trust's migrated database and CORE's
 * subscription. This file listens on `CORE_LIVE_RECEIVER_PORT` with a thin https tap in front of
 * the real Trust server: the tap records what CORE sent and Trust answered, and in two tests it
 * changes what CORE *sees* (a lost response) — Trust's own answer is never invented.
 *
 * Without the env the suite is skipped; `TRUST_REQUIRE_CORE_LIVE=1` makes that a failure.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { createServer as createHttpsServer, type Server as HttpsServer } from "node:https";
import { request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTrustServer } from "../../src/http/app.js";
import { coreSessionAuthenticator } from "../../src/http/auth.js";
import { createCoreEventReceiver } from "../../src/events/receiver.js";
import type { IdentityVerificationSink } from "../../src/events/core-identity.js";
import { createPgTrustStore } from "../../src/trust/store/pg.js";
import { WASLA_CODE_RANDOM_BYTES, waslaCodeFromBytes } from "../../src/domain/wasla-code.js";
import { forwardOptions, originFormPath } from "./origin-form.js";

const CORE = process.env.CORE_LIVE_URL;
const CORE_DB = process.env.CORE_LIVE_DATABASE_URL;
const TRUST_DB = process.env.CORE_LIVE_TRUST_DATABASE_URL;
const OPERATOR = process.env.CORE_LIVE_OPERATOR_TOKEN;
const SECRET = process.env.CORE_LIVE_EVENT_SECRET;
const SUBSCRIPTION = process.env.CORE_LIVE_SUBSCRIPTION_ID;
const PORT = Number(process.env.CORE_LIVE_RECEIVER_PORT ?? 0);
const TLS_KEY = process.env.CORE_LIVE_TLS_KEY;
const TLS_CERT = process.env.CORE_LIVE_TLS_CERT;
const REQUIRED = process.env.TRUST_REQUIRE_CORE_LIVE === "1";
const LIVE = Boolean(CORE && TRUST_DB && SECRET && SUBSCRIPTION && PORT && TLS_KEY && TLS_CERT);

describe("real CORE event delivery requirement", () => {
  it("is configured when the job requires it", () => {
    if (REQUIRED) expect(LIVE, "TRUST_REQUIRE_CORE_LIVE=1 without CORE_LIVE_TRUST_DATABASE_URL / EVENT_SECRET / RECEIVER_PORT / TLS").toBe(true);
  });
});

interface Seen {
  eventId: string;
  attempt: string;
  trustStatus: number;
  trustBody: string;
  coreSaw: number;
  body: string;
  headers: IncomingHttpHeaders;
}

function loopback(url: string, name: string): void {
  const host = new URL(url).hostname;
  if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`refusing non-loopback ${name} ${host}`);
}

async function until<T>(what: string, probe: () => Promise<T | undefined>, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = await probe();
    if (value !== undefined) return value;
    if (Date.now() > end) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 100));
  }
}

describe.skipIf(!LIVE)("Trust ↔ real CORE: core.identity.verified over CORE's relay", () => {
  let coreDb: pg.Pool;
  let trustDb: pg.Pool;
  let trust: Server;
  let trustUrl: string;
  let tap: HttpsServer;
  const seen: Seen[] = [];
  /**
   * Global switches, set *before* CORE creates the identity: an event id is unknown until CORE
   * writes it, and CORE's relay may deliver within milliseconds. Tests in this file run in order;
   * events of other files caught while a switch is on are retried by CORE like any other.
   */
  const faults = { loseResponses: false, storeDown: false };

  async function core(path: string, init: { method?: string; token?: string; body?: unknown } = {}) {
    const response = await fetch(new URL(path, CORE), {
      method: init.method ?? "GET",
      headers: {
        "content-type": "application/json",
        "x-correlation-id": `trust-core-live-${randomUUID()}`,
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await response.text();
    return { status: response.status, body: text ? (JSON.parse(text) as Record<string, unknown>) : {} };
  }

  /** A new identity at CORE: CORE emits exactly one core.identity.verified for it. */
  async function register(): Promise<{ identityId: string; principalId: string }> {
    const reg = await core("/v1/identities", {
      method: "POST",
      body: { channel_type: "telegram", external_id: `trust-live-ev-${randomUUID()}`, display_name: "Trust live events" },
    });
    expect(reg.status).toBe(201);
    return { identityId: String(reg.body.identity_id).toLowerCase(), principalId: String(reg.body.principal_id).toLowerCase() };
  }

  async function coreEventId(identityId: string): Promise<string> {
    return until("CORE outbox row", async () => {
      const { rows } = await coreDb.query<{ event_id: string }>(
        "select event_id::text from outbox where event_type = 'core.identity.verified' and entity_id = $1",
        [identityId],
      );
      expect(rows.length).toBeLessThanOrEqual(1); // exactly one event per new identity
      return rows[0]?.event_id;
    });
  }

  async function delivery(eventId: string, subscriptionId = SUBSCRIPTION!) {
    const { rows } = await coreDb.query<{ status: string; attempts: number; last_status: number | null }>(
      "select status, attempts, last_status from event_delivery where event_id = $1::uuid and subscription_id = $2",
      [eventId, subscriptionId],
    );
    return rows[0];
  }

  beforeAll(async () => {
    loopback(CORE_DB!, "CORE database");
    loopback(TRUST_DB!, "Trust database");
    coreDb = new pg.Pool({ connectionString: CORE_DB, max: 2 });
    trustDb = new pg.Pool({ connectionString: TRUST_DB, max: 4 });
    const store = createPgTrustStore(trustDb);
    const sink: IdentityVerificationSink = {
      applyIdentityVerified: async (fact) =>
        faults.storeDown ? { ok: false, error: "unavailable" } : store.applyIdentityVerified(fact),
    };
    trust = createTrustServer({
      deps: { store, signer: () => null },
      authenticate: coreSessionAuthenticator({ baseUrl: CORE!, timeoutMs: 3_000 }),
      coreEvents: createCoreEventReceiver({ secrets: [SECRET!], sink }),
    });
    await new Promise<void>((r) => trust.listen(0, "127.0.0.1", r));
    trustUrl = `http://127.0.0.1:${(trust.address() as AddressInfo).port}`;

    tap = createHttpsServer({ key: readFileSync(TLS_KEY!), cert: readFileSync(TLS_CERT!) }, (req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c: Buffer) => chunks.push(c));
      req.on("end", () => {
        const body = Buffer.concat(chunks);
        const path = originFormPath(req.url);
        if (path === null) {
          res.writeHead(400, { "content-type": "application/json" });
          res.end('{"code":"tap_non_origin_form"}');
          return;
        }
        const inner = httpRequest(forwardOptions(trustUrl, path, { method: req.method, headers: req.headers }), (up) => {
          const out: Buffer[] = [];
          up.on("data", (c: Buffer) => out.push(c));
          up.on("end", () => {
            const eventId = String(req.headers["x-wasla-event-id"] ?? "");
            const trustStatus = up.statusCode ?? 0;
            const coreSaw = faults.loseResponses && trustStatus === 200 ? 502 : trustStatus;
            seen.push({
              eventId,
              attempt: String(req.headers["x-wasla-delivery-attempt"] ?? ""),
              trustStatus,
              trustBody: Buffer.concat(out).toString("utf8"),
              coreSaw,
              body: body.toString("utf8"),
              headers: req.headers,
            });
            res.writeHead(coreSaw, { "content-type": "application/json" });
            res.end(coreSaw === trustStatus ? Buffer.concat(out) : '{"code":"tap"}');
          });
        });
        inner.on("error", () => res.destroy());
        inner.end(body);
      });
    });
    await new Promise<void>((r) => tap.listen(PORT, "127.0.0.1", r));
  });

  afterAll(async () => {
    for (const s of [tap, trust]) {
      if (!s) continue;
      s.closeAllConnections();
      await new Promise((r) => s.close(r));
    }
    await coreDb?.end();
    await trustDb?.end();
  });

  const at = (eventId: string) => seen.filter((s) => s.eventId === eventId);

  it("success: CORE's event for a new identity reaches Trust signed, matches the v1 contract, and is applied", async () => {
    const alice = await register();
    const eventId = await coreEventId(alice.identityId);
    const hit = await until("Trust to receive the event", async () => at(eventId)[0]);
    expect(hit.trustStatus).toBe(200);
    expect(JSON.parse(hit.trustBody)).toEqual({ outcome: "applied" });
    expect(hit.headers["x-wasla-signature"]).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(hit.attempt).toBe("1");
    const sent = JSON.parse(hit.body) as Record<string, unknown>;
    expect(sent).toMatchObject({
      event_id: eventId,
      event_type: "core.identity.verified",
      version: 1,
      producer: "wasla-core",
      entity_type: "identity",
      entity_id: alice.identityId,
      payload: { identity_id: alice.identityId, principal_id: alice.principalId, channel_type: "telegram" },
    });
    // Durable state in Trust's PostgreSQL, keyed by the event CORE sent.
    const { rows } = await trustDb.query(
      `select v.status, v.channel_type, v.source_event_id::text as source, e.outcome
         from trust_identity_verification v join trust_inbound_event e on e.event_id = v.source_event_id
        where v.identity_id = $1::uuid`,
      [alice.identityId],
    );
    expect(rows).toEqual([{ status: "verified", channel_type: "telegram", source: eventId, outcome: "applied" }]);
    expect(await until("CORE to record delivered", async () => {
      const d = await delivery(eventId);
      return d?.status === "delivered" ? d : undefined;
    })).toMatchObject({ status: "delivered", attempts: 1, last_status: 200 });
  });

  it("end to end with a real session: the person, enrolled after the event, sees verified on their card", async () => {
    const bob = await register();
    const eventId = await coreEventId(bob.identityId);
    await until("delivery", async () => at(eventId).find((s) => s.trustStatus === 200));
    // Trust has no production enrollment path yet; the row arrives after the event (the 0003 trigger).
    await trustDb.query(
      "insert into trust_person (identity_id, wasla_code, full_name, identity_verified) values ($1::uuid, $2, 'Bob', false)",
      [bob.identityId, waslaCodeFromBytes(randomBytes(WASLA_CODE_RANDOM_BYTES))],
    );
    const session = await core("/v1/sessions", { method: "POST", token: OPERATOR, body: { principal_id: bob.principalId, channel_type: "telegram" } });
    expect(session.status).toBe(201);
    const res = await fetch(`${trustUrl}/v1/me/card`, { headers: { authorization: `Bearer ${String(session.body.access_token)}` } });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { identity: { verified: boolean } }).identity).toEqual({ verified: true });
  });

  it("duplicate: CORE never learns of the first success (lost response), retries the same bytes, and Trust applies once", async () => {
    faults.loseResponses = true; // Trust applies, but the answer CORE sees is a gateway failure
    const carol = await register();
    const eventId = await coreEventId(carol.identityId);
    await until("the first attempt", async () => at(eventId)[0]);
    faults.loseResponses = false;
    const all = await until("CORE's retry", async () => {
      const list = at(eventId);
      return list.length >= 2 ? list : undefined;
    });
    expect(all[0]).toMatchObject({ trustStatus: 200, coreSaw: 502, attempt: "1" });
    expect(JSON.parse(all[0]!.trustBody)).toEqual({ outcome: "applied" });
    expect(all[1]).toMatchObject({ trustStatus: 200, coreSaw: 200, attempt: "2" });
    expect(JSON.parse(all[1]!.trustBody)).toEqual({ outcome: "duplicate" });
    expect(all[1]!.body).toBe(all[0]!.body); // CORE resent identical bytes under the same event_id
    const { rows } = await trustDb.query("select count(*)::int as n from trust_inbound_event where event_id = $1::uuid", [eventId]);
    expect(rows).toEqual([{ n: 1 }]);
    expect(await until("delivered", async () => {
      const d = await delivery(eventId);
      return d?.status === "delivered" ? d : undefined;
    })).toMatchObject({ attempts: 2, last_status: 200 });
  });

  it("outage: Trust's store is down, Trust answers 503, CORE retries with backoff, and the retry applies", async () => {
    faults.storeDown = true;
    const dan = await register();
    const eventId = await coreEventId(dan.identityId);
    const failed = await until("a 503 from Trust", async () => at(eventId).find((s) => s.trustStatus === 503));
    expect(JSON.parse(failed.trustBody)).toEqual({ code: "store_unavailable" });
    const { rows: none } = await trustDb.query("select 1 from trust_inbound_event where event_id = $1::uuid", [eventId]);
    expect(none).toEqual([]); // nothing half-recorded
    expect(await until("CORE to schedule a retry", async () => {
      const d = await delivery(eventId);
      return d?.last_status === 503 ? d : undefined;
    })).toMatchObject({ status: "pending", last_status: 503 });
    faults.storeDown = false;
    const ok = await until("the retry to apply", async () => at(eventId).find((s) => s.trustStatus === 200));
    expect(JSON.parse(ok.trustBody)).toEqual({ outcome: "applied" });
    expect(Number(ok.attempt)).toBeGreaterThanOrEqual(2);
    expect(await until("delivered", async () => {
      const d = await delivery(eventId);
      return d?.status === "delivered" ? d : undefined;
    })).toMatchObject({ status: "delivered", last_status: 200 });
  });

  it("failure: a subscription signing with another secret is refused 401 and CORE dead-letters it; the genuine one still applies", async () => {
    const wrong = await core("/v1/event-subscriptions", {
      method: "POST",
      token: OPERATOR,
      body: {
        subscriber: `trust-forged-${randomUUID().slice(0, 8)}`,
        event_type: "core.identity.verified",
        endpoint_url: `https://127.0.0.1:${PORT}/v1/events/core`,
        signing_secret: `forged-${randomUUID()}-${randomUUID()}`,
      },
    });
    expect(wrong.status).toBe(201);
    const forgedSub = String(wrong.body.subscription_id);
    try {
      const erin = await register();
      const eventId = await coreEventId(erin.identityId);
      const dead = await until("CORE to dead-letter the forged delivery", async () => {
        const d = await delivery(eventId, forgedSub);
        return d?.status === "dead" ? d : undefined;
      });
      expect(dead).toMatchObject({ status: "dead", attempts: 1, last_status: 401 });
      const refused = at(eventId).filter((s) => s.trustStatus === 401);
      expect(refused.length).toBe(1);
      expect(JSON.parse(refused[0]!.trustBody)).toEqual({ code: "invalid_signature" });
      // The genuine subscription delivers the same event and it is applied exactly once.
      await until("genuine delivery", async () => at(eventId).find((s) => s.trustStatus === 200));
      const { rows } = await trustDb.query("select outcome from trust_inbound_event where event_id = $1::uuid", [eventId]);
      expect(rows).toEqual([{ outcome: "applied" }]);
    } finally {
      const off = await core(`/v1/event-subscriptions/${forgedSub}/deactivate`, { method: "POST", token: OPERATOR });
      expect(off.status).toBe(200);
    }
  });

  it("a replay of CORE's exact signed bytes from outside CORE is only ever a duplicate", async () => {
    const fay = await register();
    const eventId = await coreEventId(fay.identityId);
    const original = await until("delivery", async () => at(eventId).find((s) => s.trustStatus === 200));
    const replay = await fetch(`${trustUrl}/v1/events/core`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-wasla-signature": String(original.headers["x-wasla-signature"]),
        "x-wasla-event-id": eventId,
      },
      body: original.body,
    });
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual({ outcome: "duplicate" });
  });
});

