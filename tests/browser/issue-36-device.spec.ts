/**
 * الغرض: ما يُؤتمَتُ من البندينِ الميدانيَّين 1 (هاتفٌ حقيقيّ) و4 (قارئُ شاشة) في Issue #36 — **بدائلُ آليّةٌ
 *   في Chromium، لا تُغني عن الجهازِ ولا عن VoiceOver/TalkBack** (البروتوكولُ الميدانيُّ في
 *   `docs/FIELD_TEST_ISSUE_36.md`):
 *   (1أ) لا تجاوزَ أفقيّاً على عروضِ الهواتفِ الشائعة (320 → 412 CSS px) ولا عندَ تكبيرِ النصِّ 200%.
 *   (1ب) رمزُ QR المرسومُ على الشاشةِ يُفَكُّ من **لقطةِ بكسلات** (لا من الـSVG) ويفتحُ البطاقةَ نفسَها لشخصٍ آخر.
 *   (1ج) أهدافُ اللمسِ ≥ 24×24 CSS px (WCAG 2.2 · 2.5.8).
 *   (4أ) شجرةُ الوصول: كلُّ حقلٍ وزرٍّ له اسمٌ يُقرأ، وكلُّ حقلٍ مرتبطٌ بتسميتِه المرئيّة.
 *   (4ب) «جارٍ التحديث…» يُعلَنُ مرّةً واحدةً لكلِّ تحديث، في منطقةٍ حيّةٍ واحدة، ولا يُكرَّرُ في سجلِّ الرسائل.
 *   (4ج) لوحةُ المفاتيح: Tab يبلغُ كلَّ عنصرٍ تفاعليٍّ بالترتيبِ المرئيّ، ولكلٍّ مؤشّرُ تركيزٍ ظاهر.
 * ينتمي إلى: tests/browser
 */
import { expect, test, type Page } from "@playwright/test";
import jsQRImport, { type QRCode } from "jsqr";
import { PNG } from "pngjs";

// jsqr يُصدِّر CommonJS؛ تحت NodeNext (TypeScript 7) يكون الاستيرادُ الافتراضيُّ هو الوحدةَ كلَّها في الأنواع،
// وفي التشغيلِ قد يكونُ الدالّةَ نفسَها أو `.default`. نُعرّفُ التوقيعَ صراحةً بدلَ إخفاءِ الخطأ بـ any أو باستبعادِ الملف.
type JsQR = (data: Uint8ClampedArray, width: number, height: number) => QRCode | null;
const jsQR: JsQR = (jsQRImport as unknown as { default?: JsQR }).default ?? (jsQRImport as unknown as JsQR);

async function enroll(page: Page, name: string): Promise<void> {
  await page.fill("#enroll-name", name);
  await page.click('#enroll-form button[type="submit"]');
  await expect(page.locator("#log")).toContainText("سُجِّلتَ");
  await expect(page.locator("#busy")).toHaveText("");
}

/** ما يتجاوزُ نافذةَ العرضِ أفقيّاً: الصفحةُ كلُّها، ثمّ أيُّ عنصرٍ يخرجُ عن حافّتيها. */
async function overflow(page: Page): Promise<{ page: number; viewport: number; offenders: string[] }> {
  return page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const offenders: string[] = [];
    for (const node of Array.from(document.querySelectorAll("body *"))) {
      const r = node.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) continue;
      const el = node as HTMLElement;
      if (el.scrollWidth > el.clientWidth + 1 && getComputedStyle(el).overflowX === "visible" && el.clientWidth > 0)
        offenders.push(`${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ""} نصٌّ ${el.scrollWidth} > ${el.clientWidth}`);
      if (r.right > vw + 1 || r.left < -1) offenders.push(`${node.tagName.toLowerCase()}${node.id ? `#${node.id}` : ""} [${Math.round(r.left)}, ${Math.round(r.right)}]`);
    }
    return { page: document.documentElement.scrollWidth, viewport: vw, offenders };
  });
}

test.describe("Issue #36 — (1) بدائلُ آليّةٌ لجهازِ الهاتف", () => {
  for (const width of [320, 360, 390, 412]) {
    test(`لا تجاوزَ أفقيّاً على عرض ${width} مع بطاقةٍ ودائرةٍ ورسالة`, async ({ page }) => {
      await page.setViewportSize({ width, height: 800 });
      await page.goto("/");
      await enroll(page, "اسمٌ عربيٌّ طويلٌ نسبيّاً لاختبارِ الالتفافِ على الشاشاتِ الضيّقة");
      await page.fill("#circle-name", "دائرةُ العائلةِ والأصدقاءِ المقرّبين");
      await page.click('#circle-form button[type="submit"]');
      await expect(page.locator("#circles")).toContainText("دائرةُ العائلةِ");
      const o = await overflow(page);
      expect(o.offenders).toEqual([]);
      expect(o.page).toBeLessThanOrEqual(o.viewport);
    });
  }

  test("تكبيرُ النصِّ 200% على عرض 320 لا يُحدِثُ تجاوزاً أفقيّاً (WCAG 1.4.4 · 1.4.10)", async ({ page }) => {
    await page.setViewportSize({ width: 320, height: 800 });
    await page.goto("/");
    await enroll(page, "تكبير");
    // CSSOM لا وسمَ <style>: سياسةُ CSP للصفحة (`style-src 'self'`) تمنعُ الأنماطَ المضمَّنة، وهذا مقصود.
    await page.evaluate(() => document.documentElement.style.setProperty("font-size", "200%", "important"));
    await expect.poll(() => page.evaluate(() => getComputedStyle(document.documentElement).fontSize)).toBe("32px");
    const o = await overflow(page);
    expect(o.offenders).toEqual([]);
    expect(o.page).toBeLessThanOrEqual(o.viewport);
  });

  test("رمزُ QR يُفَكُّ من لقطةِ الشاشة ويفتحُ البطاقةَ نفسَها لشخصٍ آخر", async ({ page, browser }) => {
    await page.goto("/");
    await enroll(page, "صاحب الرمز");
    const code = (await page.locator("#my-card .code").textContent())?.trim();
    expect(code).toMatch(/^WSL-/);
    const qr = page.locator("#my-card img.qr");
    await expect(qr).toBeVisible();
    await expect.poll(() => qr.evaluate((img: HTMLImageElement) => img.complete && img.naturalWidth > 0)).toBe(true);
    // البكسلاتُ كما تُرسَمُ على شاشةِ الجهاز (Pixel 7 · DPR 2.625)، لا نصُّ الـSVG.
    const png = PNG.sync.read(await qr.screenshot());
    const decoded = jsQR(new Uint8ClampedArray(png.data.buffer, png.data.byteOffset, png.data.byteLength), png.width, png.height);
    expect(decoded, "الرمزُ يُقرأُ من اللقطة").not.toBeNull();
    const token = (decoded as { data: string }).data;
    expect(token.split(".")).toHaveLength(4);

    // «الشاشةُ الثانية»: سياقٌ مستقلٌّ بهويّةٍ أخرى يُدخِلُ ما قرأه.
    const other = await browser.newContext({ baseURL: test.info().project.use.baseURL });
    const second = await other.newPage();
    await second.goto("/");
    await enroll(second, "القارئ");
    await second.fill("#lookup", token);
    await second.click('#lookup-form button[type="submit"]');
    await expect(second.locator("#lookup-result")).toContainText(code as string);
    // البطاقةُ العامّةُ تعرضُ الاسمَ الأوّلَ وحدَه (قاعدةُ العرضِ في Trust)، فيُطابَقُ هو.
    await expect(second.locator("#lookup-result")).toContainText("صاحب");
    await other.close();
  });

  test("أهدافُ اللمسِ ≥ 24×24 CSS px (WCAG 2.5.8)", async ({ page }) => {
    await page.goto("/");
    await enroll(page, "لمس");
    await page.fill("#circle-name", "العمل");
    await page.click('#circle-form button[type="submit"]');
    await expect(page.locator("#circles")).toContainText("العمل");
    const small = await page.evaluate(() =>
      Array.from(document.querySelectorAll<HTMLElement>("button, input, a[href], select, textarea"))
        .filter((n) => n.offsetParent !== null)
        .map((n) => ({ n, r: n.getBoundingClientRect() }))
        .filter(({ r }) => r.width < 24 || r.height < 24)
        .map(({ n, r }) => `${n.tagName.toLowerCase()} «${(n.textContent || n.id).trim()}» ${Math.round(r.width)}×${Math.round(r.height)}`),
    );
    expect(small).toEqual([]);
  });
});

test.describe("Issue #36 — (4) بدائلُ آليّةٌ لقارئِ الشاشة", () => {
  test("كلُّ حقلٍ وزرٍّ له اسمٌ يُقرأُ في شجرةِ الوصول، والحقولُ مربوطةٌ بتسمياتِها", async ({ page }) => {
    await page.goto("/");
    await enroll(page, "قارئ");
    const unnamed = await page.evaluate(() => {
      const out: string[] = [];
      for (const n of Array.from(document.querySelectorAll<HTMLElement>("button, input, select, textarea"))) {
        if (n.offsetParent === null) continue;
        const input = n as HTMLInputElement;
        const label = input.labels && input.labels.length > 0 ? Array.from(input.labels).map((l) => l.textContent ?? "").join(" ") : "";
        const name = (n.getAttribute("aria-label") ?? "") + label + (n.tagName === "BUTTON" ? n.textContent ?? "" : "");
        if (!name.trim()) out.push(`${n.tagName.toLowerCase()}#${n.id}`);
      }
      return out;
    });
    expect(unnamed).toEqual([]);
    // الأسماءُ كما يحسبُها المتصفّحُ نفسُه (شجرةُ الوصولِ الحقيقيّة، لا تقديرُ DOM).
    for (const [role, name] of [
      ["textbox", "معرّف الهويّة"],
      ["textbox", "تسجيلٌ جديد — الاسم المعروض"],
      ["textbox", "رمز وصلـة أو رمز QR"],
      ["textbox", "دائرة جديدة"],
      ["button", "استخدم"],
      ["button", "سجّلني الآن"],
      ["button", "دوّر رمز QR"],
      ["button", "اعرض البطاقة"],
      ["button", "أنشئ"],
      ["img", "رمز QR لبطاقتي"],
    ] as const) {
      await expect(page.getByRole(role, { name, exact: true })).toHaveCount(1);
    }
    // التنقّلُ بالعناوين (دوّارُ VoiceOver/قائمةُ TalkBack): مستوىً واحدٌ أعلى ثمّ الأقسامُ بالترتيب.
    const headings = await page.getByRole("heading").evaluateAll((hs) => hs.map((h) => `${h.tagName}:${(h.textContent ?? "").trim()}`));
    expect(headings).toEqual(["H1:Wasla Trust", "H2:من أنا؟", "H2:بطاقتي", "H2:من هذا؟", "H2:دوائري", "H2:تزكياتي"]);
  });

  test("«جارٍ التحديث…» يُعلَنُ مرّةً واحدةً لكلِّ تحديث ولا يُكرَّرُ في سجلِّ الرسائل", async ({ page }) => {
    await page.goto("/");
    await enroll(page, "إعلان");
    await page.evaluate(() => {
      const w = window as unknown as { __busy: string[]; __log: string[] };
      w.__busy = [];
      w.__log = [];
      const watch = (id: string, sink: string[]) =>
        new MutationObserver(() => sink.push(document.getElementById(id)?.textContent ?? "")).observe(document.getElementById(id) as Node, {
          childList: true,
          characterData: true,
          subtree: true,
        });
      watch("busy", w.__busy);
      watch("log", w.__log);
    });
    await page.click('#identity-form button[type="submit"]');
    await expect(page.locator("#busy")).toHaveText("");
    await expect(page.locator("#my-card")).toContainText("WSL-");
    const seen = await page.evaluate(() => {
      const w = window as unknown as { __busy: string[]; __log: string[] };
      return { busy: w.__busy, log: w.__log };
    });
    expect(seen.busy.filter((t) => t.includes("جارٍ"))).toHaveLength(1);
    expect(seen.log.filter((t) => t.includes("جارٍ"))).toHaveLength(0);
    // المناطقُ الحيّةُ معروفةٌ ومهذّبةٌ كلُّها (`role=status` ضمنيّاً `polite`): لا `assertive` يقطعُ القارئ.
    const live = await page.evaluate(() =>
      Array.from(document.querySelectorAll("[aria-live], [role=status], [role=alert]")).map(
        (n) => `${n.id}:${n.getAttribute("aria-live") ?? (n.getAttribute("role") === "status" ? "polite" : "assertive")}`,
      ),
    );
    expect(live.sort()).toEqual(["busy:polite", "identity-state:polite", "log:polite"]);
  });

  test("Tab يبلغُ كلَّ عنصرٍ تفاعليٍّ بالترتيبِ المرئيّ ولكلٍّ مؤشّرُ تركيزٍ ظاهر", async ({ page }) => {
    await page.goto("/");
    await enroll(page, "لوحة مفاتيح");
    // معرّفٌ ثابتٌ لعنصرٍ تفاعليّ: `id` إن وُجِد، وإلّا النموذجُ/القسمُ والوسمُ والنصّ (مكرَّرٌ في السياقين: لا eval تحتَ CSP).
    const expected = await page.evaluate(() => {
      const key = (n: HTMLElement) => n.id || `${n.closest("form")?.id ?? n.closest("section")?.getAttribute("aria-labelledby") ?? ""}>${n.tagName.toLowerCase()}:${(n.textContent ?? "").trim()}`;
      return Array.from(document.querySelectorAll<HTMLElement>("button, input, a[href], select, textarea"))
        .filter((n) => n.offsetParent !== null && !n.hasAttribute("disabled"))
        .map(key);
    });
    expect(expected.length).toBeGreaterThan(5);
    // من أوّلِ الصفحة: إعادةُ التحميلِ تُبقي الهويّةَ (localStorage) وتعيدُ نقطةَ بدءِ التنقّل.
    await page.reload();
    await expect(page.locator("#busy")).toHaveText("");
    const reached: string[] = [];
    const unseen: string[] = [];
    for (let i = 0; i < expected.length; i += 1) {
      await page.keyboard.press("Tab");
      const info = await page.evaluate(() => {
        const key = (n: HTMLElement) => n.id || `${n.closest("form")?.id ?? n.closest("section")?.getAttribute("aria-labelledby") ?? ""}>${n.tagName.toLowerCase()}:${(n.textContent ?? "").trim()}`;
        const n = document.activeElement as HTMLElement | null;
        if (!n || n === document.body) return null;
        const s = getComputedStyle(n);
        const ring = (s.outlineStyle !== "none" && parseFloat(s.outlineWidth) > 0) || s.boxShadow !== "none";
        return { id: key(n), ring };
      });
      if (!info) break;
      reached.push(info.id);
      if (!info.ring) unseen.push(info.id);
    }
    expect(reached).toEqual(expected);
    expect(unseen).toEqual([]);
  });
});
