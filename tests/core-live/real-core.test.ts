/**
 * TR-6 against a **real** WASLA CORE process (not the in-test fake of `core-auth.test.ts`).
 *
 * CORE is started by `scripts/ci/core-live/up.sh` on loopback with its own PostgreSQL database and
 * throw-away credentials. Every session below is issued by CORE itself; the expired and suspended
 * cases change CORE's own rows (loopback test database only) and let CORE decide.
 *
 * Scope of the claim: Trust's `coreSessionAuthenticator` and HTTP surface against the CORE commit
 * the job checked out. "Core down", "timeout" and "unexpected response" need a CORE that misbehaves;
 * those three are produced by a closed port, a listener that never answers, and a proxy in front of
 * the real CORE that rewrites its answer — each named as such in its test.
 *
 * Without `CORE_LIVE_URL` the suite is skipped, and `TRUST_REQUIRE_CORE_LIVE=1` turns that skip
 * into a failure so the CI job cannot pass by not running it.
 */
import { randomUUID } from "node:crypto";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuthUnavailable, coreSessionAuthenticator } from "../../src/http/auth.js";
import { createTrustServer } from "../../src/http/app.js";
import { createMemoryTrustStore } from "../../src/trust/store/memory.js";
import { forwardOptions, originFormPath } from "./origin-form.js";

const CORE = process.env.CORE_LIVE_URL;
const CORE_DB = process.env.CORE_LIVE_DATABASE_URL;
const OPERATOR = process.env.CORE_LIVE_OPERATOR_TOKEN;
const SERVICE = process.env.CORE_LIVE_SERVICE_TOKEN;
const REQUIRED = process.env.TRUST_REQUIRE_CORE_LIVE === "1";

describe("real CORE requirement", () => {
  it("is configured when the job requires it", () => {
    if (REQUIRED) {
      expect(CORE, "TRUST_REQUIRE_CORE_LIVE=1 without CORE_LIVE_URL").toBeTruthy();
      expect(CORE_DB && OPERATOR && SERVICE, "CORE_LIVE_* incomplete").toBeTruthy();
    }
  });
});

interface Person {
  identityId: string;
  principalId: string;
  token: string;
  sessionId: string;
}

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

/** A person as CORE creates one: anonymous registration, then a session issued by an operator. */
async function person(): Promise<Person> {
  const reg = await core("/v1/identities", {
    method: "POST",
    body: { channel_type: "telegram", external_id: `trust-live-${randomUUID()}`, display_name: "Trust live" },
  });
  expect(reg.status).toBe(201);
  const issued = await core("/v1/sessions", {
    method: "POST",
    token: OPERATOR,
    body: { principal_id: reg.body.principal_id, channel_type: "telegram" },
  });
  expect(issued.status).toBe(201);
  return {
    identityId: String(reg.body.identity_id),
    principalId: String(reg.body.principal_id),
    token: String(issued.body.access_token),
    sessionId: String(issued.body.session_id),
  };
}

const bearer = (token: string) => ({ authorization: `Bearer ${token}` });
const fakeRequest = (headers: Record<string, string>) => ({ headers }) as never;

async function listen(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
async function close(server: Server): Promise<void> {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
}

describe.skipIf(!CORE)("Trust ↔ real CORE: bearer verification", () => {
  let db: pg.Pool;
  let trust: Server;
  let trustUrl: string;
  const auth = () => coreSessionAuthenticator({ baseUrl: CORE!, timeoutMs: 3_000 });

  beforeAll(async () => {
    const host = new URL(CORE_DB!).hostname;
    if (host !== "127.0.0.1" && host !== "localhost") throw new Error(`refusing non-loopback CORE database ${host}`);
    db = new pg.Pool({ connectionString: CORE_DB, max: 2 });
    trust = createTrustServer({ deps: { store: createMemoryTrustStore(), signer: () => null }, authenticate: auth() });
    trustUrl = await listen(trust);
  });
  afterAll(async () => {
    await close(trust);
    await db.end();
  });

  it("a valid session: the identity is the one CORE created, read from CORE's answer", async () => {
    const alice = await person();
    expect(await auth()(fakeRequest(bearer(alice.token)))).toBe(alice.identityId.toLowerCase());
    const res = await fetch(`${trustUrl}/v1/me/card`, { headers: bearer(alice.token) });
    // Authenticated as a person Trust has not enrolled: 409, not 401.
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ code: "ACTOR_UNAVAILABLE" });
  });

  it("a forged x-identity-id next to a real token does not change who the caller is", async () => {
    const alice = await person();
    const mallory = await person();
    const who = await auth()(fakeRequest({ ...bearer(alice.token), "x-identity-id": mallory.identityId }));
    expect(who).toBe(alice.identityId.toLowerCase());
  });

  it("an unknown or malformed token is 401", async () => {
    expect(await auth()(fakeRequest(bearer(`not-a-core-token-${randomUUID()}`)))).toBeNull();
    const res = await fetch(`${trustUrl}/v1/me/export`, { headers: bearer(`not-a-core-token-${randomUUID()}`) });
    expect(res.status).toBe(401);
  });

  it("a session revoked at CORE is 401 on the next request", async () => {
    const alice = await person();
    expect(await auth()(fakeRequest(bearer(alice.token)))).toBe(alice.identityId.toLowerCase());
    const revoked = await core("/v1/sessions/revoke", { method: "POST", token: alice.token, body: { session_id: alice.sessionId } });
    expect(revoked.status).toBe(204);
    expect(await auth()(fakeRequest(bearer(alice.token)))).toBeNull();
    expect((await fetch(`${trustUrl}/v1/me/card`, { headers: bearer(alice.token) })).status).toBe(401);
  });

  it("an expired session is 401 (CORE decides; the row's expiry is moved into the past)", async () => {
    const alice = await person();
    const moved = await db.query("UPDATE session SET expires_at = now() - interval '1 second' WHERE session_id = $1", [alice.sessionId]);
    expect(moved.rowCount).toBe(1);
    expect(await auth()(fakeRequest(bearer(alice.token)))).toBeNull();
    expect((await fetch(`${trustUrl}/v1/me/card`, { headers: bearer(alice.token) })).status).toBe(401);
  });

  it("a suspended identity is 401: CORE answers 403 and Trust lets nobody in", async () => {
    const alice = await person();
    const direct = await core("/v1/sessions/current", { token: alice.token });
    expect(direct.status).toBe(200);
    await db.query("UPDATE identity SET status = 'suspended' WHERE identity_id = $1", [alice.identityId]);
    expect((await core("/v1/sessions/current", { token: alice.token })).status).toBe(403);
    expect(await auth()(fakeRequest(bearer(alice.token)))).toBeNull();
    expect((await fetch(`${trustUrl}/v1/me/card`, { headers: bearer(alice.token) })).status).toBe(401);
  });

  it("a CORE service credential is not a person: 401, whatever its permissions", async () => {
    const direct = await core("/v1/sessions/current", { token: SERVICE });
    expect(direct.status).toBe(200);
    expect(direct.body.service_name).toBe("wasla-trust");
    expect(await auth()(fakeRequest(bearer(SERVICE!)))).toBeNull();
    expect((await fetch(`${trustUrl}/v1/me/card`, { headers: bearer(SERVICE!) })).status).toBe(401);
  });

  it("a person with no CORE permissions is still that person: Trust authorizes by identity, not CORE role", async () => {
    const alice = await person();
    const direct = await core("/v1/sessions/current", { token: alice.token });
    expect(direct.body.permissions).toEqual([]);
    expect(await auth()(fakeRequest(bearer(alice.token)))).toBe(alice.identityId.toLowerCase());
  });

  it("CORE down (closed port): 503 auth_unavailable, never a pass-through", async () => {
    const probe = createServer();
    const url = await listen(probe);
    await close(probe); // the port is now closed
    const dead = coreSessionAuthenticator({ baseUrl: url, timeoutMs: 1_000 });
    const alice = await person();
    await expect(dead(fakeRequest(bearer(alice.token)))).rejects.toBeInstanceOf(AuthUnavailable);
    const trustDown = createTrustServer({ deps: { store: createMemoryTrustStore(), signer: () => null }, authenticate: dead });
    const downUrl = await listen(trustDown);
    try {
      const res = await fetch(`${downUrl}/v1/me/card`, { headers: bearer(alice.token) });
      expect(res.status).toBe(503);
      expect(await res.json()).toEqual({ code: "auth_unavailable" });
    } finally {
      await close(trustDown);
    }
  });

  it("CORE hangs (a listener that never answers): the request ends at the timeout as 503", async () => {
    const hang = createServer(() => {
      /* never answers */
    });
    const url = await listen(hang);
    try {
      const slow = coreSessionAuthenticator({ baseUrl: url, timeoutMs: 300 });
      const started = Date.now();
      const alice = await person();
      await expect(slow(fakeRequest(bearer(alice.token)))).rejects.toBeInstanceOf(AuthUnavailable);
      expect(Date.now() - started).toBeLessThan(2_500);
    } finally {
      await close(hang);
    }
  });

  it("an unexpected answer in front of real CORE (proxy rewrites 200 to a non-principal body) is 503", async () => {
    const proxy = createServer((req, res) => {
      const path = originFormPath(req.url);
      if (path === null) {
        res.writeHead(400).end();
        return;
      }
      const upstream = httpRequest(forwardOptions(CORE!, path, { method: req.method, headers: req.headers }), (up) => {
        up.resume();
        up.on("end", () => {
          res.writeHead(200, { "content-type": "text/html" });
          res.end("<html>captive portal</html>");
        });
      });
      upstream.on("error", () => res.destroy());
      req.pipe(upstream);
    });
    const url = await listen(proxy);
    try {
      const odd = coreSessionAuthenticator({ baseUrl: url, timeoutMs: 3_000 });
      const alice = await person();
      await expect(odd(fakeRequest(bearer(alice.token)))).rejects.toBeInstanceOf(AuthUnavailable);
    } finally {
      await close(proxy);
    }
  });

  it("leaks nothing: refusals carry only a code, never the token, CORE's message or its address", async () => {
    const alice = await person();
    await db.query("UPDATE session SET expires_at = now() - interval '1 second' WHERE session_id = $1", [alice.sessionId]);
    const res = await fetch(`${trustUrl}/v1/me/card`, { headers: bearer(alice.token) });
    expect(res.status).toBe(401);
    const text = await res.text();
    for (const needle of [alice.token, "expired", "revoked", "session", new URL(CORE!).host, alice.identityId]) {
      expect(text).not.toContain(needle);
    }
    for (const [name, value] of res.headers) {
      expect(`${name}: ${value}`).not.toContain(alice.token);
    }
  });
});
