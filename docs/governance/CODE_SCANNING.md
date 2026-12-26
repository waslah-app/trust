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
