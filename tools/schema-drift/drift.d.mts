/** أنواعُ الواجهةِ العامّةِ لمحرِّكِ كشفِ التباعُد (G-05 · المرحلة ٢). */
export type Finding = {
  table: string;
  aspect: string;
  key: string;
  a: unknown;
  b: unknown;
  pair?: string;
  class?: string;
  status?: string;
  reason?: string | null;
  declared?: boolean;
};
export type Column = {
  type: string;
  notNull: boolean;
  default: string | null;
  references: { table: string; columns: string[] } | null;
};
export type TableModel = {
  name: string;
  columns: Record<string, Column>;
  primaryKey: string[];
  checks: string[];
  enumValues: string[];
  indexes: Array<{ name: string; columns: string[]; unique: boolean }>;
  triggers: Array<{ name: string; timing: string; events: string[]; of: string[] }>;
  foreignKeys: Array<{ columns: string[]; refTable: string; refColumns: string[] }>;
  uniques: string[][];
};
export type AllowEntry = {
  pair: string;
  table: string;
  aspect: string;
  key: string;
  class: string;
  status: string;
  reason: string;
  owner: string | null;
};
export function stripComments(sql: string): string;
export function splitTopLevel(body: string): string[];
export function extractSchema(sources: Array<{ file: string; sql: string }>): Record<string, TableModel>;
export function compareTables(table: string, a: TableModel | null, b: TableModel | null): Finding[];
export function defaultClass(finding: Finding): string;
export function classify(findings: Finding[], allowlist: { entries?: AllowEntry[] } | null): Finding[];
export function gateVerdict(classified: Finding[]): { ok: boolean; blocking: Finding[] };
export function loadSqlDir(dir: string): Promise<string[]>;
export function run(args: {
  roots: Record<string, string>;
  tables: Record<string, Record<string, string>>;
  allowlist: { entries?: AllowEntry[] } | null;
}): Promise<{ schemas: Record<string, unknown>; results: Finding[]; verdict: { ok: boolean; blocking: Finding[] }; ignoredRoots: string[] }>;
export class MissingRootError extends Error {
  readonly repos: string[];
  constructor(repos: string[]);
}
export function pairsOf(repos: string[]): Array<[string, string]>;
export function resolveAllowlistPath(explicit?: string | null): string;
/** One-line diagnostic for a root that cannot be read, or null (123-N1: only a --root path counts). */
export function rootFailure(error: unknown, rootPaths?: string[]): string | null;
export const _internals: { CLASSES: string[]; keyOf: (f: Finding) => string; resolveAllowlistPath: typeof resolveAllowlistPath };
