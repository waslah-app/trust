/**
 * الغرض: حارسُ مضيفِ قاعدةِ البياناتِ لأداةِ الاستيراد (مراجعةُ trust#128، 128-M2؛ منطقُ core#204، 204-M1 المصحَّح).
 *   يقرأُ الهدفَ كما يقرؤه `pg`، فـ`?host=` وقوائمُ المضيفين والمقابسُ و`hostaddr` و`PGHOST`/`PGHOSTADDR` كلُّها تُفحَصُ
 *   مقابلَ قائمةِ سماحٍ صريحة. بلا قاعدةِ بيانات: يجري في كلِّ وظائفِ CI.
 * الحالة: منفَّذ.
 */
import { afterEach, describe, expect, it } from "vitest";
import { HostRefused, allowedHosts, assertAllowedDatabaseHost, connectionTargets } from "../../src/migration/database-host-guard.js";

const saved = { PGHOST: process.env.PGHOST, PGHOSTADDR: process.env.PGHOSTADDR };
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

describe("trust-network import database host guard", () => {
  it("accepts loopback TCP only by default", () => {
    for (const url of ["postgres://u:p@127.0.0.1:5432/trust", "postgres://u:p@localhost/trust", "postgres://u:p@[::1]:5432/trust", "postgres://u:p@127.0.0.1/trust?hostaddr=127.0.0.1"]) {
      expect(() => assertAllowedDatabaseHost(url, {}), url).not.toThrow();
    }
    expect(() => assertAllowedDatabaseHost("postgres://u:p@db.prod.example.com/trust", {})).toThrow(HostRefused);
  });

  it("reads ?host= the way pg does: it overrides the URL's host and is refused", () => {
    const url = "postgres://u:p@127.0.0.1:5432/trust?host=db.prod.example.com";
    expect(connectionTargets(url, {}).hosts).toEqual(["db.prod.example.com"]);
    expect(() => assertAllowedDatabaseHost(url, {})).toThrow(/host 'db.prod.example.com': not in the allow-list/);
  });

  it("refuses a non-allowed ?hostaddr= and any non-allowed member of a host list", () => {
    expect(() => assertAllowedDatabaseHost("postgres://u:p@127.0.0.1:5432/trust?hostaddr=10.0.0.5", {})).toThrow(/hostaddr '10.0.0.5'/);
    expect(() => assertAllowedDatabaseHost("postgres://u:p@127.0.0.1:5432/trust?hostaddr=127.0.0.1,10.0.0.5", {})).toThrow(/hostaddr '10.0.0.5'/);
    expect(() => assertAllowedDatabaseHost("postgres://u:p@127.0.0.1,db.prod.example.com:5432/trust", {})).toThrow(/db.prod.example.com/);
    expect(() => assertAllowedDatabaseHost("postgres://u:p@localhost/trust?host=127.0.0.1,db.prod.example.com", {})).toThrow(/db.prod.example.com/);
  });

  it("refuses unix-socket paths unless named in the allow-list", () => {
    expect(() => assertAllowedDatabaseHost("postgres://u:p@%2Fvar%2Frun%2Fpostgresql/trust", {})).toThrow(/unix-socket/);
    expect(() => assertAllowedDatabaseHost("postgres://u:p@localhost/trust?host=/cloudsql/proj:region:db", {})).toThrow(/unix-socket/);
    expect(() => assertAllowedDatabaseHost("socket:/var/run/postgresql?db=trust", {})).toThrow(/unix-socket/);
    expect(() => assertAllowedDatabaseHost("socket:/var/run/postgresql?db=trust", { TRUST_IMPORT_ALLOWED_HOSTS: "/var/run/postgresql" })).not.toThrow();
  });

  it("an empty URL host falls back to PGHOST, and PGHOSTADDR is checked", () => {
    process.env.PGHOST = "db.prod.example.com";
    expect(() => assertAllowedDatabaseHost("postgres:///trust", {})).toThrow(/db.prod.example.com/);
    process.env.PGHOST = "127.0.0.1";
    expect(() => assertAllowedDatabaseHost("postgres:///trust", {})).not.toThrow();
    expect(() => assertAllowedDatabaseHost("postgres://u:p@127.0.0.1/trust", { PGHOSTADDR: "10.0.0.5" })).toThrow(/hostaddr '10.0.0.5'/);
  });

  it("the allow-list is explicit: TRUST_IMPORT_ALLOWED_HOSTS admits exactly the hosts it names", () => {
    const env = { TRUST_IMPORT_ALLOWED_HOSTS: "trust-db.internal, 10.0.0.7" };
    expect(allowedHosts(env)).toEqual(["127.0.0.1", "localhost", "::1", "trust-db.internal", "10.0.0.7"]);
    expect(() => assertAllowedDatabaseHost("postgres://u:p@trust-db.internal/trust", env)).not.toThrow();
    expect(() => assertAllowedDatabaseHost("postgres://u:p@127.0.0.1/trust?hostaddr=10.0.0.7", env)).not.toThrow();
    expect(() => assertAllowedDatabaseHost("postgres://u:p@trust-db.internal/trust?host=db.prod.example.com", env)).toThrow(/db.prod.example.com/);
    expect(() => assertAllowedDatabaseHost("postgres://u:p@trust-db.internal.evil.example/trust", env)).toThrow(HostRefused);
  });
});
