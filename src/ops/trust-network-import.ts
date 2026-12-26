/**
 * الغرض: واجهةُ العمليّاتِ لاستيرادِ شبكةِ الثقةِ من Core (خطّةُ النقل، الخطوة 4). المنطقُ في
 *   `src/migration/trust-network-import.ts`، والخريطةُ في `docs/migration/TRUST_NETWORK_IMPORT_MAPPING.md`.
 * الحالة: منفَّذ ومُختبَرٌ على قواعدَ مؤقّتةٍ فقط. يتّصلُ بقاعدةِ Trust وحدَها (`DATABASE_URL`)؛ لا يتّصلُ بـCore أبداً.
 * ينتمي إلى: ops
 *
 * الاستعمال:
 *   node dist/ops/trust-network-import.js import   --batch <file> --expect-batch-sha256 <hex> [--allow-empty] [--dry-run]
 *                                                  [--as-of <iso>] [--chunk-size <n>] [--report-json <file>] [--report-text <file>]
 *   node dist/ops/trust-network-import.js verify   --batch <file> --expect-batch-sha256 <hex> [--run <run_id>]
 *   node dist/ops/trust-network-import.js rollback --run <run_id>
 *   node dist/ops/trust-network-import.js status
 *
 * `--expect-batch-sha256` إلزاميّ: `batch_sha256` الذي طبعَه مُصدِّرُ Core؛ أيُّ بايتٍ مختلفٍ في الملفِّ رفض (128-M1).
 * دفعةٌ فارغةٌ مرفوضةٌ ما لم يُمرَّرْ `--allow-empty`، ويُسجَّلُ التصريحُ في الدفتر (128-L1).
 * حارسُ المضيف (128-M2): `DATABASE_URL` يُقرأُ كما يقرؤه `pg` (`?host=`، قائمةُ مضيفين، مقبس، `PGHOST`/`PGHOSTADDR`)، وكلُّ هدفٍ
 * يجبُ أن يكونَ في قائمةِ السماح: الحلقةُ المحلّيّة، وما يُضيفُه `TRUST_IMPORT_ALLOWED_HOSTS` صراحةً. الرفضُ قبلَ أيِّ اتّصال.
 * رموزُ الخروج: 0 نجاح · 1 تعذّرُ القاعدة · 2 استعمالٌ خاطئٌ أو دفعةٌ مرفوضة · 3 فحوصُ الإثباتِ فشلت · 4 مستورِدٌ آخرُ يعمل.
 * حقنُ العطلِ للاختبار: `TRUST_IMPORT_FAULT=crash:<phase>:<n>` (SIGKILL بعدَ التزامِ القطعةِ n) أو `throw:<phase>:<n>`
 * (فشلُ الوجهةِ داخلَ القطعةِ n)؛ مرفوضٌ حينَ `NODE_ENV=production`.
 */
import { readFile, writeFile } from "node:fs/promises";
import pg from "pg";
import { HostRefused, assertAllowedDatabaseHost } from "../migration/database-host-guard.js";
import {
  BatchRefused,
  ImportBusy,
  PHASES,
  assertExpectedBatch,
  importTrustNetwork,
  parseBatch,
  renderText,
  rollbackRun,
  verifyImport,
  type Fault,
  type Phase,
} from "../migration/trust-network-import.js";

function arg(argv: readonly string[], name: string): string | undefined {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
}

export function parseFault(spec: string | undefined, env: Readonly<Record<string, string | undefined>>): Fault | undefined | "invalid" {
  if (spec === undefined || spec === "") return undefined;
  if (env.NODE_ENV === "production") return "invalid";
  const m = /^(crash|throw):([a-z_]+):([1-9][0-9]*)$/.exec(spec);
  if (!m || !PHASES.includes(m[2] as Phase)) return "invalid";
  const mode = m[1] as "crash" | "throw";
  return {
    mode,
    phase: m[2] as Phase,
    afterChunks: Number(m[3]),
    ...(mode === "crash" ? { kill: () => process.kill(process.pid, "SIGKILL") as never } : {}),
  };
}

const USAGE =
  "usage: DATABASE_URL=… trust-network-import import|verify --batch <file> --expect-batch-sha256 <hex> [--allow-empty] [--dry-run] [--run <id>] | rollback --run <id> | status\n";

export async function trustNetworkImportMain(
  argv: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  /** للاختبار فقط: إعداداتُ اتّصالٍ إضافيّة (مثلَ `options: -c search_path=…`). */
  clientExtra: Readonly<pg.ClientConfig> = {},
): Promise<number> {
  const command = argv[0];
  if (!env.DATABASE_URL || !["import", "verify", "rollback", "status"].includes(command ?? "")) {
    process.stderr.write(USAGE);
    return 2;
  }
  const fault = parseFault(env.TRUST_IMPORT_FAULT, env);
  if (fault === "invalid") {
    process.stderr.write("trust-network-import: TRUST_IMPORT_FAULT is invalid or not allowed here\n");
    return 2;
  }
  const batchPath = arg(argv, "--batch");
  const runId = arg(argv, "--run");
  if ((command === "import" || command === "verify") && !batchPath) return (process.stderr.write(USAGE), 2);
  const expectSha = arg(argv, "--expect-batch-sha256");
  if ((command === "import" || command === "verify") && (expectSha === undefined || !/^[0-9a-f]{64}$/.test(expectSha))) {
    process.stderr.write("trust-network-import: --expect-batch-sha256 <64 hex> is required (the batch_sha256 CORE's exporter printed)\n");
    return 2;
  }
  if (command === "rollback" && !runId) return (process.stderr.write(USAGE), 2);
  const asOfText = arg(argv, "--as-of");
  const asOf = asOfText === undefined ? undefined : new Date(asOfText);
  if (asOf !== undefined && Number.isNaN(asOf.getTime())) return (process.stderr.write("trust-network-import: --as-of is not a date\n"), 2);
  const chunkText = arg(argv, "--chunk-size");
  const chunkSize = chunkText === undefined ? undefined : Number(chunkText);
  if (chunkSize !== undefined && !(Number.isInteger(chunkSize) && chunkSize >= 1 && chunkSize <= 10_000)) {
    process.stderr.write("trust-network-import: --chunk-size must be 1..10000\n");
    return 2;
  }

  try {
    assertAllowedDatabaseHost(env.DATABASE_URL, env);
  } catch (error) {
    if (!(error instanceof HostRefused)) throw error;
    process.stderr.write(`trust-network-import: ${error.message}\n`);
    return 2;
  }

  const client = new pg.Client({ ...clientExtra, connectionString: env.DATABASE_URL, application_name: "trust-network-import" });
  await client.connect();
  try {
    if (command === "status") {
      const runs = await client.query(
        `select run_id, state, attempts, batch_sha256, export_id, started_at, finished_at, last_error from trust_network_import_run order by started_at`,
      );
      process.stdout.write(`${JSON.stringify(runs.rows, null, 2)}\n`);
      return 0;
    }
    if (command === "rollback") {
      const counts = await rollbackRun(client, runId!);
      process.stdout.write(`${JSON.stringify({ run_id: runId, rolled_back: counts })}\n`);
      return 0;
    }
    const text = await readFile(batchPath!, "utf8");
    if (command === "verify") {
      assertExpectedBatch(text, expectSha);
      const { rows } = parseBatch(text);
      const result = await verifyImport(client, rows, runId ?? null);
      process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
      return result.ok ? 0 : 3;
    }
    const report = await importTrustNetwork(client, text, {
      expectBatchSha256: expectSha!,
      allowEmpty: argv.includes("--allow-empty"),
      dryRun: argv.includes("--dry-run"),
      ...(asOf ? { asOf } : {}),
      ...(chunkSize ? { chunkSize } : {}),
      ...(fault ? { fault } : {}),
      log: (line) => process.stderr.write(`${line}\n`),
    });
    const json = `${JSON.stringify(report, null, 2)}\n`;
    const reportJson = arg(argv, "--report-json");
    const reportText = arg(argv, "--report-text");
    if (reportJson) await writeFile(reportJson, json);
    if (reportText) await writeFile(reportText, renderText(report));
    process.stdout.write(reportJson ? renderText(report) : json);
    return report.checks.ok ? 0 : 3;
  } catch (error) {
    if (error instanceof BatchRefused) {
      process.stderr.write(`trust-network-import: ${error.message}\n`);
      return 2;
    }
    if (error instanceof ImportBusy) {
      process.stderr.write(`trust-network-import: ${error.message}\n`);
      return 4;
    }
    process.stderr.write(`trust-network-import: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    await client.end().catch(() => undefined);
  }
}

if (process.argv[1] !== undefined && /trust-network-import\.(js|ts)$/.test(process.argv[1])) {
  trustNetworkImportMain(process.argv.slice(2), process.env).then(
    (code) => process.exit(code),
    () => process.exit(1),
  );
}
