# نموذجُ بياناتِ Trust وملكيّتُها

> **القاعدة:** Trust يملكُ قاعدتَه وحدَه (`DATABASE_URL` الخاصّ به). لا جدولَ هنا يقرأُ قاعدةَ غيرِه، ولا مفتاحَ أجنبيّاً
> إلى نظامٍ آخر. الهجراتُ في `migrations/NNNN_*.sql`، ويطبّقُها `scripts/db-migrate.mjs` ببصمةٍ لكلِّ ملفّ.

## ١. الجداول (عندَ `0008_outbox_delivery.sql`)

| الجدول | المالك | المصدر | ما فيه |
| --- | --- | --- | --- |
| `trust_person` | **إسقاطٌ** لهويّةِ Core | Core (بعقدٍ مقترَح — `docs/EVENTS.md`)؛ وفي التطويرِ `POST /v1/dev/enrollments` | `identity_id` (UUID من Core)، `wasla_code`، اسمُ العرض (`full_name`)، `qr_token_version`، **`identity_verified`** (منطقيّ، الافتراضيّ `false`، من `core.identity.verified`)، `erased_at`، `is_blocked`، `is_staff` |
| `network_relationships` | Trust | المستخدم | حفظ/تقييد/حظر، باتّجاهٍ واحد |
| `circles` | Trust | المستخدم | دائرةٌ شخصيّة (`personal_group`) باسمٍ 1–40 محرفاً |
| `circle_members` | Trust | المستخدم | دعوةٌ (`invited` بمهلة) أو عضويّة (`active`)، وسياسةُ الإشعار |
| `circle_consent_log` | Trust | النظام | سجلٌّ إلحاقيٌّ لكلِّ فعلِ موافقة؛ ويحسبُ حدَّ الدعواتِ اليوميّ |
| `network_endorsements` | Trust | المستخدم | موافقةُ المزكّي وموافقةُ صاحبِ الملفّ، كلٌّ بسحبِها |
| `trust_engagement` | — | Move (حدثٌ لم يُعرَّف) | **خارجَ الـMVP**؛ يبقى فارغاً، ولا يُقرأُ في الـMVP |
| `wasla_code_tombstones` | Trust | النظام | رمزٌ ممحوٌّ لا يُعادُ إصدارُه |
| `trust_inbound_event` | Trust | Core (`core.identity.verified` v1، TR-7) | **صندوقُ الوارد**: صفٌّ واحدٌ لكلِّ `event_id` (مفتاحٌ أساسيّ)، ونوعُه وإصدارُه و`entity_id` و`occurred_at` و`body_sha256` (بصمةُ البايتاتِ الموقَّعةِ لا الجسم، لتمييزِ التكرارِ من تبديلِ حدثٍ مسجَّل) و`outcome` (`applied`/`stale`) |
| `trust_identity_verification` | **إسقاطٌ** لما أعلنَه Core | Core (`core.identity.verified` v1) | حالةُ التوثيقِ الدائمة لكلِّ `identity_id`: `principal_id`، `status` (مفردةٌ مغلقة: `verified`)، `channel_type`، `verified_at`، `source_event_id` (مفتاحٌ أجنبيٌّ إلى `trust_inbound_event`)، `source_occurred_at` (للترتيب). **بلا مفتاحٍ أجنبيٍّ إلى `trust_person`**: الحدثُ يصلُ عندَ إنشاءِ الهويّةِ في Core وقد يسبقُ وجودَ الشخصِ في Trust؛ والمشغّلُ `trust_person_verification_from_core` (قبلَ الإدراج) يعطي الشخصَ الذي يصلُ لاحقاً حالتَه |
| `trust_account` | Trust | تسجيلٌ أصيل (TR-8) | حسابُ Trust أصيل: `account_id` (UUID)، `email` موحَّدٌ فريد، `password_hash` بصيغةِ `scrypt$N$r$p$salt$hash`، `role` (`member`/`reviewer`/`admin`)، `status` (`active`/`suspended`)، وطابعا الإنشاءِ والتحديث. **لا `identity_id` ولا مفتاحَ أجنبيَّ إلى `trust_person`** |
| `trust_account_session` | Trust | النظام (TR-8) | جلسةُ حسابٍ: `token_hash` (sha256 للرمزِ المعتمِ وحدَه، فريد)، `created_at`، `expires_at`، و`revoked_at`. قيدُ عمرٍ صريحٌ يمنعُ جلسةً تنتهي قبلَ أن تبدأ. **منذ 2026-12-16 (F-T01)** إيقافُ الحسابِ يضبطُ `revoked_at` لكلِّ جلساتِه الحيّةِ في المعاملةِ نفسِها، فلا تعودُ بإعادةِ التفعيل |
| `trust_account_recovery_token` | Trust | النظام (TR-8) | رمزُ استعادةِ وصولٍ لمرّةٍ واحدة: تجزئةُ الرمزِ وحدَها، وسقفُ عمر، و`used_at` يُمنعُ به إعادةُ الاستعمال. **منذ 2026-12-13** الاستعادةُ الناجحةُ وتغييرُ كلمةِ المرورِ يضبطانِ `used_at` لكلِّ رمزٍ معلَّقٍ للحسابِ في المعاملةِ نفسِها، ورمزُ حسابٍ موقوفٍ يُستهلَكُ ولا يغيّرُ كلمةَ المرور؛ و**منذ 2026-12-16** الإيقافُ نفسُه يضبطُ `used_at` لكلِّ رمزٍ معلَّق |
| `trust_auth_attempt` | Trust | النظام (TR-8) | محاولاتُ دخولٍ واستعادةٍ وتسجيل: `scope` (`login`/`recovery` مفتاحُهما sha256 للبريد؛ و`login_client`/`register_client` منذ `0005` مفتاحُهما sha256 لعنوانِ العميل)، و`key_hash` (تجزئةٌ لا البريدُ ولا العنوانُ نفسُه)، و`account_id` (يصيرُ `null` بحذفِ الحساب)، و`result` (`failed`/`succeeded`/`blocked`)، و`created_at` أساسُ النافذةِ الزمنيّةِ لحدِّ التخمين. **منذ 2026-12-13** يُدرَجُ الصفُّ **قبلَ** التحقّقِ تحتَ قفلٍ استشاريٍّ على `(scope, key_hash)` بنتيجةِ `failed` (حجزٌ تشاؤميّ)، ثمّ يُحدَّثُ `result` و`account_id` بنتيجةِ المحاولة؛ لا هجرةَ جديدة العدُّ بلا تصفيةٍ (الاستعادة، تسجيلُ العميل) لا يشملُ `blocked` (2026-12-13). |
| `trust_account_audit` | Trust | النظام (TR-8) | سجلُّ تدقيقِ الحساباتِ إلحاقيٌّ فقط: `event` بمفرداتٍ مغلقة (`account.*`/`session.*`/`login.*`/`recovery.*`)، و`account_id` و`actor_account_id`، و`detail` ≤ 200، و`created_at`. مشغّلٌ يرفضُ `update` و`delete`. لا كلمةَ مرورٍ ولا رمزَ جلسةٍ فيه |
| `trust_verification_case` | Trust | الحساب والمراجع (TR-9) | قضيّةُ تحقّق: `kind` (`account`/`identity`/`provider`)، `status` بآلةٍ مغلقة، `version`، `evidence` (نوعُ الوثيقة، البلد، آخرُ أربع — **لا رقمَ كاملاً**)، مرجعُ المزوّدِ ونتيجتُه، الإسناد، طلبُ المعلومات ومهلتُه، القرار، صلاحيّةُ الموافقة، الإبطال، `evidence_purged_at` و`erased_at`. مفاتيحُ أجنبيّةٌ إلى `trust_account` |
| `trust_verification_decision` | Trust | النظام (TR-9) | سجلُّ قراراتٍ إلحاقيٌّ بسلسلةِ تجزئة (`seq`، `prev_hash` فريد، `entry_hash`)؛ رموزُ أسبابٍ فقط |
| `trust_verification_access` | Trust | النظام (TR-9) | سجلُّ الوصولِ الحسّاس: مَن قرأَ دليلَ مَن، ولأيِّ غرض (`review`/`subject_self`/`admin_audit`/`erasure`)، وأيَّ حقول |
| `trust_contact_otp` | Trust | النظام (TR-10) | رمزُ توثيقِ قناةٍ لمرّةٍ واحدة: `channel` (`email`/`phone`)، الوجهةُ الموحَّدةُ وتجزئتُها وتلميحُها، `code_hash` (HMAC، لا الرمز)، `attempts ≤ max_attempts`، `expires_at` (≤ ساعة)، و`consumed_at` أو `voided_at` |
| `trust_contact_channel` | Trust | النظام (TR-10) | القناةُ الموثَّقةُ لكلِّ `(account_id, channel)`: الوجهةُ وتلميحُها و`verified_at` والرمزُ الذي وثّقَها |
| `trust_core_link` | Trust | Core (TR-10، `POST /v1/account-links`) | حالةُ الربطِ في Core لكلِّ حساب: `linked`/`conflict`، `account_link_id` أو `review_case_id`، ونسخةُ آخرِ قراءةٍ للقضيّة (`last_case`) وزمنُها — **بلا معرّفِ هويّةٍ من Core** |
| `trust_outbox` | Trust | النظام (TR-10) | **صندوقُ الصادر**: `event_id`، `event_type`، `version`، `entity_id`، `occurred_at`، `envelope` (jsonb)، `published_at`، و`seq` (هويّةٌ مولَّدة، منذ `0008`) |
| `trust_outbox_delivery` | Trust | النظام (ناقلُ الصادر، `0008`) | حالةُ تسليمِ كلِّ حدثٍ جرّبَه الناقل: `attempts`، `last_attempt_at`، `next_attempt_at`، `last_outcome` (`retry`/`refused`/`rejected`/`delivered`)، `last_status` (رمزُ HTTP فقط، لا جسم)، `dead_at` |
| `trust_outbox_requeue` | Trust | المشغّل (`ops:outbox-requeue`، `0009`) | سجلٌّ إلحاقيٌّ لإعادةِ جدولةِ حدثٍ ميّت: `event_id`، `requested_at`، `actor`، `reason`، `attempts_at_requeue`، `dead_at_requeue` |
| `trust_schema_migrations` | Trust | `scripts/db-migrate.mjs` | رقمُ الهجرةِ واسمُها وبصمتُها `sha256`؛ تعديلُ هجرةٍ مطبَّقةٍ يُرفَض |

## ٢. أعمدةٌ موروثةٌ من Move أُزيلَت (H-3، TR-2)

`0002_neutral_person.sql` حذفَ من `trust_person`: `role` (`rider`/`driver`)، `driver_verified`، `vehicle_type`، `rating_average`،
`rating_count`، `city_id`، `city_name_ar`، `city_name_en` — هذه حقائقُ Move، ونسخُها هنا كان يجعلُ Trust مالكاً ثانياً لكلماتٍ لا يعرّفُها.
وأضافَ مكانَها `identity_verified`. لم تُعدَّلْ `0001` (الهجرةُ المطبَّقةُ ثابتة، وبصمتُها تُفحَص)، ولا بياناتَ فُقِدَت: لم تُطبَّقْ `0001`
على أيِّ بيئةٍ مشتركة. يُثبتُ `tests/pg/schema.test.ts` الأعمدةَ الباقيةَ بالترتيب وغيابَ المحذوفة. ولا تراجعَ آليّاً: المفرداتُ المحذوفةُ لا تعودُ.

### ١.١ `0003_core_identity_inbox.sql` (TR-7)

أضافَ الجدولينِ والمشغّلَ أعلاه، ولم يمسَّ `0001`/`0002`. `trust_person.identity_verified` يبقى الإسقاطَ الذي تقرؤه
البطاقة، ويُحدَّثُ في معاملةِ الحدثِ نفسِها (`applyIdentityVerified` في `src/trust/store/pg.ts`: قفلٌ استشاريٌّ على
الهويّة، ثمّ فحصُ الصندوق، ثمّ الإدراج، ثمّ الحالة، ثمّ الإسقاط — أو لا شيء). لا تراجعَ آليّ: حذفُ الجدولينِ يُسقطُ
سجلَّ ما سلّمَه Core. يُثبتُ `tests/pg/schema.test.ts` تفرّدَ `event_id` والمفردةَ المغلقةَ والمشغّل.

**حقُّ الوصول:** `me` في المخزنين يقرأُ `trust_identity_verification` بربطٍ يساريّ، فيشملُ `GET /v1/me/export` الحالةَ
والقناةَ وتاريخَ التوثيق — ما تحفظُه Trust عن الشخصِ يُصدَّرُ له. `principal_id` يبقى في الجدولِ لمطابقةِ ما أعلنَه Core
ولا يُصدَّر؛ و`trust_inbound_event` سجلٌّ تشغيليٌّ لا يحملُ بياناتٍ شخصيّةً غيرَ `entity_id` وبصمةِ الجسم.

### ١.٢ `0004_native_accounts.sql` (TR-8)

أضافَ الجداولَ الخمسةَ أعلاه، ولم يمسَّ `0001`–`0003`. الحسابُ الأصيلُ مستقلٌّ عن Core: **لا عمودَ `identity_id`
في أيِّ جدولٍ هنا ولا مفتاحَ أجنبيَّ إلى `trust_person`**، فلا ربطَ ضمنيّاً ولا صريحاً بينَ الحسابِ وهويّةِ Core.
القاعدةُ تفرضُ ما تفرضُه الشيفرة: بريدٌ موحَّدٌ (`email = lower(btrim(email))`)، وتجزئةُ `scrypt` بصيغتِها،
ودورٌ وحالةٌ من مفرداتٍ مغلقة، وتجزئةُ رمزٍ ستَّ عشريّةً بطولِ 64. الجلسةُ والاستعادةُ لا تُحفَظُ إلّا مجزّأتَيهما،
فقراءةُ القاعدةِ لا تمنحُ جلسةً عاملة. و`trust_account_audit` يُنفِّذُ الإلحاقيّةَ بمشغّلٍ يرفضُ التعديلَ والحذفَ
(بخلافِ `circle_consent_log` الذي يحرسُه تعليقٌ فقط)، فلا يُعادُ كتابةُ تاريخِ الحسابات.

المخزنانِ ينفّذانِ `AccountStore` نفسَه: `src/trust/store/memory.ts` و`src/trust/store/pg.ts`؛ عملياتُ الكتابةِ في
PostgreSQL كلُّها داخلَ `tx`، واستعادةُ الوصولِ تستهلكُ الرمزَ وتغيّرُ كلمةَ المرورِ وتُبطلُ كلَّ الجلساتِ في معاملةٍ
واحدةٍ فلا يبقى نصفُ تغيير. لا تراجعَ آليّ: حذفُ الجداولِ يُسقطُ الحساباتِ وجلساتِها وسجلَّ تدقيقِها.

### ١.٣ `0005_account_hardening.sql` (TR-8 تكميل، 2026-12-12)

يوسّعُ قيدَ `trust_auth_attempt.scope` بنطاقين: `login_client` و`register_client` (حدُّ العميلِ فوقَ حدِّ البريد)؛
لا يمسُّ `0004` ولا يُفقِدُ صفّاً لأنّ القيدَ يتّسعُ. لا تراجعَ آليّ (التضييقُ يُسقِطُ صفوفَ النطاقينِ الجديدين).

**الشخصُ يولدُ مع الحساب (تغييرُ سلوكٍ بلا هجرة):** `register` يُدرِجُ في المعاملةِ نفسِها صفَّ `trust_person`
بـ`identity_id = account_id` و`wasla_code` جديدٍ لم يُدفَن (يحترمُ `wasla_code_tombstones`) و`full_name` من
`display_name` أو `null`. جداولُ الحساباتِ ما زالت بلا `identity_id` وبلا مفتاحٍ أجنبيٍّ إلى `trust_person`؛ الاتّجاهُ
واحد: الشخصُ مفتاحُه معرّفُ الحساب. في وضعِ Core الإرثيِّ يبقى `identity_id` معرّفَ هويّةِ Core كما كان، ولا يتقاطعُ
الفضاءانِ لأنّهما UUID عشوائيّة. ربطُ الحسابِ بهويّةِ Core المركزيّةِ (TR-10) يمرُّ عبرَ `POST /v1/account-links` في
Core وحدَه، لا عبرَ هذا العمود.

### ١.٤ `0006_verification.sql` (TR-9، 2026-12-13)

ثلاثةُ جداولَ جديدة (أعلاه) ودالّتان ومشغّلات؛ لا يمسُّ جدولاً قائماً. القواعدُ التي تفرضُها القاعدةُ نفسُها
(فلا يتجاوزُها كاتبٌ يتخطّى الخدمة):

- `trust_verification_case_guard` (قبلَ `update`/`delete`): لا حذف؛ `case_id`/`subject_account_id`/`kind`/`opened_at`
  ثابتة؛ `version` يزيدُ واحداً بالضبط؛ تغيّرُ الحالةِ (أو إعادةُ الإسنادِ داخلَ `in_review`) يمرُّ بـ
  `trust_verification_transition_allowed(old, new)` — الجدولُ نفسُه في `src/verification/model.ts`؛ تحديثٌ بلا انتقالٍ
  لا يغيّرُ إلّا الدليلَ (إلى `null`) وتاريخَي المحو؛ القرارُ والإبطالُ ونتيجةُ المزوّدِ تُكتَبُ مرّة؛ الدليلُ لا يُستبدَلُ
  والممحوُّ لا يعود.
- قيودُ `check`: لا مراجعةَ للنفس (`decided_by`، `assigned_reviewer_id`)، شكلُ القرار (صاحبُه إلزاميٌّ إلّا موافقةَ
  `account` الآليّةَ بسببِ `channel_verified`)، الموافقةُ بتاريخِ انتهاء، الإبطالُ بصاحبِه وسببِه.
- فهرسٌ فريدٌ جزئيّ: قضيّةٌ حيّةٌ أو موافَقةٌ واحدةٌ لكلِّ `(subject_account_id, kind)`؛ وفريدٌ لـ`(provider, provider_ref)`.
- سجلّا القراراتِ والوصول: مشغّلاتٌ ترفضُ `update`/`delete` لكلِّ صفّ و`truncate` للجدول. **بلا مفاتيحَ أجنبيّة عمداً**
  كي لا يُسقِطَ حذفُ حسابٍ سجلَّ المساءلة.
- لا تراجعَ آليّ: إسقاطُ الجداولِ يُفقِدُ سجلَّ المساءلة؛ التراجعُ قرارُ مالكٍ بنسخةٍ احتياطيّة.

### ١.٥ `0007_contact_channels.sql` (TR-10، 2026-12-13)

أربعةُ جداولَ جديدة (أعلاه) ومشغّلات؛ لا يمسُّ جدولاً قائماً. ما تفرضُه القاعدةُ نفسُها:

- `trust_contact_otp_guard`: لا حذف؛ الهويّةُ والوجهةُ و`code_hash` و`max_attempts` والأزمنةُ ثابتة؛ `attempts` يزيدُ
  واحداً بالضبطِ أو يبقى؛ `consumed_at` لا يُكتَبُ إلّا مع محاولة؛ الاستهلاكُ والإبطالُ نهائيّان (لا إحياءَ لرمز).
- فهرسٌ فريدٌ جزئيّ `trust_contact_otp_one_live`: رمزٌ حيٌّ واحدٌ لكلِّ `(account_id, channel)`.
- `trust_core_link`: قيدٌ يمنعُ `identity_id` في `last_case`، ويربطُ الحالةَ بحقولِها (`linked` ⇒ `account_link_id`).
- `trust_outbox`: لا تعديلَ إلّا كتابةَ `published_at` مرّةً واحدة، ولا `delete` ولا `truncate`.
- الكتابةُ: `src/verification/contact-pg.ts` — أقفالٌ استشاريّةٌ على (الحساب، القناة) ثمّ الوجهة عندَ الإصدار، و`for update`
  على الرمزِ عندَ المحاولة؛ و`writeTrustOutbox` داخلَ معاملةِ انتقالِ التحقّق.
- مختبَرٌ في `tests/pg/contact-integrity.test.ts` و`tests/pg/schema.test.ts` و`tests/conformance/contact-otp.test.ts`.
- لا تراجعَ آليّ (الصادرُ سجلّ)؛ التراجعُ قرارُ مالكٍ بنسخةٍ احتياطيّة.

### ١.٦ `0008_outbox_delivery.sql` (ناقلُ الصادر، 2026-12-13)

- `trust_outbox.seq bigint generated always as identity` بفهرسٍ فريد و`(entity_id, seq)`؛ الصفوفُ القائمةُ تُرقَّمُ عندَ
  الإضافة، ولا يُكتَبُ يدويّاً. مشغّلُ `trust_outbox_guard` (0007) لا يتغيّر: يبقى التحديثُ الوحيدُ ختمَ `published_at`.
- `trust_outbox_delivery` (مفتاحُه `event_id` أجنبيٌّ إلى `trust_outbox`): قيودٌ تربطُ الحالةَ بحقولِها (الميّتُ بلا موعد،
  الحيُّ غيرُ المسلَّمِ بموعد، المسلَّمُ بلا موعدٍ ولا موت). `trust_outbox_delivery_guard`: لا حذف؛ `attempts` يزيدُ واحداً
  بالضبط؛ الزمنُ لا يرجع؛ الميّتُ والمسلَّمُ نهائيّان. ولا `truncate`.
- مختبَرٌ في `tests/pg/outbox-delivery.test.ts` و`tests/pg/schema.test.ts` و`tests/conformance/outbox-relay.test.ts`.
- لا تراجعَ آليّ: `drop table trust_outbox_delivery` يُسقطُ سجلَّ المحاولات، و`alter table trust_outbox drop column seq`.

### ١.٧ `0009_outbox_requeue.sql` (إعادةُ جدولةِ الميّت، 2026-12-13)

- `trust_outbox_requeue` (مفتاحُه `event_id` أجنبيٌّ إلى `trust_outbox_delivery`): إلحاقيٌّ (لا تعديلَ ولا حذفَ ولا
  `truncate`). مشغّلُ `trust_outbox_requeue_admit` لا يقبلُ الإدراجَ إلّا لصفِّ تسليمٍ **ميّتٍ الآن**، بـ`requested_at` بعدَ
  `dead_at`، و`attempts_at_requeue`/`dead_at_requeue` مطابقَين لصفِّ التسليم، ولا طلبَ معلَّقٌ (أحدثُ من الموت). السبب 8–2000
  حرفٍ والمشغّلُ 1–200.
- `trust_outbox_delivery_guard` يُعادُ تعريفُه باستثناءٍ واحد: الميّتُ يقبلُ تحديثاً إن وُجِدَ طلبُ إعادةٍ أحدثُ من موتِه
  وأقدمُ من المحاولة. بعدَها يعيشُ أو يموتُ ثانيةً (`dead_at` أحدث ⇒ نهائيٌّ حتّى طلبٍ جديد). المسلَّمُ نهائيٌّ بلا استثناء،
  و`attempts` لا يُصفَّرُ أبداً (ميزانيّةُ الناقلِ تُحسَبُ من `attempts_at_requeue`).
- منذ `0009` يُرفَضُ `truncate trust_outbox_delivery` البسيطُ أوّلاً بالمفتاحِ الأجنبيّ، و`cascade` يبلغُ المشغّل.
- مختبَرٌ في `tests/pg/outbox-requeue.test.ts` و`tests/pg/outbox-delivery.test.ts` و`tests/pg/schema.test.ts`
  و`tests/conformance/outbox-ops.test.ts`.
- لا تراجعَ آليّ: `drop table trust_outbox_requeue` يُسقطُ سجلَّ القرارات، ويُعادُ تعريفُ مشغّلِ `0008` يدويّاً.

### ١.٨ `0010_contact_erasure.sql` (محوُ قنواتِ الاتّصال، F-13، 2026-12-15)

- `trust_contact_otp`:
  - عمودٌ جديد `destination_erased_at`.
  - `destination` و`destination_hash` صارا يقبلانِ `null`.
  - قيدُ `trust_contact_otp_erasure_ck`: إمّا صفٌّ غيرُ ممحوٍّ بوجهةٍ وتجزئة، وإمّا ممحوٌّ بلا وجهةٍ ولا تجزئة، وتلميحُه `[erased]`، وهوَ نهائيّ (مستهلَكٌ أو ملغى).
- `trust_contact_otp_guard` يُعادُ تعريفُه باستثناءٍ واحد هوَ المحو:
  - على رمزٍ نهائيٍّ فقط: محوُ رمزٍ حيٍّ مرفوض.
  - يمسُّ الوجهةَ وتجزئتَها وتلميحَها وختمَ المحوِ وحدَها، وغيرُها ⇒ «erasure clears the destination and nothing else».
  - الممحوُّ نهائيٌّ لا يُعدَّل. الحذفُ مرفوضٌ كما كان، وبقيّةُ قواعدِ `0007` حرفيّاً.
- `trust_contact_channel` بلا مشغّل، فمحوُه حذفُ صفوفِ الحساب.
- الكتابةُ: `eraseAccount` في `src/verification/contact-pg.ts`. في معاملةٍ واحدة:
  - يأخذُ أوّلاً قفلَ الإصدارِ نفسَه لكلِّ قناة، فلا يظهرُ رمزٌ حيٌّ بينَ الإلغاءِ والمحو.
  - ثمّ يُلغي الحيّ، ثمّ يمحو، ثمّ يحذفُ القنوات.
- مختبَرٌ في `tests/pg/contact-integrity.test.ts` (اختباران) و`tests/pg/schema.test.ts` و`tests/contact-http.test.ts`.
- لا تراجعَ آليّ: الوجهاتُ الممحوّةُ لا تُستعاد (هذا هوَ المقصود).

### ١.٩ `0011_truncate_guards.sql` (حارسُ `truncate`، F-17، 2026-12-15)

- دالّةٌ عامّة `trust_no_truncate()` ومشغّلُ `before truncate` على `trust_contact_otp` و`trust_verification_case` و`trust_account_audit`.
- السبب: هذه الجداولُ ترفضُ `delete`/`update` لكلِّ صفّ، لكنَّ مشغّلاتِ الصفِّ لا تعملُ مع `truncate`، و`truncate trust_account cascade` كانَ يمحوها كلَّها بصمت.
- **حدُّ نموذجِ التهديد:** الحارسُ يصدُّ الشيفرةَ والدورَ التطبيقيّ. **لا يحمي من مالكِ الجدولِ ولا من superuser**: كلاهما يستطيعُ `alter table … disable trigger` أو `session_replication_role = replica`. الحمايةُ من المالكِ تحتاجُ مرساةً خارجَ القاعدة (كـF-18 في Tools).
- مساعدُ الاختبار `truncateForTest` (`tests/pg/harness.ts`) يعطّلُ المشغّلاتِ داخلَ معاملةٍ في المخطّطِ المؤقّتِ وحدَه، وهذا يُثبتُ الحدَّ نفسَه.

### ١.١٠ `0012_otp_issue_limits.sql` (حدودُ إصدارِ OTP متعدّدةُ المستويات، F-16، 2026-12-15)

- فهرسان على `trust_contact_otp`: ‏`(account_id, created_at)` و`(account_id, destination_hash, created_at)`.
- `trust_otp_issue_source(source_hash, created_at)`: عدّادُ مصدرٍ بلا عنوانٍ ولا حسابٍ ولا وجهة. `source_hash = HMAC-SHA256(TRUST_OTP_SECRET, "otp-source:" + client)`. لا يُكتَبُ صفٌّ إلّا إن فُعِّلَ حدُّ المصدر.
- `trust_otp_limit_event(event_id, account_id → trust_account, tier, created_at)`: سجلُّ الرفضِ بلا رمزٍ ولا وجهةٍ ولا مصدر. `tier` من قائمةٍ مغلقة. يُحذَفُ مع الحسابِ في المحو، و`truncate` مرفوض.
- الأقفالُ الاستشاريّةُ بترتيبٍ ثابت: الحسابُ كلُّه ← (الحساب، القناة) ← الوجهة ← المصدر، ثمّ استعلامُ عدٍّ واحدٌ بـ`filter`.
- لا تراجعَ آليّ.

### ١.١١ `0013_core_erasure_ledger.sql` (Trust طرفاً في محوِ Core، 2026-12-16)

- رقمُه 0013 بعدَ `0011`/`0012` (Trust #92، مدموج)؛ `db-migrate` يطبّقُ المعلَّقَ بترتيبِ الاسم.
- `trust_core_erasure` (صفٌّ لكلِّ حساب): `state` ∈ `pending|retained|failed|complete`، `attempts`، `requested_at`،
  `next_attempt_at`، `completed_at`، `last_error` (رمزٌ من قائمةٍ مغلقة)، `link_ended`، ثلاثةُ عدّادات، و`retained`
  (مصفوفةُ `{identity_link_id, channel_type, reason}` بقيمٍ مغلقة — `trust_core_erasure_retained_ok()` يرفضُ أيَّ مفتاحٍ آخر).
  `reason` الذي يقبلُه المحلِّلُ اليومَ: `active_link:wasla-market|wasla-move|wasla-trust` فقط؛ سببُ الهويّةِ القديمةِ متقاعدٌ بقرارِ المالكِ §6.2
  (core#179). قيدُ الهجرة `0013` يُبقي القيمةَ القديمةَ مقبولةً لصفوفِ التاريخِ فقط، ولا يكتبُها مسارٌ جديد.
- قيود: `complete` ⇔ `completed_at`؛ `complete` ⇒ لا محتجَزَ ولا موعدَ ولا خطأ؛ `retained` ⇒ مصفوفةٌ غيرُ فارغة.
- المشغّل `trust_core_erasure_guard`: `complete` نهائيّ، والحذفُ مرفوض، و`attempts` لا ينقص. `truncate` مرفوض.
- `trust_core_erasure_event` إلحاقيّ (لا `update`/`delete`/`truncate`): الانتقالُ والمحاولةُ ورمزُ الخطأ وعددُ المحتجَز فقط.
- **لا عمودَ لوجهةٍ أو تجزئةٍ أو رمز** (`tests/pg/core-erasure.test.ts` يفحصُ أسماءَ الأعمدة).
- الكتابة: `src/verification/core-erasure-pg.ts` (`for update`، و`claimDue` بعقدِ إيجارٍ و`skip locked`). كلُّ `record`
  يدمجُ المحاولةَ مع الصفِّ المقفولِ بـ`mergeAttempt` (`src/verification/core-erasure.ts`): العدّاداتُ و`attempts` تُضافُ
  فرقاً عن الصفِّ الذي بدأت منه المحاولة، ومحاولةٌ فاشلةٌ قديمةٌ لا تُغيِّرُ الحالةَ ولا `retained` ولا الموعد، و`from_state`
  في الحدثِ هو المخزَّنُ لا القديم. لا هجرة: الشكلُ والقيودُ كما هي.
- لا تراجعَ آليّ: `drop table trust_core_erasure_event, trust_core_erasure` يُسقطُ الدفتر؛ المحوُ في Core لا يُستعاد.

### ١.١٢ `0014_trust_network_import.sql` (سجلّ استيرادِ شبكةِ الثقةِ من Core، الخطوة 4، 2026-12-26)

- خمسةُ جداولِ سجلٍّ، ولا يتغيّرُ أيُّ جدولٍ من `0001`: `trust_network_import_run` (تشغيلٌ لكلِّ دفعةٍ ببصمتِها `sha256`، و`allow_empty` يسجّلُ السماحَ بدفعةٍ فارغة،
  وتشغيلٌ مفتوحٌ واحدٌ على الأكثر لكلِّ دفعة، وهو ما يجعلُ الاستئنافَ ممكناً)، و`trust_network_import_phase` (حالةُ كلِّ مرحلةٍ
  وعدّاداتُها)، و`trust_network_import_provenance` (مفتاحُ عدمِ التكرار: `(source_system, source_table, source_row_key)` فريد،
  ويُكتَبُ في المعاملةِ نفسِها مع صفِّ الوجهة)، و`trust_network_import_circle_map` (معرّفُ دائرةِ Core القديم ← معرّفُ Trust الجديد)،
  و`trust_network_import_issue` (اليتامى والتعارضاتُ والدعواتُ المنتهيةُ والمكرَّراتُ والانحراف؛ إلحاقيّ: لا `update`/`delete`/`truncate`).
- **لا معرّفَ هويّةٍ من Core في أيِّ عمود**: `source_row_key` يحملُ معرّفاتِ حساباتِ Trust ومعرّفاتِ دوائرِ/موافقاتِ Core فقط.
- الكتابة: `src/migration/trust-network-import.ts` عبرَ `npm run ops:trust-network-import`. الخريطةُ الكاملةُ والضمانات:
  `docs/migration/TRUST_NETWORK_IMPORT_MAPPING.md`.
- التراجع: `migrations/down/0014_trust_network_import.down.sql` للمخطّط (خارجَ `migrations/*.sql`، فلا يراه `db-migrate` ولا عدُّ `compose-smoke` ولا أداةُ الانحراف؛ يُطبَّقُ يدويّاً)، و`ops:trust-network-import rollback`
  للبياناتِ المستورَدةِ بحسبِ سجلِّ المصدر. مُختبَرٌ على قواعدَ مؤقّتةٍ فقط.

## ٣. مخزنُ PostgreSQL

`src/trust/store/pg.ts` (`createPgTrustStore(pool)`) **عاملٌ منذ TR-3** ويحلُّ محلَّ المحوِّلِ الموروثِ الذي كان ينادي
دوالَّ `network_*` غيرَ موجودة (`HANDOVER_AUDIT` H-1). قواعدُه:

- **معاملةٌ واحدةٌ لكلِّ نداء.** الأوامرُ: `begin` ثمَّ `pg_advisory_xact_lock(hashtextextended('trust:actor:'||viewer,0))`
  فتتسلسلُ أوامرُ الفاعلِ الواحد، وحدودُ الحصص (20 دائرة، 20 دعوةً يومياً، 50 عضواً) لا تُخترَقُ بالتسابق.
  القراءات (`overview`، `circle`): `repeatable read read only` فترى لقطةً واحدةً متّسقة.
- **أيُّ خطأٍ يُرجِعُ المعاملةَ كلَّها** ويعودُ `NETWORK_STORE_FAILED` (Fail-Closed)؛ لا كتابةَ جزئيّة.
- **الساعةُ مُمرَّرةٌ معاملاً** (`now()` المحقونة)، لا `now()` الخاصّةُ بالقاعدة، فتتطابقُ المخازنُ والاختباراتُ في الزمن.
- **ترتيبٌ حتميّ:** كلُّ ترتيبٍ ينتهي بكسرِ تعادلٍ على `wasla_code` أو المعرّف بـ`collate "C"`، والذاكرةُ تفعلُ مثلَه (`byText`).
- **التسجيلُ** (`enroll`) يولّدُ رمزاً قانونيّاً ويرفضُ أيَّ رمزٍ في `wasla_code_tombstones`.
- الإقلاع: `src/http/boot.ts` يستعملُ هذا المخزنَ حينَ يوجدُ `DATABASE_URL`، وإلّا الذاكرة (ما زالَ وضعَ تطويرٍ وحدَه).

**بطاقتي (TR-4):** تقرأُ `me` صفَّ السائلِ نفسِه (`wasla_code`، `full_name`، `identity_verified`، `qr_token_version`)
إن لم يكن ممحوّاً ولا محظوراً من المنصّة. ويزيدُ `card.rotate_qr` العمودَ `qr_token_version` بمقدارِ 1 تحتَ قفلِ الفاعلِ نفسِه،
ويُلحِقُ بـ`circle_consent_log` صفّاً `action = 'card.rotate_qr'` بلا `subject` ولا `circle`. لا هجرةَ جديدة: العمودُ موجودٌ منذ `0001`.

**فرقٌ موثَّقٌ بين المخزنين:** عندَ `circle.delete` يصيرُ `circle_id` في `circle_consent_log` قيمةَ `null` في PostgreSQL
(`on delete set null`)، بينما يبقى في الذاكرة. لا يظهرُ هذا في أيِّ ردٍّ (السجلُّ لا يُقرأُ عبرَ الواجهة)، فلم يُفرَض تطابقُه.

## ٤. الاستبقاءُ والمحو

- `circle_consent_log` إلحاقيٌّ: لا تحديثَ ولا حذفَ لصفوفِه؛ محوُ الشخصِ يجعلُ مراجعَه `null` (`on delete set null`).
- `trust_account_audit` إلحاقيٌّ بمشغّلٍ في القاعدة، ولا يحملُ كلمةَ مرورٍ ولا رمزَ جلسةٍ ولا رمزَ استعادة.
- قراءتُه (`auditEntries` في `src/trust/store/pg.ts`، 2026-12-16) صفحةٌ بمفتاحِ `id`: `where id > $after order by trust_account_audit.id limit $n` — لا `offset`، والمفتاحُ الأساسيُّ يكفي فلا فهرسَ ولا هجرة. **عيبٌ أُصلِح:** كانت `order by id` تُحَلُّ إلى عمودِ الخرجِ `id::text` فيُرتَّبُ السجلُّ نصّاً (1، 10، 11، …، 2) على PostgreSQL وحدَه، فيختلفُ عن مخزنِ الذاكرة. لا تغييرَ في المخطّط.
  الجلساتُ المنتهيةُ ورموزُ الاستعادةِ المستهلكةُ تبقى اليومَ بلا مهمّةِ تنظيفٍ آليّة؛ التنظيفُ جزءٌ من الاستبقاءِ
  الآليِّ الذي لم يُبنَ بعد (`docs/DATA_INVENTORY.md` DI-1).
- **التحقّق (TR-9):** الدليلُ يُمحى آليّاً بعدَ 90 يوماً من انتهاءِ القضيّة، والموافقةُ تنتهي بعدَ 365 يوماً، ومهلةُ
  طلبِ المعلومات 14 يوماً — **افتراضيّاتٌ هندسيّةٌ قابلةٌ للضبط لا متطلّباتٌ قانونيّة** (`docs/VERIFICATION.md` §٦).
  المحوُ لمديرٍ يسحبُ ويُبطِلُ ثمَّ يمحو الدليلَ في مكانِه؛ صفوفُ القضايا وسجلّا القراراتِ والوصولِ لا تُحذَف.
- المحوُ نفسُه **حدثٌ من Core** (`core.identity.erased` مقترَح)، لا قرارٌ يتّخذُه Trust.
- لا حذفَ لبياناتِ أيِّ بيئةٍ مشتركةٍ في هذا العمل؛ الاختباراتُ تعملُ في مخطّطاتٍ مؤقّتةٍ تُحذَفُ بعدَها (`tests/pg/harness.ts`).
