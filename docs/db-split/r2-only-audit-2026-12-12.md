# تدقيق سياسة «R2 فقط لمحتوى الملفات» — 2026-12-12

> **الحالة: تدقيق وتصميم فقط. سياسة «R2 فقط» غير مُنفّذة بعد.** لم يُعدَّل أي كود تشغيل ولا أي مخطط، ولم يُشغَّل أي ترحيل
> على أي قاعدة. كل الاستعلامات على Neon كانت قراءة فقط على نسخة الاختبار `br-plain-bar-bh7mlzg8`، وأرقام تجميعية فقط
> (لا محتوى ولا بيانات شخصية). الإنتاج لم يُلمس.
>
> الاختبار: `api/test/files-r2-only.test.ts` (commit `9333eb8`): 9 اختبارات، **2 نجاح، 7 todo فاشلة عمداً** — كل todo
> ثغرة حقيقية مُثبتة بالتشغيل، تتحول إلى اختبار إلزامي عند إصلاحها.

## 0. الخلاصة

| البند | النتيجة |
|---|---|
| الأعمدة القادرة على حمل محتوى ملف | **22**: ‏13 bytea + ‏4 نص base64 + ‏5 HTML تقبل صور `data:` |
| أعمدة فيها محتوى فعلاً (نسخة الإنتاج) | `employee_documents.content` (صفّان، 829 بايت، نموذجا JSON) + `project_form_documents.html` (شعار PNG مضمَّن 6 مرات، 1,226,280 حرف base64) + قوالب HTML (صورة GIF طولها 52 حرفاً، 17 موضعاً) |
| Large objects (`pg_largeobject`) | 0 |
| `wallet_attachments` | 0 صفوف، لكن الكود **يكتب دائماً** في `content bytea NOT NULL` — لا مسار R2 إطلاقاً |
| مسارات ترجع بصمت إلى PostgreSQL | **4 آليات** (§2.2) تغطي كل مسارات الرفع تقريباً |
| R2 في الإنتاج | يعمل: كل سجلات `file_objects` حالتها `verified`، آخرها 2026-12-11 |
| رمز R2 الخاص باختبار الدخان | **403 AccessDenied — غير محلول** (§5) |

## 1. جرد كل موضع في القواعد الأربع يخزن محتوى ملف

القاعدة = مكان الجدول بعد التقسيم (`api/src/db-domains.ts`). «فيه بيانات» = عدد الصفوف التي فيها محتوى داخل PostgreSQL على
نسخة الإنتاج `br-plain-bar-bh7mlzg8`.

### 1.1 أعمدة bytea (‏13)

| الجدول.العمود | القاعدة | عمود المرجع | فيه بيانات | ملاحظة |
|---|---|---|---|---|
| employees.photo | core | photo_file_id | 0 | |
| employee_documents.content | core | content_file_id | **2 (829 B)** | كلاهما `application/json` من forms.ts |
| attendance_selfies.image | core | image_file_id | 0 | |
| advance_requests.attachment | core | attachment_file_id | 0 | |
| salary_adjustments.attachment | finance | attachment_file_id | 0 | |
| cash_receipts.attachment | finance | attachment_file_id | 0 | |
| cash_expenses.attachment | finance | attachment_file_id | 0 (3 مرتبطة بـ R2) | |
| cash_attachments.attachment | finance | attachment_file_id | 0 | |
| unit_sales.attachment | realestate | attachment_file_id | 0 | |
| lead_attachments.data | crm | data_file_id | 0 | |
| ex_unit_files.data | realestate | data_file_id | 0 | |
| marketing_company_files.data | crm | data_file_id | 0 | |
| **wallet_attachments.content** | core | **لا يوجد** | 0 | `bytea NOT NULL`، خارج 091 كلياً |

### 1.2 أعمدة نص تحمل base64 (‏4)

| الجدول.العمود | القاعدة | فيه بيانات | مرتبطة بـ R2 |
|---|---|---|---|
| brokerage_listing_photos.data | realestate | 0 | 47 |
| company_assets.data | core | 0 | 1 |
| developer_images.data | realestate | 0 | 4 |
| project_images.data | realestate | 0 | 2 |

### 1.3 HTML يقبل صوراً مضمَّنة `data:` (‏5)

| الجدول.العمود | القاعدة | المضمَّن حالياً |
|---|---|---|
| project_form_documents.html | finance | **6 مستندات فيها شعار PNG** (أكبرها 204,380 حرف base64)؛ مصدره شعار المطوّر / المكتب الموجود أصلاً في R2 |
| project_form_templates.draft_html | finance | GIF ‏52 حرفاً × 7 |
| project_form_template_versions.html | finance | GIF ‏52 حرفاً × 8 |
| app_doc_templates.draft_html | core | GIF ‏52 حرفاً × 2 |
| app_doc_template_versions.html | core | 0 |

### 1.4 ليست محتوى ملفات (مستثناة صراحة في الاختبار)

`sessions.token_hash` و `partner_sessions.token_hash`: هي bytea لكنها بصمات SHA-256 للرموز، وليست ملفات. لا يوجد base64 في أي عمود JSON/JSONB: فُحصت كل الأعمدة الـ32 من نوع json/jsonb في 2026-12-12 بالنمط
`([A-Za-z0-9+/]{200}){10}` (تتابع ≥ 2000 حرف base64) على نسخة الإنتاج: صفر صفوف في كل عمود.

## 2. مسارات الرفع والقراءة

### 2.1 API (`api/src/modules/…`) — كل الرفع يأتي base64 داخل JSON

| الوحدة | الرفع / الاستبدال | القراءة | الحذف | الوجهة اليوم |
|---|---|---|---|---|
| employees.ts | PUT /employees/:id/photo، ‏POST /documents/staged، ‏POST /employees/:id/documents | GET /employees/:id/photo، ‏GET /documents/:id | حذف المستند → `file_ref_sync` يفصل الملف | R2، **وPG عند غياب R2** |
| attendance.ts | السيلفي عند الحضور | عرض السيلفي | — | R2 / PG |
| cash.ts | سطور 585، 970، 1034، 1064، 1237 | 1255، 1359، 1384 | | R2 / PG، **وHEIC/GIF دائماً PG** |
| company-payouts.ts | 182، 275 | | | كذلك |
| finance.ts (تعديلات الرواتب) | 26، 56–58 | | | كذلك |
| legacy.ts (السُّلف) | 83، 95، 181 | 328، 334 | | كذلك |
| leads2.ts | 263–269 (فرع `else` صريح يكتب `data`) | 284 | | R2 / PG |
| exclusive.ts | ملفات الوحدات 787–807، صور المطوّر 1650–1665، صورة المشروع 1885–1901 | | | R2 / PG |
| partners.ts | 322–401 (ملفات شركة التسويق + الشعار) | | | R2 / PG |
| brokerage.ts + integrations.ts | `addListingPhoto` (298/303، استيراد Value Aqar عبر `fetchPhoto`)، 819–853 | | | R2 / PG |
| company.ts | 53–64 (الشعار) | | | R2 / PG |
| **wallet.ts** | POST /wallet/transactions، ‏/transactions/:id/attachments، السداد (~823)، المصاريف المشتركة (~970) | GET /wallet/attachments/:id يقرأ `w.content` | | **PG دائماً** |
| **forms.ts** | 186–189، 271–274: إيصالات العهدة ونماذج تعريف العميل | عبر GET /documents/:id | | **PG دائماً** (JSON في bytea) |
| **project-forms.ts / app-doc-templates.ts** | `developerLogo`/`officeLogo` تبني `data:` وتُضمَّن في HTML (INSERT 611، UPDATE 649 و710؛ القوالب 97، 338، 405، 439؛ app-doc 54، 166، 186) | يُرجع HTML كما هو | | **PG دائماً** |
| data-reset.ts | — | `/admin/files/health` | | فحص فقط |

### 2.2 آليات الرجوع الصامت إلى PostgreSQL (السبب الجذري)

1. **`storeFile` يُرجع `null` إذا R2 غير مُعدّ** (`lib/files.ts`)، والمستدعي «يخزن البايتات في عمود bytea». اختبار todo 9 يثبت: رفع الشعار بدون R2 يُرجع **200** لا 503.
2. **`storeAttachment` يرفض ما لا يتعرف عليه `sniffMime`** (jpeg/png/webp/pdf فقط) ويُرجع null → البايتات إلى PG. لكن `imageType` في `http/validate.ts` يقبل GIF وHEIC. **صور iPhone ‏(HEIC) تذهب إلى PG حتى وR2 يعمل** (todo 4 و5).
3. **`withFile` / `readFileBytes`** يكتبان ويقرآن العمود المضمَّن عندما لا يوجد fileId.
4. **wallet.ts و forms.ts و HTML القوالب** لا تمر بـ R2 أصلاً.

إضافة: `lib/project-form-html.ts` يسمح للوسم `img` بالمخطط `data:` **فقط** (`allowedSchemesByTag: { img: ['data'] }`، حد 3 MB). أي أن المُعقِّم يفرض التضمين بدل منعه.

اختبار قائم يجب قلبه: `files-r2-workflows.test.ts` سطر 472 «R2 switched off … replacements go to Postgres» يؤكد السلوك الممنوع الآن.

### 2.3 Flutter (`app/lib`)

كل الرفع يرسل base64 داخل JSON إلى الـ API، ولا يكتب أي شيء في قاعدة مباشرة: camera_service، ‏cash_page، ‏payout_tabs،
brokerage_page، ‏exclusive_projects_page، ‏unit_files، ‏edit_profile_page، ‏wallet_common، ‏advance_request_page، ‏leads_extra،
leave_request_page، ‏partner_profile، ‏doc_logos، ‏adjustment_form، ‏employee_files، ‏requests_page، ‏fingerprint_home،
employees_page. `doc_print.dart` و `pf_preview.dart` يبنيان `data:` على الجهاز للطباعة فقط (لا يُحفظ). خلفية
`appearance_page.dart` محلية على الجهاز. **لا تعديل مطلوب في Flutter إلا** تحويل HEIC إلى JPEG قبل الرفع (§3.4) وعرض
صور القوالب عبر رابط بدل `data:`.

## 3. تغييرات المخطط المطلوبة (مقترحة — لم تُنفّذ)

الترقيم مؤقت بعد 124 المقترح. كلها إضافية حتى الخطوة الأخيرة، وكلها تُطبَّق قبل التقسيم (على القاعدة الواحدة) ثم تُنسخ
عبر `cloneSchema`.

### 3.1 ‏125 — مراجع إضافية فقط (آمنة، قابلة للتراجع)

```sql
-- فئات جديدة في file_objects (CHECK category و file_objects_key_category يبقيان متسقين)
ALTER TABLE file_objects DROP CONSTRAINT file_objects_category_check;
ALTER TABLE file_objects ADD CONSTRAINT file_objects_category_check CHECK (category IN (
  'employee_photo','employee_document','attendance_selfie','advance_attachment','receipt_attachment','expense_attachment',
  'cash_attachment','adjustment_attachment','unit_sale_attachment','lead_attachment','unit_file','marketing_company_file',
  'project_image','developer_image','listing_photo','company_logo',
  'wallet_attachment','template_image'));                       -- جديد

-- application/json مسموح لفئة employee_document فقط (نماذج forms.ts كملفات في R2)
ALTER TABLE file_objects DROP CONSTRAINT file_objects_mime_check;
ALTER TABLE file_objects ADD CONSTRAINT file_objects_mime_check CHECK (
  mime IN ('image/jpeg','image/png','image/webp','application/pdf','application/msword',
           'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
           'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet')
  OR (mime = 'application/json' AND category = 'employee_document'));

-- wallet
ALTER TABLE wallet_attachments ADD COLUMN content_file_id uuid
  REFERENCES file_objects(id) ON DELETE RESTRICT ON UPDATE RESTRICT;
CREATE UNIQUE INDEX wallet_attachments_content_file ON wallet_attachments (content_file_id) WHERE content_file_id IS NOT NULL;
ALTER TABLE wallet_attachments ALTER COLUMN content DROP NOT NULL;
ALTER TABLE wallet_attachments ADD CONSTRAINT wallet_attachments_file_source CHECK (num_nonnulls(content, content_file_id) = 1);
-- + trigger file_ref_sync على wallet_attachments(content_file_id) بنفس نمط 091
-- + فرع 'wallet_attachment' في file_is_referenced()

-- قوالب HTML: جدول ربط الصور المستخدمة (لحساب ref_count ومنع الحذف)
CREATE TABLE template_images (
  file_id     uuid PRIMARY KEY REFERENCES file_objects(id) ON DELETE RESTRICT ON UPDATE RESTRICT,
  owner_table text NOT NULL CHECK (owner_table IN ('project_form_templates','app_doc_templates')),
  owner_id    uuid NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now());
-- + فرع 'template_image' في file_is_referenced()
```

وفي كود التقسيم: `FILE_TABLE` / `FILE_DOMAIN` في `api/src/split/file-domains.ts` يُضاف `wallet_attachment → core`
و `template_image → core` (صور قوالب project_form في finance تُسجَّل في file_objects الخاص بـ finance: يتحدد المجال من
`owner_table`، والاختبار `split-guards` يُحدَّث).

### 3.2 ‏126 — المنع (بعد نجاح النقل والتحقق، §4)

```sql
-- لا محتوى جديد في أي عمود قديم. NOT VALID أولاً ثم VALIDATE بعد ثبوت أن العدّ صفر.
ALTER TABLE employees           ADD CONSTRAINT employees_no_inline           CHECK (photo IS NULL)      NOT VALID;
ALTER TABLE employee_documents  ADD CONSTRAINT employee_documents_no_inline  CHECK (content IS NULL)    NOT VALID;
ALTER TABLE attendance_selfies  ADD CONSTRAINT attendance_selfies_no_inline  CHECK (image IS NULL)      NOT VALID;
ALTER TABLE advance_requests    ADD CONSTRAINT advance_requests_no_inline    CHECK (attachment IS NULL) NOT VALID;
ALTER TABLE salary_adjustments  ADD CONSTRAINT salary_adjustments_no_inline  CHECK (attachment IS NULL) NOT VALID;
ALTER TABLE cash_receipts       ADD CONSTRAINT cash_receipts_no_inline       CHECK (attachment IS NULL) NOT VALID;
ALTER TABLE cash_expenses       ADD CONSTRAINT cash_expenses_no_inline       CHECK (attachment IS NULL) NOT VALID;
ALTER TABLE cash_attachments    ADD CONSTRAINT cash_attachments_no_inline    CHECK (attachment IS NULL) NOT VALID;
ALTER TABLE unit_sales          ADD CONSTRAINT unit_sales_no_inline          CHECK (attachment IS NULL) NOT VALID;
ALTER TABLE lead_attachments    ADD CONSTRAINT lead_attachments_no_inline    CHECK (data IS NULL)       NOT VALID;
ALTER TABLE ex_unit_files       ADD CONSTRAINT ex_unit_files_no_inline       CHECK (data IS NULL)       NOT VALID;
ALTER TABLE marketing_company_files ADD CONSTRAINT marketing_company_files_no_inline CHECK (data IS NULL) NOT VALID;
ALTER TABLE wallet_attachments  ADD CONSTRAINT wallet_attachments_no_inline  CHECK (content IS NULL)    NOT VALID;
ALTER TABLE brokerage_listing_photos ADD CONSTRAINT brokerage_listing_photos_no_inline CHECK (data IS NULL) NOT VALID;
ALTER TABLE company_assets      ADD CONSTRAINT company_assets_no_inline      CHECK (data IS NULL)       NOT VALID;
ALTER TABLE developer_images    ADD CONSTRAINT developer_images_no_inline    CHECK (data IS NULL)       NOT VALID;
ALTER TABLE project_images      ADD CONSTRAINT project_images_no_inline      CHECK (data IS NULL)       NOT VALID;
-- HTML: لا data: في الصور (يُفرض أيضاً في المُعقِّم)
ALTER TABLE project_form_documents        ADD CONSTRAINT pfd_no_data_url  CHECK (html       !~* '<img[^>]+src\s*=\s*["'']?\s*data:') NOT VALID;
ALTER TABLE project_form_templates        ADD CONSTRAINT pft_no_data_url  CHECK (draft_html !~* '<img[^>]+src\s*=\s*["'']?\s*data:') NOT VALID;
ALTER TABLE project_form_template_versions ADD CONSTRAINT pftv_no_data_url CHECK (html      !~* '<img[^>]+src\s*=\s*["'']?\s*data:') NOT VALID;
ALTER TABLE app_doc_templates             ADD CONSTRAINT adt_no_data_url  CHECK (draft_html !~* '<img[^>]+src\s*=\s*["'']?\s*data:') NOT VALID;
ALTER TABLE app_doc_template_versions     ADD CONSTRAINT adtv_no_data_url CHECK (html       !~* '<img[^>]+src\s*=\s*["'']?\s*data:') NOT VALID;
-- ثم: ALTER TABLE … VALIDATE CONSTRAINT … لكل قيد، و<file>_file_source يصبح «file_id IS NOT NULL» حيث كان = 1.
```

ملاحظة: أعمدة «نسخ» القوالب (`*_template_versions`) تاريخية؛ تحويلها يغيّر نصاً مؤرشفاً. المقترح: تحويل `data:` إلى
مرجع R2 مع الاحتفاظ بـ sha256 النص الأصلي في `file_backfill` كدليل.

### 3.3 ‏127 — الحذف النهائي (يحتاج موافقة المالك، بعد فترة مراقبة)

`ALTER TABLE … DROP COLUMN` للأعمدة الـ17 (13 bytea + 4 نص)، وحذف قيود `*_no_inline`. حينها يصبح اختبار POLICY (todo 3)
إلزامياً. **لا حذف قبل** تحقق 124 الكامل + نسخة احتياطية مُتحقق منها.

### 3.4 قرارات مطلوبة من المالك

| القرار | خياري الموصى به | البديل |
|---|---|---|
| HEIC/GIF | الخادم يرفض بـ **415**؛ Flutter يحوّل HEIC إلى JPEG قبل الرفع (`image_picker` مع `imageQuality` يُخرج JPEG) | إضافة `image/heic`،`image/gif` إلى قائمة MIME (لكن المتصفحات لا تعرض HEIC) |
| نماذج forms.ts (JSON) | تبقى «مستنداً» في قائمة مستندات الموظف، لكن الملف في R2 (فئة employee_document، mime ‏application/json) — لا تغيير في واجهة المستخدم | تخزين الحقول في عمود `jsonb` (بيانات عمل منظَّمة، ليست ملفاً) |
| صور HTML | `<img src="va-file:<uuid>">` في المخزن؛ يُحلّ عند العرض إلى رابط API مُصرّح (`GET /files/:id`) أو يُضمَّن في الذاكرة لحظة الطباعة فقط | — |
| شعار المطوّر/المكتب في project_form_documents | المرجع إلى **ملف R2 الموجود أصلاً** (developer_images / company_assets) — لا رفع جديد | لقطة ثابتة كملف template_image جديد (إذا يجب أن يبقى الشعار القديم في العقد بعد تغيير الشعار) |

## 4. خطة النقل والتحقق

**مبادئ:** لا يُلمس صف عمل قبل نسخة R2 متحقق منها؛ المعرّفات (`id` الصف، `file_objects.id`) والملكية والصلاحيات
والعلاقات تبقى كما هي، لأن النقل يضيف `*_file_id` فقط إلى الصف نفسه.

1. **تجهيز الكود (قبل أي نقل):**
   - `storeFile` بدون R2 → يرمي `FileStorageUnavailable` → **503** ولا كتابة في PG. إزالة فرع الكتابة المضمَّنة من `withFile`
     وكل `else` في الوحدات (leads2 263–269 وغيرها). `readFileBytes` يبقى يقرأ المضمَّن مؤقتاً **للقراءة فقط** حتى 127.
   - `storeAttachment`: ما لا يُعرف نوعه → 415، لا null.
   - wallet.ts: `saveAttachment` عبر `storeFile('wallet_attachment', …)`؛ القراءة من R2.
   - forms.ts: `storeFile('employee_document', json, 'application/json')`.
   - project-form-html: السماح فقط بـ `va-file:`؛ رفض `data:` بـ 400؛ رفع صور القوالب عبر مسار رفع جديد.
2. **نقل البيانات الموجودة** بأداة 124 (`api/scripts/files-backfill.ts`): `plan` → `copy` → `verify` → `switchDry` → التبديل
   بموافقة. يشمل: صفّا employee_documents (829 B) + أي صف قد يكتبه الإنتاج حتى لحظة نشر الكود الجديد. ويُوسَّع `INLINE_COLUMNS`
   بـ `wallet_attachments.content`.
   - HTML: سكربت جديد يستخرج كل `data:` ← sha256 ← إن طابق ملفاً موجوداً في R2 (شعار المطوّر) يُستبدل بمرجعه؛ وإلا يُرفع
     كـ template_image. يُسجَّل لكل مستند: sha256 النص قبل وبعد، وعدد الصور المستبدلة.
3. **التحقق (لكل صف):** تنزيل من R2 ومقارنة SHA-256 والحجم مع البايتات الأصلية (`verify_result = 'match'`)؛ عدّ: لكل
   عمود `count(inline) = 0` و `count(file_id) = count(قبل) + المنقول`؛ `file_objects` كلها `verified` و `ref_count = 1`؛
   `/admin/files/health` أخضر.
4. **المنع** (126، VALIDATE) ثم مراقبة ثم **الحذف** (127) بموافقة.
5. **التقسيم:** يُنفَّذ بعد 126 على الأقل، فتولد القواعد الأربع بلا أي مسار كتابة مضمَّن. `split verify` يُضاف إليه فحص: صفر
   محتوى في الأعمدة القديمة في القواعد الأربع.

**الأعطال:** فشل PUT/HEAD → السجل `orphan` + ‏503 للمستخدم، لا كتابة في الصف (سلوك 091 الحالي). إعادة المحاولة آمنة
(`If-None-Match: *`، مفتاح جديد لكل محاولة). الأيتام تُنظَّف بمسار purge الحالي مع دليل.

**التفويض وملكية المفاتيح (موجود في 091 ويُحفظ):** مفتاح الكائن `(prod|staging)/<category>/yyyy/mm/<uuid>` يولّده الخادم
فقط؛ العميل لا يختار مفتاحاً ولا يحصل على رابط R2 مباشر — كل قراءة تمر عبر مسار API يفحص صلاحية السجل المالك؛ ‏`ref_count`
‏0..1 يمنع مشاركة ملف بين سجلين؛ الحذف عبر `file_ref_sync` + purge مع دليل. الجديد: نفس القواعد لـ wallet (المالك =
طرفا المعاملة) ولـ template_image (صلاحية تحرير القالب).

## 5. R2 — خطأ 403 في اختبار الدخان (غير محلول)

التشخيص الحقيقي (`api/scripts/r2-diagnose.ts`، تشغيل CI ‏48962876892، قراءة فقط):
- شكل بيانات رمز `R2_SMOKE_*` سليم (32/32/64 hex، بلا مسافات)، فرق الساعة 0 ث.
- على نقطتي النهاية EU والافتراضية: كل الطلبات (HeadBucket، ‏ListObjectsV2، ‏HeadObject، ‏ListBuckets) = **403 AccessDenied**.
- لا `SignatureDoesNotMatch` ولا `InvalidAccessKeyId` ⇒ الرمز موجود والتوقيع صحيح، **لكن بلا صلاحية** (انتهت مدته، أو
  تغيّر نطاقه/صلاحيته، أو عليه قيد IP).
- رمز الإنتاج يعمل (ملفات `verified` حتى 2026-12-11)؛ المشكلة في رمز اختبار الدخان فقط.

**الحل (يحتاج المالك — لا أملك صلاحية لوحة Cloudflare ولا أسرار GitHub):** إصدار رمز R2 جديد: Object Read & Write، محصور
بـ bucket ‏`valunivo-files` في jurisdiction ‏EU، بلا TTL قصير وبلا قيد IP؛ ثم تحديث أسرار GitHub ‏`R2_SMOKE_ACCOUNT_ID` /
`R2_SMOKE_ACCESS_KEY_ID` / `R2_SMOKE_SECRET_ACCESS_KEY` وإعادة تشغيل `r2-smoke.yml`. **يبقى مصنفاً «مشكلة
صلاحيات/بيانات اعتماد غير محلولة» حتى ينجح اختبار الدخان الحقيقي.**

وأيضاً: مراقب `files-health.yml` في الإنتاج يفشل منذ 2026-11-25 لأن سر `BACKUP_TOKEN` غير مضبوط ⇒ صحة التخزين غير
مراقبة منذ ذلك الحين. يجب ضبطه.

## 6. الاختبارات

| الاختبار | يثبت | الحالة |
|---|---|---|
| `files-r2-only.test.ts` — inventory | كل عمود قادر على حمل ملف معروف؛ عمود جديد يُفشل الاختبار | ✅ نجح |
| — control | JPEG إلى R2، صفر بايت في PG، التنزيل مطابق (R2 وهمي) | ✅ نجح |
| — 7 todo | لا أعمدة محتوى؛ HEIC؛ GIF؛ wallet؛ نماذج forms؛ `data:` في HTML؛ 503 بدون R2 | ⏳ فاشلة كما هو متوقع |
| `files-r2-workflows.test.ts:472` | يؤكد الرجوع الممنوع | يجب قلبه مع إصلاح الكود |
| `r2-smoke.yml` + `R2_TEST_REAL=1` | رفع/تنزيل حقيقي على R2 | ❌ محجوب بخطأ 403 أعلاه |

**ملاحظة صريحة:** الاختبارات المحلية تستخدم R2 وهمياً (`fakeFetch`)، فهي لا تثبت سلوك R2 الحقيقي. الإثبات الحقيقي هو اختبار
الدخان فقط، وهو فاشل حالياً.

## 7. ما يمنع تجهيز المخطط على Neon (schema prepare)

1. كلمة مرور `neondb_owner` على `br-plain-bar-bh7mlzg8` ما زالت هي كلمة الإنتاج ⇒ يجب إعادة تعيينها على هذا الفرع فقط،
   ثم ضبط الأسرار الخمسة في بيئة GitHub ‏`split-drill`. فحوص الأمان (`SPLIT_PIN_FILE`، المصدر للقراءة فقط، رفض نقطة الإنتاج)
   باقية كما هي.
2. مراجعة المالك لهذا التصميم وقرارات §3.4.
3. (للتحقق النهائي) رمز R2 لاختبار الدخان.

ويُوصى بأن يُطبَّق 125 و126 والكود الجديد **قبل** التقسيم، حتى لا يُنسخ مسار الكتابة المضمَّنة إلى القواعد الأربع.
