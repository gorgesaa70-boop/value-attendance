# المرحلة 4 — دور التشغيل على فروع Neon التجريبية وحالة قواعد البيانات الأربع (2026-12-12)

كل ما هنا نُفّذ فعلاً ورُوقبت نتيجته؛ ما لم يُنفّذ مكتوب صراحةً «لم يُنفّذ» مع السبب.

## 1. إعداد دور التشغيل في الإنتاج (قراءة فقط من `pg_catalog`، لا تغيير)

قُرئ من فرع الإنتاج `br-gentle-violet-bhmyu1vs` ومن نسخته `br-plain-bar-bh7mlzg8` (متطابقان):

| البند | القيمة في الإنتاج |
|---|---|
| `valunivo_app` | NOLOGIN، INHERIT، بلا SUPERUSER / CREATEDB / CREATEROLE / REPLICATION / BYPASSRLS، لا يملك أي كائن |
| `valunivo_app_v3` | LOGIN، نفس الصفات، **عضو في `valunivo_app` فقط** (inherit=true، set=true، admin=false)، **صفر صلاحيات مباشرة** — كل صلاحياته موروثة |
| قاعدة `neondb` | `valunivo_app=c` (CONNECT)؛ و`PUBLIC=Tc` (TEMP، CONNECT)؛ لا CREATE |
| مخطط `public` | `valunivo_app=U` (USAGE)؛ لا CREATE لأحد غير المالك |
| الجداول | SELECT 144، INSERT 144، UPDATE 143 (كلها إلا `audit_log`)، DELETE 27 (قائمة الـ API بالضبط)، TRUNCATE/REFERENCES/TRIGGER = 0 |
| المتسلسلات | USAGE, SELECT |
| الصلاحيات الافتراضية | `FOR ROLE neondb_owner IN SCHEMA public`: جداول `arw`، متسلسلات `rU` |

**النتيجة: الإنتاج مطابق حرفياً لـ `db/roles/valunivo_app_least_privilege.sql`** (قائمة الحذف الـ 27 نفسها، و`audit_log` بلا UPDATE).

## 2. ما أُنشئ على الأهداف الأربعة (فروع تجريبية فقط)

| الهدف | المشروع / الفرع / القاعدة | `valunivo_app` | `valunivo_app_v3` |
|---|---|---|---|
| core | `mute-salad-10824121` / `br-plain-bar-bh7mlzg8` / `split_core` | موجود على الفرع (منسوخ من الإنتاج)؛ أُضيف له CONNECT على `split_core` وUSAGE على `public` والصلاحيات الافتراضية داخل `split_core` | موجود (منسوخ)، لم يُغيَّر |
| crm | `curly-cake-91064502` / `br-round-silence-bgsdt6hd` / `neondb` | أُنشئ: NOLOGIN بلا أي صفة إدارية + CONNECT + USAGE + الصلاحيات الافتراضية كالإنتاج | أُنشئ عبر Neon (وضع `read_only` لا `admin`، فلا عضوية في `neon_superuser`)، ثم سُحبت صلاحياته المباشرة الثلاث (CONNECT، USAGE، SELECT الافتراضي) ومُنح عضوية `valunivo_app` فقط |
| finance | `square-band-37851939` / `br-spring-haze-bgwlu8d8` / `neondb` | كما في crm | كما في crm |
| realestate | `rapid-sun-62649929` / `br-autumn-rice-bg1i9m4j` / `neondb` | كما في crm | كما في crm |

ACL القاعدة والمخطط والصلاحيات الافتراضية على crm **طابقت الإنتاج حرفاً بحرف** (قورنت النصوص).
لا SUPERUSER ولا BYPASSRLS ولا CREATEDB ولا CREATEROLE ولا REPLICATION لأي من الدورين، ولا عضوية في `neon_superuser`
ولا `pg_read_all_data` ولا `pg_write_all_data`.

## 3. التحقق بدور التشغيل الفعلي (دخول باسم `valunivo_app_v3`، لا بحساب إداري)

على الأربعة (`current_user = session_user = valunivo_app_v3`):

| الفحص | core | crm | finance | realestate |
|---|---|---|---|---|
| صفات إدارية (super/createdb/createrole/bypassrls/replication) | كلها false | كلها false | كلها false | كلها false |
| عضو في | `valunivo_app` فقط | نفسه | نفسه | نفسه |
| CONNECT / USAGE على public | ✓ / ✓ | ✓ / ✓ | ✓ / ✓ | ✓ / ✓ |
| CREATE على القاعدة / على public | ✗ / ✗ | ✗ / ✗ | ✗ / ✗ | ✗ / ✗ |
| محاولة `CREATE TABLE` | رُفضت | رُفضت | رُفضت | رُفضت |
| محاولة `CREATE ROLE` | رُفضت | رُفضت | رُفضت | رُفضت |

**«لا يصل الدور إلى جداول قاعدة أخرى»:** لم يُتحقق منه على Neon بعد — القواعد الأربع ما زالت بلا جداول (انظر §5). تحقق منه
محلياً (PostgreSQL 16) الاختبار الجديد في `api/test/split-guards.test.ts` على كل جدول في كل قاعدة من الأربع: الجدول الغائب
عن قاعدةٍ = لا SELECT/INSERT/UPDATE/DELETE، والمملوك أو المنسوخ = صلاحيات الإنتاج بالضبط، وبدخول الدور نفسه:
`UPDATE split_identity` و`DELETE FROM cash_receipts` و`UPDATE audit_log` و`CREATE TABLE` كلها «permission denied».
فشل الاختبار كما يجب حين حُذف سطر السحب الجديد من التخطيط (فحص طفرة)، ونجح بعد إرجاعه.

## 4. الإنتاج لم يُمس

فحص للقراءة فقط على `br-gentle-violet-bhmyu1vs` بعد كل التغييرات: الأدوار السبعة بصفاتها نفسها، ACL `neondb` و`public`
والصلاحيات الافتراضية كما كانت حرفياً، SELECT 144 / UPDATE 143 / DELETE 27، 143 جدولاً، 112 ترحيلاً (آخرها 121)،
لا قاعدة `split_core` ولا جدول `split_identity`. لم يُشغَّل على الإنتاج أي ترحيل ولا أي كتابة.

## 5. حالة كل قاعدة الآن

| القاعدة | المخطط | دور التشغيل | prepare | copy | verify |
|---|---|---|---|---|---|
| المصدر (نسخة الإنتاج، `br-plain-bar` / `neondb`) | 143 جدولاً، 112 ترحيلاً — مطابق للإنتاج | كالإنتاج | — | — | — |
| core (`split_core`) | **فارغة (0 كائن)** | جاهز ومُتحقق | لم يُنفّذ | لم يبدأ | لم يبدأ |
| crm | **فارغة** | جاهز ومُتحقق | لم يُنفّذ | لم يبدأ | لم يبدأ |
| finance | **فارغة** | جاهز ومُتحقق | لم يُنفّذ | لم يبدأ | لم يبدأ |
| realestate | **فارغة** | جاهز ومُتحقق | لم يُنفّذ | لم يبدأ | لم يبدأ |

**لماذا توقف عند المخطط:** أداة التقسيم تنسخ المخطط بـ `pg_dump`/`psql` ثم تنسخ البيانات باتصال مباشر؛ هذه البيئة لا تصل إلى
`*.neon.tech` (الوكيل يرفض)، وأداة Neon هنا تنفّذ SQL فقط. تمرير 344 KB من DDL يدوياً عبرها ليس طريقاً آمناً، ونسخ بيانات
الإنتاج صفاً صفاً عبرها يمرّر بيانات شخصية. الطريق المصمَّم هو سير العمل `DB split drill` (المهمة `neon`) ببيئة
GitHub `split-drill` — وأسرارها غير موجودة، ولا أستطيع (ولا ينبغي) وضعها من هنا.

**فحص المخطط (عند تنفيذه):** المخطط المُعاد بناؤه محلياً من الترحيلات طابق المصدر على Neon في كل الفئات (أعمدة 1770، قيود
1204، فهارس 396، مشغلات 131، متسلسلات 12، عروض 1، امتدادات)؛ الفرق الوحيد دالة `fips_mode()` وهي من امتداد pgcrypto 1.4
على Neon (1.3 محلياً) — تابعة للامتداد (`deptype = e`) لا لمنطق التطبيق.

## 6. تغيير الكود (على الفرع فقط)

- `schema` يطبّق الآن `db/roles/valunivo_app_least_privilege.sql` على كل هدف بعد إنشاء الجداول وقبل `prepare` (إن وُجد الدور)،
  فتصل صلاحيات الإنتاج نفسها إلى الأهداف، ثم يسحب التخطيط الجداول الغائبة.
- التخطيط (`split/000`، الخطوة 7): كان يمنح SELECT على `split_placements`/`split_identity` لكن الصلاحيات الافتراضية كانت تضيف
  INSERT/UPDATE عليهما وتعطي `split_soft_refs`/`split_copy_log` — أكثر من الحد الأدنى. يُسحب الآن كل ذلك ويبقى SELECT فقط.
- الاختبارات (محلياً، PostgreSQL 16): split 54/54؛ الحزمة الكاملة 1136: 1132 نجح، 3 متخطّاة، 1 فشل لأن المتغير `TEST_PG_URL` لم يُضبط في ذلك التشغيل (`backup-restore`) — أُعيد وحده مع المتغير فنجح 1/1. `tsc` نظيف.

## 7. للمتابعة (يحتاج إجراءً منك)

1. (موصى به) على فرع النسخة `br-plain-bar-bh7mlzg8` فقط: Reset password لـ `neondb_owner` — هذا الفرع ورث كلمة مرور الإنتاج،
   وإعادة تعيينها على الفرع لا تمس الإنتاج، فلا يحمل السرّ كلمة مرور الإنتاج.
2. في GitHub → Settings → Environments → `split-drill` أضف خمسة أسرار (روابط **unpooled**، الدور `neondb_owner`):
   `SPLIT_SOURCE_URL` (br-plain-bar / neondb)، `SPLIT_URL_CORE` (br-plain-bar / split_core)،
   `SPLIT_URL_CRM`، `SPLIT_URL_FINANCE`، `SPLIT_URL_REALESTATE` (فرع split-phase4-… في كل مشروع / neondb).
3. شغّل `DB split drill` يدوياً بالقيمة `schema prepare` فقط. بعدها أفحص من هنا بدور التشغيل: بصمة المخطط لكل هدف مقابل
   المصدر، مصفوفة الصلاحيات كاملة، `split_identity`، والجداول الغائبة = permission denied.
4. فقط إن نجح كل ذلك: `copy verify` ثم تقرير المطابقة. لا cutover ولا تنظيف.

## 8. R2

ما زال **مشكلة صلاحيات/اعتماد غير محلولة** (رمز `R2_SMOKE_*`: 403 AccessDenied على الرفع والقراءة والحذف في التشغيل
48891623866). لا يُعدّ محلولاً حتى ينجح الفحص الحقيقي.

## 9. مرحلة «schema prepare» — فحص ما قبل التنفيذ (2026-12-12): **توقّف، لم يُنفّذ**

| الفحص | النتيجة |
|---|---|
| 1. المصدر = `br-plain-bar-bh7mlzg8` فقط | نقطة الاتصال `ep-tiny-cloud-bh86tibv` / `neondb`؛ الإنتاج `ep-odd-cloud-bhz3q2he` — مثبَّتان في `.github/split-drill.targets.json`، والأداة ترفض أي رابط آخر قبل الاتصال |
| 2. الأهداف الأربعة | core `ep-tiny-cloud-bh86tibv`/`split_core`، crm `ep-gentle-union-bgnh3fab`، finance `ep-green-leaf-bg2awob8`، realestate `ep-twilight-mountain-bgpqrr5j` (كلها `neondb` إلا core) — مثبَّتة |
| 3. لا اعتماد مشترك مع الإنتاج | **فشل**: `neondb_owner` على الفرع `updated_at = 2026-11-27T11:15:02Z` مثل الإنتاج بالضبط — لم تُعَد كلمة مروره بعد التفرّع، فهي كلمة مرور الإنتاج. أي رابط للمصدر أو لـ core يحمل اعتماد الإنتاج |
| 4. المصدر للقراءة فقط | يُفتح الآن بـ `default_transaction_read_only=on` (المجمّع وpg_dump) ويُتحقق منه قبل أي خطوة؛ جُرّب محلياً وفي CI (PG18) |
| 5. ما سيُنفَّذ على كل هدف | `schema`: DDL المصدر بلا مالكين ولا صلاحيات (143 جدولاً، الدوال والمشغلات والفهارس والمتسلسلات والعرض وامتداد pgcrypto) + 112 صفاً في `schema_migrations` + `db/roles/valunivo_app_least_privilege.sql`؛ `prepare`: `122_archive_instead_of_delete.sql`، `123_split_outbox.sql`، `split/000_split_layout.sql`، `split/<db>/001_layout.sql` — كلٌّ مرة واحدة ويُسجَّل |

تجربة محلية كاملة بنفس الأداة (مصدر مبني كالإنتاج، أربع قواعد فارغة، ملف تثبيت محلي): `targets` ثم `schema` ثم `prepare`
نجحت؛ المصدر لم يتغير (بصمة `schema_migrations` قبل = بعد). بصمات الكتالوج المرجعية بعد prepare
(`tools/split/catalog-fingerprint.sql`) — يجب أن تطابقها أهداف Neon:

| الفئة | core | crm | finance | realestate |
|---|---|---|---|---|
| tables | 151 / 3bd478ad | 151 / 3bd478ad | 151 / 3bd478ad | 151 / 3bd478ad |
| columns | 1814 / 5ecdde82 | = | = | = |
| indexes | 408 / e64add38 | = | = | = |
| sequences | 14 / cebe2a8b | = | = | = |
| views | 1 / 188f9603 | = | = | = |
| functions (بلا دوال الامتداد) | 86 / b0c4d1a3 | = | = | = |
| defacl | 2 / 69de9b68 | = | = | = |
| constraints | 1191 / 961b6c45 | 1181 / 8a592c72 | 1187 / d2ffcbc4 | 1177 / 59eaafe9 |
| triggers | 606 / f4d90615 | 609 / 082422c3 | 591 / df758e39 | 649 / e4d7703e |
| grants (valunivo_app) | 166 / d1afb2f1 | 166 / d2b8ef6c | 166 / 781ae4de | 166 / 42bbb126 |
| placements | 151 / 4c31c920 | 151 / ddf9915b | 151 / 7241e826 | 151 / 4c611d3e |
| migrations | 116 / ccf48a42 | 116 / 1cb54582 | 116 / 88e5a719 | 116 / aba4e270 |
