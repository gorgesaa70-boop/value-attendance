# فاليو نيفو — المرحلة 4: التحقق على Neon وجاهزية تقسيم قاعدة البيانات

التاريخ: 2026-12-11 (آخر تحديث 22:51 UTC) · الفرع: `feature/db-split-4-2026-11-30` · نقطة البداية: `49d0e7a` · آخر commit: `1c79e1b`
`main` لم يُلمس (`origin/main` = `d4a5323`). لم يحصل أي Cutover، ولم تُحذف أي بيانات أو ملفات أصلية، ولم يُكتب أي شيء على فرع الإنتاج في Neon.

## القرار

> ## READY FOR MORE TESTING

الكود والاختبارات جاهزة للمرحلة التالية. فيه شرطان لم يتحققا بعد، ولذلك القرار **ليس** «جاهز لمراجعة الـ Cutover»:

1. النسخ والتحقق الفعلي على Neon (`schema → prepare → copy → verify`) **لم يُنفَّذ**. السبب: بيئة العمل هنا لا تصل لـ Neon عبر TCP، وأسرار GitHub لا يمكن ضبطها من هنا (403). جهّزت الفروع والقواعد الفارغة وخط الأساس للمطابقة، والخطوة الباقية عند المالك (القسم 3).
2. اختبار R2 الحقيقي **فشل بسبب صلاحيات مفتاح الاختبار**، وليس بسبب الكود: `R2_SMOKE_*` يرجع 403 على الرفع والقراءة والحذف. نفس الاختبار كان ناجحًا في 25/11.

اكتشفت أثناء الاختبار عيبًا **حرجًا في الإنتاج الحالي** وأصلحته على الفرع (الخطر R1).

---

## 1. مصفوفة المعمارية والملكية

| البند | القرار | الإثبات من الكود والاختبار |
|---|---|---|
| **lead_campaigns** (مالكها crm، ونُسخ في core/finance/realestate) | تبقى نسخًا، لكن **بدون** `form_token` و`meta_form_id` و`meta_campaign_ids` و`meta_synced_at` (مكانها NULL أو `{}`) | خارج crm لا يقرأها إلا finance: `cash.ts:1042` (id, marketing_company_id) و`campaign-spend.ts` (أعمدة تجارية فقط). اختبارا phase3 وsplit-sync يتأكدان من خلو النسخ |
| أسرار أخرى في النسخ | `employees.password_hash` = `'!replica'`؛ الصورة وIBAN والبنك ورقم الحساب وجهة الطوارئ = NULL؛ `marketing_companies.password_hash` = `'!replica'` (أو NULL لو كان NULL)؛ `company_settings.media_secret` = `'!replica'` | `REPLICA_REDACT` في `split/replicas.ts` يُطبَّق في الـ relay والنسخ والتحقق (verify وverifyReplicas والـ digests) |
| قراءة جدول منسوخ خارج معاملة | تذهب **للمالك** (طازجة وغير محجوبة)؛ لو اجتمع جدولان من مالكين، تذهب لمالك الجدول صاحب الأسرار | `db-router.ts pick()`. الاختبار: دخول الشريك يقرأ الـ hash الحقيقي من crm، ونموذج الحملة العام يجد الـ token (`lead_campaigns` من crm + `commission_projects` من realestate) |
| `media_secret` | يُقرأ من core دائمًا، ويرفض القيمة البديلة | `lib/media.ts` و`lib/office-wifi.ts`. اختبار: رابط وسائط يُوقَّع داخل معاملة finance ويتحقق في core |
| **file_objects** (سجل R2) | مالك **واحد** لكل فئة، وهو قاعدة الجدول الذي يربط الملف. لا مشاركة بين القواعد | `test/split-files.test.ts` (جديد): `FILE_TABLE` = `file_is_referenced()` في قاعدة مُهاجَرة فعلًا؛ كل trigger `file_ref_sync` وكل عمود `*_file_id` معروف؛ `CHECK (ref_count BETWEEN 0 AND 1)`؛ الربط فقط لملف verified من نفس الفئة؛ الجدول `own` في قاعدة واحدة و`replica` أو `absent` في الباقي. في النسخ، 123 يعطّل كل triggers المستخدم، فالنسخة لا تلمس `file_objects` أبدًا. الحذف محمي بـ `file_objects_guard`، والـ TRUNCATE مرفوض مع ملفات محمية. الإعادة: `storeFile` يعلّم الفاشل `orphan`، ولا يُربط إلا verified |
| **wallet_attachments** | core (المحفظة الداخلية 102، ديون شخصية بين الزملاء، ولا تلمس جدولًا ماليًا). الملفات **تبقى bytea في core**، بلا فئة R2 | الجدول append-only (`wallet_attachments_append_only` يمنع UPDATE وDELETE)، فلا يمكن نقل البايتات إلى R2 بدون migration جديد يضيف `content_file_id` واستثناء مضبوطًا للـ trigger. الحد 5 MB، وفي الإنتاج 0 صف |
| **project_form_\*** | finance (مؤكَّد) | `project-forms.ts`: المستند يُولَّد تحت `FOR UPDATE` على `ex_units` (finance) ومن `ex_payments` و`cash_expenses` (finance)، داخل معاملة مثبتة `pinTo(q,'finance')`. `commission_projects` و`developers` تُقرأ من نسخها |
| **campaign_spend_reports** | **رصيد مالي** وليس تقريرًا تشغيليًا → finance | «مع الشركة» = المُسلَّم (`cash_expenses` ad_budget) − المُبلَّغ. الإدخال في معاملة finance مع `FOR UPDATE` على نسخة `lead_campaigns` في finance، فيتسلسل التقريران المتزامنان لنفس الحملة داخل finance (ملاحظة R8) |
| **116 (Value Aqar)** | مصدر واحد للمنطق، مضمون باختبار تكافؤ آلي | `test/split-va-equivalence.test.ts` (جديد): (1) **نصيًا**: جسم `va_deal_changed` بعد تحويل `NEW.x` إلى `u_x` = حراس `split_va_deal_forward` + جسم `split_va_deal_apply`. جرّبت تعديل سطر واحد في الـ layout فسقط الاختبار. (2) **سلوكيًا**: 9 سيناريوهات تُنفَّذ بالمسارين وتُقارن (التغذية + حالة المخزون): حجز وإلغاء، تعاقد، مطابقة برقم الوحدة مع مسافات وحروف كبيرة، حجز حي آخر يحفظ الوحدة، وحدة غير Value Aqar، تبديل الوحدة، تعديل غير مؤثر، تغيير قادم من Value Aqar لا يُرَد عليه، مسح external_state |

## 2. المخاطر حسب الخطورة

| # | الخطورة | الخطر | الحالة |
|---|---|---|---|
| R1 | **حرج** (يمس الإنتاج الحالي) | انقطاع اتصال PostgreSQL **بين جملتين** داخل معاملة (إعادة تشغيل، failover، تعليق compute في Neon) يُطلق `error` لا يستمع له أحد → `uncaughtException` → **توقف عملية الـ API**. السبب: pg-pool 3.14 يزيل مستمع الخطأ وقت حجز الـ client (`index.js:344`)، ولا يوجد `process.on('uncaughtException')` | **أُصلح على الفرع** (`0921293`، في `db.ts`). أثبتُّ أن الإصلاح هو السبب: أعدت الملف القديم فعاد الخطأ. **أوصي بنقل هذا الإصلاح وحده إلى main في PR صغير**؛ لم ألمس main |
| R2 | عالية | لم يُنفَّذ copy أو verify حقيقي على Neon | ينتظر ضبط الأسرار (القسم 3) |
| R3 | عالية | مفتاح R2 للاختبار مرفوض (403) على `staging/smoke/` | المالك: يجدد صلاحيات `R2_SMOKE_*` (Object Read & Write على `valunivo-files`) |
| R4 | عالية | الـ rollback: الأداة **لا تفرض** إيقاف الكتابة. كتابة على القاعدة القديمة بعد التحويل لا تُطابَق. الحذف بعد التحويل لا يُعاد إلا لو 122 (الأرشيف) مثبت في القاعدة القديمة، والإنتاج **ليس فيه** `archived_rows` | مصمم في القسم 8 (آلية ناقصة) |
| R5 | متوسطة | قراءة عمود سري **داخل معاملة** على قاعدة ليست المالك ترجع القيمة البديلة (التوجيه للمالك للقراءات المنفردة فقط) | كل المواضع الحالية مفحوصة (auth كله خارج معاملة؛ معاملات partners وcampaign-spend مثبتة). كود جديد قد يكسرها → أقترح قاعدة في `db-audit` |
| R6 | متوسطة | `ex_units.client_national_id` يبقى ظاهرًا في نسخ crm وrealestate | مقصود (شاشات العرض تحتاجه)؛ مقيد بصلاحيات الشاشات |
| R7 | متوسطة | `wallet_attachments` لا مسار له إلى R2 | يبقى في core؛ 0 صف حاليًا |
| R8 | منخفضة | قفل `FOR UPDATE` على نسخة `lead_campaigns` في finance لا يتسلسل مع تعديلات crm على الحملة | الأثر: تقرير يُسجَّل لحملة أُوقفت للتو؛ لا يمس أرقام المال |
| R9 | منخفضة | مستندا موظفين inline (829 بايت) بنوع `application/json` غير المسموح في R2 → الـ backfill سيتخطاهما | يُقرَّر يدويًا لاحقًا؛ لا حذف |
| R10 | منخفضة | 3 ملفات R2 verified غير مربوطة (1 developer_image، 2 project_image) | تُركت كما هي (ممنوع التنظيف) |
| R11 | ملاحظة | تعليق `file-domains.ts` أشار إلى `test/split-files.test.ts` ولم يكن الملف موجودًا | أُنشئ الاختبار |

## 3. فروع Neon والإصدارات

كل الفروع **جديدة ومعزولة** (أُنشئت 2026-12-11 ~22:44 UTC من فرع main لكل مشروع؛ copy-on-write). **لم يُكتب شيء على main.**

| الدور | المشروع | الفرع (id) | الاسم | الإصدار | الحالة |
|---|---|---|---|---|---|
| المصدر (نسخة من الإنتاج) | mute-salad-10824121 (valunivo-attendance-eu) | `br-plain-bar-bh7mlzg8` (الأب: br-gentle-violet-bhmyu1vs، LSN 0/A678760) | split-phase4-src-2026-12-11 | PostgreSQL 18.7 | `neondb`: 143 جدول، آخر migration `121_clients_follow_lead.sql` (112 صف)، 27 MB |
| هدف core | نفس الفرع، قاعدة منفصلة | `br-plain-bar-bh7mlzg8` / `split_core` | — | 18.7 | فارغة (أُنشئت الآن) |
| هدف crm | curly-cake-91064502 | `br-round-silence-bgsdt6hd` | split-phase4-crm-2026-12-11 | 18.7 | `neondb` فارغة (0 جدول) |
| هدف finance | square-band-37851939 | `br-spring-haze-bgwlu8d8` | split-phase4-finance-2026-12-11 | 18.7 | فارغة |
| هدف realestate | rapid-sun-62649929 | `br-autumn-rice-bg1i9m4j` | split-phase4-realestate-2026-12-11 | 18.7 | فارغة |

الأدوار في نسخة الإنتاج:

| الدور | superuser | createrole | createdb | bypassrls | login | الصلاحيات |
|---|---|---|---|---|---|---|
| `valunivo_app_v3` | ✗ | ✗ | ✗ | ✗ | ✓ | عضو في `valunivo_app` |
| `valunivo_app` | ✗ | ✗ | ✗ | ✗ | ✗ | 458 صلاحية جدول؛ لا CREATE في القاعدة ولا في public |

الأهداف الثلاثة ليس فيها `valunivo_app` بعد؛ `prepare` يعطي الصلاحيات للأدوار الموجودة، فيجب إنشاؤه قبل prepare (الخطوة 2 أدناه). `max_connections` = 901 على كل compute (4 منها محجوزة)، و13 اتصالًا قائمًا وقت الفحص على فرع المصدر.

**ما على المالك لتشغيل النسخ الحقيقي** (من GitHub ← Settings ← Environments ← `split-drill`):

1. ضع الأسرار بروابط الفروع أعلاه (من Neon Console ← Connect، الدور `neondb_owner`، `sslmode=require`):
   - `SPLIT_SOURCE_URL` = `br-plain-bar-bh7mlzg8` / `neondb`
   - `SPLIT_URL_CORE` = `br-plain-bar-bh7mlzg8` / `split_core`
   - `SPLIT_URL_CRM` = `br-round-silence-bgsdt6hd` / `neondb`
   - `SPLIT_URL_FINANCE` = `br-spring-haze-bgwlu8d8` / `neondb`
   - `SPLIT_URL_REALESTATE` = `br-autumn-rice-bg1i9m4j` / `neondb`
2. أنشئ `CREATE ROLE valunivo_app NOLOGIN;` على الأهداف الأربعة (أقدر أعملها عبر Neon لو طلبت).
3. شغّل الـ workflow «DB split drill» يدويًا بـ `modes = schema prepare copy verify`، أو اكتب السطر في `.github/split-drill.trigger`. وضع `reverse` ممنوع في هذا الـ job بتصميمه.
4. بعدها أقرأ النتيجة وأطابقها مع خط الأساس في القسم 5.

## 4. الأوامر والمخرجات

**محليًا** (PostgreSQL 16 على 127.0.0.1:5433، `TEST_PG_URL=postgres://postgres:dev@127.0.0.1:5433/postgres`):

| الأمر | النتيجة المرصودة |
|---|---|
| `node --import tsx --test test/split-sync.test.ts` | 11/11 ✓ (منها اختبار الحجب والتوجيه الجديد) |
| `node --import tsx --test test/split-phase3.test.ts` (بدون `TEST_EXTRA_MIGRATIONS`) | 11/11 ✓ (حجب النسخ بعد copy + تمرين الـ rollback) |
| `node --import tsx --test test/split-va-equivalence.test.ts` | 11/11 ✓؛ وبعد تعديل متعمد في الـ layout: 0/1 (الاختبار يكشف الانحراف) |
| `node --import tsx --test test/split-files.test.ts` | 4/4 ✓ |
| `node --import tsx --test test/split-reliability.test.ts` | 6/6 ✓ مرتين متتاليتين؛ ومع `db.ts` القديم: 6 ✓ + فشل `uncaughtException: Connection terminated unexpectedly` |
| `split-guards` + `split-sync` + `split-backup` + `migration-rollback-static` | 43/43 ✓ |
| `npm test` (الحزمة كاملة) | **1135 اختبار: 1132 ✓، 0 ✗، 3 متخطاة** |

**GitHub Actions** (commit `0921293`):

| الـ run | النتيجة |
|---|---|
| API tests 48891565356 | `test (18)` ✓ و`test (16)` ✓: 1135 / 1132 ✓ / 0 ✗ / 3 متخطاة؛ `editor` ✓ |
| DB split drill 48891565375 | selftest على postgres:18 ✓؛ job الـ neon لم يعمل (لا أسرار ولا modes) |
| R2 smoke 48891623866 (commit `1c79e1b`) | **✗**، تفاصيله في القسم 6 |

**Neon** (عبر أداة Neon، قراءة فقط على الفرع `br-plain-bar-bh7mlzg8`، الساعة 22:44 UTC):
- `SELECT version(), … FROM schema_migrations …` → PostgreSQL 18.7، 143 جدول، آخر migration 121.
- عدد الصفوف و`md5(string_agg(md5(to_jsonb(x)::text), '' ORDER BY …))` لكل جدول عبر `query_to_xml` → القسم 5.
- مجموع كل عمود `numeric` في 24 جدولًا ماليًا → القسم 5.
- `pg_roles` والصلاحيات → القسم 3.
- عمليات إنشاء الفروع الأربعة وقاعدة `split_core` فقط. لا DELETE ولا DROP ولا TRUNCATE.

## 5. المطابقة جدولًا بجدول (خط الأساس)

ما يوجد هنا هو **خط الأساس المرصود من نسخة الإنتاج**، مع المتوقع في كل قاعدة بعد copy حسب الـ layout. مقارنة الأهداف نفسها **لم تُنفَّذ** على Neon (R2)؛ الأداة `verify` تقارن نفس الأرقام آليًا. الـ md5 هنا مستقل عن الترتيب، فيقدر أي شخص يعيد حسابه.

الإجمالي: 143 جدولًا؛ 92 جدولًا فيها بيانات بمجموع 8,764 صفًا؛ 51 فارغًا. ملاحظة: النُسخ تحمل بدائل للأعمدة السرية، فبصمتها **تختلف عمدًا** عن المصدر؛ `verify` يقارنها عبر نفس الإسقاط.

**المبالغ المالية في المصدر (بالقرش، `sum()::text`):**

| الجدول.العمود | المجموع |
|---|---:|
| cash_receipts.amount_egp | 80000.00 |
| cash_expenses.amount_egp | 18090.00 |
| cash_transfers.amount_requested / amount_executed | 60000.00 / 59090.00 |
| ex_payments.amount_egp | 420000.00 |
| ex_units.unit_price / deposit_amount / maintenance_deposit / planned_down_payment | 8050573.14 / 420000.00 / 402528.66 / 1236213.57 |
| payouts.amount_egp | 45600.67 |
| employee_salaries.base_salary | 48500.00 |
| salary_adjustments.amount_egp | 984.00 |
| advance_requests / advance_deductions.amount_egp | 2000.00 / 2000.00 |
| fixed_expenses.amount_egp | 11500.00 |
| wallet_transactions.amount | 590.00 |
| الأقساط والعمولات وحصص الوساطة وبيع الوحدات (ex_installments، sale_installments، commission_entitlements، ex_commission_transfers، brokerage_shares، brokerage_deals، unit_sales) | 0 (لا صفوف) |

**الملفات:** `file_objects` = 60 كلها verified (57 مربوطة و3 غير مربوطة؛ مجموع الأحجام 8,849,521 بايت). inline: مستندا موظفين فقط (`application/json`، 829 بايت). **لا توجد ملفات .doc أو .docx** في الإنتاج.

**الجداول غير الفارغة** (`مالك` = صفوفها الأصلية، `نسخة` = نسخة للقراءة فقط):

| الجدول | الصفوف (المصدر) | md5 المصدر | المالك | core | crm | finance | realestate | ملاحظة |
|---|---:|---|---|---|---|---|---|---|
| action_otps | 13 | `d0aab85853a8…` | core  | 0 | 0 | 0 | 0 | لا تُنسخ (رموز تحقق قصيرة العمر تنتهي) |
| advance_deductions | 1 | `92052d4a53dc…` | finance | 0 | 0 | 1 (مالك) | 0 |  |
| advance_requests | 1 | `3c48696ed330…` | finance | 0 | 0 | 1 (مالك) | 0 |  |
| app_doc_templates | 3 | `956f39b28a90…` | core | 3 (مالك) | 0 | 0 | 0 |  |
| attendance | 188 | `a8b21e510342…` | core | 188 (مالك) | 0 | 0 | 0 |  |
| attendance_corrections | 19 | `9590a5b91697…` | core | 19 (مالك) | 0 | 0 | 0 |  |
| attendance_events | 387 | `aa1e0dedc048…` | core | 387 (مالك) | 0 | 0 | 0 |  |
| audit_log | 1436 | `39baeddb16b8…` | core  | 1436 | 0 | 0 | 0 | سجل core كامل؛ كل قاعدة تبدأ سجلها بمدى أرقام خاص |
| brokerage_listing_photos | 47 | `ba4faf903ee8…` | realestate | 0 | 0 | 0 | 47 (مالك) |  |
| brokerage_listings | 33 | `89dd9a9739bb…` | realestate | 0 | 0 | 0 | 33 (مالك) |  |
| cash_expenses | 4 | `54de0dbc3bd0…` | finance | 0 | 0 | 4 (مالك) | 0 |  |
| cash_receipts | 1 | `3e505411d218…` | finance | 0 | 0 | 1 (مالك) | 0 |  |
| cash_transfers | 1 | `6993d2295e31…` | finance | 0 | 0 | 1 (مالك) | 0 |  |
| commission_projects | 15 | `6ea00b2b6505…` | realestate | 15 (نسخة) | 15 (نسخة) | 15 (نسخة) | 15 (مالك) |  |
| company_assets | 1 | `102406122881…` | finance | 0 | 0 | 1 (مالك) | 0 |  |
| company_settings | 1 | `ce6141cd503c…` | core | 1 (مالك) | 1 (نسخة) | 1 (نسخة) | 1 (نسخة) | أعمدة سرية = بدائل في النسخ |
| custody_assets | 6 | `4803a4770d44…` | finance | 0 | 0 | 6 (مالك) | 0 |  |
| custody_items | 8 | `52a8420ceca1…` | finance | 0 | 0 | 8 (مالك) | 0 |  |
| developer_images | 4 | `b901861f4537…` | realestate | 0 | 0 | 0 | 4 (مالك) |  |
| developers | 7 | `f199f1e461a9…` | realestate | 7 (نسخة) | 7 (نسخة) | 7 (نسخة) | 7 (مالك) |  |
| employee_devices | 13 | `410ec059f1de…` | core | 13 (مالك) | 0 | 0 | 0 |  |
| employee_documents | 2 | `c01c724368b4…` | core | 2 (مالك) | 0 | 0 | 0 |  |
| employee_salaries | 7 | `c47db2ca7b47…` | finance | 0 | 0 | 7 (مالك) | 0 |  |
| employees | 8 | `85ddb0c93637…` | core | 8 (مالك) | 8 (نسخة) | 8 (نسخة) | 8 (نسخة) | أعمدة سرية = بدائل في النسخ |
| ex_inventory | 276 | `2f2fbe215d8f…` | realestate | 0 | 0 | 0 | 276 (مالك) |  |
| ex_payments | 6 | `d3c982664f48…` | finance | 0 | 0 | 6 (مالك) | 0 |  |
| ex_units | 6 | `dc17a1802738…` | finance | 6 (نسخة) | 6 (نسخة) | 6 (مالك) | 6 (نسخة) |  |
| expense_groups | 1 | `0ced0b2080ca…` | finance | 0 | 0 | 1 (مالك) | 0 |  |
| file_objects | 60 | `a890a99c5e05…` | كل قاعدة  | 0 | 0 | 4 | 56 | حسب الفئة: finance = شعار 1 + مرفقات مصروفات 3؛ realestate = مطورين 5 + صور عروض 47 + صور مشاريع 4 |
| fixed_expenses | 2 | `fae54cdfc892…` | finance | 0 | 0 | 2 (مالك) | 0 |  |
| form_counters | 3 | `186cc15b173e…` | core  | 3 | 0 | 0 | 0 | العدادات في core |
| fy_closings | 1 | `0db3f26fee49…` | finance | 0 | 0 | 1 (مالك) | 0 |  |
| fy_issues | 2 | `a086eb7330da…` | finance | 0 | 0 | 2 (مالك) | 0 |  |
| holidays | 1 | `00a5a72a4fc0…` | core | 1 (مالك) | 0 | 0 | 0 |  |
| integrations | 2 | `f883ed937d04…` | crm | 0 | 2 (مالك) | 0 | 0 |  |
| kpi_definitions | 27 | `40462132b6da…` | core | 27 (مالك) | 0 | 0 | 0 |  |
| kpi_m100_owned_definitions | 12 | `d16dbc593ba4…` | core | 12 (مالك) | 0 | 0 | 0 |  |
| kpi_results | 55 | `45b64c66344c…` | core | 55 (مالك) | 0 | 0 | 0 |  |
| kpi_set_items | 36 | `1e9dfc6ed1e2…` | core | 36 (مالك) | 0 | 0 | 0 |  |
| kpi_sets | 3 | `df314156fe4c…` | core | 3 (مالك) | 0 | 0 | 0 |  |
| kpi_template_items | 50 | `15c2a8a23b40…` | core | 50 (مالك) | 0 | 0 | 0 |  |
| kpi_templates | 6 | `c786b2f3d958…` | core | 6 (مالك) | 0 | 0 | 0 |  |
| lead_actions | 40 | `c15636c2bd88…` | crm | 0 | 40 (مالك) | 0 | 0 |  |
| lead_campaign_owners | 1 | `7f08d8a54978…` | crm | 0 | 1 (مالك) | 0 | 0 |  |
| lead_campaigns | 1 | `f0ea8855b9bd…` | crm | 1 (نسخة) | 1 (مالك) | 1 (نسخة) | 1 (نسخة) | أعمدة سرية = بدائل في النسخ |
| lead_cancel_reasons | 5 | `585dd5311855…` | crm | 0 | 5 (مالك) | 0 | 0 |  |
| lead_channels | 12 | `088f5315df26…` | crm | 0 | 12 (مالك) | 0 | 0 |  |
| lead_exports | 2 | `d1e1d8d16265…` | crm | 0 | 2 (مالك) | 0 | 0 |  |
| lead_imports | 1 | `152d7f36045a…` | crm | 0 | 1 (مالك) | 0 | 0 |  |
| lead_logs | 290 | `fc4db4606753…` | crm | 0 | 290 (مالك) | 0 | 0 |  |
| lead_routes | 1 | `dfdd0f015680…` | crm | 0 | 1 (مالك) | 0 | 0 |  |
| lead_stages | 10 | `fe8602ec1b10…` | crm | 0 | 10 (مالك) | 0 | 0 |  |
| lead_targets | 4 | `427e9a86f782…` | crm | 0 | 4 (مالك) | 0 | 0 |  |
| lead_templates | 3 | `80768d40dc40…` | crm | 0 | 3 (مالك) | 0 | 0 |  |
| lead_whatsapp | 17 | `d80f2a59ae65…` | crm | 0 | 17 (مالك) | 0 | 0 |  |
| leads | 44 | `31fff8328dbf…` | crm | 0 | 44 (مالك) | 0 | 0 |  |
| login_throttle | 59 | `014d522ab0ad…` | core | 59 (مالك) | 0 | 0 | 0 |  |
| marketing_companies | 2 | `6484c2073823…` | crm | 2 (نسخة) | 2 (مالك) | 2 (نسخة) | 2 (نسخة) | أعمدة سرية = بدائل في النسخ |
| marketing_company_users | 1 | `b452716c5c78…` | crm | 0 | 1 (مالك) | 0 | 0 |  |
| meta_pages | 1 | `03ca3d6ec010…` | crm | 0 | 1 (مالك) | 0 | 0 |  |
| notifications | 761 | `b78b93d66522…` | core | 761 (مالك) | 0 | 0 | 0 |  |
| outing_requests | 39 | `a3fe1c277b60…` | core | 39 (مالك) | 0 | 0 | 0 |  |
| partner_agent_links | 8 | `72f8464a2388…` | realestate | 0 | 0 | 0 | 8 (مالك) |  |
| partner_changes | 8 | `f94dc02ccf7e…` | realestate | 0 | 0 | 0 | 8 (مالك) |  |
| partner_notifications | 22 | `cedbed19ec50…` | crm | 0 | 22 (مالك) | 0 | 0 |  |
| partner_projects | 14 | `4f0d8714642c…` | realestate | 0 | 0 | 0 | 14 (مالك) |  |
| partner_sessions | 6 | `eb9d89da88c4…` | crm | 0 | 6 (مالك) | 0 | 0 |  |
| partner_units | 330 | `4abc639cbfe1…` | realestate | 0 | 0 | 0 | 330 (مالك) |  |
| password_otps | 19 | `c3c15cbcdf8c…` | core | 19 (مالك) | 0 | 0 | 0 |  |
| payouts | 9 | `b6109af996b5…` | finance | 0 | 0 | 9 (مالك) | 0 |  |
| permissions | 121 | `a59a361a8143…` | core | 121 (مالك) | 121 (نسخة) | 121 (نسخة) | 121 (نسخة) |  |
| project_form_documents | 6 | `7c3e6c2b012e…` | finance | 0 | 0 | 6 (مالك) | 0 |  |
| project_form_template_versions | 8 | `3eac537a13fb…` | finance | 0 | 0 | 8 (مالك) | 0 |  |
| project_form_templates | 7 | `5cffcae45f79…` | finance | 0 | 0 | 7 (مالك) | 0 |  |
| project_images | 2 | `e0b6132f3977…` | realestate | 0 | 0 | 0 | 2 (مالك) |  |
| push_tokens | 9 | `078206405333…` | core | 9 (مالك) | 0 | 0 | 0 |  |
| request_actions | 60 | `e740b5f428c7…` | core | 60 (مالك) | 0 | 0 | 0 |  |
| requests | 57 | `1cf096bb4ae0…` | core | 57 (مالك) | 0 | 0 | 0 |  |
| role_permissions | 520 | `9cd5b29f52f3…` | core | 520 (مالك) | 520 (نسخة) | 520 (نسخة) | 520 (نسخة) |  |
| roles | 8 | `7ff23102c84d…` | core | 8 (مالك) | 8 (نسخة) | 8 (نسخة) | 8 (نسخة) |  |
| salary_adjustments | 4 | `d949cb4d7d22…` | finance | 0 | 0 | 4 (مالك) | 0 |  |
| schema_migrations | 112 | `1d8afda73059…` | كل قاعدة  | — | — | — | — | تكتبها كل قاعدة بنفسها (لا تُقارن) |
| sessions | 43 | `07241a88fbf3…` | core | 43 (مالك) | 0 | 0 | 0 |  |
| tasks | 1 | `bd343ffa2131…` | crm | 0 | 1 (مالك) | 0 | 0 |  |
| tracking_pings | 3253 | `d3a92a3901fc…` | core | 3253 (مالك) | 0 | 0 | 0 |  |
| tracking_state | 10 | `dcc78469e793…` | core | 10 (مالك) | 0 | 0 | 0 |  |
| unauthorized_exit_incidents | 63 | `79b6f2463bec…` | core | 63 (مالك) | 0 | 0 | 0 |  |
| wallet_transaction_events | 3 | `bc322d846dae…` | core | 3 (مالك) | 0 | 0 | 0 |  |
| wallet_transactions | 3 | `d81f7f4a28e9…` | core | 3 (مالك) | 0 | 0 | 0 |  |
| web_push_subscriptions | 7 | `94d667f564a5…` | core | 7 (مالك) | 0 | 0 | 0 |  |
| work_locations | 1 | `f0f80153c027…` | core | 1 (مالك) | 0 | 0 | 0 |  |
| work_schedules | 1 | `9491a5e713e4…` | core | 1 (مالك) | 1 (نسخة) | 1 (نسخة) | 1 (نسخة) |  |

**الجداول الفارغة (51):** app_doc_issues, app_doc_template_versions, attendance_breaks, attendance_selfies, brokerage_deals, brokerage_shares, campaign_spend_reports, cash_adjustments, cash_attachments, cash_bank_moves, commission_entitlements, commission_requests, company_owner_shares, company_owners, deals, departments, employee_permissions, evaluations, ex_commission_transfers, ex_installments, ex_unit_files, expense_categories, expense_group_categories, file_purge_log, fy_opening_balances, fy_reconciliations, fy_review_items, kpi_period_events, kpi_periods, lead_attachments, lead_checkins, lead_quality_events, lead_referrals, lead_requests, leave_balances, marketing_company_files, meta_data_deletion_requests, meta_insights_daily, meta_seen_campaigns, notification_preferences, partner_email_otps, payroll_batch_lines, payroll_batches, sale_installments, schema_migration_rollbacks, teams, unit_sales, wallet_attachments, wallet_repayments, wallet_shared_expense_participants, wallet_shared_expenses.

**المطابقة الكاملة المرصودة فعلًا** كانت على قواعد اختبار حقيقية (محليًا وعلى PG18 في CI): `copy` ثم `verify` → كل جدول متطابق في العدد والبصمة، مع أرقام التسلسل، وفحص الـ orphans والمفاتيح العابرة، وصفر صفوف في الأماكن الممنوعة، وإعادة copy مرفوضة (split-phase3، اختبار 3).

## 6. نتائج R2

**الحقيقي** (run 48891623866، 22:43 UTC، الـ bucket `valunivo-files`، تحت `staging/smoke/` فقط، بيانات اصطناعية):

| الفحص | النتيجة |
|---|---|
| رفع موقَّع (no-overwrite، sha256) | ✗ 403 AccessDenied |
| HEAD: الحجم وsha256 | ✗ 403 |
| تحميل مطابق بايت ببايت | ✗ 403 |
| رفع ثانٍ لنفس المفتاح يُرفض (412) | ✗ (لم يوجد الكائن أصلًا) |
| GET بدون توقيع مرفوض (الـ bucket خاص) | ✓ |
| رابط موقَّع لمدة 60 ثانية | ✗ |
| توقيع مُعدَّل مرفوض | ✓ |
| المفتاح لا يصل لـ bucket آخر | ✓ |
| الحذف والتأكد | ✗ 403 |

التفسير: مفتاح `R2_SMOKE_*` لم يعد يملك صلاحية القراءة والكتابة. نفس الـ workflow نجح في 25/11 (runs 45594712959 و45569999682). **لم يُكتب ولم يُحذف أي كائن**، وجزء «workflows» (رفع حقيقي لكل مسارات الملفات) لم يعمل لأنه يعتمد على الأول. الأصول لم تُلمس.

**بديل محلي** (ليس دليلًا على سلوك R2 الحقيقي): split-guards يتأكد أن كل فئة تُسجَّل في قاعدتها فقط، وأن القراءة مع فحص SHA-256 تعمل، وأن فئة خاطئة تُرفض، وأن `ref_count` يصير 1 في crm. وfiles-backfill يتأكد من النسخ والتحقق بدون تعديل الصف الأصلي. اختبار الانقطاع أثناء الرفع والإعادة مغطى في كود `storeFile` (يصير `orphan`، ولا يُربط إلا verified) واختبارات files-r2، وكلها بخادم بديل.

**.doc و.docx:** غير موجودة في الإنتاج (0 سجل في `file_objects` و0 inline). ولا هي ضمن الأنواع المسموح بها في `ALLOWED_MIME`، فالرفع الجديد بها يُرفض برسالة «نوع الملف مش مسموح».

## 7. نتائج PG18

- **CI postgres:18**: الحزمة كاملة 1135 / 1132 ✓ / 0 ✗ / 3 متخطاة. تشمل: split-guards وphase3 (مع تمرين الـ rollback) وsplit-sync وdb-router وsplit-backup وbackup-restore وsplit-va-equivalence وsplit-files وsplit-reliability وfiles-backfill وdb-audit.
- **DB split drill selftest** على postgres:18: ✓ (سلسلة tools/split كاملة على قواعد مؤقتة).
- **Neon 18.7**: الاتصال والإصدار والأدوار مرصودة عبر أداة Neon فقط؛ الحزمة نفسها لم تُشغَّل على Neon (R2).

## 8. نتائج الـ Rollback

**ما تم تنفيذه فعلًا** (split-phase3، محليًا وعلى PG18 في CI؛ الأداة `reverse` على قواعد مؤقتة، ولا يُنفَّذ أي سكربت rollback):
- **إدخال** بعد التحويل (عميل جديد، سجل audit في crm) → يعود ✓.
- **تحديث** (موظف أُعيدت تسميته، وحدة بيعت لعميل آخر، سعر 300001.25) → يعود ✓.
- **حذف** (عميل حُذف في crm وأُرشف بـ 122) → `reverse` يكتفي بالعدّ افتراضيًا؛ ومع `applyDeletes` يحذف في القديمة **بعد الأرشفة** (نسختان في `archived_rows`) ✓.
- **معاملة مالية** (3 إيصالات 1234.56 + 99.99 + 0.01 في finance) → المجموع والعدد في القديمة = finance **بالضبط** ✓، وترقيم الإيصالات يكمل بعد أعلى رقم ✓.
- **حدث معلق في الـ outbox** (إشعار من finance والـ relay واقف) → **كان سيضيع**: الأداة لم تكن تنظر للـ outbox. **أُصلح** (`054437d`): `reverse` يرفض التنفيذ ويعرض العدد في الوضع التجريبي، و`verifyReverse` لا يرجع ok. بعد `drainAll` تمت الإعادة: الإشعار مرة واحدة ✓. أحداث النسخ المعلقة تُعرض فقط، لأن صف المالك هو الذي يعود.
- **إعادة التشغيل** (`reverse` مرة ثانية) → 0 إدخال و0 تحديث، ولا تكرار ✓.

**ما لا يمكن ادعاؤه اليوم — آلية ناقصة (مصممة، غير منفذة):**

> تغيير الإعداد (`DATABASE_URL_*`) **ليس** rollback كاملًا. الـ rollback الكامل يحتاج:
1. **تجميد الكتابة**: وضع صيانة في الـ API (503 لكل كتابة) ثم انتظار انتهاء المعاملات الجارية. الأداة لا تفرض هذا اليوم.
2. **تفريغ الأحداث**: `drainAll` حتى صفر أوامر معلقة. أصبح الآن **شرطًا مفروضًا** في `reverse`.
3. **122 في القاعدة القديمة قبل التحويل**: الإنتاج اليوم بدون `archived_rows`، فالحذف بعد التحويل **لن يُعاد**. يجب تثبيت 122 على الإنتاج (بموافقة) قبل أي cutover.
4. منع أي كتابة على القديمة بعد التحويل، بدور قراءة فقط أو REVOKE INSERT/UPDATE/DELETE على `valunivo_app` هناك. وإلا لن تُطابَق تلك الكتابات.
5. `reverse` ثم `verifyReverse` = ok ثم إرجاع الإعداد ثم فك التجميد.

## 9. الأداء والاتصالات (مرصودة فعلًا)

- **استنزاف الـ pool**: 40 معاملة متزامنة موزعة على الأربع، بـ pool = 2 لكل قاعدة: كلها نجحت في 70–104 ms. اتصالات `pg_stat_activity` فوق خط الأساس **≤ 1 لكل قاعدة** (الحد 2): محليًا {core 3→3، crm 2→3، finance 2→3، realestate 2→3}، ونفس الرقم في CI على 16 و18.
- **قطع الاتصال** (`pg_terminate_backend` وسط معاملة finance بين إدخالين): المعاملة كلها أو لا شيء (0 صف جديد)، والـ router رجع بدون أي جملة فاشلة إضافية. **وقبل الإصلاح كانت العملية تقع** (R1).
- **30 تعديلًا متزامنًا تحت FOR UPDATE** على نفس الصف: لا ضياع تحديث (30/30). مبالغ الإيصالات المرحَّلة **ممنوع تعديلها** في 085 («posted amounts cannot be changed»)، فطُبق الفحص على `notes`.
- **نسخة متأخرة** (الـ relay واقف): المالك صحيح فورًا، والقراءة المنفردة تذهب للمالك، و`verifyReplicas` يكشف `employees@finance` متأخرة، ثم يتطابق كل شيء بعد `drainAll`.
- **انقطاع الـ relay بعد commit الهدف وقبل تعليم المصدر**: الإعادة لا تكرر شيئًا (`inbox_processed`)، والإشعار مرة واحدة.
- **ترتيب الـ outbox**: 5 تعديلات متتالية → كل النسخ على آخر قيمة.
- **السعة النظرية بالأرقام المرصودة**: `poolMax` = 5 لكل قاعدة في وضع التقسيم (10 لقاعدة واحدة). نسخة serverless واحدة = حتى 5 اتصالات لكل قاعدة (20 للأربع). مع `max_connections` = 901 (4 محجوزة)، تتحمل كل قاعدة حوالي 179 نسخة متزامنة قبل التشبع بدون pooler. **لم أقِس التوسع على Vercel أو Neon فعليًا.**

## 10. تغييرات الكود والـ commits

| Commit | التغيير |
|---|---|
| `92d3795` | `REPLICA_REDACT` + `replicaJson`؛ الحجب في الـ relay والنسخ والتحقق والـ digests؛ توجيه القراءة المنفردة للمالك (`owners`/`secretOwners` في `route()`)؛ `media_secret` من core؛ اختبارات |
| `d840bf3` | `test/split-va-equivalence.test.ts` (تكافؤ 116 نصيًا وسلوكيًا) |
| `65efcbc` | `test/split-files.test.ts` (سجل الملفات مقابل 091 نفسه) |
| `054437d` | `reverse` يرفض الأوامر المعلقة (`pendingOutbox`)؛ تمرين الـ rollback |
| `0921293` | `db.ts`: انقطاع الاتصال داخل معاملة لا يُسقط العملية (R1)؛ `test/split-reliability.test.ts`؛ تحديث أنواع `pg` |
| `1c79e1b` | تشغيل R2 smoke من هذا الفرع (`.github/r2-smoke.trigger`) |

كل الـ commits على الفرع فقط ومدفوعة إلى GitHub.

## 11. قرار الجاهزية

**READY FOR MORE TESTING**

ما يلزم للانتقال إلى «READY FOR PRODUCTION CUTOVER REVIEW»:
1. تشغيل `schema prepare copy verify` على فروع Neon في القسم 3 بنتيجة ok كاملة، ومطابقة القسم 5.
2. تجديد مفتاح R2 للاختبار، ونجاح smoke + workflows على `staging/smoke/`.
3. نقل إصلاح R1 إلى main (مستقل عن التقسيم، ومطلوب الآن).
4. اعتماد آلية الـ rollback في القسم 8: وضع الصيانة، و122 على الإنتاج، وقفل الكتابة على القديمة. وتمرين reverse على فروع Neon (نسخة، وليس الإنتاج).
