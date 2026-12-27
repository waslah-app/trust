# فحص الشيفرة بـCodeQL — `waslah-app/trust`

**المصدر:** توجيه المالك 2026-12-26، البند الرابع (CodeQL في PR منفصل).
**سير العمل:** `.github/workflows/codeql.yml`.

## ما يُفحص

| اللغة (CodeQL) | وضع البناء | السبب |
| --- | --- | --- |
| `actions` | `none` | موجودة فعليًا في المستودع (`GET /repos/waslah-app/trust/code-scanning/default-setup` → `languages`، مقروء 2026-12-26) |
| `javascript-typescript` | `none` | موجودة فعليًا في المستودع (`GET /repos/waslah-app/trust/code-scanning/default-setup` → `languages`، مقروء 2026-12-26) |

مجموعة الاستعلامات: `security-extended`. لا يُستبعد أي مسار ولا تُخفى أي نتيجة في سير العمل. فرز النتائج يتم في
GitHub Security (`/security/code-scanning`) وكل إغلاق لتنبيه يُوثَّق بسببه هناك.

## ما لا يُفحص ولماذا

- **Dart (Flutter):** لا يدعمه CodeQL.
- **Kotlin وSwift وC/C++ وObjective-C:** الملفات الوحيدة منها قوالب تشغيل Flutter المولَّدة تحت `apps/flutter/trust_app/{android,ios,macos,linux,windows}` (24 ملفًا، لا منطق للمنتج). تحليلها يحتاج بناءً أصليًا لكل منصة، فهو مؤجَّل ومُعلن هنا وليس مخفيًا. يُعاد النظر فيه عند ظهور شيفرة أصلية مكتوبة يدويًا.

## التشغيل والصلاحيات

- يعمل على كل PR إلى `main`، وعلى كل دفع إلى `main`، وأسبوعيًا (الاثنين 03:17 UTC) لالتقاط الاستعلامات الجديدة.
- `permissions: {}` على مستوى سير العمل. مهمة التحليل وحدها تأخذ `contents: read` و`security-events: write`
  (لرفع SARIF). لا `checks: write` ولا `statuses: write` ولا أسرار.
- الأفعال مثبتة على SHA كامل: `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1` (v7.0.1)
  و`github/codeql-action/{init,analyze}@536ab0cf61cdc964bbc218ac93b5274e7c297b2c` (v4.39.7).
- `persist-credentials: false` في الاستنساخ.

## ما لا يثبته وجود هذا الملف

وجود سير العمل ليس دليلًا على أن الفحص يعمل. الدليل هو تحليل فعلي ظاهر في
`GET /repos/waslah-app/trust/code-scanning/analyses` لكل لغة أعلاه، على `refs/heads/main` بعد الدمج.
CodeQL ليس فحصًا مطلوبًا (Required Check) في الـruleset. إضافته إلى الفحوص المطلوبة قرار منفصل.

## فرز التنبيهات

### #3 و#4 — `js/request-forgery` (حرج) في `tests/core-live/` — 2026-12-27

| التنبيه | الموضع على `cdab28ba` | الخادم |
| --- | --- | --- |
| #3 | `tests/core-live/identity-events.test.ts:152` | tap بـhttps أمام Trust، يستمع على `127.0.0.1:CORE_LIVE_RECEIVER_PORT` |
| #4 | `tests/core-live/real-core.test.ts:212` | proxy يعيد كتابة جواب CORE، يستمع على `127.0.0.1:<منفذ عشوائي>` |

**الحكم: تدفّق حقيقي، أثره العملي منخفض، وأُصلح (لم يُغلق كإيجابية كاذبة).**

- **FACT (مقيس محليًا، Node 20.20.2):** المصدر هو `req.url` لخادم اختبار محلي. الشيفرة كانت تمرّر
  `new URL(req.url ?? "/", base)` إلى `http.request`. حين يكون الهدف بصيغة مطلقة (`http://evil.example/x`، وخادم
  Node يمرّرها في `req.url` كما هي) أو يبدأ بـ`//` أو `/\`، يتجاهل `new URL` الأساس ويذهب الطلب إلى مضيف آخر. أرسلت
  `GET http://evil.example/x` و`GET //evil.example/x` إلى خادم `node:http` على loopback، وكان المضيف الناتج
  `evil.example` في الحالتين.
- **FACT:** الخادمان يستمعان على `127.0.0.1` وحده، ويعملان داخل وظيفة `core-live` في CI فقط، وتستمر مدتهما بمدة
  الاختبار.
- **HYPOTHESIS:** لا يصل إليهما إلا عملية على المشغّل نفسه أثناء الاختبار، فالخطر العملي منخفض. لم أختبر هجومًا من
  خارج المشغّل (NOT TESTED).
- **الإصلاح:** `tests/core-live/origin-form.ts`. المضيف والمنفذ يُؤخذان من الأساس الثابت وحده، ولا يُقبل من الطلب إلا
  مسار بصيغة origin-form (`/…`، لا `//` ولا `\` ولا فراغ). غير ذلك يُرفض بـ`400`.
- **إثبات أن الفحص يفشل عند الخطأ:** `tests/core-live/origin-form.test.ts` (10 حالات، تجري بلا بيئة CORE). نزعت شرط
  الرفض فشلت 7 حالات من 10، وأعدته فنجحت كلها.
- **FACT (قبل الدمج):** القياس على المرجع `refs/pull/137/merge`، أي التزام الدمج `3209327d`. عليه تحليلان:
  `2495759746` (`javascript-typescript`) و`2495758180` (`actions`)، وكلاهما `results_count: 0`.
  `GET /code-scanning/alerts/{3,4}/instances?ref=refs/pull/137/merge` أعاد صفر نتائج. أما `refs/pull/137/head` فلا تحليل
  عليه إطلاقًا (`analyses?ref=refs/pull/137/head` يعيد قائمة فارغة). هذا تصحيح المراجع في 2026-12-27.
- **FACT (بعد الدمج، 2026-12-27):** trust#137 دُمج في `fed0bb66`. التحليل `2495806544` (`javascript-typescript`) على
  `refs/heads/main` عند `fed0bb66` نتيجته `results_count: 6`، بعد أن كانت 8 في التحليل `2495427764` على `cdab28ba`.
  التنبيهان #3 و#4 حالتهما `fixed`، و`fixed_at` = `2026-12-27T19:58:43Z`. بعدها صارت تنبيهات Trust المفتوحة 6: عاليان
  وأربعة متوسطة، ولا تنبيه حرج.
