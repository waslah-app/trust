# خطّةُ نقلِ ملكيّةِ شبكةِ الثقةِ إلى WASLA Trust (التوجيه §9.1)

> **الحالة:** خطّةٌ مقترَحة، لم يُنفَّذ منها شيء. **لا يُحذَفُ ولا يُوقَفُ** أيُّ تنفيذٍ في Core أو Move Pro بموجبِ هذه الوثيقة.
> **التاريخ:** 2026-12-13 · **المراجعُ المقروءة (قراءةٌ فقط):** `waslah-app/trust` ‏`main` = `54fea1e`،
> `waslah-app/core` ‏`origin/main` = `effbaa5`، `waslah-app/move-pro` ‏`origin/main` = `433c656`.
> **قرارُ المالك (التوجيه §9.1):** Trust يملكُ مجالَ الثقة: العلاقات، والدوائر، والتزكيات، وسجلَّ الموافقة.
> **ما يتعارضُ معه اليوم:** `wasla-core:docs/governance/TRUST_OWNERSHIP_BOUNDARIES.md` يقولُ إنّ Core يملكُ الرسمَ البيانيَّ المشترك
> (يستندُ إلى `ADR 0326`)، ويعدُّ جداولَ Trust «مقترَحة» و`moved: 0`. هذه الوثيقةُ تقترحُ استبدالَ ذلك بقرارٍ موثَّق (قرارٌ ينتظرُ المالكَ وCore، §٩).
> **تحديث 2026-12-26 (توجيهُ المالك §5):** أدواتُ الخطوة 4 منفَّذةٌ ومُختبَرةٌ **على قواعدَ مؤقّتةٍ فقط**: المُصدِّرُ في Core
> (`wasla-core:scripts/trust-network-export.mjs`، Core يترجم) والمستورِدُ ودفترُه في Trust (`src/migration/trust-network-import.ts`،
> `migrations/0014_trust_network_import.sql`). الخريطةُ والتشغيلُ والإثبات: `TRUST_NETWORK_IMPORT_MAPPING.md`. لم يُنقَل شيءٌ من بياناتٍ حقيقيّة.
> **مراجعة 2026-12-14:** صُحِّحَت تعارضاتٌ داخليّة (§٦.5–٦.6، و§٧ الخطوات 5 و6 و8 و9، و§٩.1)، واقتُرِحَ حسمٌ للجداولِ الثلاثةِ غيرِ المحسومة (§٢.1) — الحسمُ نفسُه يبقى قرارَ المالك.

---

## ١. الجرد: ثلاثةُ مخازنَ متنافسةٍ اليوم

الحالةُ الراهنةُ هي بالضبطِ ما يمنعُه التوجيه: **ثلاثةُ مصادرِ حقيقةٍ مستقلّةٍ للكيانِ نفسِه**، بثلاثةِ مفاتيحِ هويّةٍ مختلفة، ولا مزامنةَ بينها.

### ١.١ Trust (`wasla-trust`)

| الطبقة | العنصر | قراءة / كتابة |
| --- | --- | --- |
| جداول (`migrations/0001_trust_schema.sql`) | `trust_person` (المفتاح `identity_id` = **معرّفُ حسابِ Trust** منذ TR-8، ADR 0001)، `network_relationships` (`saved/restricted/blocked`)، `circles` (`personal_group`، الاسم 1–40)، `circle_members` (`invited/active`، `notification_policy`، `note` ≤140، `hidden_from_member`، `expires_at`)، `circle_consent_log`، `network_endorsements` (موافقتان وسحبان)، `trust_engagement` (`completed/active`)، `wasla_code_tombstones` | كتابةٌ وقراءةٌ من `src/trust/store/{pg,memory}.ts` وحدَهما. **ملاحظة:** `trust_engagement` يكتبُه Trust اليوم، والهدفُ في §٢ أن يصيرَ إسقاطاً يغذّيه حدثُ Move Pro؛ حتّى ذلك الحينِ لا يُعَدُّ مصدرَ حقيقة |
| ربطُ Core (`0007`) | `trust_core_link` (`linked` بـ`account_link_id` أو `conflict` بمعرّفِ قضيّة). **لا يُخزَّنُ معرّفُ هويّةِ Core** (قيدٌ في القاعدة) | كتابةٌ من مسارِ الربط |
| HTTP (`src/http/app.ts`) | `POST /v1/network/commands`، `POST /v1/network/people`، `GET /v1/network/overview`، `GET /v1/network/circles/:id`، `GET /v1/me/card` (+`qr.svg`)، `GET /v1/me/export` | جلسةُ Trust المستقلّة (§5.1) |
| الأوامر (`src/trust/contracts.ts`) | `relationship.set`، `circle.create/delete/invite/respond/leave/remove_member/notification_policy`، `endorsement.give/revoke/display/hide` | — |
| المستويات | `NONE … SAVED_CONTACT, REQUEST_PENDING, CIRCLE_MEMBER, VERIFIED_COUNTERPART, ACTIVE_ENGAGEMENT, RESTRICTED, BLOCKED`؛ المكتوبُ: `saved/restricted/blocked/none` فقط | مشتقٌّ في الخادم |
| أحداث | يُصدِرُ `trust.verification.changed` v1 عبرَ `trust_outbox` (`grants_permissions: false`)؛ يستهلكُ `core.identity.verified` v1. **لا حدثَ للعلاقاتِ أو الدوائرِ أو التزكيات** | — |

### ١.٢ Core (`wasla-core`، `src/modules/trust/`)

| الطبقة | العنصر | قراءة / كتابة |
| --- | --- | --- |
| جداول (`db/migrations/0023_trust_network.sql`) | `trust_relationship`، `trust_circle`، `trust_circle_member`، `trust_consent_log`، `trust_endorsement` — كلُّها مفتاحُها `identity_id` (FK إلى `identity` في Core) | `pg-repository.ts` / `repository.ts` |
| HTTP (`http.ts`) | `POST /v1/trust/commands` (`identity.write`)، `GET /v1/trust/people/:wasla_code`، `GET /v1/trust/overview`، `GET /v1/trust/circles/:circle_id` (`identity.read`) | رمزُ خدمة/نطاق |
| الأوامر (`service.ts`) | الأوامرُ الإحدى عشرةَ نفسُها | التدقيقُ يُلتزَمُ مع الصفّ |
| المستويات (`domain.ts`) | السلّمُ نفسُه؛ `ACTIVE_ENGAGEMENT` و`VERIFIED_COUNTERPART` **غيرُ قابلَين للبلوغ** حتّى يصلَ إسقاطُ التعامل من MOVE كأحداث | — |
| أحداث | **لا صادرَ** («No outbox») | — |
| المحو | `src/platform/persistence/delete-actions.ts` يمسُّ جداولَ الثقة | كتابة |
| وثائق | `docs/trust-network.md`، `docs/governance/TRUST_OWNERSHIP_BOUNDARIES.md`، `docs/architecture/stage-0/G-05_TRUST_SCHEMA_STUDY.md` | — |

### ١.٣ Move Pro (`wasla-move-pro`) — «الدائرةُ أوّلاً»

| الطبقة | العنصر | قراءة / كتابة |
| --- | --- | --- |
| جداول (`supabase/migrations/20261201120000_wr_64_…`) | `network_relationships`، `circles`، `circle_members`، `circle_consent_log` (مُشغِّلُ إضافةٍ فقط)، `network_endorsements` — مفتاحُها `users(id)` في Move Pro **ومعها `city_id`** | دوالُّ `security definer` لـ`service_role` وحدَه (ADR 0326) |
| دوالُّ الشبكة | `network_person`، `network_overview`، `network_circle`، `network_command`، `network_relationship_level`، `network_visible_target`، `network_share_circle`، `network_first_name`، `network_order_counts` | قراءة/كتابة |
| الدائرةُ أوّلاً (`wr_65`، `wr_76/78`) | `circle_first_drivers`، `circle_first_availability`، `open_circle_priority_round`، `open_offer_round`، `release_circle_priority_if_all_declined` | **تقرأ** العضويّةَ والحظرَ لتشغيلِ جولةِ أولويّةِ الطلب |
| مُشغِّلات (`wr_70`) | `network_on_block_cancel_circle_offers`، `network_on_member_removed_cancel_circle_offers`، `mobility_on_block`، `mobility_in_circle` | ردُّ فعلٍ تشغيليٌّ على تغيّرِ الشبكة |
| المحو والتصدير | `erase_my_account`، `export_my_data` (`wr_64_network_erasure_export`) | كتابة/قراءة |
| HTTP (`apps/gateway/src/routes/trust-network.ts`) | `GET /v1/network/overview`، `POST /v1/network/people`، `GET /v1/network/circles/:circleId`، `GET /v1/network/circle-first`، `GET|POST /v1/network/mobility(/commands)`، `POST /v1/network/commands` | جلسةُ Move Pro |
| واجهة | `apps/miniapp/src/surfaces/shared/network/*`، `rider/quote/CircleFirstOption.tsx` | — |
| وثائق | `docs/adr/0326`، `0327`، `0332`، `0338`، `docs/trust-network/**` | — |

**لم يُعثَر** في Move Pro على أيِّ نداءٍ لـ`/v1/trust/*` في Core: مخزنُه مستقلٌّ تماماً.

## ٢. مصدرُ الحقيقةِ لكلِّ كيان (الهدف)

| الكيان | المالكُ المستهدَف | ما يبقى عندَ الآخرين |
| --- | --- | --- |
| العلاقة (`saved/restricted/blocked`) | **Trust** | Core: لا شيء بعدَ التقاعد. Move Pro: إسقاطٌ للقراءةِ فقط (حظرٌ/تقييد) يغذّيه حدث |
| الدائرة وأعضاؤها والدعوات وسياسةُ الإشعار | **Trust** | Move Pro: إسقاطُ عضويّةٍ نشطةٍ للقراءة يستعملُه «الدائرةُ أوّلاً» |
| سجلُّ موافقةِ الدائرة (إضافةٌ فقط) | **Trust** | السجلّاتُ القديمةُ تُجمَّدُ للقراءةِ والتدقيقِ ولا تُعدَّل |
| التزكية (موافقتان/سحبان/عرض/إخفاء) | **Trust** | لا شيء |
| المستوى المشتقّ | **Trust** يحسبُه | لا يُخزَّنُ مستوى عندَ غيرِه |
| التعامل (`trust_engagement`) | **Move Pro** مصدرُ الوقائع (طلبٌ جارٍ/رحلةٌ مكتملة)؛ Trust يحملُ **إسقاطاً** يغذّيه حدث | **غيرُ محسوم** في Core — قرارُ مالك |
| الهويّة، والتوثيق، وربطُ الحسابات، ومراجعةُ التعارض | **Core** (§5.1) | Trust يستهلكُ النتيجةَ فقط |
| الحساب والجلسة | كلُّ منتجٍ لنفسِه (§5.1) | لا مشاركةَ جلسات |
| جولةُ الأولويّة، والعروض، والمدينة، والسائق، والمركبة | **Move Pro** (تشغيليّ) | Trust محايد (TR-2): لا مدينةَ ولا دور |
| `wasla_code` | **Core** يُصدِرُه (ADR 0021)؛ Trust يعرضُه | `wasla_code_tombstones` في Trust: غيرُ محسوم (قرارُ مالك) |

### ٢.١ اقتراحُ حسمِ الجداولِ الثلاثة (ينتظرُ المالك)

| الجدول | المالكُ المقترَح | السبب | ما يتغيّرُ في Trust |
| --- | --- | --- | --- |
| `trust_engagement` | **Move Pro** للوقائع، و**Trust** للإسقاط | الرحلةُ والطلبُ واقعتانِ تشغيليّتانِ يملكُهما Move Pro (§٢)؛ Trust يحتاجُ النتيجةَ فقط لاشتقاقِ `ACTIVE_ENGAGEMENT`/`VERIFIED_COUNTERPART` | يُكتَبُ من مستهلكِ `move.engagement.changed` v1 وحدَه، ولا أمرَ مستخدمٍ يكتبُه |
| `trust_person` | **Trust** | مفتاحُه معرّفُ حسابِ Trust (TR-8، ADR 0001) وهو ملفُّ الشخصِ داخلَ شبكةِ الثقة؛ لا يحملُ هويّةَ Core (§٣) | لا شيء — يبقى ويُحذَفُ بـ`trust.network.erased` |
| `wasla_code_tombstones` | **Core** | Core يُصدِرُ `wasla_code` (ADR 0021)، ومنعُ إعادةِ إصدارِ رمزٍ محذوفٍ قاعدةُ المُصدِرِ لا العارض | يُستبدَلُ بإسقاطٍ للقراءةِ أو بسؤالِ Core؛ ولا يُحذَفُ قبلَ أن يحملَ Core الشواهدَ نفسَها (تطابقٌ بالعدد) |

## ٣. ربطُ الهويّات: الشرطُ الذي يحكمُ كلَّ نقل

المفاتيحُ الثلاثة: `identity_id` في Core، و`users.id` في Move Pro، ومعرّفُ حسابِ Trust. **لا ربطَ بالتشابه** (اسم، هاتف، بريد):

- Move Pro → Core: عبرَ `move.identity.linked` v1 / `core.identity.linked` v1 (`account_link` في Core، `system = wasla-move`).
- Trust → Core: عبرَ `trust_core_link.status = linked` (`account_link`، `system = wasla-trust`) — ربطٌ بإجراءٍ صريحٍ ومعرّفٍ متحقَّقٍ منه (§5.1).
- Trust **لا يخزّنُ** معرّفَ هويّةِ Core (قيدٌ في القاعدة). لذلك **Core هو الوسيطُ الوحيدُ** القادرُ على ترجمةِ `(system, legacy_id)` ↔ حسابِ Trust، ولا يُرسِلُ لـTrust إلّا معرّفاتِ حساباتِ Trust.
- **الحافّةُ لا تُنقَلُ إلّا إذا كان طرفاها كلاهما مربوطَين بـTrust ربطاً `linked`**. الحافّةُ التي أحدُ طرفَيها غيرُ مربوط تبقى مجمَّدةً في مصدرِها، وتُعرَضُ على صاحبِها للاستيرادِ بإجراءٍ صريحٍ بعدَ أن يربطَ الطرفُ الآخر — لا نقلَ تلقائيّاً.
- حالةُ `conflict` تذهبُ إلى مراجعةِ Core البشريّة (§5.1)؛ لا طابورَ مراجعةٍ موازٍ في Trust ولا Move Pro.
- النقلُ لا يمنحُ أيَّ صلاحيّة (§18): كلُّ حدثٍ يحملُ `grants_permissions: false`.

## ٤. البياناتُ المنقولة

| من | إلى | التحويل |
| --- | --- | --- |
| Core `trust_relationship` / Move Pro `network_relationships` | Trust `network_relationships` | ترجمةُ الطرفَين عبرَ Core؛ عندَ التعارضِ بينَ المصدرَين: **الأشدُّ تقييداً يغلب** (`blocked` > `restricted` > `saved`)، ويُسجَّلُ التعارض |
| `trust_circle` / `circles` | `circles` | يُحذَفُ `city_id` (Trust محايد)؛ معرّفاتُ الدوائرِ تُولَّدُ من جديدٍ وتُحفَظُ خريطةُ (مصدر، معرّفٌ قديم) ← جديد في جدولِ نقلٍ مؤقّت |
| `trust_circle_member` / `circle_members` | `circle_members` | الدعواتُ المنتهيةُ لا تُنقَل؛ `invited` النشطةُ تُنقَلُ بمهلتِها الأصليّة |
| `trust_consent_log` / `circle_consent_log` | `circle_consent_log` | إضافةٌ فقط، بطابعٍ زمنيٍّ أصليّ و`action` مُعلَّمٍ بالمصدر (`migrated:core` / `migrated:move-pro`)؛ لا يُعدَّلُ الأصل |
| `trust_endorsement` / `network_endorsements` | `network_endorsements` | تُنقَلُ فقط إن وُجدَت **موافقتا الطرفين** في المصدرِ نفسِه؛ لا تُركَّبُ موافقةٌ من مصدرَين |
| وقائعُ الرحلات (Move Pro) | `trust_engagement` | ليس نقلاً لمرّةٍ واحدة: حدثٌ مستمرّ (§٥) بعدَ قرارِ المالك |

الأحجامُ الفعليّةُ في الإنتاج **غيرُ معروفة** (لا صلاحيّةَ قراءةٍ لقواعدِ الإنتاج)؛ أوّلُ خطوةٍ في §٧ تقيسُها.

## ٥. العقد: API وأحداث (مالكُها Trust، تُسجَّلُ في `wasla-core:contracts/registry.json`)

**HTTP (موجودٌ في Trust):** `POST /v1/network/commands` والقراءاتُ الأربع. يُضافُ للخدمات (لا للمستخدمين):

- `GET /v1/service/network/edges?account_id=…` — قراءةٌ للخدمةِ برمزٍ مقيَّدِ النطاق، لـMove Pro عبرَ Core عندَ إعادةِ بناءِ الإسقاط فقط.
- `POST /v1/service/network/import` — يقبلُه Trust من Core وحدَه، دفعاتٌ بمعرّفاتِ حساباتِ Trust، ذرّيٌّ لكلِّ دفعة، مفتاحُ عدمِ تكرار `(source, source_row_id)`.

**أحداثٌ يُصدِرُها Trust (عبرَ `trust_outbox` الموجود، بالظرفِ نفسِه، `grants_permissions: false`):**

| الحدث | الحمولةُ الدنيا | المستهلِك |
| --- | --- | --- |
| `trust.relationship.changed` v1 | `owner_account_id`، `counterpart_account_id`، `state ∈ {saved, restricted, blocked, none}`، `version` | Core (يترجمُ ويوزّع)، Move Pro (إلغاءُ عروضِ الدائرة عندَ الحظر، بدلَ المُشغِّل) |
| `trust.circle.membership.changed` v1 | `circle_id`، `member_account_id`، `status ∈ {invited, active, removed}`، `version` | Move Pro (إسقاطُ «الدائرةُ أوّلاً») |
| `trust.endorsement.changed` v1 | `endorser_account_id`، `subject_account_id`، `state ∈ {pending, mutual, revoked, hidden}`، `version` | عرضٌ فقط |
| `trust.network.erased` v1 | `account_id` | Core وMove Pro لمحوِ الإسقاطات |

**أحداثٌ يستهلكُها Trust:** `move.engagement.changed` v1 (اقتراح: زوجٌ، `completed`، `active`) — **بعدَ قرارِ المالك** في §٢.

قواعدُ العقد: لا اسم، ولا هاتف، ولا ملاحظة، ولا اسمَ دائرةٍ في الأحداث (أقلُّ البيانات)؛ `version` رتيبٌ لكلِّ مفتاحٍ يُسقِطُ المتأخّر؛
المستهلِكُ يُزيلُ التكرارَ بـ`event_id`؛ النقلُ عبرَ ناقلِ الصادرِ المُثبَت (`docs/EVENTS.md` §3.2–3.3). **ملاحظةٌ للعقد:** المصادقةُ Trust→Core اليوم
رمزُ خدمةٍ `Bearer`، ودخولُ Core (`POST /v1/events`) لا يتحقّقُ من توقيعِ HMAC للظرف؛ إضافتُه تغييرٌ في عقدِ Core (قرار Core).

## ٦. منعُ الكتابةِ المزدوجة وإثباتُ التطابق

1. **كاتبٌ واحدٌ لكلِّ كيانٍ في كلِّ لحظة.** علَمٌ واحدٌ مسجَّل `trust_network_writer ∈ {core, move-pro, trust}` لكلِّ منتجٍ مصدر، يُقرأُ في مسارِ الكتابة؛ لا كتابةَ لطرفَين أبداً، ولا «اكتبْ هنا وهناك».
2. **حارسٌ في القاعدة بعدَ التحويل:** مُشغِّلُ `before insert/update/delete` على جداولِ Core وMove Pro القديمة يرفضُ الكتابةَ بخطأٍ صريح (مثلُ مُشغِّلِ الإضافةِ فقط الموجود)؛ يُضافُ بهجرةٍ في كلِّ مستودعٍ بقرارِ مالكِه، **لا يحذفُ بيانات**.
3. **قراءاتُ الظلّ قبلَ التحويل:** المسارُ القديمُ يبقى المُجيب، ويستدعي Trust في الخلفيّة ويقارنُ النتيجة (المستوى، الدوائر، العضويّة، التزكيات) ويسجّلُ الفرقَ عدّاً لا محتوى.
4. **مهمّةُ تطابقٍ دوريّة:** لكلِّ زوجٍ مربوط: بصمةُ (حالة، عضويّة، تزكية) في المصدرِ وفي Trust؛ تقريرٌ بأعدادِ التطابقِ والفرقِ والحوافِّ غيرِ المنقولةِ لعدمِ الربط.
5. **النسخُ في الخطوة 5 ليس كتابةً مزدوجة:** المستخدمُ يكتبُ في المصدرِ القديمِ وحدَه، وTrust يستقبلُ **نسخةً لا يُجيبُ منها** عبرَ حدثٍ واحدِ الاتّجاه، وأوامرُ المستخدمِ في Trust لهذه الكيانات **مطفأةٌ** طوالَ الخطوة. والنسخُ مؤقّتٌ بحدٍّ: يبدأُ في الخطوة 5 ويتوقّفُ في الخطوة 6.
6. **التراجعُ بلا فقد:** بعدَ التحويلِ (الخطوة 6) تصيرُ الكتاباتُ في Trust وحدَه؛ فإعادةُ العلَمِ إلى المصدرِ القديمِ دونَ إعادةِ تلك الكتاباتِ **تُضيِّعُها**. لذلك يُصدِرُ Trust بعدَ التحويلِ حدثاً معكوساً لكلِّ كتابة (§٥) يستهلكُه المصدرُ القديمُ إلى أن تُغلَقَ نافذةُ التراجع (الخطوة 7)، والتراجعُ مشروطٌ بأن يكونَ عدّادُ الأحداثِ المعكوسةِ غيرِ المستهلَكةِ 0.
7. **معيارُ الإثبات قبلَ التحويل:** 0 فروقٍ غيرِ مفسَّرة في 7 أيّامٍ متتالية من قراءاتِ الظلّ، و100% من الحوافِّ المؤهَّلةِ منقولة، واختباراتُ عقدٍ في الأطرافِ الثلاثة تمرّ في CI.

## ٧. خطواتُ التحويل (كلُّ خطوةٍ طلبٌ مستقلٌّ وبوّابةُ إيقاف)

| # | الخطوة | المستودع | معيارُ الخروج | التراجع |
| --- | --- | --- | --- | --- |
| 0 | قرارُ المالك: يستبدلُ ADR جديدٌ `ADR 0326` و`TRUST_OWNERSHIP_BOUNDARIES.md`؛ حسمُ `trust_engagement` و`trust_person` و`wasla_code_tombstones` | Core + Trust | قرارٌ مسجَّل | — |
| 1 | قياسُ الأحجام (أعداد فقط، لا بيانات) في Core وMove Pro، ونسبةُ الحوافِّ المؤهَّلة (طرفاها مربوطان) | Core، Move Pro | أرقامٌ في الوثيقة | — |
| 2 | تسجيلُ عقودِ الأحداثِ في §٥ في سجلِّ Core، واختباراتُ العقد | Trust + Core | CI أخضر في الطرفين | إلغاءُ التسجيل |
| 3 | إصدارُ الأحداث من Trust (الناقلُ موجود)، مطفأٌ افتراضيّاً | Trust | اختباراتُ PostgreSQL | علَمُ الإطفاء |
| 4 | نقطةُ الاستيراد في Trust + مهمّةُ الترحيل في Core (Core يترجم) — تجربةٌ على نسخةٍ غيرِ إنتاجيّة. **الأدواتُ منفَّذةٌ ومُختبَرةٌ على قواعدَ مؤقّتة (2026-12-26)؛ الاستيرادُ ملفُّ دفعةٍ لا مسارُ HTTP** (`TRUST_NETWORK_IMPORT_MAPPING.md`) | Trust + Core | تطابقٌ كامل على النسخة | حذفُ المستورَدِ المُعلَّم بالمصدر (`ops:trust-network-import rollback`) |
| 5 | ترحيلٌ أوّليّ في الإنتاج + قراءاتُ الظلّ + مهمّةُ التطابق؛ **الكتابةُ ما زالت عندَ المصدرِ القديم**، وكلُّ كتابةٍ قديمةٍ تُنسَخُ لـTrust بحدثٍ واحدِ الاتّجاه، وأوامرُ Trust لهذه الكيانات مطفأة (§٦.5) | الثلاثة | معيارُ §٦.7 | إطفاءُ الظلّ والنسخ، وحذفُ المستورَدِ المُعلَّم بالمصدر |
| 6 | التحويل: علَمُ الكاتب = `trust` لكلِّ مصدر؛ واجهاتُ Core وMove Pro تمرّرُ الأوامرَ إلى Trust أو تُحيلُ المستخدمَ إلى تطبيقِ Trust (قرارُ منتج)؛ «الدائرةُ أوّلاً» تقرأُ من إسقاطِها | الثلاثة | 0 كتاباتٍ في الجداولِ القديمة (عدّاد) | إعادةُ العلَم بعدَ استهلاكِ الأحداثِ المعكوسة (§٦.6) — ممكنةٌ ما دامَ الحارسُ لم يُفعَّل |
| 7 | تجميدُ الجداولِ القديمة بالحارسِ في §٦.2 (لا حذف) | Core، Move Pro | 30 يوماً بلا محاولةِ كتابة | إسقاطُ المُشغِّل |
| 8 | توجيهُ المحوِ والتصدير: `delete-actions.ts` في Core و`erase_my_account`/`export_my_data` في Move Pro يستدعيان Trust أو يستهلكان `trust.network.erased` | الثلاثة | اختبارُ محوٍ شامل | إعادةُ مسارِ المحوِ المحلّيّ (الجداولُ القديمةُ مجمَّدةٌ لا محذوفة) |
| 9 | التقاعد: حذفُ المساراتِ والجداولِ القديمة **بقرارِ مالكِ كلِّ مستودع** بعدَ أرشفةٍ موثَّقة؛ تحديثُ وثائقِ الملكيّة في الثلاثة. **شرط:** الحوافُّ المجمَّدةُ لعدمِ ربطِ أحدِ طرفَيها (§٣) لا تُحذَفُ بالتقاعد — تُنقَلُ إلى أرشيفٍ قابلٍ للاستيرادِ بإجراءِ صاحبِها، ويُثبَتُ أنَّ عددَها في الأرشيفِ = عددَها في المصدر | الثلاثة | وثائقُ محدَّثة، وتطابقُ عددِ الأرشيف | من الأرشيف |

## ٨. المراقبة

- عدّادُ كتاباتٍ في كلِّ جدولٍ قديم (يجبُ أن يبقى 0 بعدَ الخطوة 6)، وتنبيهٌ عندَ أيِّ كتابة.
- صحّةُ الصادر (`GET /v1/admin/outbox/status`، `ops:outbox-status`): العمرُ الأقدم، والرسائلُ الميتة، والعالقة.
- فرقُ الظلّ والتطابقِ بالأعداد؛ زمنُ الانتشار من Trust إلى إسقاطِ Move Pro (لجولةِ الأولويّة).
- عددُ قضايا `conflict` المفتوحةِ في مراجعةِ Core الناتجةِ عن النقل.

## ٩. ما يحتاجُ قرارَ المالك

1. استبدالُ `ADR 0326` و`wasla-core:docs/governance/TRUST_OWNERSHIP_BOUNDARIES.md` بما يطابقُ §9.1 (Trust يملكُ مجالَ الثقة). والتعديلُ يُجرى في مستودعَي Core وMove Pro لأنّهما يملكانِ هاتين الوثيقتين، لا لأنّهما يملكانِ المجال.
2. حسمُ الجداولِ الثلاثةِ كما في §٢.1 أو بغيرِه: `trust_engagement` (الوقائعُ لـMove Pro والإسقاطُ في Trust)، و`trust_person` (Trust)، و`wasla_code_tombstones` (Core).
3. قاعدةُ حلِّ التعارضِ بينَ المصدرَين (المقترح: الأشدُّ تقييداً يغلب).
4. هل تُنقَلُ التزكياتُ أصلاً أم تُطلَبُ موافقةٌ جديدة (المقترح: تُنقَلُ المتبادلةُ فقط).
5. تجربةُ المستخدمِ بعدَ التحويل في Move Pro: تمريرُ الأوامرِ أم الإحالةُ إلى Trust.
6. توقيعُ HMAC لظرفِ Trust→Core (تغييرُ عقدِ Core).

## ١٠. ما لا تفعلُه هذه الخطّة

لا نقلَ جلسات، ولا منحَ صلاحيّات، ولا ربطَ هويّاتٍ بالتشابه، ولا طابورَ مراجعةٍ موازياً، ولا حذفَ أو إيقافَ لتنفيذِ Core أو Move Pro قبلَ إثباتِ التطابق وقرارِ مالكِه.

<sub>المصادرُ: الملفّاتُ المذكورةُ بمساراتِها في المستودعاتِ الثلاثة عندَ الـSHA أعلاه.</sub>
