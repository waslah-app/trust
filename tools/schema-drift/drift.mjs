#!/usr/bin/env node
/**
 * الغرض: كشفُ التباعُدِ غيرِ المقصودِ بين مخطّطاتِ الثقةِ الأربعةِ (G-05، المرحلةُ ٢).
 *   يقرأُ ملفّاتِ الهجراتِ نصّاً — بلا قاعدةِ بياناتٍ وبلا شبكةٍ — فيبني نموذجاً لكلِّ
 *   جدولٍ (أعمدةٌ، قيودٌ، مفاتيحُ أجنبيّةٌ، فهارسُ، مشغّلاتٌ)، ثمَّ يقارِنُ الأزواجَ
 *   ويُصنِّفُ كلَّ فرق.
 * الحالة: منفّذ ومُختبَر — الاختباراتُ في `tests/tools/schema-drift.test.ts`.
 * ما لا يفعله: لا يفرضُ تطابقاً حرفيّاً، ولا يعدّلُ مخطّطاً، ولا يُغلقُ انحرافاً قائماً.
 *   القاعدةُ الحاكمةُ: يُفشِلُ عندَ **انحرافٍ جديدٍ غيرِ مُعلَن**، ويُبلِّغُ عن القائمِ
 *   المُعلَنِ دَيناً مسجَّلاً في `allowlist.json`.
 * التصنيفات (خمسة، كما يطلبُ قرارُ المرحلةِ ٢):
 *   intended · unintended · behavior-changing · undecided · incomparable
 */
import { readFile, readdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

const CLASSES = ["intended", "unintended", "behavior-changing", "undecided", "incomparable"];

// أعمدةُ سياقٍ تُضافُ محليّاً في كلِّ منتجٍ ولا تُقارَنُ بوصفها انحرافاً في القاعدة.
const CONTEXT_COLUMNS = new Set(["city_id", "id"]);

// جداولُ الشخصِ عبرَ المستودعاتِ: تُقارَنُ بوصفِها **صنفاً** لا باسمٍ.
const PERSON_REFS = new Set(["identity", "users", "trust_person"]);

const normIdent = (s) => s.trim().replace(/"/g, "").replace(/^public\./i, "").toLowerCase();
const normType = (s) =>
  s
    .trim()
    .replace(/\s+/g, " ")
    .replace(/\bpublic\./gi, "")
    .replace(/\s*\(\s*/g, "(")
    .replace(/\s*\)/g, ")")
    .replace(/\s*,\s*/g, ",")
    .toLowerCase();
/**
 * توحيدُ أسماءِ أدوارِ الشخص: `_identity_id` في Core و`_user_id` في Move تصفانِ
 * العمودَ نفسه (مفتاحُ الشخص في كلِّ نموذج). تُقارَنُ الأدوارُ لا الأسماء، وإلّا
 * غرقَ التقريرُ في فروقٍ لفظيّةٍ لا سلوكيّة.
 */
const canonIdent = (s) =>
  String(s)
    .toLowerCase()
    .replace(/([a-z0-9_]*?)_identity_id\b/g, "$1_person_id")
    .replace(/([a-z0-9_]*?)_user_id\b/g, "$1_person_id")
    ;

const normExpr = (s) =>
  canonIdent(
    s
      .trim()
      .replace(/--[^\n]*/g, "")
      .toLowerCase()
      .match(/[a-z0-9_]+|'[^']*'|<>|<=|>=|[<>=]/g)
      ?.join(" ") ?? "",
  );

const normDefault = (s) => normExpr(s);

/** يزيلُ التعليقاتِ مع احترامِ النصوصِ والاقتباسات. */
export function stripComments(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (c === "'" ) {
      let j = i + 1;
      while (j < sql.length) {
        if (sql[j] === "'" && sql[j + 1] === "'") j += 2;
        else if (sql[j] === "'") break;
        else j += 1;
      }
      out += sql.slice(i, j + 1);
      i = j + 1;
      continue;
    }
    if (c === "-" && sql[i + 1] === "-") {
      while (i < sql.length && sql[i] !== "\n") i += 1;
      continue;
    }
    if (c === "/" && sql[i + 1] === "*") {
      i += 2;
      while (i < sql.length && !(sql[i] === "*" && sql[i + 1] === "/")) i += 1;
      i += 2;
      continue;
    }
    out += c;
    i += 1;
  }
  return out;
}

/** يقسمُ قائمةً على الفواصلِ في العمقِ صفر، معَ احترامِ الأقواسِ والنصوص. */
export function splitTopLevel(body) {
  const parts = [];
  let depth = 0;
  let current = "";
  let quote = false;
  for (let i = 0; i < body.length; i += 1) {
    const c = body[i];
    if (c === "'") quote = !quote;
    if (!quote) {
      if (c === "(") depth += 1;
      if (c === ")") depth -= 1;
      if (c === "," && depth === 0) {
        parts.push(current);
        current = "";
        continue;
      }
    }
    current += c;
  }
  if (current.trim()) parts.push(current);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** يقرأُ تعبيراً بينَ قوسينِ بعدَ كلمةٍ مفتاحيّةٍ داخلَ قطعةِ تعريف. */
function parenAfter(part, keyword) {
  const re = new RegExp(`${keyword}\\s*\\(`, "i");
  const m = re.exec(part);
  if (!m) return null;
  const start = m.index + m[0].length;
  let depth = 1;
  let i = start;
  while (i < part.length && depth > 0) {
    if (part[i] === "(") depth += 1;
    if (part[i] === ")") depth -= 1;
    i += 1;
  }
  return part.slice(start, i - 1);
}

const EMPTY = () => ({ pkColumn: null,
  columns: {},
  primaryKey: [],
  checks: [],
  uniques: [],
  foreignKeys: [],
  indexes: [],
  triggers: [],
  enumValues: [],
});

function parseColumn(part, table) {
  const m = /^([a-z0-9_"]+)\s+([a-z0-9_.[\]() ,"]+?)(?=\s+(?:not\s+null|null|default|constraint|primary\s+key|references|check|unique|collate)\b|$)/i.exec(
    part,
  );
  if (!m) return null;
  const name = normIdent(m[1]);
  const type = normType(m[2]);
  const notNull = /\bnot\s+null\b/i.test(part);
  const defaultMatch = /\bdefault\s+(.+?)(?=\s+(?:not\s+null|null|constraint|primary\s+key|references|check|unique)\b|$)/i.exec(
    part,
  );
  const refMatch = /\breferences\s+([a-z0-9_."]+)\s*\(([^)]*)\)/i.exec(part);
  const col = {
    type,
    notNull,
    default: defaultMatch ? normDefault(defaultMatch[1]) : null,
    references: refMatch
      ? { table: normIdent(refMatch[1]), columns: splitTopLevel(refMatch[2]).map(normIdent) }
      : null,
    onDelete: /on\s+delete\s+([a-z ]+)/i.exec(part)?.[1]?.trim().toLowerCase() ?? null,
  };
  return { table, name, col };
}

/** يبني نموذجَ المخطّطِ من قائمةِ ملفّاتٍ مرتَّبةٍ زمنيّاً. */
export function extractSchema(sqlSources) {
  const tables = {};
  const ensure = (name) => {
    tables[name] ??= EMPTY();
    return tables[name];
  };

  for (const { sql, file } of sqlSources) {
    const text = stripComments(sql);

    // create table … ( … )
    const createRe = /create\s+table\s+(?:if\s+not\s+exists\s+)?([a-z0-9_."]+)\s*\(/gi;
    let m;
    while ((m = createRe.exec(text)) !== null) {
      const name = normIdent(m[1]);
      const start = m.index + m[0].length;
      let depth = 1;
      let i = start;
      while (i < text.length && depth > 0) {
        if (text[i] === "(") depth += 1;
        if (text[i] === ")") depth -= 1;
        i += 1;
      }
      const body = text.slice(start, i - 1);
      const t = ensure(name);
      for (const part of splitTopLevel(body)) {
        const constraintMatch = /^constraint\s+([a-z0-9_"]+)\s+([\s\S]+)$/i.exec(part);
        const bare = constraintMatch ? constraintMatch[2] : part;
        if (/^primary\s+key\b/i.test(bare)) {
          t.primaryKey = splitTopLevel(parenAfter(bare, "primary\\s+key") ?? "").map(canonIdent);
          continue;
        }
        if (/^unique\b/i.test(bare)) {
          t.uniques.push(splitTopLevel(parenAfter(bare, "unique") ?? "").map(normIdent).sort());
          continue;
        }
        if (/^foreign\s+key\b/i.test(bare)) {
          const cols = splitTopLevel(parenAfter(bare, "foreign\\s+key") ?? "").map(normIdent);
          const ref = /references\s+([a-z0-9_."]+)\s*\(([^)]*)\)/i.exec(bare);
          t.foreignKeys.push({
            columns: cols.sort(),
            references: ref ? normIdent(ref[1]) : "?",
            referencedColumns: ref ? splitTopLevel(ref[2]).map(normIdent) : [],
          });
          continue;
        }
        if (/^check\b/i.test(bare)) {
          t.checks.push(normExpr(parenAfter(bare, "check") ?? bare));
          continue;
        }
        const parsed = parseColumn(prefixedConstraintSafe(bare, constraintMatch), name);
        if (parsed) {
          t.columns[canonIdent(parsed.name)] = parsed.col;
          if (/\bprimary\s+key\b/i.test(bare) && t.primaryKey.length === 0)
            t.primaryKey = [canonIdent(parsed.name)];
          const inlineCheck = /\bcheck\s*\(/i.exec(bare);
          if (inlineCheck) {
            const expr = parenAfter(bare, "check");
            if (expr) t.checks.push(normExpr(expr));
          }
        }
      }

      // أنواعُ `action` إن وُجدت في CHECK المذكور
      for (const chk of t.checks) {
        if (!/action\s+in\s*\(/i.test(chk)) continue;
        const inside = chk.slice(chk.indexOf("action in (") + "action in (".length);
        const values = [...inside.matchAll(/'([^']+)'/g)].map((x) => x[1].trim().toLowerCase());
        if (values.length) t.enumValues = [...new Set(values)].sort();
      }
      void file;
    }

    // alter table … add column / drop column / add constraint
    const alterRe = /alter\s+table\s+(?:if\s+exists\s+)?([a-z0-9_."]+)\s+([\s\S]*?);/gi;
    while ((m = alterRe.exec(text)) !== null) {
      const name = normIdent(m[1]);
      const t = ensure(name);
      for (const action of splitTopLevel(m[2])) {
        const addCol = /^add\s+column\s+(?:if\s+not\s+exists\s+)?([\s\S]+)$/i.exec(action);
        if (addCol) {
          const parsed = parseColumn(addCol[1], name);
          if (parsed) {
            t.columns[canonIdent(parsed.name)] = parsed.col;
            if (/\bprimary\s+key\b/i.test(addCol[1]) && t.primaryKey.length === 0)
              t.primaryKey = [canonIdent(parsed.name)];
            const expr = parenAfter(addCol[1], "check");
            if (/\bcheck\s*\(/i.test(addCol[1]) && expr) t.checks.push(normExpr(expr));
          }
          continue;
        }
        const dropCol = /^drop\s+column\s+(?:if\s+exists\s+)?([a-z0-9_"]+)/i.exec(action);
        if (dropCol) {
          delete t.columns[canonIdent(dropCol[1])];
          continue;
        }
        const addConstraint = /^add\s+constraint\s+([a-z0-9_"]+)\s+([\s\S]+)$/i.exec(action);
        if (addConstraint) {
          const bare = addConstraint[2];
          if (/^check\b/i.test(bare)) t.checks.push(normExpr(parenAfter(bare, "check") ?? bare));
          else if (/^unique\b/i.test(bare))
            t.uniques.push(splitTopLevel(parenAfter(bare, "unique") ?? "").map(normIdent).sort());
          else if (/^primary\s+key\b/i.test(bare))
            t.primaryKey = splitTopLevel(parenAfter(bare, "primary\\s+key") ?? "").map(canonIdent);
          else if (/^foreign\s+key\b/i.test(bare)) {
            const cols = splitTopLevel(parenAfter(bare, "foreign\\s+key") ?? "").map(normIdent);
            const ref = /references\s+([a-z0-9_."]+)\s*\(([^)]*)\)/i.exec(bare);
            t.foreignKeys.push({
              columns: cols.sort(),
              references: ref ? normIdent(ref[1]) : "?",
              referencedColumns: ref ? splitTopLevel(ref[2]).map(normIdent) : [],
            });
          }
        }
      }
    }

    // فهارس
    const idxRe =
      /create\s+(unique\s+)?index\s+(?:if\s+not\s+exists\s+)?([a-z0-9_"]+)\s+on\s+([a-z0-9_."]+)\s*(?:using\s+\w+\s*)?\(([^)]*)\)/gi;
    while ((m = idxRe.exec(text)) !== null) {
      ensure(normIdent(m[3])).indexes.push({
        columns: splitTopLevel(m[4])
          .map((c) => canonIdent(c.replace(/\s+(asc|desc|nulls\s+\w+)$/i, "")))
          .sort(),
        unique: Boolean(m[1]),
      });
    }

    // مشغّلات
    const trgRe =
      /create\s+(?:or\s+replace\s+)?trigger\s+([a-z0-9_"]+)\s+(before|after|instead\s+of)\s+([a-z ,]+?)\s+on\s+([a-z0-9_."]+)/gi;
    while ((m = trgRe.exec(text)) !== null) {
      ensure(normIdent(m[4])).triggers.push({
        name: normIdent(m[1]),
        timing: m[2].replace(/\s+/g, " ").toLowerCase(),
        events: m[3]
          .split(/\s+or\s+|,\s*/i)
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
          .sort(),
      });
    }
  }

  for (const t of Object.values(tables)) {
    t.checks = [...new Set(t.checks)].sort();
    t.enumValues.sort();
    t.pkColumn =
      t.primaryKey.length === 1 && /^(id|[a-z0-9_]*_id)$/.test(t.primaryKey[0]) ? t.primaryKey[0] : null;
    if (t.pkColumn) t.primaryKey = ["pk"];
    const uniq = (arr) => [...new Set(arr.map((x) => JSON.stringify(x)))].map((x) => JSON.parse(x));
    t.indexes = uniq(t.indexes);
    t.triggers = uniq(t.triggers.map((x) => ({ ...x, name: "" })));
    t.foreignKeys = uniq(t.foreignKeys);
    t.uniques = uniq(t.uniques.map((u) => u.map(canonIdent)));
  }
  return tables;
}

function prefixedConstraintSafe(bare, constraintMatch) {
  // العمودُ قد يحملُ `constraint x check (…)` بعده؛ نوعُه ينتهي قبلَ الكلمةِ.
  return constraintMatch ? bare : bare;
}

const refClass = (table) => (PERSON_REFS.has(table) ? "person" : normIdent(table));

function push(out, table, aspect, key, a, b) {
  out.push({ table, aspect, key, a, b });
}

/** يقارنُ مخطّطينِ لجدولَينِ منطقيَّينِ متقابلَين. */
const aliasPk = (t) => {
  if (!t.pkColumn) return t;
  const columns = { ...t.columns };
  columns.pk = columns[t.pkColumn];
  delete columns[t.pkColumn];
  return { ...t, columns };
};

export function compareTables(table, a, b) {
  const findings = [];
  const A = a ? aliasPk(a) : EMPTY();
  const B = b ? aliasPk(b) : EMPTY();

  const names = new Set([...Object.keys(A.columns), ...Object.keys(B.columns)]);
  for (const col of names) {
    const ca = A.columns[col];
    const cb = B.columns[col];
    if (!ca) {
      push(findings, table, "column", col, null, { ...cb });
      continue;
    }
    if (!cb) {
      push(findings, table, "column", col, { ...ca }, null);
      continue;
    }
    if (ca.type !== cb.type) push(findings, table, "column-type", col, ca.type, cb.type);
    if (ca.notNull !== cb.notNull)
      push(findings, table, "column-nullability", col, ca.notNull, cb.notNull);
    if ((ca.default ?? "") !== (cb.default ?? ""))
      push(findings, table, "column-default", col, ca.default, cb.default);
    if (refClass(ca.references?.table ?? "-") !== refClass(cb.references?.table ?? "-"))
      push(
        findings,
        table,
        "column-reference",
        col,
        refClass(ca.references?.table ?? "-"),
        refClass(cb.references?.table ?? "-"),
      );
  }

  if (JSON.stringify(A.primaryKey) !== JSON.stringify(B.primaryKey))
    push(findings, table, "primary-key", "pk", A.primaryKey, B.primaryKey);

  const onlyA = A.checks.filter((c) => !B.checks.includes(c));
  const onlyB = B.checks.filter((c) => !A.checks.includes(c));
  for (const c of onlyA) push(findings, table, "check", c.slice(0, 60), c, null);
  for (const c of onlyB) push(findings, table, "check", c.slice(0, 60), null, c);

  const ua = A.uniques.map((u) => u.join(",")).sort();
  const ub = B.uniques.map((u) => u.join(",")).sort();
  for (const u of ua.filter((x) => !ub.includes(x))) push(findings, table, "unique", u, u, null);
  for (const u of ub.filter((x) => !ua.includes(x))) push(findings, table, "unique", u, null, u);

  const fa = A.foreignKeys.map((f) => `${f.columns.join(",")}->${refClass(f.references)}`).sort();
  const fb = B.foreignKeys.map((f) => `${f.columns.join(",")}->${refClass(f.references)}`).sort();
  for (const f of fa.filter((x) => !fb.includes(x))) push(findings, table, "foreign-key", f, f, null);
  for (const f of fb.filter((x) => !fa.includes(x))) push(findings, table, "foreign-key", f, null, f);

  const ia = A.indexes.map((i) => `${i.unique ? "u" : "i"}:${i.columns.join(",")}`).sort();
  const ib = B.indexes.map((i) => `${i.unique ? "u" : "i"}:${i.columns.join(",")}`).sort();
  for (const i of ia.filter((x) => !ib.includes(x))) push(findings, table, "index", i, i, null);
  for (const i of ib.filter((x) => !ia.includes(x))) push(findings, table, "index", i, null, i);

  const ta = A.triggers.map((t) => `${t.timing}:${t.events.join("+")}`).sort();
  const tb = B.triggers.map((t) => `${t.timing}:${t.events.join("+")}`).sort();
  for (const t of ta.filter((x) => !tb.includes(x))) push(findings, table, "trigger", t, t, null);
  for (const t of tb.filter((x) => !ta.includes(x))) push(findings, table, "trigger", t, null, t);

  if (JSON.stringify(A.enumValues) !== JSON.stringify(B.enumValues))
    push(findings, table, "action-values", "action", A.enumValues, B.enumValues);

  return findings;
}

/** التصنيفُ الافتراضيّ لفرقٍ غيرِ مُعلَنٍ في قائمةِ الأساس. */
export function defaultClass(finding) {
  if (finding.aspect.startsWith("column") && CONTEXT_COLUMNS.has(finding.key)) return "incomparable";
  switch (finding.aspect) {
    case "column": {
      const col = finding.a ?? finding.b;
      const behavioral = col && col.notNull && col.default === null;
      return behavioral ? "behavior-changing" : "unintended";
    }
    case "column-type":
    case "column-nullability":
    case "column-default":
    case "primary-key":
    case "check":
    case "unique":
    case "trigger":
    case "action-values":
    case "column-reference":
      return "behavior-changing";
    case "foreign-key":
    case "index":
      return "unintended";
    default:
      return "undecided";
  }
}

const keyOf = (f) => `${f.table}|${f.aspect}|${f.key}`;

/**
 * يُصنِّفُ كلَّ الفروقِ: المُعلَنُ في قائمةِ الأساسِ يأخذُ تصنيفَه منها،
 * وغيرُ المُعلَنِ يُصنَّفُ افتراضاً ويُعَدُّ **انحرافاً جديداً**.
 */
export function classify(findings, allowlist) {
  const known = new Map((allowlist?.entries ?? []).map((e) => [keyOf(e), e]));
  return findings.map((f) => {
    const entry = known.get(keyOf(f));
    if (entry)
      return {
        ...f,
        class: entry.class,
        status: entry.status ?? "accepted",
        reason: entry.reason,
        declared: true,
      };
    return { ...f, class: defaultClass(f), status: "new", reason: null, declared: false };
  });
}

/** بوابةُ الفشل: أيُّ انحرافٍ جديدٍ يُغيِّرُ السلوكَ أو غيرِ مقصودٍ يُفشِل. */
export function gateVerdict(classified) {
  const blocking = classified.filter(
    (f) => f.status === "new" && (f.class === "unintended" || f.class === "behavior-changing"),
  );
  return { ok: blocking.length === 0, blocking };
}

export async function loadSqlDir(dir) {
  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  return Promise.all(
    files.map(async (f) => ({ file: f, sql: await readFile(join(dir, f), "utf8") })),
  );
}

/**
 * يفشلُ مغلقاً: كلُّ مستودعٍ مذكورٍ في `tables` يلزمُه جذر. كان غيابُ `--root` لمستودعٍ مذكورٍ يُسقِطُ
 * مقارناتِه بصمتٍ فيمرُّ الفحص (F-2، 2026-12-24). الجذورُ الزائدةُ غيرُ المذكورةِ تُتجاهَلُ وتُعادُ في
 * `ignoredRoots` كي يبقى سيرُ عملٍ قديمٌ يمرّرُها صالحاً حتى خطوتِه الثانية.
 */
export class MissingRootError extends Error {
  constructor(repos) {
    super(`schema-drift: no --root for configured repositories: ${repos.join(", ")} (fail-closed)`);
    this.name = "MissingRootError";
    this.repos = repos;
  }
}

/** الأزواجُ تُشتقُّ من ترتيبِ المستودعاتِ في `tables` (كلُّ زوجٍ مرّةً واحدة)، لا من قائمةٍ ثابتة. */
export function pairsOf(repos) {
  const out = [];
  for (let i = 0; i < repos.length; i += 1)
    for (let j = i + 1; j < repos.length; j += 1) out.push([repos[i], repos[j]]);
  return out;
}

export async function run({ roots, tables, allowlist }) {
  const repos = Object.keys(tables);
  const missing = repos.filter((r) => !roots[r]);
  if (missing.length > 0) throw new MissingRootError(missing);
  const ignoredRoots = Object.keys(roots).filter((r) => !repos.includes(r));
  const schemas = {};
  for (const repo of repos) {
    const full = extractSchema(await loadSqlDir(roots[repo]));
    schemas[repo] = {};
    for (const [logical, physical] of Object.entries(tables[repo]))
      schemas[repo][logical] = full[physical] ?? null;
  }

  const results = [];
  for (const [x, y] of pairsOf(repos)) {
    for (const table of Object.keys(tables[x] ?? {})) {
      const findings = compareTables(table, schemas[x][table], schemas[y][table]).map((f) => ({
        ...f,
        pair: `${x}↔${y}`,
      }));
      results.push(...classify(findings, allowlist));
    }
  }
  return { schemas, results, verdict: gateVerdict(results), ignoredRoots };
}

/** مسارُ خطِّ الأساس: الافتراضيُّ هو الملفُّ المُلتزَم، ولا يُمرَّرُ `--allowlist` إلّا لتجربةٍ سلبيّة. */
export function resolveAllowlistPath(explicit) {
  return explicit ?? "tools/schema-drift/allowlist.json";
}

/**
 * The one-line diagnostic for a root that cannot be read, or null when the
 * error is not about a root. MissingRootError (no --root for a configured
 * repository) and ENOENT/ENOTDIR on a path that is itself a --root both fail
 * closed with exit 1. `rootPaths` are the --root values.
 */
export function rootFailure(error, rootPaths = []) {
  if (error instanceof MissingRootError)
    return `schema-drift: FAIL (fail-closed): no --root for configured repositories: ${error.repos.join(", ")}`;
  // 123-N1: only a path that is itself a --root is "root path not found". A SQL
  // file that disappears under a root is a different fault and is rethrown.
  const known = new Set(rootPaths.map((p) => resolve(p)));
  if (
    error &&
    (error.code === "ENOENT" || error.code === "ENOTDIR") &&
    typeof error.path === "string" &&
    known.has(resolve(error.path))
  )
    return `schema-drift: FAIL (fail-closed): root path not found: ${error.path}`;
  return null;
}

export const _internals = { CLASSES, keyOf, resolveAllowlistPath };

if (process.argv[1] && process.argv[1].endsWith("drift.mjs")) {
  const args = process.argv.slice(2);
  const roots = {};
  let allowlistPath = null;
  let jsonOut = null;
  let tablesPath = null;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === "--root") {
      const [k, v] = args[i + 1].split("=");
      roots[k] = v;
      i += 1;
    } else if (args[i] === "--allowlist") {
      allowlistPath = args[i + 1];
      i += 1;
    } else if (args[i] === "--tables") {
      tablesPath = args[i + 1];
      i += 1;
    } else if (args[i] === "--json") {
      jsonOut = args[i + 1];
      i += 1;
    }
  }
  const tablesCfg = JSON.parse(await readFile(tablesPath ?? "tools/schema-drift/tables.json", "utf8"));
  // خطُّ الأساسِ الافتراضيُّ هو الملفُّ المُلتزَمُ في المستودع. البوّابةُ التي تُفشِلُ
  // ما لم يُذكَرُ مسارُ أساسِها خطأٌ في التصميم: كان غيابُ `--allowlist` يُنتِجُ
  // 118 «انحرافاً جديداً» زائفةً على مخطّطاتٍ لم تتغيّر.
  const allowlist = JSON.parse(
    await readFile(resolveAllowlistPath(allowlistPath), "utf8"),
  );
  let outcome;
  try {
    outcome = await run({ roots, tables: tablesCfg.tables, allowlist });
  } catch (error) {
    // 121-N1: a root problem is an operator error, not a crash. One line on
    // stderr and exit 1 (fail-closed), no stack trace. Anything else is a real
    // fault and is rethrown unchanged.
    const line = rootFailure(error, Object.values(roots));
    if (line === null) throw error;
    console.error(line);
    process.exit(1);
  }
  const { results, verdict, ignoredRoots } = outcome;

  const byClass = {};
  for (const c of CLASSES) byClass[c] = results.filter((f) => f.class === c).length;
  const known = results.filter((f) => f.declared).length;

  console.log("تباعُدُ مخطّطاتِ الثقة (G-05 · المرحلةُ ٢)");
  for (const r of ignoredRoots)
    console.log(`  ℹ الجذرُ «${r}» غيرُ مذكورٍ في tables.json — تُجوهِل (لا يُقرأ ولا يُقارَن)`);
  console.log(`  فروقٌ مقيسة: ${results.length} · مُعلَنةٌ في الأساس: ${known} · جديدة: ${results.length - known}`);
  console.log(
    `  التصنيف: ${CLASSES.map((c) => `${c}=${byClass[c]}`).join(" · ")}`,
  );
  for (const f of results.filter((x) => x.status === "new")) {
    console.log(`  ✚ جديد [${f.class}] ${f.pair} · ${f.table} · ${f.aspect} · ${f.key}`);
  }
  // 121-N2: the JSON evidence says which roots were passed but not read.
  if (jsonOut) await writeFile(jsonOut, JSON.stringify({ results, verdict, ignoredRoots }, null, 2));
  if (!verdict.ok) {
    console.error(`\n❌ انحرافٌ جديدٌ غيرُ مُعلَن: ${verdict.blocking.length} فرقاً — لا يُمرَّرُ قبلَ تسجيلِه في allowlist.json بقرار.`);
    process.exitCode = 1;
  } else {
    console.log("\n✅ لا انحرافَ جديداً غيرَ مُعلَن.");
  }
}
