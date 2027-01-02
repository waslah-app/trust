# فرز إنذارات CodeQL على محرّك doc-gate — `waslah-app/trust` (2027-01-02)

**النطاق:** إنذارات `tools/doc-gate/doc-gate.mjs` وحدها، على `main` وعلى رأس طلب نقل المحرّك. بقيّة الإنذارات في `CODEQL_TRIAGE_2027-01-01.md` إن وُجد.
**المصدر:** توجيه المنفّذ 2027-01-02، المهمة 1، ومراجعة skyosv10-art بالتاريخ نفسه. قرار المالك في الجلسة نفسها: **المسار (ب)، إصلاح برمجي في Core** (core#222 ثم core#223، المحرك 1.1.1).
**المنهج:** قُرئت الشيفرة عند كل موضع، ولم يُنسخ حكم Core دون فحص. كل حكم معه اقتباس أو مخرج أمر.

## لماذا لم يُتبنَّ حكم Core («إيجابي كاذب») كما هو

التوجيه يشترط إثبات أن المضيف ثابت `api.github.com` قبل رفض `js/file-access-to-http`. على بايتات 1.1.0 (`bf4aa77b…`) هذا **لا يثبت**:

```js
// 1.1.0 — fetchAllPages
const res = await fetchImpl(next, { headers: { authorization: `Bearer ${token}`, ... } });
...
next = nextLink(res.headers?.get?.("link"));   // أي رابط، بلا فحص مضيف
```

مسبار (FACT، محليًا، Node 20.20.2): الصفحة الأولى تعيد `Link: <https://evil.example/x?page=2>; rel="next"`.

```
1.1.0 {"items":[]} [ 'https://api.github.com/x?page=1 auth=Bearer SECRET', 'https://evil.example/x?page=2 auth=Bearer SECRET' ]
1.1.1 {"error":"رابط خارج https://api.github.com — لا يُرسل الرمز"} [ 'https://api.github.com/x?page=1 auth=Bearer SECRET' ]
```

## الإنذارات

| # | القاعدة | الموضع (1.1.0) | الحكم | الدليل | الإجراء |
| --- | --- | --- | --- | --- | --- |
| [1](https://github.com/waslah-app/trust/security/code-scanning/1) | `js/regex-injection` | `doc-gate.mjs:234` (محرك 1.0.x على `main`) | صحيح | `--pr` يدخل `new RegExp` بلا تحقق على 1.0.x. | يُغلق بنقل 1.1.1 إلى `main`. |
| [9](https://github.com/waslah-app/trust/security/code-scanning/9) | `js/regex-injection` | `doc-gate.mjs:236` | إيجابي كاذب على 1.1.0، **والمصدر أُزيل في 1.1.1** | 1.1.0 يفحص `^[1-9][0-9]*$` قبل `new RegExp`. 1.1.1 لا يبني `RegExp` من `--pr` أصلًا: `const mentionsPr = mentionsPrNumber(entry, ctx.prNumber);` (:235)، وهو بحث `indexOf`. | لا رفض. يُتحقق من إغلاقه بتحليل الرأس بعد النقل. |
| [10](https://github.com/waslah-app/trust/security/code-scanning/10) | `js/file-access-to-http` | `doc-gate.mjs:378` | **صحيح، منخفض** | المسبار أعلاه: الرمز يُرسل إلى مضيف الصفحة التالية أيًّا كان. الخطورة منخفضة لأن الترويسة تأتي من GitHub عبر TLS. 1.1.1: `if (!isGitHubApiUrl(next)) return { error: ... };` (:401) قبل `fetchImpl` (:402)، و`isGitHubApiUrl` يشترط `origin === "https://api.github.com"` بلا بيانات دخول. | لا رفض على 1.1.0. إن بقي الإنذار على 1.1.1 (مصدر البيانات ملف الحدث)، يُرفض `false positive` بالدليل: الأصل مفحوص قبل كل طلب. |
| [11](https://github.com/waslah-app/trust/security/code-scanning/11) | `js/file-access-to-http` | `doc-gate.mjs:401` | إيجابي كاذب | `headArrival` يبني الرابط حرفيًا: ``fetchImpl(`https://api.github.com/repos/${repo}/commits/${head}/check-suites?per_page=100`, ...)`` (:425 في 1.1.1). المضيف ثابت، و`GET` فقط، ولا يُرسل محتوى ملف. | رفض `false positive` إن بقي على 1.1.1. |


## نتيجة التحليل على رأس 1.1.1 (FACT، 2027-01-02)

قراءة `code-scanning/alerts/<n>/instances` بعد تحليل CodeQL للرأس `fa6991ee`:

| # | المرجع | الحالة | الموضع |
| --- | --- | --- | --- |
| [9](https://github.com/waslah-app/trust/security/code-scanning/9) | `refs/pull/151/merge` @ `c66ebc75` | `fixed` | `doc-gate.mjs:236` |
| [10](https://github.com/waslah-app/trust/security/code-scanning/10) | `refs/pull/151/merge` @ `8ca48700` | `open` | `doc-gate.mjs:402` |
| [11](https://github.com/waslah-app/trust/security/code-scanning/11) | `refs/pull/151/merge` @ `8ca48700` | `open` | `doc-gate.mjs:425` |

- `js/regex-injection` (#9) أُغلق على 1.1.1 (`fixed`). حذف `RegExp` يكفي.
- `js/file-access-to-http` (#10، #11) باقيان. كما توقّع هذا السجل: المحلِّل يتتبّع بيانات ملف الحدث إلى `fetchImpl` ولا يعدّ `isGitHubApiUrl` حارسًا.
- القرار: يُرفض كلٌّ منهما `false positive` مع إحالة إلى هذا الملف. السبب: السطر `:402` لا يُنفَّذ إلا بعد `isGitHubApiUrl(next)` (الأصل `https://api.github.com` حصرًا)، والسطر `:425` رابطه حرفي على المضيف نفسه. نصّ الرفض يحيل إلى هذا القسم.

## ما بقي

- يُسجَّل هنا بعد تحليل CodeQL للرأس النهائي: أي إنذار أُغلق آليًا، وأيها رُفض، مع رقم الرفض. **NOT VERIFIED** حتى ذلك الحين.
- ملاحظة مستقلة: `integrity.mjs` (`paged`) يتبع `Link: rel="next"` بلا فحص مضيف ويتوقف صامتًا بعد 20 صفحة ([core#224](https://github.com/waslah-app/core/issues/224)). لا يعالَج في هذا الطلب.

