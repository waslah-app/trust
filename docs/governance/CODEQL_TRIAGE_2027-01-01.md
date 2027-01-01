# فرز إنذارات CodeQL — `waslah-app/trust` (2027-01-01)

**المصدر:** توجيه الجولة 13، المرحلة C، الخطوة 9 (يحلّ، لهذا المستودع، محلّ market#131). كل إنذار إمّا صحيح
فيُصلح بطلب صغير مع اختبار ارتداد، وإمّا إيجابي كاذب فيُرفض عبر الواجهة بسبب وتعليق يحيل إلى هذا الملف.
**اللقطة:** `GET /repos/waslah-app/trust/code-scanning/alerts?state=open`، قُرئت 2027-01-01: 6 إنذارات مفتوحة
(2 عالية، 4 متوسطة) على `main` عند `3f2f3764c9a637f08bcb2b93d699aad1bcfbe7da`. كلها في `tools/doc-gate/`.

## المحرك مشترك

- `tools/doc-gate/doc-gate.mjs` هنا مطابق بايتًا لنسخة Core (sha256 `64ded7582f437a74…`، المحرك 1.0.0)، فالأحكام على
  سطوره هي أحكام `waslah-app/core` نفسها في `docs/governance/CODEQL_TRIAGE_2027-01-01.md` هناك (core#220).
- `tools/doc-gate/integrity.mjs` هنا نسخة Trust (`92cad2940c49b0f4…`)، فقُرئ موضعاه (#6، #8) مستقلَّين.

## الملخّص

| الحكم | العدد | الإجراء |
| --- | --- | --- |
| صحيح | 1 (#1) | نسخ المحرك 1.1.0 من Core (بعد دمج core#216) بطلبين: تثبيت البصمات ثم البايتات |
| إيجابي كاذب | 5 (#2، #5، #6، #7، #8) | رفض `false positive` |
| **المجموع** | **6** | |

## الإنذارات

| # | القاعدة | الموقع | الحكم | الدليل والإجراء |
| --- | --- | --- | --- | --- |
| [1](https://github.com/waslah-app/trust/security/code-scanning/1) | `js/regex-injection` | `tools/doc-gate/doc-gate.mjs:234` | صحيح | `--pr` يدخل ``new RegExp(`#${prNumber}\b`)`` دون تحقّق (نظير core #2). الإصلاح في المحرك 1.1.0: `--pr` عدد صحيح موجب وإلا الرمز 2. يبقى مفتوحًا حتى يُنسخ المحرك إلى Trust. |
| [2](https://github.com/waslah-app/trust/security/code-scanning/2) | `js/incomplete-multi-character-sanitization` | `tools/doc-gate/doc-gate.mjs:98` | إيجابي كاذب | `parseDeclaration` يحذف تعليقات HTML من كتلة doc-gate ليقرأ الحقول بتعابير ثابتة. لا يُعرض الناتج HTML، وكاتب الجسم يملك الحقول أصلًا، فلا صلاحية تُكتسب. |
| [5](https://github.com/waslah-app/trust/security/code-scanning/5) | `js/file-access-to-http` | `tools/doc-gate/doc-gate.mjs:351` | إيجابي كاذب | `labelActor` يطلب `https://api.github.com/repos/<repo>/issues/<pr>/events` فقط؛ القيمتان من ملف حدث المشغّل. |
| [6](https://github.com/waslah-app/trust/security/code-scanning/6) | `js/file-access-to-http` | `tools/doc-gate/integrity.mjs:815` | إيجابي كاذب | `api()` تُستدعى بمسارات `/repos/...` على `api.github.com` (الأسطر 889، 916، 1050)، أو بعنوان `rel="next"` من ترويسة `Link` التي أعادتها GitHub (السطر 838). |
| [7](https://github.com/waslah-app/trust/security/code-scanning/7) | `js/http-to-file-access` | `tools/doc-gate/doc-gate.mjs:402` | إيجابي كاذب | الكتابة إلى `GITHUB_STEP_SUMMARY` الذي يحدّده المشغّل، بنصّ النتيجة داخل كتلة شيفرة. لا تنفيذ للمحتوى. |
| [8](https://github.com/waslah-app/trust/security/code-scanning/8) | `js/http-to-file-access` | `tools/doc-gate/integrity.mjs:958` | إيجابي كاذب | مثل #7 لتقرير `doc-gate-integrity` (`appendFileSync(process.env.GITHUB_STEP_SUMMARY, …)`). |

## ما بقي

- #1 يُغلق بطلبي نسخ المحرك 1.1.0 إلى Trust بعد دمج core#216 (مع `ENGINE.sha256` و`WORKFLOW_PINS.json`).
