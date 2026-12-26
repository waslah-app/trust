# واجهةُ HTTP لـ Trust

> **الحالة:** تصفُ ما يعملُ في `src/http/app.ts` عندَ آخرِ تغيير. كلُّ تغييرٍ في المسارات (تصنيف `contract-api`) يحدّثُ هذه الوثيقة في الطلبِ نفسِه.
> **الجمهور:** واجهةُ Trust نفسُها (`web/`) وأيُّ عميلٍ تطويريّ. لا يستهلكُها Core ولا Move ولا Market.

## ١. قواعدُ عامّة

- الجسمُ JSON بحدٍّ أقصى **8 KB**؛ الأكبرُ أو المعيبُ `400 {code:"invalid_request"}`.
- كلُّ جوابٍ `content-type: application/json; charset=utf-8` و`cache-control: no-store`.
- **No Block Oracle:** كلُّ ما لا يحقُّ للسائلِ رؤيتُه يعودُ `200 {"found":false}` حرفياً — رمزٌ مجهول، معيب، محجوب، ممحوّ، حسابُ خدمة، أو شخصٌ حظرَ السائل. لا `404` يفرّقُ بينها.
- **المصادقة (TR-8 تكميل، 2026-12-12):** الوضعُ المعتمَدُ `TRUST_AUTH_MODE=native`: رمزُ الحاملِ الذي يُصدِرُه `POST /v1/auth/login|register` هو المصادِقُ لكلِّ مساراتِ `/v1/network/*` و`/v1/me/*`، والمشاهدُ هو `account_id` (وهو مفتاحُ الشخصِ في Trust). بلا رمزٍ أو برمزٍ منتهٍ/مُبطَلٍ أو لحسابٍ موقوف: `401 {code:"unauthenticated"}`؛ وتعذّرُ مخزنِ الحسابات: `503 {code:"auth_unavailable"}`. يُرفَضُ الإقلاعُ إن اجتمعَ `native` مع `TRUST_DEV_AUTH=1`، ورأسُ `x-identity-id` لا أثرَ له. وضعُ Core أدناه صارَ إرثاً يُختارُ صراحةً بـ`TRUST_AUTH_MODE=core` أو بـ`CORE_BASE_URL` وحدَه كما كان.
- **المصادقة (TR-6، إرث):** منفذٌ يُحقَنُ (`src/http/auth.ts`). في وضعِ Core (`CORE_BASE_URL`) يُرسَلُ `Authorization: Bearer <token>` وتُتحقَّقُ الجلسةُ لدى Core بـ`GET /v1/sessions/current`، والهويّةُ تأتي من جوابِ Core وحدَه (رأسُ `x-identity-id` لا أثرَ له). بلا رمزٍ صالحٍ أو بجلسةٍ منتهيةٍ/مُلغاةٍ أو بيانِ اعتمادِ خدمةٍ: `401 {code:"unauthenticated"}`؛ وعندَ تعذّرِ سؤالِ Core (انقطاع، مهلة، `5xx`، جوابٌ يخالفُ العقد): `503 {code:"auth_unavailable"}` ولا يمرُّ الطلب (Fail-Closed). `GET /health` وحدَه بلا مصادقة. الوضعُ التطويريُّ (رأسُ `x-identity-id` بـ`TRUST_DEV_AUTH=1`) محليٌّ وحدَه ومحظورٌ عندَ `NODE_ENV=production` — `docs/SECURITY.md` S-1.
- الصفحةُ تُخدَمُ برؤوسٍ صارمة: `content-security-policy: default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`، و`nosniff`، و`referrer-policy: no-referrer`، و`no-store`. ولا كتلةَ سكربتٍ مضمَّنةً فيها (مختبَرٌ في `tests/web-page.test.ts`).
- لا لغةَ تؤثّرُ في الجواب منذ TR-2: البطاقةُ لا تحملُ نصّاً مترجَماً (أُزيلَ اسمُ المدينة)، والنصوصُ تُترجَمُ في الواجهة بمفاتيحِها (`disclaimer_key`).

## ٢. المسارات

| المسار | الغرض | الجسم | الأجوبة |
| --- | --- | --- | --- |
| `GET /health` | فحصُ حياة، بلا مصادقة | — | `200 {ok:true}` |
| `GET /` | **صفحةُ التطويرِ الدنيا** (TR-4): تُخدَمُ من `web/` فقط حينَ يُحقَنُ `web` في الخادم (`TRUST_WEB_DIR`، افتراضياً `web`)، وذلك في الوضعِ التطويريِّ وحدَه؛ في وضعِ Core لا تُحقَنُ فيعودُ المسارُ `401`. بلا مصادقةٍ ولا بيانات | — | `200 text/html` · `404` حينَ لا صفحةَ |
| `GET /app.js` · `GET /app.css` | ملفّا الصفحةِ وحدَهما. أسماءٌ ثلاثةٌ ثابتة: لا يُشتَقُّ مسارٌ من الطلبِ فلا هروبَ من المجلّد | — | `200` بنوعِه · `404` |
| `GET /` · `GET /account.js` · `GET /app.css` (وضعُ `TRUST_AUTH_MODE=native`) | **صفحةُ الحسابِ الأصيل** (F-T02، 2026-12-16): `web/account/index.html` و`web/account/account.js` و`web/app.css` المشترَك، بالرؤوسِ نفسِها. تستعملُ `/v1/auth/register|login|logout|session|sessions|sessions/revoke-others|sessions/:id/revoke|recover/request` و`/v1/me/card` و`/v1/me/card/qr.svg` و`card.rotate_qr` بـ`Authorization: Bearer` وحدَه؛ الرمزُ في ذاكرةِ الصفحةِ لا في `localStorage`/`sessionStorage`/كعكة، فإعادةُ التحميلِ تُخرِج. `/app.js` (سكربتُ التطوير) لا يُخدَمُ في هذا الوضع فيعودُ `401`، و`/account.js` لا يُخدَمُ في وضعِ التطوير. في وضعِ Core لا صفحة | — | `200` بنوعِه · `401` لكلِّ اسمٍ آخر |
| `POST /v1/dev/enrollments` | **تطويريٌّ فقط** (TR-2): تسجيلُ شخصٍ يحاكي إسقاطَ هويّةِ Core. بلا مصادقة. لا يوجدُ إلّا حينَ `TRUST_DEV_AUTH=1`، وإلّا فهو مسارٌ مجهول (`401` بلا رأس، `404` به) | `{display_name}` (1–80) و`identity_verified?` (منطقيّ، الافتراضيّ `false`) ولا مفتاحَ آخر | `201 {identity_id, wasla_code}` · `400 invalid_request` · `503` |
| `POST /v1/events/core` | **مستلمُ أحداثِ Core** (TR-7): `core.identity.verified` v1 كما يسلّمُه `DeliveryWorker` في Core. **لا مصادقةَ بحامل**: الأصلُ يثبتُ بـ`x-wasla-signature` (HMAC-SHA256 على البايتاتِ الخامِ بسرِّ الاشتراك، مقارنةٌ ثابتةُ الزمن) ويُطابَقُ `x-wasla-event-id` بـ`event_id` في الجسم. حدُّ الجسمِ 64 KiB. لا يُركَّبُ إلّا حينَ `CORE_EVENT_SIGNING_SECRET` (≥ 32)، وإلّا فهو مسارٌ مجهول. Core يشترطُ `https`، فيُنشَرُ خلفَ إنهاءِ TLS. جدولُ الأجوبةِ وسببُ كلٍّ منها في `docs/EVENTS.md` §١.١ | ظرفُ الحدثِ كما يرسلُه Core | `200 {outcome:"applied"\|"duplicate"\|"stale"}` · `401 invalid_signature` · `409 event_id_conflict` · `413` · `422 invalid_event\|unsupported_event` · `503 store_unavailable` |
| `POST /v1/auth/register` | **تسجيلُ حسابٍ أصيلٍ** (TR-8): بريدٌ وكلمةُ مرورٍ، بلا صلةٍ بـCore. التجزئةُ `scrypt` والجلسةُ تُصدَرُ فوراً — التفصيلُ في §٥ | `{email, password, display_name?}` ولا مفتاحَ آخر (`display_name` 1–80 بلا محارفِ تحكّم) | `201` منحُ جلسة + `person:{wasla_code}` · `400 INVALID_REQUEST\|INVALID_EMAIL\|WEAK_PASSWORD` · `409 EMAIL_TAKEN` · `429 RATE_LIMITED` (حدُّ العميل) · `503 ACCOUNT_STORE_UNAVAILABLE` |
| `POST /v1/auth/login` | **دخولٌ** بكلمةِ المرور؛ يُحدُّ التخمينُ بعدَ خمسِ محاولاتٍ فاشلةٍ من العميلِ نفسِه في 15 دقيقة (وسقفٌ 10 للبريدِ من كلِّ العملاء — قرارُ المالك) | `{email, password}` | `200` منحُ جلسة · `400` · `401 INVALID_CREDENTIALS` · `403 ACCOUNT_SUSPENDED` · `429 RATE_LIMITED` · `503` |
| `GET /v1/auth/session` | **جلسةُ الحسابِ الحالية** من رمزِ الحاملِ المعتم | — | `200 {session_id, expires_at, account}` · `401 UNAUTHENTICATED` · `503` |
| `POST /v1/auth/logout` | **إبطالُ الجلسةِ الحالية**؛ لا جسمَ في النجاح | — | `204` بلا جسم · `401` · `503` |
| `POST /v1/auth/recover/request` | **طلبُ استعادةِ وصول**: يُسلَّمُ الرمزُ عبرَ منفذٍ محقونٍ ولا يُعادُ في الجوابِ أبداً؛ لا يكشفُ وجودَ الحساب | `{email}` | `202 {status:"accepted"}` دائماً للحسابِ الموجودِ والمجهول · `400 INVALID_EMAIL\|INVALID_REQUEST` · `503` |
| `POST /v1/auth/recover/confirm` | **إتمامُ الاستعادة**: يستهلكُ الرمزَ مرّةً واحدة، ويغيّرُ كلمةَ المرور، ويُبطلُ كلَّ الجلسات | `{token, new_password}` | `200 {ok:true}` · `400 WEAK_PASSWORD\|RECOVERY_TOKEN_INVALID\|INVALID_REQUEST` · `503` |
| `POST /v1/auth/password` | **تغييرُ كلمةِ المرور** بجلسةٍ صالحةٍ وكلمةِ المرورِ الحاليّة؛ يُبطلُ كلَّ الجلساتِ الأخرى ويُبقي الحاليّة. الفشلُ يُحتسَبُ في حدِّ دخولِ البريدِ نفسِه | `{current_password, new_password}` | `200 {ok:true}` · `400 CURRENT_PASSWORD_INVALID\|WEAK_PASSWORD\|INVALID_REQUEST` · `401` · `429 RATE_LIMITED` · `503` |
| `GET /v1/auth/sessions` | **جلساتي النشطة** بلا رموزٍ ولا تجزئات | — | `200 {sessions:[{session_id, created_at, expires_at, current}]}` · `401` · `503` |
| `POST /v1/auth/sessions/:session_id/revoke` | **إبطالُ جلسةٍ من جلساتي**؛ جلسةُ حسابٍ آخرَ أو المُبطَلةُ أو المعرّفُ المعيبُ سواءٌ | — | `204` · `401` · `404 NOT_FOUND` · `503` |
| `POST /v1/auth/sessions/revoke-others` | **إبطالُ كلِّ جلساتي إلّا الحاليّة** | — | `200 {revoked}` · `401` · `503` |
| `GET /v1/auth/accounts` | **قائمةُ الحسابات** للمديرِ وحدَه، مرتّبةً بالبريد، بصفحاتٍ بمؤشّر | `?limit=1..200` (افتراضياً 50) `&after=<email>` | `200 {accounts:[حسابٌ عامّ], next_after}` · `400` · `401` · `403 FORBIDDEN` · `503` |
| `GET /v1/auth/audit` | **سجلُّ تدقيقِ الأمن** للمديرِ وحدَه، كلُّه أو لحسابٍ واحد، **صفحةً صفحة** بترتيبِ `id` تصاعدياً (2026-12-16: كانَ يعيدُ الجدولَ كلَّه بلا حدّ). `limit` من 1 إلى 200 (افتراضياً 100)؛ `after` هو `next_after` من الصفحةِ السابقة؛ `next_after: null` يعني أنّها الأخيرة | `?account_id=<uuid>&limit=<1..200>&after=<id>` | `200 {entries:[{id, account_id, actor_account_id, event, detail, created_at}], next_after}` · `400` (`limit`/`after`/`account_id` معيب) · `401` · `403` · `503` |
| `PATCH /v1/auth/accounts/:account_id` | **إدارةُ حساب** (دورٌ أو حالة) للمديرِ وحدَه؛ لا يغيّرُ المديرُ نفسَه | `{status?}` أو `{role?}` | `200` حسابٌ عامّ · `400` · `401` · `403 FORBIDDEN` · `404 NOT_FOUND` · `503` |
| `POST /v1/network/people` | بطاقةُ ثقةِ شخص («من هذا؟»، U-2) — الشكلُ في §٤ | `{wasla_code}` أو `{qr_token}` | `200` بطاقة · `200 {found:false}` · `503 WASLA_QR_UNAVAILABLE` (لا سرَّ توقيع) · `503 NETWORK_STORE_NOT_AVAILABLE` |
| `GET /v1/network/overview` | نظرتي: علاقاتي ودوائري ودعواتي الواردة وتزكياتي المعطاةُ والمستلَمة وحدودي | — | `200` · `503` |
| `GET /v1/network/circles/:circle_id` | دائرةٌ أملكُها أو أنا عضوٌ نشطٌ فيها | — | `200` · `404 CIRCLE_NOT_FOUND` |
| `GET /v1/me/card` | **بطاقتي** (U-1، TR-4): `{wasla_code, display_name, identity:{verified}, qr:{token, version} \| null}`. يكونُ `qr` قيمةَ `null` حينَ لا سرَّ توقيع، والبطاقةُ تعملُ مع ذلك | — | `200` · `401` · `409 ACTOR_UNAVAILABLE` (السائلُ ليسَ شخصاً نشطاً) · `503` |
| `GET /v1/me/card/qr.svg` | رمزُ QR الحاليُّ صورةَ SVG للعرضِ أو الطباعة. هذا المسارُ الوحيدُ الذي لا يعيدُ JSON في النجاح، ورؤوسُه `image/svg+xml` و`nosniff` و`content-security-policy: default-src 'none'` و`no-store` | — | `200` SVG · `401` · `409 ACTOR_UNAVAILABLE` · `503 WASLA_QR_UNAVAILABLE` |
| `GET /v1/me/export` | **تصديرُ بياناتي** (U-6، TR-5): مستندٌ واحدٌ `{schema:"trust.me.export.v1", exported_at, subject, network, includes, excludes}` يضمُّ البطاقةَ والعلاقاتِ والدوائرِ والدعواتِ والتزكياتِ والحدود، برؤوسِ `content-disposition: attachment` و`no-store`. لا يقرأُ مخزناً جديداً: يُركَّبُ من `me` + `overview`. **منذ 2026-12-11** يحملُ `subject.identity_verification` حالةَ التوثيقِ الدائمةَ التي سلّمَها Core (`{source:"wasla-core", status, channel_type, verified_at}`) أو `null` قبلَ أيِّ حدث، وتُذكَرُ في `includes`؛ `principal_id` الداخليُّ لـCore لا يُصدَّر. الإضافةُ حقلٌ جديدٌ لا يغيّرُ حقلاً قائماً فيبقى `v1` | — | `200` · `401` · `409 ACTOR_UNAVAILABLE` · `503 NETWORK_STORE_NOT_AVAILABLE` |
| `POST /v1/network/commands` | أمرٌ واحد من القائمةِ المغلقة | انظر §٣ | `200 {ok:true, level?, circle_id?}` · `200 {found:false}` · `400` · `409 <reason>` |

## ٣. الأوامر (`POST /v1/network/commands`)

| `command` | الحقول | ملاحظات |
| --- | --- | --- |
| `relationship.set` | `wasla_code`, `state` ∈ `saved·restricted·blocked·none` | الحظرُ يقطعُ العضويّاتِ والتزكياتِ في الاتّجاهين |
| `circle.create` | `name` (1–40) | حدُّ 20 دائرةً للمالك |
| `circle.delete` | `circle_id` | للمالكِ فقط |
| `circle.invite` | `circle_id`, `wasla_code`, `note?` (≤140) | 50 مقعداً، 20 دعوةً/24 ساعة، مهلةُ 7 أيّام |
| `circle.respond` | `circle_id`, `action` ∈ `accept·decline` | |
| `circle.leave` | `circle_id` | |
| `circle.remove_member` | `circle_id`, `wasla_code` | للمالكِ فقط |
| `circle.notification_policy` | `circle_id`, `policy` ∈ `all·important·none` | للعضوِ النشط |
| `endorsement.give` / `endorsement.revoke` | `wasla_code` | يتطلّبُ `CIRCLE_MEMBER` على الأقلّ |
| `endorsement.display` / `endorsement.hide` | `wasla_code` (المزكّي) | موافقةُ صاحبِ الملفّ |
| `card.rotate_qr` | لا حقول (`{command}` وحدَه؛ أيُّ مفتاحٍ زائدٍ `400`) | منذ TR-4: يزيدُ `qr_token_version` فيصيرُ كلُّ رمزٍ سابقٍ `{found:false}` عندَ المسح، ويبقى `wasla_code` كما هو. يعيدُ `{ok:true}` |

أسبابُ `409` قائمةٌ مغلقة: `SELF`، `INVALID`، `ACTOR_UNAVAILABLE`، `CIRCLE_NOT_FOUND`، `CIRCLE_LIMIT`، `MEMBER_LIMIT`،
`DAILY_INVITE_LIMIT`، `NOT_ELIGIBLE`، `ALREADY_MEMBER`، `ALREADY_INVITED`، `NOT_A_MEMBER`، `ENDORSEMENT_NOT_FOUND`
(و`SELF`/`INVALID` تُعادانِ `400`). سببٌ خارجَ القائمةِ من المخزنِ يُعامَلُ عطلاً `503`.

## ٤. شكلُ البطاقة (`POST /v1/network/people`) منذ TR-2

```json
{
  "found": true,
  "self": false,
  "wasla_code": "WSL-1N92-4R6N-1",
  "first_name": "Salem",
  "relationship": { "level": "NONE", "writable": true, "visibility": "card", "can_endorse": false },
  "trust": {
    "identity": { "verified": true },
    "endorsement": {
      "opt_in_endorsed_by_viewer": false,
      "endorsed_by_circle_members": [],
      "disclaimer_key": "trust.endorsement.disclaimer"
    }
  }
}
```

- `trust.identity.verified`: حالةُ توثيقِ الهويّةِ **كما يملكُها Core** (`core.identity.verified`)؛ Trust لا يوثّقُ أحداً.
- **أُزيلَ في TR-2 (تغييرٌ كاسرٌ مقصود):** `role_badge`، و`trust.official_verification` (المدينة، ملخّصُ المركبة)، و`trust.track_record`
  (الدور، عددُ الرحلات، التقييم). هذه مفرداتُ Move (H-3)؛ لا مستهلكَ خارجيّاً لهذه الواجهةِ يتأثّر. وأُزيلَ `role` من صفوفِ
  `overview.contacts` و`circle.members`.
- المحجوبُ (`level: "BLOCKED"`) يُعادُ بـ`trust: null`؛ و`self: true` لرمزِ السائلِ نفسِه.
- اختبارُ `tests/enrollment.test.ts` يفرضُ أن لا تحملَ البطاقةُ ولا النظرةُ ولا الدائرةُ أيّاً من مفرداتِ Move.

## ٥. الحساباتُ الأصيلةُ (TR-8)

الحسابُ الأصيلُ هويّةٌ يملكُها Trust وحدَه (ADR 0001): لا يقرأُ هذا السطحُ `identity_id` ولا يستشيرُ Core،
ولا ربطَ ضمنيّاً بين الحسابِ وهويّةِ Core. المصادقةُ هنا **رمزُ حاملٍ معتم** يُصدِرُه Trust (`Authorization: Bearer`)
لا جلسةَ Core؛ ووضعُ Core (TR-6) يبقى مساراً مستقلاً لسطحِ الشبكةِ وحدَه.

```json
{
  "token": "…32 بايتاً base64url…",
  "expires_at": "2026-12-13T03:00:00.000Z",
  "account": {
    "account_id": "…uuid…",
    "email": "person@example.com",
    "role": "member",
    "status": "active",
    "created_at": "2026-12-12T15:00:00.000Z",
    "updated_at": "2026-12-12T15:00:00.000Z"
  }
}
```

- **ما لا يخرجُ أبداً:** `password_hash`، وتجزئةُ الرمزِ، ورمزُ الاستعادة. الاستعادةُ تُسلَّمُ عبرَ منفذِ
  `deliverRecovery` المحقونِ (بريدٌ في الإنتاج، وهو خارجَ نطاقِ هذه الدفعةِ كـEXT-OTP)؛ وطلبُ بريدٍ مجهولٍ
  يعودُ `202` بالشكلِ نفسِه فلا يُكشفُ وجودُ الحساب. `trust_account_audit` لا يحملُ كلمةَ مرورٍ ولا رمزاً.
- **الأدوارُ** قائمةٌ مغلقة: `member` (افتراضيُّ التسجيل) و`reviewer` و`admin`؛ ولا يُرقّي أحدٌ نفسَه:
  تغييرُ الدورِ والحالةِ عبرَ `PATCH` للمديرِ وحدَه، ويرفضُ المديرُ تغييرَ حسابِه.
- **الحياةُ:** `active` و`suspended`. الحسابُ الموقوفُ لا يدخلُ (`403 ACCOUNT_SUSPENDED`) وجلساتُه القائمةُ
  تصيرُ `401` فوراً لأنّ كلَّ طلبٍ يقرأُ حالةَ الحسابِ من المخزن، والإيقافُ نفسُه يُبطِلُ كلَّ جلساتِ الحسابِ ورموزَ
  استعادتِه المعلَّقة، فإعادةُ التفعيلِ لا تُحيي أيّاً منها ويدخلُ صاحبُ الحسابِ من جديد. الإيقافُ وإعادةُ التفعيلِ حدثانِ في السجلّ.
- **الجلسةُ** 12 ساعةً، والرمزُ 32 بايتاً عشوائيّةً ولا يُحفَظُ إلّا `sha256` منه. `logout` يُبطلُ الجلسةَ
  الحاليةَ وحدَها؛ والاستعادةُ تُبطلُ كلَّ جلساتِ الحسابِ في معاملةٍ واحدة.
- **حدُّ المحاولات:** خمسُ محاولاتِ دخولٍ فاشلةٍ للبريدِ نفسِه **من العميلِ نفسِه** في 15 دقيقةً ⇒ `429 RATE_LIMITED`
  (والسادسةُ تُسجَّلُ `blocked`)، وسقفٌ موزَّعٌ للبريدِ من كلِّ العملاءِ معاً: **10** في النافذةِ نفسِها
  (`maxFailedLoginsPerEmail`، **قرارُ المالك 2026-12-18: 10 إخفاقاتٍ لكلِّ بريدٍ في 15 دقيقة**؛ لا يُغيَّرُ دونَ قرارٍ جديد). كانَ الحدُّ الأوّلُ للبريدِ من كلِّ العملاء (حتّى
  2026-12-16)، فكانَ أيُّ أحدٍ يقفلُ بريداً على صاحبِه بخمسِ محاولات. حينَ لا يُعرَفُ العميلُ تشتركُ كلُّ الطلباتِ في عميلٍ «مجهولٍ» واحدٍ حدُّه خمس، والسقفُ 10 فوقَه؛ وتخمينُ كلمةِ المرورِ الحاليّةِ في تغييرِها يُحتسَبُ في سقفِ البريدِ نفسِه (10)؛
  والمحاولاتُ المحجوبةُ لا تُحتسَبُ في السقفِ الموزَّع؛ والمحاولةُ على بريدٍ مجهولٍ تُكلِّفُ التحقّقَ نفسَه (`scrypt` على تجزئةٍ وهميّة)
  فلا يُقاسُ وجودُ الحسابِ بالزمن. الاستعادةُ خمسةُ طلباتٍ في الساعة، وما بعدَها يعودُ `202` بلا إرسال.
- **الشخصُ يولدُ مع الحساب (2026-12-12):** التسجيلُ يُنشئُ في المعاملةِ نفسِها صفَّ `trust_person` مفتاحُه
  `account_id` ويعيدُ `person.wasla_code`؛ `display_name` اختياريٌّ ويصيرُ الاسمَ المعروضَ في البطاقة، وغيابُه يُبقيه
  `null`. فيعملُ الحسابُ في الشبكةِ والبطاقةِ مباشرةً في `TRUST_AUTH_MODE=native` بلا Core.
- **حدُّ العميل (طبقةٌ ثانية):** خمسونَ دخولاً فاشلاً من عنوانِ العميلِ نفسِه في 15 دقيقةً على أيِّ بُرُد ⇒ `429`
  (يصدُّ رشَّ كلمةٍ واحدةٍ على آلافِ الحسابات)، وعشرونَ تسجيلاً من العميلِ نفسِه في الساعة ⇒ `429`. العنوانُ هو
  عنوانُ المقبس، ولا يُقرأُ `X-Forwarded-For` (آخرُ قفزةٍ فقط) إلّا بـ`TRUST_TRUSTED_PROXY=1` خلفَ وكيلٍ موثوق. ولا
  يُحفَظُ العنوانُ نفسُه: مفتاحُه `sha256`. القيمُ غيرُ إنتاجيّةٍ قابلةٌ للضبط (`ACCOUNT_LIMITS`).
- **أوّلُ مدير:** لا مسارَ HTTP يرقّي إلى `admin` بلا مدير. أداةُ العمليّات `npm run ops:bootstrap-admin -- --email …`
  (`src/ops/bootstrap-admin.ts`) على القاعدةِ مباشرةً ترقّي حساباً نشطاً قائماً فقط حينَ لا مديرَ نشطاً، تحتَ قفل،
  وتُسجّلُ `account.bootstrap_admin`؛ وما بعدَها عبرَ `PATCH` من مدير.
- **`401` و`403` هنا لا تخضعانِ لقاعدةِ No Block Oracle:** هذه مصادقةُ حسابٍ يملكُه السائلُ نفسُه، لا بحثٌ
  في شبكةِ أشخاصٍ آخرين؛ ولا تكشفُ `INVALID_CREDENTIALS` أيَّ فرقٍ بين بريدٍ مجهولٍ وكلمةِ مرورٍ خاطئة.

## ٦. التحقّق (TR-9)

المصادقةُ رمزُ الحسابِ الأصيل (`Authorization: Bearer`، TR-8) وحدَه، في كلِّ أوضاعِ الإقلاع. رمزٌ غائبٌ أو
مجهولٌ ⇒ `401 {code:"UNAUTHENTICATED"}`، وحسابٌ موقوف ⇒ `403`. كلُّ جوابٍ `cache-control: no-store`.
القواعدُ كلُّها في `docs/VERIFICATION.md`؛ **`grants_permissions` قيمتُه `false` دائماً**.

| المسار | مَن | الجسم / الاستعلام | الأجوبة |
| --- | --- | --- | --- |
| `POST /v1/verification/cases` | أيُّ حساب | `{kind:"account"}` أو `{kind:"identity"\|"provider", evidence:{document_type, issuing_country, document_last4}}` | `201` قضيّةٌ بشكلِ الصاحب · `400 INVALID_REQUEST` · `409 LIVE_CASE_EXISTS` · `409 PREREQUISITE_MISSING` (مزوّدٌ بلا هويّةٍ سارية) |
| `GET /v1/verification/cases` | الصاحب | — | `200 {cases:[…], level}` (قراءةُ الدليلِ تُسجَّل) |
| `GET /v1/verification/level` | الصاحب | — | `200 {account_id, level, basis:[{kind, case_id, approval_expires_at}], grants_permissions:false}` |
| `GET /v1/verification/cases/:id` | الصاحب | — | `200` · `404` (ومنه قضيّةُ غيرِك) |
| `POST /v1/verification/cases/:id/submit` | الصاحب | `{}` لـ`account`؛ `{document_number}` (4–32 حرفاً/رقماً، آخرُ أربعٍ تطابقُ الدليل) للباقي | `200` · `400 EVIDENCE_MISMATCH`/`PROVIDER_REJECTED_INPUT` · `409 INVALID_TRANSITION` · `503 PROVIDER_UNAVAILABLE` |
| `POST /v1/verification/cases/:id/withdraw` | الصاحب | — | `200` · `409 INVALID_TRANSITION` |
| `POST /v1/verification/cases/:id/respond` | الصاحب | `{confirmation:true}` | `200` (`in_review`) · `409` |
| `GET /v1/admin/verification/cases` | مراجع/مدير | `?status=&kind=&limit=1..200` (الافتراضيُّ الحالاتُ الحيّةُ بعدَ `open`) | `200 {cases:[…]}` **بلا دليل** (`has_evidence`)، وبلا قضايا السائلِ نفسِه، الأقدمُ أوّلاً · `403` |
| `GET /v1/admin/verification/cases/:id` | المُسنَدُ (`purpose=review`) أو مدير (`purpose=admin_audit`) | `?purpose=` إلزاميّ | `200` القضيّةُ كاملةً (تُسجَّلُ القراءة) · `400` · `403 FORBIDDEN`/`NOT_ASSIGNED` |
| `POST /v1/admin/verification/cases/:id/collect-provider-result` | مراجع/مدير | — | `200` (`pending_review`) أو `200 {status:"awaiting_provider", outcome:"pending"}` · `503` |
| `POST /v1/admin/verification/cases/:id/assign` | مراجعٌ لنفسِه؛ مديرٌ لغيرِه | `{assignee_account_id?, expected_version?}` | `200` · `403` · `409 STALE`/`INVALID_TRANSITION` |
| `POST /v1/admin/verification/cases/:id/request-information` | المُسنَد | `{reason_code: clearer_document\|additional_document\|confirm_details, expected_version?}` | `200` (مهلةُ 14 يوماً) · `403 NOT_ASSIGNED` |
| `POST /v1/admin/verification/cases/:id/decide` | المُسنَد (ليس الصاحب) | `{decision:"approved"\|"rejected", reason_code, expected_version?}` | `200` · `403` · `409 STALE`/`PROVIDER_FAILED`/`INVALID_TRANSITION` |
| `POST /v1/admin/verification/cases/:id/revoke` | مدير | `{reason_code: fraud_confirmed\|document_invalidated\|subject_request\|decision_error}` | `200` · `403` · `409` |
| `GET /v1/admin/verification/reports` | مدير | — | `200 {counts:[{kind,status,count}], backlog:{waiting, oldest_waiting_since}, chain:{ok, entries, broken_at}, grants_permissions:false}` |
| `GET /v1/admin/verification/decisions` | مدير | `?case_id=` | `200 {entries:[…]}` |
| `GET /v1/admin/verification/decisions/verify` | مدير | — | `200 {ok, entries, broken_at}` |
| `GET /v1/admin/verification/access-log` | مدير | `?case_id=&subject=` | `200 {entries:[{actor_account_id, purpose, fields, at, …}]}` |
| `POST /v1/admin/verification/retention/run` | مدير | — | `200 {expired, information_expired, evidence_purged}` |
| `POST /v1/admin/verification/subjects/:account_id/erase` | مدير (ليس نفسَه) | `{reason_code: subject_request\|account_closed\|legal_obligation}` | `200 {cases}`. ومعَ خدمةِ قنواتِ الاتّصال: `200 {cases, contact_channels, contact_codes, core_erasure}` (F-13). `core_erasure` = `{state: pending\|retained\|failed\|complete, complete, attempts, last_error, next_attempt_at, completed_at, link_ended, erased:{account_links, review_cases, identity_links}, retained:[{identity_link_id, channel_type, reason}], owner: "wasla-core"}` أو `null` بلا خدمة؛ **`complete: true` وحدَه محوٌ مكتمل في Core**. تعذُّرُ مخزنِ القنواتِ ⇒ `503 CONTACT_STORE_UNAVAILABLE`، وتعذُّرُ دفترِ محوِ Core ⇒ `503 CORE_ERASURE_STORE_FAILED`؛ والإعادةُ آمنة |

- **أسبابُ الرفض:** `document_unreadable`، `document_expired`، `details_mismatch`، `provider_failed`، `suspected_fraud`،
  `incomplete`، `other`. **أسبابُ الموافقة:** `evidence_sufficient`، `provider_clear_confirmed` (لنتيجةِ `clear` فقط).
- **شكلُ الصاحب** لا يحملُ `assigned_reviewer_id` ولا `decided_by` ولا `provider_ref` ولا `provider_result`.
- **`GET /v1/me/export`** يضيفُ `verification:{cases, level}` و`"verification_cases"` في `includes` حينَ يُركَّبُ التحقّق.
- `404 {code:"not_found"}` لأيِّ مسارٍ أو فعلٍ آخرَ تحتَ البادئتين.

## ٦.١ قنواتُ الاتّصالِ والربطُ بـCore (TR-10)

المصادقةُ نفسُها (`Bearer` الحسابِ الأصيل؛ غيابُه ⇒ `401`). **لا يعودُ الرمزُ في أيِّ جواب**، والوجهةُ تُعرَضُ تلميحاً
فقط (إلّا في التصديرِ لصاحبِها). القواعدُ في `docs/VERIFICATION.md` §٧.١–٧.٢. غيابُ الخدمةِ في الإقلاع ⇒ `503`.

| المسار | الجسم | الأجوبة |
| --- | --- | --- |
| `POST /v1/verification/contact/otp` | `{channel:"email"\|"phone", destination}` (الهاتفُ E.164) | `202 {otp_id, channel, destination_hint, expires_at}` · `400 INVALID_REQUEST` · `429 RATE_LIMITED` (أيُّ مستوىً من حدودِ F-16 — الجسمُ نفسُه لكلِّ المستويات، `docs/VERIFICATION.md` §٧.١) · `503 SENDER_UNAVAILABLE` (لا منفذَ للقناة) |
| `POST /v1/verification/contact/otp/confirm` | `{otp_id, code}` (ستُّ خانات) | `200 {channel:{channel, destination_hint, verified_at}, level}` · `404 NOT_FOUND` · `409 OTP_USED`/`OTP_LOCKED` · `410 OTP_EXPIRED` · `422 OTP_MISMATCH {attempts_remaining}` · `503` |
| `GET /v1/verification/contact/channels` | — | `200 {channels:[{channel, destination_hint, verified_at}]}` |
| `POST /v1/verification/contact/approve` | — | `200` المستوى (إعادةُ اعتمادٍ آمنةٌ إن تعذّرَ بعدَ الاستهلاك) · `404` بلا قناةٍ موثَّقة |
| `POST /v1/verification/core-link` | `{channel:"email"\|"phone"}` (قناةٌ موثَّقة) | `200` العرض · `400` · `409 CHANNEL_NOT_VERIFIED` · `502 CORE_REFUSED`/`CORE_CONTRACT_VIOLATION`/`CORE_INVALID_REQUEST` · `503 CORE_LINKS_DISABLED`/`CORE_UNAVAILABLE` |
| `GET /v1/verification/core-link` | — | `200` العرض (يقرأُ القضيّةَ من Core إن وُجِدَ تعارض) |

**العرض:** `{status:"not_linked"|"linked"|"conflict", channel, account_link_id, review_case:{review_case_id, conflict_kind,
status, decision, decision_reason, assigned, opened_at, updated_at, resolved_at, read_at}|null, review_case_fresh,
review_owner:"wasla-core", read_only:true, grants_permissions:false}` — بلا معرّفِ هويّةٍ من Core. لا مسارَ في Trust
يسندُ قضيّةً أو يقرّرُها أو يستأنفُها: ذلك في Core وحدَه.

- **`GET /v1/me/export`** يضيفُ `contact_channels` (بالوجهةِ كاملةً لصاحبِها، بلا رمزٍ ولا تجزئة) و`core_link`،
  واسمَيهما في `includes`، حينَ تُركَّبُ الخدمتان.

## ٦.٢ نداءُ Trust الصادرُ إلى Core: `POST /v1/events` (ناقلُ الصادر، 2026-12-13)

لا مسارَ جديداً في Trust (منفذُ صحّةِ العاملِ `127.0.0.1` فقط، EVENTS §3.3، ليسَ جزءاً من API). ناقلُ الصادرِ (`npm run ops:outbox-relay`) **عميلٌ** لعقدِ Core
(`contracts/openapi/core-v1.yaml`، `POST /v1/events`): يرسلُ ظرفَ `trust.verification.changed` v1 كما في
`contracts/events/trust.verification.changed.v1.schema.json` مع `Authorization: Bearer <TRUST_CORE_SERVICE_TOKEN>`
و`x-correlation-id`، وينتظرُ `202 {event_id, accepted, first_delivery}`. `contracts/core-pin.json` يحملُ منذ الآن
`capabilities.trust_event_ingress` (`true` منذ `0453cb3`، CORE #128؛ كانت `false` عندَ `e86dcbf`)، والناقلُ لا يعملُ
إلّا حينَ تكونُ `true`. اعتمادُ Trust (`service_name` `wasla-trust`، صلاحيّةُ `events.submit`) لا يُرسِلُ إلّا `trust.*`. التصنيفُ والترتيبُ والإغلاقُ في `docs/EVENTS.md` §٣.٢.

## ٦.٣ حالةُ صندوقِ الصادرِ لمدير: `GET /v1/admin/outbox/status` (2026-12-13)

| المسار | الدور | الأجوبة |
| --- | --- | --- |
| `GET /v1/admin/outbox/status` | مدير (`role: admin` القائم؛ لا صلاحيّةَ جديدة) | `200 {status:{pending, due, retrying, refused, dead, requeued, blocked_behind_dead, oldest_pending_at, last_delivered_at, last_attempt_at}, health:{health:"ok"\|"degraded"\|"failing", reasons, oldest_pending_age_ms}}` · `401 UNAUTHENTICATED` · `403 FORBIDDEN` (عضوٌ أو مراجع، أو معلَّق) · `503 OUTBOX_UNAVAILABLE` (لا قاعدة، أو تعذّرت) |

- المصادقةُ رمزُ الحسابِ الأصيل، والدورُ يُفحَصُ **قبلَ** المسار: غيرُ المديرِ يُجابُ `403` لكلِّ ما تحتَ `/v1/admin/outbox/`،
  والمديرُ `404 not_found` لما سوى `GET …/status`.
- الحالةُ والحكمُ كما في `ops:outbox-status` (`docs/EVENTS.md` §٣.٣)، وعتبةُ `degraded` من `TRUST_OUTBOX_STALE_AFTER_MS`
  (افتراضيّاً 15 دقيقة؛ قيمةٌ فاسدةٌ ترفضُ الإقلاع). **`failing` يبقى `200`**: هذا تقريرٌ لمدير؛ الفحصُ الآليُّ منفذُ صحّةِ العامل.
- أعدادٌ وأزمنةٌ فقط: لا ظرفَ ولا معرّفَ حدثٍ أو شخص، فلا يُسجَّلُ في سجلِّ الوصولِ الحسّاس. للقراءةِ فقط: إعادةُ
  الجدولةِ تبقى أمرَ تشغيلٍ (`ops:outbox-requeue`)، لا مسارَ HTTP.

## ٧. مخطَّطٌ في الدفعاتِ القادمة (غيرُ موجودٍ اليوم)

| المسار المقترَح | القصّة | الدفعة |
| --- | --- | --- |


## ٨. ملاحظة تثبيت Core (2026-12-20)

تحديث تثبيت Core إلى `52f296a4` في هذا الطلب لا يضيف مساراً ولا يغيّر شكل جواب؛ واجهةُ Trust الموصوفة أعلاه تبقى كما هي، والتغيير يخص مطابقة عقد Core واختبار الحافة فقط.

تحديث تثبيت Core إلى `da9e2c5e` (2026-12-26، XPIN-02) لا يضيف مساراً ولا يغيّر شكل جواب في Trust. تغيّر في Core `POST /v1/trust/commands` (صار `410 TRUST_MOVED`، ADR 0039)، وTrust لا يستدعيه.

تحديث تثبيت Core إلى `e5b93e68` (2026-12-26، XPIN-03) لا يضيف مساراً ولا يغيّر شكل جواب في Trust؛ بصمات عقود Core الأربع لم تتغيّر.
