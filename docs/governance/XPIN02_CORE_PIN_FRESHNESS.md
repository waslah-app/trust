# XPIN-02 — تنبيهُ تقادُمِ تثبيتِ CORE (تنبيهيٌّ فقط)

**الحالة:** تنبيهٌ لا بوّابة. قرارُ المالكِ 2026-12-26: «حرّاسُ XPIN-02 تنبيهيّةٌ فقط، ولا تُجعَلُ fail-closed بلا قرار».

## ما يفعلُه

`scripts/ci/core-pin-freshness-warn.sh`:
- يقرأُ `WASLA_CORE_SHA` من `.github/workflows/ci.yml`؛
- يقابلُه بـ`origin/main` في نسخةِ CORE كاملةِ التاريخ؛
- يُصدرُ `::warning::` وسطرَ حالةٍ أخيرًا؛
- **يخرجُ دائمًا بـ0**.

| الحالة | المعنى |
|---|---|
| `FRESH` | التثبيتُ = رأسُ main في CORE |
| `STALE_INTERNAL` | متأخّرٌ، ولم يتغيّر سطحُ العقدِ (`contracts` · `db` · `src/modules/*/http.ts` · `src/platform/http` · `src/platform/eventing` · `src/app.ts`) |
| `STALE_SURFACE` | متأخّرٌ وتغيّرَ سطحُ العقدِ بعدَه |
| `NOT_ON_MAIN` | التثبيتُ ليسَ سلفًا لـmain أو غيرُ موجود |
| `MISSING_PIN` | لا تثبيت، أو قيمٌ متعارضة، أو `PIN_JSON` يخالفُ ci.yml |
| `MISSING_CORE` | لا نسخةَ CORE أو المرجعُ مفقود ⇒ الطزاجةُ مجهولةٌ لا ناجحة |

السيرُ `.github/workflows/core-pin-freshness-warn.yml`:
- يعملُ يوميًّا، وبالطلب، وعلى PR يمسُّ `ci.yml`؛
- إعداداتُه `continue-on-error: true`، و`permissions: contents: read`، و`persist-credentials: false`؛
- **ليسَ سياقًا مطلوبًا**.

## الاختبار

`scripts/ci/test-core-pin-freshness-warn.sh` يبني CORE صناعيًّا، فلا شبكة. وفيه 15 حالة:
- الجديد (`FRESH`، ومعه `PIN_JSON`)؛
- القديم (`STALE_INTERNAL` و`STALE_SURFACE`)؛
- الأجنبيّ والمجهول (`NOT_ON_MAIN`)؛
- الناقص: لا ci.yml، أو لا تثبيت، أو تعارض، أو `PIN_JSON` مخالفٌ أو ناقص، أو CORE غيرُ مضبوطٍ أو غائب، أو المرجعُ مفقود.

ويُشغِّلُه `tests/tools/core-pin-freshness-warn.test.ts` (vitest، ضمنَ `npm test`)، ويُثبتُ أيضًا أنّ السيرَ تنبيهيٌّ وأنّ السكربتَ لا يخرجُ بغيرِ 0.

قياسٌ حيّ (2026-12-26)، على CORE main `b82d6b1e`:

```
xpin02: pin da9e2c5e · CORE origin/main b82d6b1e · behind=13
XPIN02_STATUS=STALE_INTERNAL
```

## ما لا يفعلُه

- لا يرفعُ التثبيت، ولا يُغيّرُ وظيفةَ `core-live` ولا فحصَ بصماتِ `contracts/core-pin.json` القائم. السيرُ يمرّرُ `PIN_JSON=contracts/core-pin.json` فيُنبِّهُ إن خالفَ `core_sha` تثبيتَ ci.yml.
- تحويلُه إلى بوّابةٍ قرارٌ مستقلٌّ للمالكِ لم يُتَّخَذ.

## بوّابةُ التوثيق في Trust

السيرُ الجديدُ غيرُ مُدرَجٍ في `tools/doc-gate/WORKFLOW_PINS.json`. وليسَ هذا التغييرُ تعديلًا لسيرٍ مثبَّت، فلا يلزمُه إجراءُ الطلبَين. ويبقى خاضعًا للتحقّقِ الساكنِ في `integrity.mjs`:
- لا اسمَ وظيفةٍ ينتحلُ فحصًا محميًّا؛
- لا صلاحيّةَ `checks`/`statuses: write`؛
- كلُّ إجراءٍ مثبَّتٌ على SHA كامل.
