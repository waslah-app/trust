/**
 * الغرض: منعُ عودةِ الاعتمادِ على الأرشيفِ التاريخيّ `uxxxug/waslah-move` (F-2، قرارُ المالك 2026-12-24).
 *   `waslah-app/move-pro` هو المصدرُ القانونيُّ الوحيدُ لهجراتِ Move Pro، ويُقرأُ عند SHA مثبَّتٍ كامل.
 * الحالة: منفَّذ. يقرأُ الملفّاتِ المُلتزَمة فقط؛ لا شبكةَ ولا قاعدةَ بيانات.
 */
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const WF = ".github/workflows";
const ARCHIVE = /uxxxug\/waslah-move\b/;

async function workflows(): Promise<Array<[string, string]>> {
  const names = (await readdir(WF)).filter((n) => /\.ya?ml$/.test(n));
  return Promise.all(names.map(async (n) => [n, await readFile(join(WF, n), "utf8")] as [string, string]));
}

describe("F-2 · لا اعتمادَ تشغيليًّا على الأرشيف", () => {
  it("لا سيرَ عملٍ نشطٍ يذكرُ uxxxug/waslah-move", async () => {
    const hits = (await workflows()).filter(([, s]) => ARCHIVE.test(s)).map(([n]) => n);
    expect(hits).toEqual([]);
  });

  it("كلُّ استنساخٍ للمصادرِ في ci.yml من waslah-app وعند SHA كاملٍ من 40 خانة", async () => {
    const ci = await readFile(join(WF, "ci.yml"), "utf8");
    const lines = ci.split("\n").filter((l) => /^\s*fetch [a-z-]+ \S+ \S+/.test(l));
    expect(lines.length).toBeGreaterThanOrEqual(2);
    for (const l of lines) {
      const [, , repo, sha] = l.trim().split(/\s+/);
      expect(repo, l).toMatch(/^waslah-app\/[a-z-]+$/);
      expect(sha, l).toMatch(/^[0-9a-f]{40}$/);
    }
    expect(lines.some((l) => l.includes("waslah-app/move-pro"))).toBe(true);
  });

  it("فحصُ التباعدِ يُمرَّرُ له جذرُ move-pro ولا جذرَ move", async () => {
    const ci = await readFile(join(WF, "ci.yml"), "utf8");
    expect(ci).toMatch(/--root "move-pro=/);
    expect(ci).not.toMatch(/--root "move=/);
  });

  it("tables.json يذكرُ core وmove-pro وtrust فقط", async () => {
    const t = JSON.parse(await readFile("tools/schema-drift/tables.json", "utf8")).tables;
    expect(Object.keys(t).sort()).toEqual(["core", "move-pro", "trust"]);
  });
});
