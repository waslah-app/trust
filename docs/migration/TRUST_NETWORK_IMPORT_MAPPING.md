# استيرادُ شبكةِ الثقةِ من Core — الخريطةُ والتشغيلُ والإثبات (الخطوة 4)

> **الحالة:** أداةٌ منفَّذةٌ ومُختبَرةٌ **على قواعدَ مؤقّتةٍ فقط** (PostgreSQL محلّيٌّ أو قواعدُ CI). لم تُشغَّل على أيِّ
> قاعدةٍ مشتركةٍ أو إنتاجيّة، ولا يوجدُ نشرٌ إنتاجيٌّ لـCore ولا لـTrust (`deploy/README.md`؛ Core `RISK_REGISTER` OPS-1).
> هذه الوثيقةُ لا تقولُ إنّ أيَّ بياناتٍ نُقِلَت؛ الخطوةُ 5 (الترحيلُ الأوّليُّ في الإنتاج) قرارُ المالك.
> **التوجيه:** توجيهُ المالك 2026-12-26 §5؛ خطّةُ النقل `TRUST_OWNERSHIP_MIGRATION.md` §3 و§4 و§6 و§7 الخطوة 4.

## ١. من يفعلُ ماذا

| الطرف | الملف | الدور |
| --- | --- | --- |
| Core ([waslah-app/core#204](https://github.com/waslah-app/core/pull/204)) | `wasla-core:scripts/trust-network-export.mjs` (المنطق: `scripts/lib/trust-network-export.mjs`) | يقرأُ جداولَ `0023` الخمسةَ في معاملةٍ واحدةٍ `REPEATABLE READ READ ONLY`، ويترجمُ كلَّ `identity_id` إلى حسابِ Trust عبرَ `account_link` (`system = wasla-trust`، `status = active`) **وحدَه**، ويكتبُ دفعةً `wasla.trust-network-export.v1` لا تحملُ أيَّ معرّفِ هويّةٍ من Core (يفحصُ النصَّ قبلَ كتابتِه)، وتقريراً داخليّاً لـCore بالصفوفِ المجمَّدةِ بمفاتيحِ Core |
| Trust | `src/migration/trust-network-import.ts` + `src/ops/trust-network-import.ts` (`npm run ops:trust-network-import`) | يتحقّقُ من الدفعة، ويطبّقُها على قاعدةِ Trust وحدَها بقطعٍ ذرّيّة، ويسجّلُ كلَّ شيءٍ في دفترِ `0014`، ويُثبتُ الوجهةَ أمامَ الدفعة، ويتراجعُ عن تشغيلٍ عندَ الطلب |
| Trust | `migrations/0014_trust_network_import.sql` (+ `migrations/down/0014_trust_network_import.down.sql` يدويّ) | الدفتر: `trust_network_import_run`، `_phase`، `_provenance`، `_circle_map`، `_issue` |

المستورِدُ **لا يتّصلُ بـCore أبداً**: يقرأُ ملفَّ الدفعة. لذلك لا يمكنُ لفشلِ الوجهةِ أن يمسَّ المصدر، ويُثبتُه الاختبار
`tests/core-live/trust-network-migration.test.ts` (لقطةُ صفوفِ المصدرِ قبلَ الفشلِ وبعدَه وبعدَ الاستئناف متطابقة).

**انحرافٌ موثَّقٌ عن §٥ من الخطّة:** الخطّةُ تقترحُ `POST /v1/service/network/import`. التجربةُ في الخطوة 4 تسلّمُ الدفعةَ
ملفّاً (لا مسارَ HTTP جديد، ولا عقدَ يُسجَّلُ في سجلِّ Core). نقطةُ HTTP تحتاجُ تسجيلَ عقدٍ وقرارَ مصادقةٍ، فهي خارجَ هذا الطلب.

## ٢. خريطةُ الحقول: المصدرُ ← الدفعةُ ← الوجهة

مفتاحُ عدمِ التكرار في كلِّ صفّ: `(source_system = 'core', source_table, source_row_key)` في
`trust_network_import_provenance` (مفتاحٌ أساسيّ). `source_row_key` يتكوّنُ من معرّفاتِ حساباتِ Trust أو معرّفاتِ دوائرِ/موافقاتِ Core
فقط (قيدُ تعبيرٍ نمطيٍّ في `0014`)، فلا يدخلُ معرّفُ هويّةٍ من Core قاعدةَ Trust.

| جدولُ Core (`0023`) | حقلُ الدفعة | جدولُ Trust | `source_row_key` | قواعد |
| --- | --- | --- | --- | --- |
| `trust_relationship` | `owner_account_id`، `counterpart_account_id`، `state`، `created_at`، `updated_at` | `network_relationships` (المفتاحُ نفسُه بعدَ الترجمة) | `owner:counterpart` | يخرجُ من Core فقط إن كانَ الطرفانِ مربوطَين. التعارضُ مع صفٍّ أصيلٍ في Trust: **الأشدُّ تقييداً يغلب** (`blocked` > `restricted` > `saved`) ⇒ `merged` وتُحفَظُ الحالةُ السابقةُ في `prior`؛ وإلّا يبقى الأصيل ⇒ `kept_destination`. كلاهما مشكلةُ `conflict` |
| `trust_circle` | `source_circle_id`، `owner_account_id`، `circle_type`، `name`، `created_at` | `circles` (معرّفٌ **جديد** `gen_random_uuid()`)، `updated_at = created_at` | `source_circle_id` | الخريطةُ `(core, old_id) → new_id` في `trust_network_import_circle_map`. `city_id` غيرُ موجودٍ في `0023`، فلا شيءَ يُحذَف |
| `trust_circle_member` | `source_circle_id`، `member_account_id`، `status`، `invited_by_account_id`، `note`، `hidden_from_member`، `invited_at`، `expires_at`، `joined_at`، `notification_policy` | `circle_members` (`circle_id` من الخريطة) | `source_circle_id:member` | الدعوةُ المنتهيةُ عندَ `as_of` التصديرِ لا تخرجُ من Core، والمنتهيةُ عندَ وقتِ الاستيراد (`--as-of`) لا تُكتَبُ (`expired`). الداعي غيرُ المربوط أو غيرُ الصالحِ في Trust ⇒ `null` (معدودٌ في `invited_by_nulled`). الدائرةُ غيرُ المستورَدة ⇒ `orphan` |
| `trust_consent_log` | `source_consent_id`، `source_circle_id`، `circle_deleted`، `actor_account_id`، `subject_account_id`، `action`، `created_at` | `circle_consent_log` (`id` جديد، **إلحاق**) | `source_consent_id` | `action = 'migrated:core:' || action` (فلا يُحتسَبُ في حدِّ الدعواتِ اليوميّ الذي يعدُّ `circle.invite` وحدَه)، و`created_at` الأصليّ بالميكروثانية. دائرةٌ محذوفةٌ في Core ⇒ `circle_id = null` |
| `trust_endorsement` | `endorser_account_id`، `subject_account_id`، `endorser_consented_at`، `subject_consented_at`، `endorser_revoked_at`، `subject_revoked_at`، `updated_at` | `network_endorsements`، `created_at = endorser_consented_at` | `endorser:subject` | تخرجُ من Core فقط إن وُجِدَت **الموافقتان** في Core ولم تُسحَب أيٌّ منهما (`not_mutual` يبقى مجمَّداً). تزكيةٌ أصيلةٌ في Trust للزوجِ نفسِه تبقى كما هي (`kept_destination`)؛ **لا تُركَّبُ موافقةٌ من مصدرَين** |

**الحسابُ الصالحُ في Trust** (مرحلةُ `accounts`): `trust_account` موجود، و`trust_person` (`identity_id` = الحساب، TR-8) موجودٌ وغيرُ
ممحوّ، و`trust_core_link.status = linked` و`account_link_id` يساوي ما في الدفعة. كلُّ حسابٍ غيرِ صالحٍ مشكلةُ `orphan` بسببِه
(`account_missing`، `person_missing`، `person_erased`، `core_link_missing`، `core_link_conflict`، `core_link_mismatch`)،
وكلُّ صفٍّ يذكرُه يتيمٌ `account_unusable` — لا يُكتَبُ في الوجهة.

**الدفعة** تُرفَضُ كلُّها قبلَ أيِّ كتابة (`BatchRefused`، رمزُ الخروج 2) إن: اختلفَ التنسيق أو `source_system`، أو نقصَ حقلٌ أو
زادَ (مثلاً `identity_id`)، أو خالفَت قيمةٌ شكلَها، أو ذكرَ صفٌّ حساباً غيرَ مدرجٍ في `accounts`، أو لم تطابق البصمةُ المعلنةُ أو العددُ
المعلنُ الصفوف. الصفوفُ المكرَّرةُ بالمفتاحِ نفسِه: نسخٌ متطابقةٌ ⇒ تُستورَدُ مرّةً ومشكلةُ `duplicate`؛ نسخٌ مختلفةٌ ⇒ لا يُستورَدُ منها شيءٌ
ومشكلةُ `conflict` (`different_copies_in_batch`).

## ٣. القواعدُ القانونيّةُ للبصمات

- لكلِّ جدولٍ ترتيبُ حقولٍ ثابت (`FIELDS`، متطابقٌ في الطرفَين). سطرُ الصفّ = `JSON.stringify([قيمُ الحقولِ بالترتيب])`.
- الأوقاتُ نصوصٌ `YYYY-MM-DDTHH:MM:SS.ffffffZ` يكتبُها PostgreSQL (`to_char … US`)، لا تمرُّ بـ`Date`، فلا تضيعُ الميكروثانية.
- بصمةُ الجدول = sha256 لأسطرِه مرتّبةً ومضمومةً بـ`\n`. Core يكتبُها في `checksums`، وTrust يعيدُ حسابَها ويرفضُ عندَ الاختلاف.
- **بصمةُ الوجهة** (مرحلةُ `verify`): لكلِّ صفٍّ نتيجتُه `inserted` يُقرأُ من جدولِ Trust ويُعادُ إلى صورةِ الدفعة (الدائرةُ عبرَ الخريطة،
  و`migrated:core:` في الإجراء، و`created_at` للتزكية)، وتُقارَنُ بصمتُه ببصمةِ المتوقَّعِ من الدفعة. الداعي الذي صارَ `null` يُتوقَّعُ `null`.
- **المحاسبة:** كلُّ صفٍّ في الدفعة إمّا له أثرُ مصدرٍ وإمّا مشكلةٌ مسجَّلةٌ في هذا التشغيل؛ `unaccounted_rows` يجبُ أن يكونَ 0.
  ومعه: لا صفَّ مستورَداً على حسابٍ غيرِ مربوط، ولا دائرةَ مستورَدةً بلا خريطة.
- Core يحفظُ في تقريرِه الداخليِّ **بصمةَ لقطةِ المصدر** (sha256 لكلِّ صفٍّ بـ`row_to_json` في الجداولِ الخمسة و`account_link`)،
  و`verify-source` يعيدُ حسابَها ليُثبتَ أنّ المصدرَ لم يتغيّر.

## ٤. الدفتر (`0014`) والضمانات

| الضمان | كيف |
| --- | --- |
| لا إدراجَ أعمى | كلُّ إدراجٍ في جدولِ وجهةٍ `on conflict … do nothing` (أو معرّفٌ جديدٌ مع خريطة)، ويُلتزَمُ في المعاملةِ نفسِها مع صفِّ أثرِ المصدرِ الفريد؛ إن وُجِدَ الأثرُ لا تُكتَبُ الوجهة |
| إعادةُ التشغيل | تشغيلٌ جديدٌ للدفعةِ نفسِها بعدَ اكتمالِها: كلُّ صفٍّ `already_present`، صفرُ كتابات. صفُّ مصدرٍ تغيّرَ محتواه بعدَ استيرادِه: `drift` يُبلَّغُ ولا يُكتَب |
| الاستئناف | الدفعةُ تُعرَّفُ بـsha256 بايتاتِها، وفهرسٌ فريدٌ جزئيٌّ يسمحُ بتشغيلٍ مفتوحٍ (`running`/`failed`) واحدٍ لكلِّ دفعة. الانقطاعُ (موتُ المسار، انقطاعُ الاتّصال، فشلُ الوجهة) يتركُ القطعَ الملتزَمةَ فقط؛ التشغيلُ التالي يستأنفُ التشغيلَ نفسَه (`attempts + 1`) ويتخطّى الملتزَم |
| مستورِدٌ واحد | `pg_try_advisory_lock(hashtext('wasla.trust-network-import:' || current_schema()))`؛ الثاني يخرجُ بالرمز 4 |
| الربطُ بدفعةِ Core (128-M1) | `--expect-batch-sha256 <64 hex>` إلزاميٌّ لـ`import` و`verify`: هو `batch_sha256` الذي طبعَه مُصدِّرُ Core وحفظَه في تقريرِه. بصمةُ البايتاتِ المقروءةِ إن خالفَته (ولو ببايتٍ واحد) تُرفَضُ الدفعةُ قبلَ أيِّ اتّصالٍ بالكتابة (الرمز 2) |
| حارسُ المضيف (128-M2) | `src/migration/database-host-guard.ts` يقرأُ الهدفَ كما يقرؤه `pg` (`ConnectionParameters`): `?host=` وقوائمُ المضيفين و`?hostaddr=` و`PGHOST`/`PGHOSTADDR`. كلُّ هدفٍ خارجَ قائمةِ السماح (loopback، وما يسمّيه `TRUST_IMPORT_ALLOWED_HOSTS` صراحةً، مفصولاً بفواصل) يُرفَضُ قبلَ الاتّصال لكلِّ الأوامر (الرمز 2)، وكذا مساراتُ المقابسِ ما لم تُسمَّ |
| الدفعةُ الفارغة (128-L1) | دفعةٌ كلُّ جداولِها صفرُ صفوفٍ تُرفَضُ (الرمز 2) ما لم يُمرَّر `--allow-empty`؛ والسماحُ يُسجَّلُ في `trust_network_import_run.allow_empty` ويظهرُ في التقرير |
| المراحل | `validate`، `accounts`، `relationships`، `circles`، `circle_members`، `consent_log`، `endorsements`، `verify` (و`rollback`): صفٌّ لكلِّ مرحلةٍ بحالتِها ومحاولاتِها وأعدادِها |
| المشكلات | `trust_network_import_issue` إلحاقيٌّ (زنادا `update/delete` و`truncate`)، صفٌّ لكلِّ (تشغيل، جدول، مفتاح، نوع) |
| التشغيلُ الجافّ | `--dry-run`: كلُّ المراحلِ في معاملةٍ واحدةٍ (القطعُ نقاطُ حفظ) تُرتَدُّ في آخرِها؛ التقريرُ مطابقٌ للتطبيق ولا يبقى صفٌّ في الوجهةِ ولا في الدفتر |
| التراجع | `rollback --run <id>` (خطّةُ النقل §٧: «حذفُ المستورَدِ المُعلَّم بالمصدر»): معاملةٌ واحدةٌ تحذفُ ما أدرجَه التشغيلُ بأثرِه (والموافقاتُ فقط إن بدأ إجراؤها بـ`migrated:core:`)، وتعيدُ العلاقةَ المدموجةَ إلى `prior`، وتحذفُ الأثرَ والخريطة، وتعلّمُ التشغيلَ `rolled_back`. هذا الاستثناءُ الوحيدُ لإلحاقيّةِ `circle_consent_log` وهو يمسُّ صفوفَ الاستيرادِ وحدَها. المشكلاتُ تبقى. عضوٌ أضافَه Trust لاحقاً إلى دائرةٍ مستورَدةٍ يُحذَفُ معها (`on delete cascade`) — التراجعُ مخصّصٌ للتجربةِ قبلَ أن يكتبَ المستخدمون |

الأدوار: `deploy/postgres/trust-roles.sql` يمنحُ `wasla_trust_app` صلاحيّاتِ DML على جداولِ الدفترِ تلقائيّاً (امتيازاتٌ افتراضيّة)، ولا
`truncate`. أدوارُ المنتجاتِ الأخرى وPUBLIC بلا أيِّ صلاحيّةٍ على أيِّ جدولٍ أو تسلسلٍ في Trust — يُثبتُه
`tests/pg/runtime-roles.test.ts` (`wasla_core_app`، `wasla_core_owner`، `wasla_move_app`، `wasla_market_app`: فحصُ الفهرس ومحاولةٌ حقيقيّةٌ بـ`42501`).

## ٥. التشغيلُ على قاعدتَين مؤقّتتَين

```sh
# Core (Node 26): نسخةٌ مؤقّتةٌ من قاعدةِ Core على loopback — المُصدِّرُ يرفضُ غيرَ loopback إلّا بـ--allow-non-loopback.
DATABASE_URL=postgres://…@127.0.0.1:5432/core_copy node scripts/trust-network-export.mjs export \
  --batch /tmp/batch.json --report /tmp/core-report.json [--as-of 2026-12-26T00:00:00Z]

# Trust: تجربةٌ جافّة، ثمّ التطبيق، ثمّ الإثباتُ والتراجعُ عندَ الحاجة.
# SHA = batch_sha256 من مخرجاتِ المُصدِّر (أو من /tmp/core-report.json). مضيفٌ غيرُ loopback يحتاجُ TRUST_IMPORT_ALLOWED_HOSTS صريحاً.
npm run build
DATABASE_URL=postgres://…@127.0.0.1:5432/trust_copy npm run ops:trust-network-import -- import --batch /tmp/batch.json --expect-batch-sha256 $SHA --dry-run
DATABASE_URL=… npm run ops:trust-network-import -- import --batch /tmp/batch.json --expect-batch-sha256 $SHA --report-json r.json --report-text r.txt
DATABASE_URL=… npm run ops:trust-network-import -- verify --batch /tmp/batch.json --expect-batch-sha256 $SHA --run <run_id>
DATABASE_URL=… npm run ops:trust-network-import -- status
DATABASE_URL=… npm run ops:trust-network-import -- rollback --run <run_id>

# Core: المصدرُ لم يتغيّر منذُ التصدير.
DATABASE_URL=… node scripts/trust-network-export.mjs verify-source --report /tmp/core-report.json
```

رموزُ الخروج: 0 نجاح · 1 تعذّرُ القاعدة · 2 استعمالٌ خاطئٌ أو دفعةٌ مرفوضة · 3 فحوصُ الإثباتِ فشلت · 4 مستورِدٌ آخرُ يعمل.
التقريرُ `wasla.trust-network-import-report.v1` (JSON) ونصُّه للمراجعة: لكلِّ جدولٍ `in_batch`، `inserted`، `already_present`، `merged`،
`kept_destination`، `orphan`، `expired`، `duplicate`، `conflict_in_batch`، `drift`، وبصمتا الدفعةِ والوجهة؛ ثمّ الفحوصُ وكلُّ مشكلة.

## ٦. الاختبارات

| الملف | الوظيفةُ في CI | ما يُثبتُه |
| --- | --- | --- |
| `tests/pg/trust-network-import.test.ts` | «Verify against PostgreSQL» (و Node 26) | عالمٌ اصطناعيّ: الأعدادُ والبصماتُ والعلاقات، الحفاظُ على الأوقات، الدمجُ بالأشدّ، الخريطة، الإلحاقُ المعلَّم، إعادةُ التشغيلِ بصفرِ كتابات، الانجراف، التراجعُ إلى الأصيلِ تماماً ثمّ إعادةُ الاستيراد، الجافُّ لا يكتب، الدفعةُ المعيبةُ تُرفَضُ بلا كتابة، القفل، فشلُ الوجهةِ (زنادٌ يرفض) ثمّ الاستئناف، الاتّصالُ المقطوعُ في المنتصفِ ثمّ الاستئناف، و**SIGKILL حقيقيٌّ** لمسارٍ منفصلٍ ثمّ الاستئناف؛ ومراجعةُ trust#128: دفعةٌ مغيَّرةٌ ببايتٍ واحدٍ تُرفَضُ بلا كتابة (128-M1)، الدفعةُ الفارغةُ تخرجُ بغيرِ صفرٍ بلا `--allow-empty` ويُسجَّلُ السماحُ (128-L1)، وCLI يرفضُ كلَّ مضيفٍ خارجَ القائمةِ ومنه `?host=` (128-M2) |
| `tests/migration/database-host-guard.test.ts` | كلُّ وظائفِ الاختبار (بلا قاعدة) | الحارسُ يقرأُ ما يتّصلُ به `pg`: `?host=` و`?hostaddr=` وقوائمُ المضيفين والمقابسُ و`PGHOST`/`PGHOSTADDR` مرفوضةٌ خارجَ القائمة، و`TRUST_IMPORT_ALLOWED_HOSTS` يسمحُ بما يسمّيه فقط |
| `tests/pg/runtime-roles.test.ts` | «Verify against PostgreSQL» | أدوارُ المنتجاتِ الأخرى وPUBLIC بلا صلاحيّة، ودورُ التشغيلِ يصلُ الدفتر |
| `tests/core-live/trust-network-migration.test.ts` | «Verify against real Core (bearer)» | المُصدِّرُ الحقيقيُّ من نسخةِ Core ← المستورِد: لا معرّفَ هويّةٍ في الدفعة، الاستيرادُ مربوطٌ بـ`batch_sha256` الذي طبعَه المُصدِّر، فشلُ الوجهةِ لا يمسُّ المصدر، الاستئنافُ بتطابقِ البصمات، إعادةُ التشغيلِ بلا كتابة؛ و`POST /v1/trust/commands` ← `410 TRUST_MOVED`. منذ رفع الـpin إلى `e5b93e68` (XPIN-03) تجري حالاتُ الاستيرادِ ضدَّ المُصدِّرِ الحقيقيِّ في نسخةِ Core المثبَّتة، ولا تُتخطّى إلا بسببٍ مطبوع إن سبقَت النسخةُ المُصدِّر؛ وحالةُ `410` تجري لأنّ ADR 0039 فيها |
| `wasla-core:tests/trust-network-export.test.ts` | Core «Verify against PostgreSQL» | قواعدُ الترجمةِ والتجميدِ لكلِّ سبب، لا معرّفَ هويّة، الميكروثانية، البصمات، القراءةُ فقط، ولقطةُ المصدرِ تكشفُ تغييرَ ميكروثانيةٍ واحدة |
| `wasla-core:tests/trust.test.ts` («answers every legacy write with 410 TRUST_MOVED and writes nothing») | Core CI | تجميدُ الكتابةِ القديمة (ADR 0039) |

## ٧. ما لم يُفعَل

- لا ترحيلَ على أيِّ قاعدةٍ حقيقيّة؛ الخطوةُ 5 والأحجامُ الحقيقيّة (الخطوة 1) خارجَ هذا الطلب.
- لا مصدرَ Move Pro (`migrated:move-pro`): المُصدِّرُ لـCore وحدَه.
- لا مسارَ HTTP للاستيراد (§١ أعلاه)، ولا أحداثَ تُصدَر.
- الحوافُّ المجمَّدةُ تبقى في Core ويعدُّها تقريرُ Core؛ عرضُها على أصحابِها للاستيرادِ بإجراءٍ صريح (خطّةُ النقل §٣) لم يُبنَ.
- مهمّةُ التطابقِ الدوريّة (§٦.4) غيرُ مبنيّة؛ `verify` يُثبتُ الاستيرادَ لحظةَ تنفيذِه فقط (تعديلاتُ المستخدمين اللاحقةُ في Trust تُغيّرُ البصمةَ عمداً).
