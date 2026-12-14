# VALUNIVO — Runbook النقل الرسمي إلى الأربع قواعد (2026-12-14)

الأساس: PR #94، الفرع `feature/db-split-4-2026-11-30`، الكود `daaa5b0`. الأدلة: `completion-ledger-2026-12-12.md` §1–§13.

**قاعدة القرار لكل مرحلة:** تبدأ المرحلة فقط إذا كانت «شروط البدء» كلها محققة. أي نتيجة مختلفة عن «المتوقع» = **NO-GO**:
توقّف قبل الخطوة التالية، نفّذ «الرجوع» إن لزم، شخّص، ثم أعد فحوص المرحلة المتأثرة فقط.

**المنفّذ:** «المالك» = خطوات تُدخل أو تُغيّر كلمة مرور / سراً إنتاجياً (لا يجوز أن ينفذها Claude ولا أن يراها). «Claude» = كل ما
عدا ذلك، عبر Neon API / GitHub / Vercel بلا عرض أي اعتماد.

| # | المرحلة | المنفّذ | الحالة (2026-12-14 15:00 UTC) — التفاصيل: ledger §14 |
|---|---|---|---|
| 0 | فحوص ما قبل النقل (قراءة فقط) | Claude | **تمت** |
| 1 | إغلاق عوائق الأمان والنسخ الاحتياطي | المالك (+Claude) | **تمت** (B3 مقبول من المالك) |
| 2 | نقطة استعادة | Claude | **تمت** |
| 3 | 124 + 125 + سكربت الأدوار على الإنتاج | Claude | **تمت** |
| 4 | دمج PR #94 ونشر الكود (قاعدة واحدة) | Claude | **تمت** |
| 5 | تجهيز الأهداف الأربعة الإنتاجية + أدوارها | Claude + المالك (كلمات المرور) | **تمت** |
| 6 | نافذة الصيانة: تجميد الكتابة | Claude | **تمت** |
| 7 | فرع مصدر نهائي + `schema prepare copy verify orphans` | Claude | **تمت** |
| 8 | التحويل: `SPLIT_ENABLED=true` + الأربعة | المالك (المتغيرات) + Claude (النشر) | **تمت** |
| 9 | التحقق الفعلي بعد التحويل (API/Web/Android/Windows/R2/المزامنة) | Claude + المالك (الأجهزة) | **تمت** (Android/Windows على جهاز: المالك) |
| 10 | فترة المراقبة والإبقاء على الرجوع | Claude | **جارية** (7 أيام) |

---

## 0. فحوص ما قبل النقل — **تمت** (قراءة فقط على `br-gentle-violet-bhmyu1vs` / `neondb`)

| الفحص (§11.3) | المتوقع | الفعلي | |
|---|---|---|---|
| 1 آخر الترحيلات ≥118 | …121، 122/123/124 Meta | 118–121 + `122_multi_agency_meta` `123_meta_agency_ownership` `124_meta_read_sync_scope` (2026-12-12 21:49) | ✔ |
| 2 ترحيلات الإصدار | صفر | صفر | ✔ |
| 3 كل `db/migrations` (113) | present 113، missing NULL | present 113، missing NULL، الإضافي فقط 099 و100، المجموع 115 | ✔ |
| 4 099/100 من `db/proposed` | الاثنان | الاثنان | ✔ |
| 5 المتطلبات | true,true,false,false | true,true,false,false | ✔ |
| 6 rollback سابق لـ124/125 | صفر | صفر | ✔ |

جاهزية أخرى (قراءة فقط):

| البند | النتيجة | الحكم |
|---|---|---|
| Vercel production: `DATABASE_URL` (valunivo_app_v3)، `MIGRATION_DATABASE_URL` (neondb_owner)، R2 الخمسة، `BACKUP_TOKEN`، `BACKUP_ENCRYPTION_KEY`، `SECRETS_KEY` | موجودة (أسماء فقط، لا قيم) | ✔ |
| أدوار الإنتاج | `valunivo_app` NOLOGIN بلا صلاحيات إدارية؛ `valunivo_app_v3` LOGIN عضو فيه؛ `neondb_owner` | ✔ |
| كلمات مرور الإنتاج | `neondb_owner` و`valunivo_app_v3` آخر تغيير 2026-11-27 — القيم نفسها كانت في فروع/أسرار الاختبار (§4، §9.1) وما زالت في نقطتي استعادة | **✖ B1** |
| Neon: قائمة IP / فروع محمية / منع الاتصال العام | فارغة / لا شيء / الاتصال العام مفتوح (خطة free_v3) | **✖ B3** |
| سر المستودع `BACKUP_TOKEN` في GitHub | **غير موجود** ⇒ `meta-sync.yml` و`files-health.yml` المجدولان يفشلان منذ 2026-12-12 على الأقل (مزامنة Meta المجدولة ومراقبة التخزين متوقفتان في الإنتاج الآن) | **✖ B2** |
| نسخ احتياطي خارج Neon | `db-backup-r2.yml` غير موجود في `main`؛ لا `BACKUP_DB_URL_*` ولا `R2_BACKUP_*`؛ احتفاظ Neon بالتاريخ 6 ساعات ⇒ نقاط الاستعادة = فروع فقط | **✖ B4** |
| حصة الفروع | 9 من 10 في مشروع الإنتاج (المرحلتان 2 و7 تحتاجان فرعين) | **✖ B5** |
| بيئة GitHub `production-db` (لـ `db-migrate.yml`) | غير موجودة | ملاحظة — المرحلة 3 لا تعتمد عليها |
| الكود: ترحيلات البناء في وضع التقسيم | كانت ستُرحّل القاعدة الواحدة فقط | **أُصلح** `daaa5b0` |

**الحكم: NO-GO** للمرحلة 2 فما بعدها حتى تُغلق B1–B5.

---

## 1. إغلاق العوائق — **المالك** (Claude يتحقق بعد كل بند)

| البند | الإجراء (المالك) | التحقق (Claude، قراءة فقط) | الرجوع |
|---|---|---|---|
| **B1** تدوير كلمات الإنتاج | Neon Console ⇒ `valunivo-attendance-eu` ⇒ branch `main` ⇒ Roles ⇒ Reset password لـ `valunivo_app_v3` ثم `neondb_owner`. حدّث في Vercel (production): `DATABASE_URL` ثم `MIGRATION_DATABASE_URL` (`sslmode=verify-full`). Redeploy آخر نشر | `updated_at` للدورين > 2026-12-14؛ `/healthz` 200؛ اتصالات `valunivo_app_v3` حديثة في `pg_stat_activity` | أعد تعيين كلمة جديدة وحدّث Vercel (لا رجوع للقديمة) |
| **B2** `BACKUP_TOKEN` في GitHub | Settings ⇒ Secrets ⇒ Actions ⇒ Repository secret `BACKUP_TOKEN` = نفس قيمة Vercel | Claude يشغّل `meta-sync.yml` و`files-health.yml` يدوياً ⇒ نجاح | احذف السر |
| **B3** حماية Neon | إن سمحت الخطة: IP allow-list (عناوين Vercel fra1 + GitHub غير ثابتة ⇒ عملياً غير ممكن على free) و«Protected branches» لـ `main`. **وإلا:** قرار مكتوب بقبول المخاطرة مع B1 كتعويض | Claude يقرأ إعدادات المشروع | — |
| **B4** نسخ احتياطي | الحد الأدنى المقبول: نقطة استعادة فرع (المرحلة 2) + `pg_dump` مشفّر قبل التحويل. للنسخ اليومي بعد التحويل: أسرار `R2_BACKUP_ACCOUNT_ID/ACCESS_KEY_ID/SECRET_ACCESS_KEY` (رمز R2 كتابة فقط على `backups/`) و`BACKUP_ENCRYPTION_KEY` و`BACKUP_DB_URL_CORE/CRM/FINANCE/REALESTATE` (دور قراءة) — تُضبط في المرحلة 8 | بعد الدمج: Claude يشغّل `db-backup-r2.yml` يدوياً ⇒ manifest مقروء من R2 | — |
| **B5** حصة الفروع | لا شيء (Claude) | Claude يحذف فروع الاختبار المنتهية: `br-ancient-star-bh6y66t9`، `br-crimson-tree-bhjlebll` (أدلتها في السجل) | — (فروع اختبار) |

**GO للمرحلة 2** = B1 ✔، B2 ✔، B3 (مفعّل أو قرار قبول مكتوب)، B4 الحد الأدنى ✔، B5 ✔.

---

## 2. نقطة الاستعادة — Claude

- **البدء:** §1 GO.
- **التنفيذ:** Neon API `create_branch` من `br-gentle-violet-bhmyu1vs` (head) باسم `pre-cutover-<YYYY-MM-DD>`، **بلا compute**.
- **المتوقع:** الحالة `ready`؛ `parent_timestamp` ≥ وقت التنفيذ؛ `logical_size` ≈ `main` (±1%).
- **إثبات قابلية الرجوع:** فرع ابن مؤقت من نقطة الاستعادة + compute مؤقت ⇒ `SELECT count(*) FROM schema_migrations` = 115 و
  عدد صفوف `employees`/`leads` مطابق لـ `main` ⇒ حذف الابن المؤقت. **لا** compute على نقطة الاستعادة نفسها (§10.1).
- **الرجوع (للإنتاج كله لاحقاً):** Neon «Restore branch `main` from `pre-cutover-…`» ثم **تدوير الكلمات مرة أخرى** (الأدوار جزء من البيانات).
- **GO للمرحلة 3:** الثلاثة متحققة.

## 3. 124 + 125 + الأدوار — Claude (Neon API، معاملة واحدة لكل ملف)

- **البدء:** المرحلة 2 GO؛ الفحوص 2/5/6 ما زالت كما في §0.
- **التنفيذ بالترتيب:**
  1. محتوى `db/proposed/124_file_backfill.sql` + `INSERT INTO schema_migrations(name) VALUES ('124_file_backfill.sql')` — معاملة واحدة.
  2. محتوى `db/proposed/125_r2_only_refs.sql` + `INSERT … ('125_r2_only_refs.sql')` — معاملة واحدة.
  3. `db/roles/valunivo_app_least_privilege.sql` كما هو.
- **المتوقع:** فحص 2 يُرجع الاثنين فقط؛ فحص 5 = `true,true,true,true`؛ `has_table_privilege('valunivo_app','file_backfill','SELECT')` = true؛
  لا `DELETE` على `meta_project_assets`/`meta_ad_sets`؛ `/healthz` 200 (الكود القديم يعمل على المخطط الجديد — مُثبت §9.3).
- **لا:** 126 / 127 (يرفضان على بيانات الإنتاج قبل الـ backfill).
- **الرجوع:** `db/proposed/125_rollback.sql` ثم `124_rollback.sql` (ينجحان ما دام الكود الجديد لم يُنشر)؛ حذف صفّي `schema_migrations`.
- **GO للمرحلة 4:** كل المتوقع.

## 4. الدمج والنشر بقاعدة واحدة — Claude

- **البدء:** المرحلة 3 GO؛ كل فحوص PR #94 خضراء على آخر commit؛ `SPLIT_ENABLED` غير معرّف في Vercel production.
- **التنفيذ:** `gh pr merge 94 --merge` ⇒ Vercel يبني `main` (البناء يشغّل `npm run migrate` ⇒ المتوقع «already up to date»).
- **المتوقع:** النشر `READY`؛ سطر البدء `{"msg":"database mode","split":"off"}`؛ `/healthz` 200؛ `files-health` ناجح؛ رفع ملف تجريبي
  (حساب اختبار) ⇒ R2 تحت `prod/` + تحقق sha256 ثم حذفه؛ لا أخطاء 5xx جديدة في سجل Vercel 30 دقيقة.
- **الرجوع:** Vercel «Instant Rollback» للنشر السابق (المخطط 124/125 متوافق معه). ما رُفع إلى R2 بعد النشر لا يقرؤه الكود القديم (§9.3) — يُسجَّل.
- **GO للمرحلة 5:** كل المتوقع + 24 ساعة تشغيل بلا تراجع (موصى به).

## 5. الأهداف الأربعة الإنتاجية — Claude + المالك

| القاعدة | المكان (aws-eu-central-1، PG18) | القاعدة |
|---|---|---|
| core | مشروع الإنتاج `mute-salad-10824121`، فرع `main` (compute الإنتاج نفسه) | `valunivo_core` جديدة فارغة |
| crm | مشروع `curly-cake-91064502`، فرعه `main` | `valunivo_crm` جديدة فارغة |
| finance | `square-band-37851939`، `main` | `valunivo_finance` |
| realestate | `rapid-sun-62649929`، `main` | `valunivo_realestate` |

- **Claude:** ينشئ القواعد الأربع (مالكها `neondb_owner`)؛ في كلٍّ: `CREATE ROLE valunivo_app NOLOGIN` (إن لم يوجد) و`CREATE ROLE valunivo_app_v4 NOLOGIN IN ROLE valunivo_app`؛
  `GRANT CONNECT ON DATABASE … TO valunivo_app`؛ `GRANT USAGE ON SCHEMA public TO valunivo_app`.
- **المالك:** في كل مشروع من الثلاثة **و**الإنتاج: Reset password لـ `valunivo_app_v4` و`neondb_owner` (crm/finance/realestate: `neondb_owner` كان
  يشارك كلمة مرور فروع الاختبار — §9.1 — فيُدوَّر)، ثم `ALTER ROLE valunivo_app_v4 LOGIN` (أو Claude بعد إذنه). يضع في GitHub environment
  جديدة **`split-production`** (Required reviewers = المالك): `SPLIT_SOURCE_URL` (يُضاف في المرحلة 7)، `SPLIT_URL_CORE/CRM/FINANCE/REALESTATE`
  (`neondb_owner`، مباشر بلا `-pooler`، `sslmode=require`).
- **Claude:** ملف تثبيت `.github/split-production.targets.json` (النقاط والقواعد الأربع + المصدر) و workflow يدوي فقط
  `split-production.yml` (نسخة من `db-split-drill.yml` على البيئة الجديدة، بلا `reverse`) ⇒ تشغيل `targets`.
- **المتوقع (`targets`):** الأربعة مطابقة للتثبيت، فارغة، والمصدر للقراءة فقط.
- **الرجوع:** حذف القواعد الأربع الجديدة (فارغة).
- **GO للمرحلة 6:** `targets` ok + موعد نافذة صيانة متفق عليه (خارج ساعات العمل، مثلاً الجمعة).

## 6. نافذة الصيانة — تجميد الكتابة — Claude

لا يوجد وضع صيانة في الـ API، فالتجميد على مستوى القاعدة (الـ API يرد 5xx خلال النافذة = توقف مُعلن):

1. تعطيل workflows المجدولة: `gh workflow disable meta-sync.yml files-health.yml keep-warm.yml` (و`db-backup-r2.yml`).
2. على الإنتاج: `ALTER ROLE valunivo_app_v3 NOLOGIN;` ثم `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE usename='valunivo_app_v3';`
3. **المتوقع:** صفر جلسات `valunivo_app_v3`؛ `max(updated_at)`/`max(id)` في `audit_log` و`leads` و`attendance_events` لا يتغير خلال 5 دقائق.
- **الرجوع:** `ALTER ROLE valunivo_app_v3 LOGIN;` + `gh workflow enable …` (الإنتاج يعود كما كان).

## 7. النسخ والتحقق — Claude

- **البدء:** المرحلة 6 متحققة.
- **التنفيذ:** فرع `cutover-source-<date>` من `main` الآن (+ compute للقراءة) ⇒ المالك يضع `SPLIT_SOURCE_URL` ⇒ Claude يحدّث التثبيت ⇒
  `split-production.yml` بالأوضاع: `targets schema prepare copy verify orphans`.
- **المتوقع:** `schema`: كلٌّ 160 جدولاً تقريباً و117 ترحيلاً (115 + 124/125)؛ `prepare`: `122_archive_instead_of_delete` و`123_split_outbox` و`split/000`
  و`split/<d>/001_layout` و`split/002`؛ `copy`: مجموع الصفوف = مجموع صفوف المصدر؛ `verify`: `ok: true`، `differing []`، `unexpected []`،
  `sequencesBehind []`، `orphans []`، `crossing []`؛ `orphans`: `ok`. Meta: الـ15 على crm وغائبة في الثلاث.
- **إضافي (Claude، قراءة):** `split_identity` في كل قاعدة = اسمها؛ `valunivo_app` لا يقرأ أي جدول `absent`.
- **الرجوع:** المصدر لم يُمس ⇒ المرحلة 6 «الرجوع». الأهداف تُفرَّغ (حذف وإعادة إنشاء) قبل أي إعادة.
- **GO للمرحلة 8:** كل المتوقع حرفياً.

## 8. التحويل — المالك + Claude

- **المالك (Vercel production):** `DATABASE_URL_CORE/_CRM/_FINANCE/_REALESTATE` = `valunivo_app_v4` على كل قاعدة (`sslmode=verify-full`)،
  `SPLIT_ENABLED` = `true`. يبقى `DATABASE_URL` و`MIGRATION_DATABASE_URL` كما هما (للرجوع). (اختياري `DB_POOL_MAX`.)
  GitHub: `BACKUP_DB_URL_CORE/CRM/FINANCE/REALESTATE` (دور قراءة) لـ `db-backup-r2.yml`.
- **Claude:** Redeploy آخر نشر لـ `main` ⇒ البناء لا يُرحّل (`daaa5b0`: «split mode … never in the build»).
- **المتوقع:** سطر البدء `split:"on"`؛ الـ API لا يرفض البدء (`checkIdentity` نجح = لا قراءة لجدول غائب)؛ `/healthz` 200؛
  `GET /backup/split/status` = `pending 0`، `replicasInStep: true`.
- **الرجوع (قبل أي كتابة جديدة):** احذف `SPLIT_ENABLED` ⇒ Redeploy ⇒ `ALTER ROLE valunivo_app_v3 LOGIN` ⇒ الإنتاج على القاعدة الواحدة كما كان.
  **بعد كتابة جديدة:** `split.mts reverse-dry` ثم `reverse` (`SPLIT_CONFIRM_REVERSE=yes`) ثم `verify-reverse` ثم الخطوات نفسها.
- **GO للمرحلة 9:** كل المتوقع.

## 9. التحقق الفعلي — Claude + المالك

| المجال | الفحص | المتوقع |
|---|---|---|
| API | دخول حساب اختبار، `/me`، حضور تجريبي، عميل CRM، حجز finance، مشروع realestate (حساب اختبار، ثم أرشفة) | 2xx؛ الصفوف في القاعدة الصحيحة فقط |
| المزامنة | `/backup/split/status` كل 5 دقائق لساعة | `pending 0`، `replicasInStep true` |
| Meta | `meta-sync.yml` يدوياً | نجاح؛ لا «spans core + crm» |
| R2 | `files-health.yml`؛ رفع/تنزيل/حذف ملف وحدة | نجاح، sha256 مطابق |
| Web | فتح التطبيق، دخول، لوحة التحكم | يعمل |
| Android / Windows | **المالك** على جهاز: دخول، تسجيل حضور، رفع صورة | يعمل |
| السلامة | `split-production.yml`: `verify-after-switch orphans` | `ok` |
| النسخ الاحتياطي | `db-backup-r2.yml` يدوياً | أربع نسخ مشفرة + manifest |

ثم: `gh workflow enable meta-sync.yml files-health.yml keep-warm.yml`.
**GO للمرحلة 10:** كلها ✔. أي ✖ ⇒ «الرجوع» في المرحلة 8.

## 10. فترة الاستقرار (7 أيام على الأقل)

- القاعدة الواحدة تبقى مجمّدة (`valunivo_app_v3` NOLOGIN) ونقطة الاستعادة تبقى؛ لا 126/127/128 ولا حذف للقاعدة الواحدة.
- يومياً: `/backup/split/status`، `orphans`، نجاح `db-backup-r2.yml`، سجل أخطاء Vercel.
- الرجوع خلال الفترة: `reverse-dry` ⇒ `reverse` ⇒ `verify-reverse` ⇒ إطفاء التقسيم (المرحلة 8 «الرجوع»).
- بعدها وبموافقة: html-backfill ⇒ 126 ⇒ files-backfill ⇒ 127 على الأربع (`split.mts migrate`)، ثم 128 والتنظيف.

## ملحق — ترحيلات المستقبل في وضع التقسيم

البناء لا يُرحّل (`daaa5b0`). أي ترحيل جديد في `db/migrations`: `split.mts migrate` على الأربع (بيئة `split-production`) **قبل** دمج الكود الذي يحتاجه.
