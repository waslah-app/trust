/**
 * الغرض: حارسُ مضيفِ قاعدةِ البيانات لأداةِ استيرادِ شبكةِ الثقة (مراجعةُ trust#128، 128-M2؛ المنطقُ نفسُه المصحَّحُ في core#204، 204-M1).
 * الحالة: منفَّذ ومُختبَر (`tests/migration/database-host-guard.test.ts`، و`tests/pg/trust-network-import.test.ts` عبرَ الواجهة).
 * ينتمي إلى: migration
 *
 * لماذا لا يكفي `new URL(url).hostname`: `pg` يقرأُ العنوانَ بمحلِّلِه `pg-connection-string`، وفيه `?host=` يتغلّبُ على
 * مضيفِ العنوان (`postgres://u@127.0.0.1/trust?host=db.prod` يتّصلُ بـ`db.prod`)، والفاصلةُ قائمةُ مضيفين، والقيمةُ التي
 * تبدأُ بـ`/` مجلّدُ مقبسِ unix، والعنوانُ بلا مضيفٍ يأخذُ `PGHOST`. لذلك يُقرأُ الهدفُ بـ`ConnectionParameters` من `pg`
 * نفسِه، وهو ما يبني منه `pg.Client` اتّصالَه. و`hostaddr` (في الاستعلامِ أو `PGHOSTADDR`) لا يستعملُه عميلُ pg بلغةِ
 * JavaScript لكنّ libpq يستعملُه، فيُفحَصُ أيضاً.
 *
 * القاعدة: قائمةُ سماحٍ صريحة. الافتراضيُّ الحلقةُ المحلّيّةُ فقط (`127.0.0.1`، `localhost`، `::1`)، ويُوسِّعُها
 * `TRUST_IMPORT_ALLOWED_HOSTS` (قائمةٌ مفصولةٌ بفواصل) لا غير. كلُّ مضيفٍ في القائمةِ وكلُّ `hostaddr` يجبُ أن يكونَ فيها؛
 * ومسارُ المقبسِ مرفوضٌ ما لم يُذكَرْ حرفيّاً فيها، لأنّ الطرفَ الآخرَ للمقبسِ لا يُعرَفُ من مسارِه (قد يكونُ وكيلاً إلى أيِّ مكان).
 */
import { createRequire } from "node:module";

// pg's own parser (the one `pg.Client` uses). Loaded through require: @types/pg's typing for this
// path is not reachable under pg's package `exports`, so the shape used here is declared locally.
const ConnectionParameters = createRequire(import.meta.url)("pg/lib/connection-parameters.js") as new (config: string) => { host?: string };

export const LOOPBACK_HOSTS: readonly string[] = Object.freeze(["127.0.0.1", "localhost", "::1"]);

export class HostRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = "HostRefused";
  }
}

const unbracket = (h: string) => h.trim().replace(/^\[(.+)\]$/, "$1");

function queryParams(url: string): URLSearchParams {
  const q = url.indexOf("?");
  return new URLSearchParams(q >= 0 ? url.slice(q + 1) : "");
}

/** أين سيتّصلُ `pg` فعلاً: المضيفون (بعدَ `?host=` و`PGHOST`) و`hostaddr`. */
export function connectionTargets(url: string, env: Readonly<Record<string, string | undefined>> = process.env): { hosts: string[]; hostaddrs: string[] } {
  const params = new ConnectionParameters(url);
  const hosts = String(params.host ?? "")
    .split(",")
    .map(unbracket);
  const hostaddrs = [...queryParams(url).getAll("hostaddr"), ...(env.PGHOSTADDR ? [env.PGHOSTADDR] : [])].flatMap((v) => v.split(",")).map(unbracket);
  return { hosts, hostaddrs };
}

/** قائمةُ السماح: الحلقةُ المحلّيّةُ + `TRUST_IMPORT_ALLOWED_HOSTS`. */
export function allowedHosts(env: Readonly<Record<string, string | undefined>>): string[] {
  const extra = (env.TRUST_IMPORT_ALLOWED_HOSTS ?? "")
    .split(",")
    .map(unbracket)
    .filter((h) => h !== "");
  return [...LOOPBACK_HOSTS, ...extra];
}

/** يرمي `HostRefused` إن كانَ أيُّ مضيفٍ أو `hostaddr` سيتّصلُ به `pg` خارجَ قائمةِ السماح. */
export function assertAllowedDatabaseHost(url: string, env: Readonly<Record<string, string | undefined>> = process.env): void {
  const allow = allowedHosts(env);
  let targets: { hosts: string[]; hostaddrs: string[] };
  try {
    targets = connectionTargets(url, env);
  } catch (error) {
    throw new HostRefused(`refusing a database URL that cannot be parsed (${error instanceof Error ? error.message : String(error)})`);
  }
  for (const host of targets.hosts) {
    if (allow.includes(host)) continue;
    if (host.startsWith("/")) throw new HostRefused(`refusing unix-socket database host '${host}' (not in the allow-list; set TRUST_IMPORT_ALLOWED_HOSTS to name it)`);
    throw new HostRefused(`refusing database host '${host}': not in the allow-list (${allow.join(", ")}); set TRUST_IMPORT_ALLOWED_HOSTS to extend it`);
  }
  for (const addr of targets.hostaddrs) {
    if (!allow.includes(addr)) throw new HostRefused(`refusing database hostaddr '${addr}': not in the allow-list (${allow.join(", ")})`);
  }
}
