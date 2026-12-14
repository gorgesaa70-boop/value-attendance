# VALUNIVO — سجلّ المراحل حتى الإكمال (2026-12-12)

الأساس: الفرع `feature/db-split-4-2026-11-30`. النتائج المقبولة سابقاً لم يُعد تشغيلها.

## 1. المكتمل (مقبول)

| المرحلة | الدليل |
|---|---|
| تصميم الأربع قواعد + التخطيط + Outbox/Inbox + أداة split (schema/prepare/copy/verify/reverse) | `docs/db-split/design-2026-12-11.md`، اختبارات split المحلية؛ تدريب الرجوع محلياً |
| دور التشغيل بأقل صلاحية على أهداف Neon الأربعة | `phase4-neon-roles-2026-12-12.md` (§1–§4) |
| حماية الأهداف: تثبيت نقاط Neon، رفض نقطة الإنتاج، فتح المصدر للقراءة فقط | `243660b` |
| R2-only في الكود: لا رجوع إلى PostgreSQL، 503 عند غياب R2، GIF، رفض HEIC، المحفظة، الاستمارات، صور القوالب، المنظّف | `ad41e06`، `732a653`، `2171f5c` |
| ترحيلات 125 (مراجع) / 126 (منع كتابة محتوى) / 127 (قفل NULL) + rollback لكلٍّ منها | `db/proposed/125…127` |
| أدوات نقل المحتوى القديم: `files-backfill` (copy → verify → link) و`html-backfill` | `api/src/lib/files-backfill.ts`، `html-backfill.ts` |
| التطبيق: HEIC→JPEG، صور المحرر كمراجع R2 | `2171f5c` |
| الاختبارات: API ‏1162/0/3، Flutter ‏297/297، analyze بلا أخطاء | مقبولة |
| اختبار المحرر على الويب (CI «editor») بعد R2-only | `dc362f1` — 14/14 محلياً |

| B + C على Neon: الأربع قواعد (`schema prepare`) ونقل البيانات (`copy` → `verify` → مطابقة) | §7 أدناه — 2026-12-13 |

## 2. جزئي

| المرحلة | المنجز | الناقص |
|---|---|---|
| A. R2-only | كل الكتابة إلى R2؛ لا رجوع؛ قاعدة البيانات تُرفض أي محتوى جديد (126) | المحتوى القديم ما زال في أعمدة PostgreSQL في الإنتاج؛ مسار **قراءة** القديم باقٍ حتى يُنقل ويُطبَّق 127؛ إسقاط الأعمدة (128) لم يُكتب |

## 3. المتبقي

D. تكامل التطبيق على الأربع قواعد في بيئة حقيقية — بعد C.
E. التحويل في الإنتاج — بعد D وبموافقة صريحة.
F. التنظيف (128، إزالة مسار القراءة القديم، إسقاط الأعمدة) — بعد E والتحقق، وبموافقة صريحة.

## 4. العوائق الفعلية (كلها تحتاج إجراءً من المالك؛ لا يمكن حلها من هنا)

1. **أسرار تدريب الفصل.** (2026-12-12) أُعيد تعيين كلمة مرور `neondb_owner` على فرع النسخة `br-plain-bar-bh7mlzg8`
   فقط (`updated_at = 2026-12-12T15:41:53Z`)؛ الإنتاج `br-gentle-violet-bhmyu1vs` لم يُمس (`2026-11-27T11:15:02Z`).
   لذلك `SPLIT_SOURCE_URL` و`SPLIT_URL_CORE` الحاليان **لم يعودا صالحين**، وتحديثهما يتطلب المالك لأن واجهة أسرار
   GitHub محجوبة من هذه الجلسة. وبما أن القيمة القديمة كانت على الأرجح كلمة مرور الإنتاج نفسها، فالمطلوب من المالك
   أيضاً: تدوير كلمة مرور `neondb_owner` في الإنتاج (إجراء إنتاجي فقط).
2. **R2 — 403 AccessDenied** على الرفع والقراءة والحذف (آخر تشغيل 48962876892). ما زال مشكلة اعتماد/صلاحيات غير محلولة.
   المطلوب: رمز R2 لبيئة الاختبار (Object Read & Write على الحاوية/البادئة المعزولة) في أسرار `R2_SMOKE_*`، منفصل عن الإنتاج.
3. **`BACKUP_TOKEN`** لمراقبة التخزين في الإنتاج: ما زال مفقوداً.
4. **النشر إلى الإنتاج** (125 + الكود) يمرّ عبر `main` (Pull Request) — لا PR ولا نشر بلا طلب صريح.

## 5. تدريب R2-only على نسخة الإنتاج (2026-12-13)

فرع Neon معزول `br-crimson-tree-bhjlebll` (ابن `br-plain-bar-bh7mlzg8`، PG18). الأرقام مجاميع فقط.

| الخطوة | النتيجة المرصودة |
|---|---|
| الجرد قبل | `employee_documents.content` = صفّان (JSON، 829 بايت)؛ كل الأعمدة الثنائية الأخرى 0. HTML مع صور: قوالب 7، نُسخ 8، مستندات 6، قوالب app_doc ‏1 |
| 124، 125 | طُبِّقا |
| 126 أول مرة | **رُفض كما صُمِّم** (7 صفوف ما زالت تضم صوراً) |
| الـ backfill أول مرة | **رُفض: `project_form_template_versions is append-only`** (ومستند واحد `final`) ⇒ عيب حقيقي: 126 لم يكن ليُطبَّق في الإنتاج أبداً |
| الإصلاح: 125 §5 | استثناء ضيق بعلم `va.html_backfill` على مستوى المعاملة: يُسمح فقط باستبدال الصور بمراجع موجودة في جدول الصور لقاعدة البيانات نفسها؛ أي تغيير آخر مرفوض. اختبار جديد في `r2-only-enforce.test.ts` |
| الحقل البديل (GIF) | 17 ظهوراً ⇒ `va-field:image`؛ 16/16 صفاً يُستعاد حرفياً، لا شيء مضمَّن متبقٍّ |
| صورة PNG واحدة (153,284 بايت، 6 ظهورات) | جانب قاعدة البيانات فقط **محاكاة** (سجل `file_objects` بلا كائن في R2 — ليس دليلاً على R2): 6/6 مستندات (5 مسودة، 1 نهائي) تُستعاد حرفياً، بقية الأعمدة متطابقة، `ref_count = 1` |
| 126 | طُبِّق: 46 trigger؛ نقل مستندَي JSON إلى `form_data`؛ `content` المتبقي 0 |
| 127 | طُبِّق: 17 قيد `_r2_only` و12 قيد `_no_embedded` |
| اختبار سلبي | كتابة `data:image` بعد القفل ⇒ مرفوضة (`R2-only … embedded image`) |

لم يُرفع أي كائن إلى R2 (لا رمز R2 صالح لبيئة الاختبار)، لذلك يبقى R2 مشكلة اعتماد/صلاحيات غير محلولة.

## 6. ترتيب التنفيذ بعد رفع العوائق

1. (1) ⇒ `DB split drill` بالوضع `targets` ثم `schema prepare` ⇒ مقارنة البصمات مع الجدول في
   `phase4-neon-roles-2026-12-12.md` §9 ⇒ `copy verify` ⇒ تقرير المطابقة.
2. (2) ⇒ فحص R2 الحقيقي ⇒ على فرع Neon معزول: 125 ثم `files-backfill copy/verify/link` و`html-backfill` ثم 126 ثم 127.
3. ما سبق كله ناجح ⇒ قرار المالك: نشر 125 + الكود، ثم التحويل بخطة الرجوع (`reverse`).
4. بعد التحقق في الإنتاج وموافقة صريحة ⇒ 128 والتنظيف.

## 7. B + C على Neon (2026-12-13)

الأسرار الخمسة في بيئة `split-drill` حُدِّثت بعناوين مباشرة (بلا `-pooler`) على فروع phase4. الأرقام مجاميع فقط.

| الخطوة | التشغيل | النتيجة |
|---|---|---|
| `targets` | 49106580846 | الخمسة مطابقة لملف التثبيت؛ الأهداف فارغة؛ المصدر للقراءة فقط (143 جدولاً) |
| `copy` الأول | 49106767429 | core تم؛ crm **رُفض**: `lead_actions_check` (`parent_id IS NOT NULL OR stage IS NOT NULL`) — الرد على تعليق كُتب أولاً بـ `parent_id = NULL` |
| الإصلاح | `22f770f` | قيود CHECK التي تقرأ عموداً متأخراً تُرفع داخل المعاملة وتُعاد كما كانت بعد المرور الثاني (copy وreverse)؛ حالة جديدة في `split-phase3.test.ts`؛ `api-ci` 49110583620 ناجح |
| إعادة الأهداف | Neon | حُذفت وأُنشئت فارغةً (`neondb_owner`): `split_core` على `br-plain-bar-bh7mlzg8` (المصدر `neondb` لم يُمس)، و`neondb` على `br-round-silence-bgsdt6hd` / `br-spring-haze-bgwlu8d8` / `br-autumn-rice-bg1i9m4j` — بعد مطابقة المشروع والفرع والقاعدة والمالك |
| `targets schema prepare copy` | 49112118591 | 151 جدولاً و116 migration في كلٍّ؛ copy: core 62 جدولاً / 7318 صفاً، crm 48 / 1153، finance 57 / 770، realestate 28 / 1468. `verify` قُطع بحدّ الـ 30 دقيقة ⇒ الحد 90 |
| `verify` | 49115349869 | `ok`: 195 جدولاً، لا اختلاف، لا صفوف غير متوقعة، لا متسلسلة متأخرة، لا يتيم، لا مفتاح أجنبي بين قاعدتين |
| مطابقة: `verify-reverse` + `orphans` | 49115993236 | لا شيء يعود (`differing: []`، `pendingOutbox: []`)؛ لا يتيم |

بصمات الكتالوج بعد النسخ مقارنةً بـ `phase4-neon-roles-2026-12-12.md` §9: tables / columns / indexes / sequences / views /
functions / constraints / grants / placements / migrations **مطابقة في الأربع**؛ crm وrealestate مطابقتان كلياً.
فرقان مفسَّران جزئياً:
- `defacl` ‏4 بدل 2 في الأربع: صفّا Neon نفسه (`cloud_admin` → `neon_superuser`)، لا يخصّان `valunivo_app`.
- `triggers` في core (606، الهاش `c70f89d0` بدل `f4d90615`) وfinance (591، `85b1ef79` بدل `df758e39`): العدد نفسه؛ المعطَّل
  (`D`) في الأربع هو مشغلات العمل والأرشفة على جداول النسخ فقط، ويبقى مشغل حماية النسخة مفعّلاً — كما صُمِّم. سبب اختلاف
  الهاش عن المرجع المحلي — **حُسم في §8: لا انحراف** (المرجع في §9 أُخذ من نسخة أقدم من الكود).

## 8. المرحلة D — تكامل التطبيق على الأربع قواعد في staging معزول (2026-12-13)

**البيئة.** `.github/workflows/split-staging.yml`: الـ API الحقيقي كخادم HTTP على مُشغّل GitHub (`http://127.0.0.1:8095`،
مؤقت لكل تشغيل، بلا رابط عام)، بناء `SPLIT_ENABLED = true` (يُعدَّل على المُشغّل فقط؛ الكود المُلتزَم يبقى قاعدة واحدة)،
متصل بأهداف Neon الأربعة المثبّتة عبر دور `valunivo_stg` (عضو في `valunivo_app`، كلمة مرور عشوائية لكل تشغيل لا تُخزَّن،
ويُغلق `NOLOGIN` في النهاية). لا بريد ولا push ولا FCM؛ الملفات إلى R2 تحت `staging/`. هويات اصطناعية فقط
(`STG<run>-…`)؛ لا دخول بحساب حقيقي ولا قراءة لأي hash. لا سرّ إنتاجي يُقرأ، والإنتاج لم يُمس.

**النتيجة (التشغيل 49126275940، commit `9c760a9`): 34/35** — الفاشل الوحيد ملفات R2 (اعتماد، أدناه).

| المجال | الفحوص | النتيجة |
|---|---|---|
| infra | الخادم سليم والتقسيم مفعّل؛ كل قاعدة تعرّف نفسها (`split_identity`) | 2/2 |
| auth | دخول 7 هويات، رفض كلمة خاطئة، `/me`، الدليل بلا hash، منع صلاحية، الخروج ينهي الجلسة | 13/13 |
| core | موظف جديد عبر الـ API يصل للنسخ الثلاث؛ **تسجيل حضور فعلي** (داخل حدود المكتب)؛ حضور اليوم؛ طلب إجازة؛ المحفظة (core) يراها الزميل؛ مرفق المحفظة يُرفض نظيفاً لأنه يحتاج 125 (ليست في مخطط الإنتاج بعد) | 6/6 |
| realestate | مشروع في realestate ونسخه في core/crm/finance | 1/1 |
| crm | شركة تسويق (ونُسخها بلا أسرار)، عميل مُسند يقرؤه صاحبه فقط، أكشن، حملة ونُسخها | 4/4 |
| finance | حجز وحدة في finance على عميل crm (مرجع ناعم بين قاعدتين)، تحصيل عربون، دفعة رواتب الشهر، العمولات والخزنة | 4/4 |
| sync | النسخ تتبع المالك؛ 8 أحداث إشعار finance → core سُلِّمت؛ `outbox` فارغ و`replicasInStep: true`؛ `inbox_processed` بلا تكرار (core 20، crm 49، finance 43، realestate 48 في التشغيل 3) | 4/4 |
| بعد التحويل | `orphans` و`verify-after-switch` | ok |
| files | رفع ملف وحدة إلى R2 ← تنزيل وتطابق sha256 ← رفض الغريب ← حذف | **0/1 — 503 `storage_unavailable`** |

**عيوب وُجدت وأُصلحت أثناء D**

1. `22f770f` — نسخ `lead_actions` (قيد CHECK على عمود متأخر) — انظر §7.
2. `19c24e7` — **الـ relay لم يكن يستطيع تحديث أي نسخة**: يكتب النسخة بدور التشغيل، upsert ثم `DELETE` (يُنفَّذ دائماً)،
   والدور بلا DELETE على 11 من 13 جدول نسخة ⇒ كل دفعة تفشل (`permission denied for table teams`)، فلا موظف ولا مشروع
   ولا شركة جديدة يصل للقواعد الأخرى (ثم «Referenced record does not exist»). الإصلاح: `split_apply_layout` يمنح
   SELECT/INSERT/UPDATE/DELETE على جداول النسخ لأدوار التشغيل، و`split/002_replica_delete_grant.sql` للقواعد المُجهَّزة سابقاً
   (طُبِّق على الأربع بـ `prepare`). آمن: `split_replica_guard` يرفض أي كتابة على النسخة خارج معاملة الـ relay — اختبار
   جديد يتحقق من ذلك بالدور نفسه. لم تكن الاختبارات تكشفه لأنها شغّلت الـ relay بدور المدير.
3. `6938360` — اختبار الصلاحيات (`split-guards`) يعرف DELETE على النسخ؛ `api-ci` ناجح (المهمتان test (16) وtest (18)).

**بصمة المشغلات (core/finance) — لا انحراف.** الاختبار الذاتي (`drill-selftest.sh`) يطبع الآن بصمات الكتالوج وقائمة المشغلات
لقواعده الأربع المؤقتة من الكود نفسه: core ‏606 / `c70f89d0`، finance ‏591 / `85b1ef79` — مطابقة لـ Neon تماماً. جدول §9 في
`phase4-neon-roles-2026-12-12.md` أُخذ من نسخة أقدم من الكود. `defacl` ‏4 على Neon مقابل 2 محلياً = صفّا Neon
(`cloud_admin` → `neon_superuser`) لا يخصّان `valunivo_app`.

**R2 — مُثبت (التشغيل 49150418728، commit `21201d8`، 2026-12-13): 35/35 + الفحص المباشر 9/9.** رمز اختبار جديد
`valunivo-r2-staging-smoke` (Object Read & Write على `valunivo-files` ‏EU فقط، منفصل عن رمز الإنتاج) في أسرار `R2_SMOKE_*`.
الفحص المباشر تحت `staging/smoke/`: رفع موقّع بلا كتابة فوق + sha256، HEAD، تنزيل مطابق، رفض الرفع الثاني (412)، رفض القراءة
المجهولة، رابط موقّع 60 ث يعمل والمعدَّل يُرفض، لا وصول لحاوية أخرى، حذف وتأكيد الغياب. مسار الـ API: ملف وحدة رُفع إلى R2
ونُزّل مطابقاً (sha256) ورُفض للغريب ثم حُذف. (التشغيلان 6 و7 قبله: 401 — الرمز القديم منتهٍ.)

**ملاحظة أمان (فروع الاختبار).** فروع phase4 تفرّعت من الإنتاج فورثت أدواره: `valunivo_app_v3` (دور الدخول الذي يستخدمه
الإنتاج غالباً) موجود عليها بكلمة مرور الإنتاج نفسها، كما كان `neondb_owner` قبل إعادة تعيينه. staging لم يستخدمه (دور مستقل).
يُنصح بإعادة تعيين كلمة مروره على فروع الاختبار، أو حذفه منها.

**الجاهزية للإنتاج.** الكود والمخطط جاهزان من جهة قواعد البيانات: النسخ والتحقق والمطابقة نظيفة، ومسارات العمل الرئيسية
للمجالات الأربعة تعمل فوق التقسيم الحقيقي. **غير جاهز** للتحويل قبل: (1) ~~إثبات R2 الحقيقي~~ (تم، أعلاه)، (2) قرار نشر 125 + الكود
(R2-only)، (3) تدوير كلمات مرور الإنتاج الموروثة في فروع الاختبار، (4) تحويل `SPLIT_ENABLED` إلى إعداد بيئي في بناء
الإنتاج (اليوم ثابت في الكود). النقل الرسمي والتحويل والتنظيف يبقون بيد المالك.

## 9. إعداد مرشّح الإصدار (RC) — 2026-12-13

مرشّح الإصدار: الفرع `feature/db-split-4-2026-11-30`، **الكود المختبَر = `7b0ab19`** (هذا القسم توثيق فقط بعده). لا دمج في
`main`، لا نشر، لا ترحيلات إنتاج، لا نقل بيانات.

### 9.1 عزل اعتمادات فروع الاختبار

`valunivo_app_v3` (دور الدخول الذي ورثته فروع الاختبار بكلمة مرور الإنتاج) أُغلق على **كل** فروع الاختبار التي تحمله:
`ALTER ROLE valunivo_app_v3 WITH NOLOGIN PASSWORD <عشوائية لم تُعرض ولم تُحفظ>`، والتحقق بعده `rolcanlogin = false`:

| المشروع | الفرع | النتيجة |
|---|---|---|
| mute-salad (المصدر) | `br-plain-bar-bh7mlzg8` split-phase4-src | NOLOGIN ✔ |
| mute-salad | `br-crimson-tree-bhjlebll` r2only-rehearsal | NOLOGIN ✔ |
| mute-salad | `br-ancient-star-bh6y66t9` split-source-2026-11-30 | NOLOGIN ✔ + `neondb_owner` أُعيد تعيينه (كان كلمة مرور الإنتاج) |
| curly-cake (crm) | `br-round-silence-bgsdt6hd` | NOLOGIN ✔ |
| square-band (finance) | `br-spring-haze-bgwlu8d8` | NOLOGIN ✔ |
| rapid-sun (realestate) | `br-autumn-rice-bg1i9m4j` | NOLOGIN ✔ |

- فروع `split-test-2026-11-30` الثلاثة وفروع `main` لمشاريع crm/finance/realestate: لا تحمل `valunivo_app_v3`.
- **لم تُلمس عمداً** (نقاط استعادة للإنتاج؛ تغيير كلمة مرور فيها يكسر الاستعادة): `br-young-sunset-bhm1f5n5`
  pre-migration-122-124، `br-floral-hall-bh2wz1j8` backup-before-099-100، والمؤرشفان `br-nameless-grass-bh1gx8gx`
  و`br-snowy-credit-bhgwnht6`. الإنتاج `br-gentle-violet-bhmyu1vs` لم يُمس.
- لا يعتمد أي workflow على `valunivo_app_v3`: أسرار الاختبار هي `split-drill` (`SPLIT_SOURCE_URL`، `SPLIT_URL_*` = `neondb_owner`
  على الفروع الأربعة، محدّثة 2026-12-13) و`R2_SMOKE_*` (رمز اختبار جديد `valunivo-r2-staging-smoke`، Object Read & Write على
  `valunivo-files` EU فقط). staging يعمل بدور `valunivo_stg` بكلمة مرور عشوائية لكل تشغيل (مقنّعة) ويُغلق `NOLOGIN` بعده.
- مراجعة السجلات: لا سطر يطبع رابط قاعدة أو كلمة مرور أو مفتاحاً في الفرق (`git diff main...`)؛ روابط Postgres في أخطاء
  النسخ الاحتياطي تُستبدل بـ `<url>`؛ السجلات تُظهر المضيفات فقط (`***` للاعتماد).
- ملاحظة: `neondb_owner` على `br-round-silence` و`br-spring-haze` يشارك كلمة مرور `main` لمشروعَي crm/finance (فرعا
  اختبار منهما). هذان المشروعان ليسا في الإنتاج اليوم؛ إن صار `main` لأي منهما هدف إنتاج فيُدوَّر `neondb_owner` هناك (إجراء المالك).

### 9.2 `SPLIT_ENABLED` من البيئة (`799cdd8`)

- `api/src/db-split.ts`: `SPLIT_ENABLED = splitEnabled(process.env)` — **مفعّل فقط للقيمة `true` حرفياً**. غير معرّف، فارغ،
  `false`، `1`، `TRUE`، ` true`، `yes`… ⇒ قاعدة واحدة (السلوك القديم). القيمة غير الصالحة تُسجَّل `warn` عند البدء.
- مفعّل ⇒ يجب الأربعة `DATABASE_URL_*`؛ ناقص واحد **أو كلها** ⇒ الـ API يرفض البدء (server: خروج 2؛ Vercel: 503 `not_configured`).
  قبل ذلك كان «مفعّل بلا متغيرات» يشغّل توجيه التقسيم فوق قاعدة واحدة.
- سطر بدء: `{"msg":"database mode","split":"on|off|invalid","splitEnabled":…}`.
- staging لم يعد يعدّل المصدر بـ `sed`: `SPLIT_ENABLED=true` في بيئة المشغّل فقط، ويتأكد من سطر البدء (`split:"on"`).
- الاختبار: `db-domains.test.ts` (11 قيمة غير صالحة ⇒ off؛ مفعّل بلا متغيرات ⇒ رفض).

| النشر | المتغيرات |
|---|---|
| القديم (قاعدة واحدة) | `DATABASE_URL` (دور التشغيل)؛ `MIGRATION_DATABASE_URL` للبناء فقط؛ `SPLIT_ENABLED` غير معرّف أو `false`؛ R2: `R2_ACCOUNT_ID` `R2_ACCESS_KEY_ID` `R2_SECRET_ACCESS_KEY` `R2_BUCKET` `R2_JURISDICTION=eu`؛ البادئة `prod/` تلقائياً على Vercel production أو `FILES_ENV=prod` خارجها |
| التقسيم | ما سبق + `SPLIT_ENABLED=true` + الأربعة `DATABASE_URL_CORE/_CRM/_FINANCE/_REALESTATE` (دور تشغيل بأقل صلاحية في كل قاعدة) + `BACKUP_TOKEN` (نبض الـ relay عبر `POST /backup/sweep`) + اختيارياً `DB_POOL_MAX` |

### 9.3 الترحيلات 124–127 — القرار

ملاحظة ترقيم: `main` فيه الآن `db/migrations/122–124` (Meta متعدد الوكالات، **مطبّقة في الإنتاج**، نقطة الاستعادة
`pre-migration-122-124`). ترحيلات هذا الفرع في `db/proposed` بالأرقام نفسها لكن بأسماء مختلفة؛ المشغّل يتتبّع الاسم الكامل
(`schema_migrations.name`) فلا تعارض تقنياً. تُطبَّق بأسمائها الحالية (مذكورة في الكود والاختبارات والتدريب)؛ أرقام `main` القادمة تبدأ
من 129 (128 محجوز لإسقاط الأعمدة).

| الترحيل | النوع | يحتاجه كود R2-only؟ | متى |
|---|---|---|---|
| 124 `file_backfill` | إضافي (جدول واحد) | لا — أداة `files-backfill` فقط | مع 125 أو قبله |
| 125 `r2_only_refs` | إضافي (أعمدة/جداول/فئات؛ لا يغيّر صفاً) | **نعم** — بدونه: مرفقات المحفظة، الاستمارات المولَّدة، صور القوالب/المستندات ⇒ 503 `storage_schema_missing` (فشل آمن لكنه تراجع عن الإنتاج الحالي الذي يخزّنها في PostgreSQL) | **مع الكود، قبل نشره** |
| 126 `r2_only_enforce` | منع (triggers) + نقل صفّي JSON | لا | بعد `html-backfill` (يرفض ما دام أي HTML يحمل صورة مضمَّنة) |
| 127 `r2_only_lock` | قفل NULL (CHECK مُتحقَّق) | لا | بعد `files-backfill copy → verify (كله match) → link` و126؛ يرفض ما دام أي بايت باقٍ |

- **125 يُصدَر مستقلاً** عن 126/127، ويجب ألا يرافقاه (كلاهما يرفض على بيانات الإنتاج الحالية). 124 مستقل وآمن.
- الترتيب الإلزامي: `124 → 125 → نشر الكود → html-backfill → 126 → files-backfill copy/verify/link → 127 → (لاحقاً) 128`.
  مُثبت على نسخة الإنتاج (§5).
- الرجوع: 124 ⇒ `DROP TABLE file_backfill`. 125 ⇒ `125_rollback.sql` **يرفض** بمجرد وجود مرجع أنشأه الكود الجديد (إيصال محفظة في R2،
  `form_data`، صورة قالب). لذلك رجوع الكود بعد النشر ممكن (الكود القديم يكتب `content` الذي صار nullable فيُقبل)، لكن **ما أنشأه
  الكود الجديد في R2 لا يقرؤه الكود القديم** (إيصالات المحفظة الجديدة، الاستمارات الجديدة). 126/127 لهما rollback يحذف القيود فقط.
- الكود متوافق مع مخطط بلا 125: Phase D شُغّل على مخطط الإنتاج بلا 125 ونجح، والمسارات الثلاثة ردّت 503 نظيفة دون كتابة.

### 9.4 مراجعة الـ RC

- دمج `main` (`13987f6`، Meta متعدد الوكالات) في الفرع (`a772edf`): تعارضان حُلّا (`partners.ts`: حارس الربط يلفّ المعاملة
  المثبّتة على crm؛ `partner_profile.dart`: الاستيرادان). جداول `meta_*` الخمسة عشر الجديدة ⇒ crm؛ التخطيطات أُعيد توليدها.
- اختبارات كسرها الدمج وأُصلحت (`7b0ab19`): عدد جداول crm (32 ⇒ 47)؛ `meta_ad_creatives.image_file_id` عمود غير مربوط
  ومهجور منذ 124 (مراجعة F-3)؛ قائمة DELETE في اختبار الصلاحيات تُقرأ من مصفوفة GRANT فقط.
- R2: لا رجوع لقاعدة البيانات (`storeFile` ⇒ 503 عند غياب R2 أو المخطط؛ فشل الرفع ⇒ السجل `orphan` ولا يُربط؛ تحقق HEAD
  بالحجم وSHA-256 قبل الربط). القاعدة تحمل بيانات وصفية ومرجع R2 فقط؛ 126/127 يفرضان ذلك في القاعدة نفسها.
- الصلاحيات: لا توسيع — DELETE على النسخ للـ relay فقط (الحارس يرفضه خارجه)، والقائمة مطابقة لملف الأدوار.

### 9.5 النتائج

| الفحص | الدليل | النتيجة |
|---|---|---|
| API tests — PostgreSQL 16 | run 49155978943 على `7b0ab19` | **Passed** 1200 / Failed 0 / Skipped 3 |
| API tests — PostgreSQL 18 | نفسه | **Passed** 1200 / 0 / 3 |
| API tests بدور التشغيل الأقل صلاحية (16 و18) | نفسه | **Passed** 1200 / 0 / 2 |
| Editor (web) | نفسه | **Passed** 14/14 |
| الوضع القديم `SPLIT_ENABLED` غير معرّف | كل مجموعة API أعلاه (تعمل بقاعدة واحدة) + اختبار القيم | **Passed** |
| staging بالتقسيم `SPLIT_ENABLED=true` من البيئة | run 49155978889 على `7b0ab19`؛ سطر البدء `split:"on"` | **Passed** 35/35 |
| R2 الحقيقي (مباشر) | نفسه | **Passed** 9/9 |
| orphans + verify-after-switch | نفسه | **Passed** |
| DB split drill (self-test 16/18 + targets) | run 49154796239 على `3b52907` (التخطيط الجديد) | **Passed** |
| Flutter analyze / test / web build | `app-check` على PR #94 | **Passed** (3m25s) |
| API tests على PR #94 (16 و18) | run 49157219496 | **Passed** — PG18 فشل مرة في اختبار توقيت من `main` (مزامنة Meta لأكثر من 1000 عميل: 896 قبل المهلة) ونجح عند إعادة المهمة؛ نفس الكود نجح في run 49155978943. اختبار غير مستقر من `main`، لا علاقة له بالتقسيم |
| Android / Windows builds | — | **Not Run** (لا تغيير في كود المنصّات؛ تُبنى من `main` بعد الدمج) |
| Meta متعدد الوكالات تحت التقسيم على Neon | — | **Not Run** (أهداف Neon نُسخت من مصدر 2026-12-11 قبل 122–124) |
| C (نسخ/تحقق) على مخطط فيه 122–124 | — | **Not Run** — مطلوب قبل النقل الرسمي (أدناه) |

### 9.6 الحكم والمتبقي

**GO لمراجعة الـ RC** — **NO-GO للتحويل** حتى تتم الإجراءات اليدوية أدناه.

إجراءات المالك في الإنتاج (بالترتيب):
1. مراجعة الـ PR ودمجه (النشر يبدأ منه).
2. قبل نشر الكود: نسخة استعادة Neon، ثم تطبيق `124_file_backfill.sql` و`125_r2_only_refs.sql` بدور الترحيل، ثم إعادة تشغيل
   `db/roles/valunivo_app_least_privilege.sql`.
3. متغيرات الإنتاج: R2 الإنتاجي (رمز الإنتاج، ليس رمز الاختبار)، و`SPLIT_ENABLED` **غير معرّف** (قاعدة واحدة). `BACKUP_TOKEN` (ما زال مفقوداً).
4. تدوير `neondb_owner` في الإنتاج (كانت كلمة مروره في فرع اختبار، §4) وكلمة مرور `valunivo_app_v3` في الإنتاج احتياطاً.
5. بعد النشر: `html-backfill` ⇒ 126 ⇒ `files-backfill copy/verify/link` ⇒ 127.
6. قبل النقل الرسمي إلى الأربع قواعد: فرع مصدر جديد من الإنتاج (يحمل 122–124 و124–127) ⇒ أهداف فارغة ⇒ `schema prepare copy verify`
   ⇒ staging مرة أخرى (يشمل Meta) ⇒ ثم التحويل (`SPLIT_ENABLED=true` + الأربعة) بخطة الرجوع `reverse`.
7. بعد التحقق في الإنتاج: 128 وإزالة مسار القراءة القديم.

## 10. المراجعة النهائية قبل الدمج — PR #94 (2026-12-13)

**الـ RC النهائي: `acb93ff`** (الكود = `78f47ea`؛ بعده محفّز staging فقط). لم يُدمج شيء، لم يُنشر شيء، لم تُشغَّل ترحيلات
إنتاج، لم تُغيَّر اعتمادات إنتاج، لم تُحذف نقاط استعادة.

### 10.1 فروع نقاط الاستعادة (فحص بلا تعديل)

| الفرع | الحالة | الأدوار وكلمات المرور (من `updated_at`) | compute | قابل للاستخدام الآن؟ |
|---|---|---|---|---|
| `br-young-sunset-bhm1f5n5` pre-migration-122-124 | ready | `neondb_owner` + `valunivo_app_v3` = **كلمات مرور الإنتاج الحالية** (نفس `2026-11-27T11:15:02Z` / `10:21:02Z`) | **لا يوجد** | لا — لا نقطة اتصال |
| `br-floral-hall-bh2wz1j8` backup-before-099-100 | ready | نفسه (كلمات الإنتاج الحالية) | **لا يوجد** | لا |
| `br-nameless-grass-bh1gx8gx` pre-092 | archived | `neondb_owner` بكلمة مرور **قديمة** (2026-11-24، قبل تدوير الإنتاج 11-27)؛ لا `valunivo_app_v3` | **موجود** `ep-weathered-bonus-bhptpts4` (idle، غير معطّل) | **نعم** — من يملك كلمة مرور 11-24 يصل لنسخة بيانات 2026-11-26 |
| `br-snowy-credit-bhgwnht6` restore-before-091 | archived | `neondb_owner` قديم (11-24) | لا يوجد | لا |

- المشروع: لا قائمة IP مسموحة، الاتصال العام مفتوح، لا فروع محمية، `store_passwords = true`، الاحتفاظ بالتاريخ 6 ساعات فقط
  (فالفروع نفسها هي نقاط الاستعادة).
- العزل عن CI: لا workflow ولا ملف تثبيت يشير إلى أي من هذه الفروع أو نقاطها؛ `split-drill.targets.json` يسمح فقط بنقاط الاختبار
  ويمنع نقطة الإنتاج صراحة.
- **المخاطر المتبقية:** (1) `ep-weathered-bonus` يتيح الآن الدخول لنسخة بيانات 11-26 بكلمة مرور 11-24 (إن كانت تسرّبت).
  (2) بعد أن يدوّر المالك كلمات الإنتاج، تبقى الكلمات الحالية سارية على young-sunset وfloral-hall متى أُضيف لها compute.
  (3) **استعادة الإنتاج من أي منها تعيد كلمات المرور القديمة** (الأدوار جزء من البيانات) ⇒ يجب التدوير مرة أخرى بعد أي استعادة.
- **الإجراء اليدوي الموصى به (إنتاج):** حذف نقطة الحساب `ep-weathered-bonus-bhptpts4` فقط (البيانات والفرع يبقيان، والاستعادة لا
  تحتاج compute)؛ تفعيل حماية الفروع وقائمة IP للمشروع؛ بعد تدوير `neondb_owner`/`valunivo_app_v3` في الإنتاج: إما إنشاء نقاط
  استعادة جديدة وأرشفة القديمة، أو إبقاؤها بلا compute؛ وإضافة «دوّر بعد الاستعادة» إلى إجراء الاستعادة.

### 10.2 هوية الترحيلات وترتيبها

- المشغّل (`api/src/migrate-core.ts`): يقرأ `db/migrations` (`/^\d{3}_.+\.sql$/`)، يرتّبها أبجدياً، ويتخطى كل ملف اسمه موجود في
  `schema_migrations` — **المفتاح هو اسم الملف الكامل** (`name text PRIMARY KEY`)، تحت قفل advisory، ثم يعيد التحقق داخل المعاملة.
- `db/migrations` في الـ RC مطابق بايتاً بايتاً لـ `main` (122–124 Meta كما طُبّقت في الإنتاج).
- اختبار جديد `api/test/migration-release-order.test.ts` (يعمل في CI): قاعدة بتاريخ الإنتاج (…121 + 122–124) ⇒ ترقية
  `124_file_backfill.sql` + `125_r2_only_refs.sql` بجانبها ⇒ يُطبَّق **الاثنان فقط**؛ تشغيل ثانٍ لا يطبّق شيئاً؛ صفوف Meta في
  `schema_migrations` (الاسم و`applied_at`) لم تتغير؛ مفتاح الجدول = `name`. وعلى قاعدة جديدة: `…122_multi_agency_meta → 123_meta_agency_ownership
  → 124_file_backfill → 124_meta_read_sync_scope → 125_r2_only_refs`.
- لا تداخل: 124/125 لا يلمسان أي جدول Meta (125 يذكر أسماء فئات ملفات قائمة فقط)؛ 122–124 لا تلمس `file_objects`/المحفظة/المستندات.
- قراءة `schema_migrations` من الإنتاج مباشرة: **Not Run** (غير مصرّح). للتحقق اليدوي (قراءة فقط):
  `SELECT name, applied_at FROM schema_migrations WHERE name >= '118' ORDER BY name;` ⇒ المتوقع: 122–124 Meta موجودة، ولا
  `124_file_backfill.sql` ولا `125_r2_only_refs.sql`.
- التسلسل: نقطة استعادة ⇒ 124 ⇒ 125 (يدوياً بدور الترحيل، أو بنقلهما إلى `db/migrations` في PR لاحق) ⇒ الأدوار ⇒ نشر الكود ⇒
  `html-backfill` ⇒ 126 ⇒ `files-backfill` ⇒ 127.

### 10.3 Android وWindows

`candidate-build.yml` (لا نشر؛ مفتاح Android مؤقت؛ Windows بلا توقيع وبلا تحديث تلقائي) — run 49160272171 على `3733c9b`
(كود التطبيق لم يتغير بعده):

| | النتيجة |
|---|---|
| analyze (أخطاء تُفشل) | **Passed** |
| flutter test | **Passed** 303/303 |
| Android APK release | **Passed** — `VALUNIVO-candidate-9-throwaway-key-NOT-FOR-DISTRIBUTION.apk` sha256 `72bcb463…59cd` |
| Web (wasm) | **Passed** — `VALUNIVO-web-candidate-9.tar.gz` sha256 `0c2cea67…7b52` |
| Windows release + تشغيل 20 ث | **Passed** — `VALUNIVO-windows-candidate-9-x64-unsigned.zip` sha256 `e5150511…181c` |

العناصر محفوظة كـ artifacts حتى 2026-12-27؛ لم يُنشر شيء.

### 10.4 Meta تحت التقسيم

**عيب حقيقي وُجد وأُصلح (`ff6bca6`):** كود Meta في `main` (122–124) كتب 11 معاملة تبدأ بقفل advisory أو `FOR UPDATE` على
`lead_campaigns` (منسوخ في كل قاعدة)، فيضعها الموجّه على core، ثم أول كتابة في crm تُرفض («spans core + crm»). أثرها في وضع التقسيم:
اكتشاف أصول الوكالة، اختيار الحساب الإعلاني، ربط الحملات، وتعديل الحملة ⇒ 409/500. الإصلاح: `pinTo(q, 'crm')` في أول كل معاملة
(كما في `partners.ts` و`meta_sync.ts`)؛ لا أثر في وضع القاعدة الواحدة.

- حزمة اختبار بوضع تقسيم حقيقي: `harness(…, { split: true })` / `TEST_SPLIT=1` — أربع نسخ من القالب تُفرَّغ ⇒ `prepare` بالتخطيطات
  الحقيقية ⇒ `copy` ⇒ الـ API وأسئلة الاختبار خلف موجّه التقسيم.
- `split-meta.test.ts`: الجداول الـ 15 مملوكة لـ crm، غير منسوخة، `absent` في الثلاث الأخرى (في الكود وفي `split_placements`)؛ صفوف
  Meta تذهب لـ crm فعلياً وصفر في غيرها؛ المفاتيح الأجنبية لـ employees/commission_projects عبر نسخ crm؛ أي كتابة مباشرة في قاعدة
  أخرى ⇒ `not_in_this_database`. الصلاحيات: اختبار `split-guards` يغطي كل جدول بما فيها الـ 15 (SELECT/INSERT/UPDATE في crm، لا شيء في غيرها).
- حزم Meta العشر كلها (الوكالات، OAuth، المزامنة، الرؤى، الحدود) تحت التقسيم: **101/101** في CI (خطوة «Meta under split» على 16 و18).
- تعديلات الاختبارات (لا تغيّر ما يُثبت): صفوف لكل قاعدة (`action_otps`, `audit_log`) وDDL الاختبار تُقرأ/توضع في crm (`inDomain`)؛
  اختبارا حجم العملاء يسمحان بعدة دفعات مع إثبات التقدم وعدم الفقد وعدم التكرار.
- **قيد أداء:** تحت التقسيم كل عميل Meta يكلّف ≈2× (الـ relay بعد كل commit): 300 عميل محلياً 32 ث ⇒ أكثر من 60 ث؛ 1050 عميلاً احتاجت
  3–4 دفعات يدوية. صحيح (لا فقد)، لكن اللحاق بتراكم كبير يأخذ دفعات أكثر. لم يُقَس على Neon.
- اختبار `main` نفسه (1050 عميلاً في دفعة واحدة) كان غير مستقر في CI بقاعدة واحدة (896 قبل المهلة، مرتين) ⇒ صار يقبل عدة دفعات بنفس الضمانات (`78f47ea`).

### 10.5 مراجعة الفرق

`git diff main...acb93ff`: 183+ ملفاً؛ لا ملفات أسرار ولا `.env` ولا `.claude`. ملاحظات: `api/package.json` (+`split:gen` فقط)؛
workflows جديدة: `split-staging` و`db-split-drill` (push لهذا الفرع + يدوي فقط)، و**`db-backup-r2.yml` بجدول يومي** — يبدأ العمل بعد
الدمج، لكنه **لا يفعل شيئاً** حتى تُضبط أسرار `BACKUP_DB_URL_*` (يخرج 0)؛ عند ضبطها يكتب نسخاً مشفرة إلى `valunivo-files`.

### 10.6 النتائج (كل بند بدليله)

| البند | الدليل | النتيجة |
|---|---|---|
| API PG16 / PG18 | run 49165531578 (push) و49165556190 (PR) | **Passed** 1205 / 0 fail / 3 skipped لكلٍّ |
| API بدور التشغيل الأقل صلاحية 16/18 | نفسه | **Passed** 1205 / 0 / 2 skipped (+1 مستثنى بنمط) |
| Meta under split 16/18 | نفسه | **Passed** 101 / 0 / 0 |
| Editor | نفسه | **Passed** 14/14 |
| ترتيب الترحيلات | `migration-release-order.test.ts` ضمن ما سبق + محلياً PG18 | **Passed** |
| Flutter analyze/test/web (PR) | run 49165556306 | **Passed** |
| Android / Web / Windows builds | run 49160272171 | **Passed** |
| staging تقسيم + R2 | run 49165550640 على `acb93ff` | **Passed** 35/35، R2 9/9، `split:"on"` |
| فحص فروع الاستعادة | §10.1 | **Passed** (فحص) — مخاطر متبقية موثّقة |
| `schema_migrations` الإنتاج | — | **Not Run** (غير مصرّح؛ SQL للمالك أعلاه) |
| نسخ/تحقق على مخطط فيه 122–124 (Neon) | — | **Not Run** — قبل النقل الرسمي |
| Meta تحت التقسيم على Neon (خادم حقيقي) | — | **Not Run** — مغطى محلياً/CI بقواعد حقيقية وMeta مزيّف |

**التخطيات المصالحة:** التشغيل العادي يتخطى 3 اختبارات لا تخص إلا دور التشغيل المقيد (506، 507، 1002 — تُنفَّذ في تشغيل الدور)؛
تشغيل الدور يتخطى 2 يحتاجان TRUNCATE (214، 843 — مرفوض بالتصميم ومغطى في `least-privilege.test.ts`) ويستثني 1 بالنمط
`owner only; dry run changes nothing` (لذلك 1207 مقابل 1208).

### 10.7 الحكم

**GO لدمج PR #94** بشرط تنفيذ المالك قبل/عند النشر: (1) نقطة استعادة ثم 124 و125 ثم سكربت الأدوار **قبل** أن يصل الكود للإنتاج؛
(2) `SPLIT_ENABLED` غير معرّف في الإنتاج؛ (3) أسرار R2 الإنتاجية. الدمج وحده لا يغيّر سلوك القاعدة الواحدة (كل الاختبارات بقاعدة واحدة
ناجحة) ولا يفعّل التقسيم.

**NO-GO للنقل الرسمي إلى الأربع قواعد** حتى: تدريب `schema prepare copy verify` من فرع إنتاج جديد يحمل 122–124 و124/125؛ staging
عليه؛ قياس أداء مزامنة Meta تحت التقسيم على Neon؛ وإجراءات §10.1 الأمنية (حذف compute نقطة الاستعادة المؤرشفة، حماية الفروع/IP، تدوير
كلمات الإنتاج مع التعامل مع نقاط الاستعادة).

## 11. احتواء تعرّض pre-092 والتحقق اليدوي من تاريخ الترحيلات (2026-12-13)

### 11.1 `br-nameless-grass-bh1gx8gx` (pre-092-2026-11-26) — مُحتوى

| الإجراء | النتيجة |
|---|---|
| تدوير الاعتماد القديم | `neondb_owner` (الدور الوحيد على الفرع) ⇒ كلمة مرور عشوائية جديدة عبر Neon API (`updated_at = 2026-12-13T22:20:29Z`)؛ لم تُعرض في سجل ولم تُحفظ في أي سر. كلمة مرور 2026-11-24 لم تعد تعمل |
| إيقاف الحساب | `ep-weathered-bonus-bhptpts4` ⇒ `disabled: true` (يرفض أي اتصال)، `suspended_at 22:20:39Z`. لم يُحذف |
| حفظ البيانات | الفرع باقٍ؛ `logical_size` = 40,656,896 بايت كما كان؛ نقطة الاستعادة سليمة. عملية التدوير أعادت الفرع من الأرشيف إلى `ready` (Neon يعيد أرشفته تلقائياً بعد الخمول) |
| الاعتماديات | لا إشارة في كود الـ RC ولا `main` ولا إعدادات المشروع المحلية؛ `split-drill.targets.json` يرفض أي نقطة غيرها؛ آخر نشاط للحساب 2026-11-26 ⇒ لا خدمة تعتمد عليه |

ملاحظة استعادة: الاستعادة من pre-092 تحمل الآن `neondb_owner` بكلمة مرور لا يعرفها أحد ⇒ بعد أي استعادة منه: إعادة تعيين كلمة المرور
من Neon ثم تحديث `MIGRATION_DATABASE_URL` (ضمن قاعدة «دوّر بعد الاستعادة»). البيانات نفسها لم تتغير.

### 11.2 إعادة فحص بقية نقاط الاستعادة

نقاط الحساب في المشروع كله بعد الإجراء: الإنتاج `ep-odd-cloud` (نشط)، اختبار `ep-tiny-cloud` / `ep-billowing-wave` / `ep-holy-frost`
(`valunivo_app_v3` فيها NOLOGIN منذ §9.1)، و`ep-weathered-bonus` **معطّل**.

| نقطة الاستعادة | compute | الاعتماد | التعرّض |
|---|---|---|---|
| `br-young-sunset-bhm1f5n5` pre-migration-122-124 | **لا يوجد** | كلمات الإنتاج الحالية | لا (لا مسار اتصال) — يصبح تعرّضاً إن أُضيف compute |
| `br-floral-hall-bh2wz1j8` backup-before-099-100 | **لا يوجد** | كلمات الإنتاج الحالية | لا — كذلك |
| `br-snowy-credit-bhgwnht6` restore-before-091 (مؤرشف) | **لا يوجد** | `neondb_owner` قديم (11-24) | لا — كذلك |

إضافة compute تحتاج صلاحية إدارة مشروع Neon (أعلى من أي كلمة مرور فيها)، لذلك تُركت كما هي ولم تُعدَّل (نقاط استعادة).
**إجراء إنتاج للمالك:** حماية الفروع + قائمة IP؛ عند تدوير كلمات الإنتاج تذكّر أن young-sunset وfloral-hall تحملان الحالية.

### 11.3 التحقق اليدوي من `schema_migrations` في الإنتاج (لم يُفحص من هنا)

على `br-gentle-violet-bhmyu1vs`، قاعدة `neondb`، **قراءة فقط** (Neon SQL Editor أو psql بدور الترحيل):

```sql
-- 1. آخر الترحيلات المطبّقة (المتوقع: …121، 122_multi_agency_meta.sql، 123_meta_agency_ownership.sql، 124_meta_read_sync_scope.sql)
SELECT name, applied_at FROM schema_migrations WHERE name >= '118' ORDER BY name;

-- 2. ترحيلات الإصدار لم تُطبَّق بعد (المتوقع: صفر صفوف)
SELECT name FROM schema_migrations
 WHERE name IN ('124_file_backfill.sql', '125_r2_only_refs.sql', '126_r2_only_enforce.sql', '127_r2_only_lock.sql',
                '122_archive_instead_of_delete.sql', '123_split_outbox.sql');

-- 3. كل ملفات db/migrations (113 ملفاً على main = الـ RC) مسجّلة (المتوقع: present = 113، missing = NULL)
WITH expected(name) AS (SELECT unnest(ARRAY[
  '001_core.sql', '002_kpi_evaluations_finance.sql', '003_breaks.sql', '004_payroll_rules.sql', '005_pin_device.sql',
  '006_selfies.sql', '007_tracking_alerts.sql', '008_legacy_pages.sql', '009_media_legacy_fields.sql',
  '010_outings.sql', '011_company_profile.sql', '012_positions_permissions.sql', '013_documents_custody.sql',
  '014_push_tokens.sql', '015_late_simple_rule.sql', '016_offline_punches.sql', '017_password_otps.sql',
  '018_manager_exempt_gm_finance.sql', '019_device_lock.sql', '020_outing_start.sql', '021_employee_selfie.sql',
  '022_payouts.sql', '023_legacy_salaries.sql', '024_gps_check_in.sql', '025_late_deductions_on.sql',
  '026_project_commissions.sql', '027_single_office.sql', '028_late_tiers_policy.sql', '029_cashboxes.sql',
  '030_unit_sales.sql', '031_payroll_batches.sql', '032_sale_submissions.sql', '033_payouts_on_receipt.sql',
  '034_manager_corrects_attendance.sql', '035_adjustments_raise_custody_assets.sql', '036_forms_delete.sql',
  '037_forms_bulk_delete.sql', '038_advance_paid_outside.sql', '039_web_push.sql', '040_exclusive_projects.sql',
  '041_projects_unified.sql', '042_sales_flow.sql', '043_ex_payments.sql', '044_expected_contract.sql',
  '045_reservation_form.sql', '046_developers.sql', '047_company_owners.sql', '048_fixed_expenses_bank_moves.sql',
  '049_project_units_images.sql', '050_developer_owner_logos.sql', '051_owner_draws.sql',
  '052_planned_every_months.sql', '053_weekend_rule_early_toggle.sql', '054_cash_attachments.sql', '055_leads.sql',
  '056_leads_phase2.sql', '057_admin_officer.sql', '058_leads_dashboard_more.sql', '059_leads_permissions.sql',
  '060_stages_stars_deals.sql', '061_engaz_names.sql', '062_integrations.sql', '063_employee_devices.sql',
  '064_lead_routing.sql', '065_unit_files.sql', '066_fine_grained_permissions.sql', '075_marketing_partners.sql',
  '076_marketing_company_profile.sql', '077_marketing_company_device.sql', '078_partner_notifications.sql',
  '079_partner_notifications_list.sql', '080_partner_email_otps.sql', '081_meta_pages_sync.sql',
  '082_action_otps.sql', '083_financial_year_closing.sql', '084_marketing_company_payment_otp.sql',
  '085_financial_integrity.sql', '086_expense_classification.sql', '087_brokerage_deals.sql',
  '088_brokerage_listings.sql', '089_brokerage_deal_lead.sql', '090_brokerage_handover.sql',
  '091_r2_file_objects.sql', '092_marketing_intelligence.sql', '094_shift_attendance_policies.sql',
  '095_login_throttle.sql', '096_attendance_events.sql', '097_marketing_company_device_requests.sql',
  '098_partner_created_campaigns.sql', '101_sales_kpi_by_role.sql', '102_internal_wallet.sql', '103_office_wifi.sql',
  '104_auto_checkout.sql', '105_marketing_company_users.sql', '106_tracking_ping_evidence.sql',
  '107_project_documents.sql', '108_lead_project_pending_imports.sql', '109_app_document_templates.sql',
  '110_lead_whatsapp_external.sql', '111_reservation_cash_discount.sql', '112_valueaqar_listings_agents.sql',
  '113_admin_officer_form_templates.sql', '114_cancellation_form.sql', '115_commission_shares.sql',
  '116_valueaqar_two_way.sql', '117_project_archive.sql', '118_project_merged.sql', '119_valueaqar_unit_number.sql',
  '120_campaign_spend.sql', '121_clients_follow_lead.sql', '122_multi_agency_meta.sql',
  '123_meta_agency_ownership.sql', '124_meta_read_sync_scope.sql'
]))
SELECT (SELECT count(*) FROM expected e JOIN schema_migrations m USING (name)) AS present,
       (SELECT string_agg(e.name, ', ' ORDER BY e.name) FROM expected e LEFT JOIN schema_migrations m USING (name) WHERE m.name IS NULL) AS missing;

-- 4. ما طبّقه الإنتاج من db/proposed سابقاً (المتوقع: 099_gps_location_policy.sql، 100_kpi_role_templates_periods.sql)
SELECT name FROM schema_migrations WHERE name IN ('099_gps_location_policy.sql', '100_kpi_role_templates_periods.sql');

-- 5. المتطلبات المسبقة لـ 124/125 موجودة (المتوقع: true, true, false, false)
SELECT to_regclass('public.file_objects') IS NOT NULL AS has_091,
       to_regclass('public.schema_migration_rollbacks') IS NOT NULL AS has_rollbacks_table,
       to_regclass('public.file_backfill') IS NOT NULL AS has_124,
       to_regclass('public.project_form_images') IS NOT NULL AS has_125;

-- 6. لم يُسحب 125 عمداً من قبل (المتوقع: صفر صفوف)
SELECT * FROM schema_migration_rollbacks WHERE name IN ('124_file_backfill.sql', '125_r2_only_refs.sql');
```

أي اختلاف عن «المتوقع» يوقف تطبيق 124/125 حتى يُراجع. (`name` مفتاح أساسي: التكرار مستحيل.)
الاستعلامات الستة جُرِّبت على قاعدة PostgreSQL 18 مؤقتة (تعمل، و(3) يذكر الناقص بالاسم).

### 11.4 القيود الصريحة (باقية)

1. **Meta تحت التقسيم نجح محلياً وفي CI (101/101 بقواعد PostgreSQL حقيقية وMeta مزيّف) — لم يُشغَّل على Neon.**
2. **تدريب النقل (`schema prepare copy verify`) على مخطط يحمل 122–124 Meta من الإنتاج — لم يُنفَّذ.**
3. **أداء مزامنة عملاء Meta تحت التقسيم (≈2× لكل عميل محلياً) يحتاج قياساً على Neon قبل التحويل الرسمي.**

الحكم كما في §10.7: **GO لمراجعة/دمج PR #94** بالخطوات اليدوية؛ **NO-GO للنقل الرسمي** حتى القيود الثلاثة أعلاه وإجراءات §10.1.

## 12. إغلاق ما قبل النقل على Neon — Meta، تدريب مخطط الإنتاج، الأداء (2026-12-14)

كل شيء على فروع اختبار معزولة بيانات اصطناعية فقط. **لا SQL على الإنتاج، لا ترحيلات إنتاج، لا نقل، لا نشر، لا تغيير أسرار الإنتاج أو R2.**
لم يُعَد تشغيل أي مرحلة مكتملة (C، D، R2، Flutter، البناء، Editor).

### 12.1 البيئة
- فروع أبناء جديدة (2026-12-14) نُقلت إليها نقاط الاتصال المثبّتة نفسها (الملف `.github/split-drill.targets.json` والأسرار بلا تغيير):
  مصدر `br-soft-bar-bhbxzt5s` (mute-salad، **ليس** فرع الإنتاج)، crm `br-twilight-union-bg0odowd`، finance `br-billowing-brook-bg36m3r2`،
  realestate `br-bold-bird-bgngjnzj`. الفروع الآباء تحتفظ ببيانات C/D.
- المصدر رُفع بالـ runner الحقيقي من 112 إلى 115 ترحيلاً (`122_multi_agency_meta`، `123_meta_agency_ownership`، `124_meta_read_sync_scope`)
  + بذرة Meta اصطناعية (`tools/split/drill-meta-seed.sql`) — run 49224630637 خطوة prep-source: نجحت. 158 جدولاً، 19 `meta_*`.

### 12.2 تدريب النقل على مخطط إنتاجي (run 49224801351، `ac0a3f5`) — نجح
targets → schema (158 جدولاً و115 ترحيلاً لكل قاعدة) → prepare → copy → verify → verify-reverse → orphans.
copy: core 62/7318، crm 63/1176، finance 57/770، realestate 28/1468 = 210 جدولاً / 10732 صفاً.
verify: differing []، unexpected []، sequencesBehind []، orphans []، crossing []. Meta: الـ15 جدولاً على crm (23 صفاً، سلسلة FK كاملة)،
وغائبة على core مع حراس الكتابة.

### 12.3 Meta تحت التقسيم على Neon (run 49234395202، `2c1d75a`) — **101 / 0 / 0**
كل نطاق على مشروع Neon مستقل، مالك بلا superuser. خطوة meta: 101 ناجحاً، 0 فاشلاً، 0 متخطى (57.7 دقيقة). تنظيف: 0 قواعد `hr_*` متبقية على الأربع.
(run 1 — 49224630637 — كان 84/18؛ الأسباب كلها مشروحة ومُصلحة: 16 خطأ 55006 في استنساخ القوالب = harness؛ 2 = العيب أدناه.)

**عيب منتج حقيقي ظهر على Neon وأُصلح (`2c1d75a`):** حلقة عملاء الوكالة كانت تفحص الميزانية بين الصفحات فقط، فصفحة 100 عميل بطيئة
تتجاوز حد الدالة (طلب يدوي > 300 ث). الإصلاح: فحص الميزانية قبل كل عميل + استعلام وجود واحد لكل صفحة عند الاستئناف (وكالة ومكتب).

### 12.4 Staging run 9 على أهداف التدريب (run 49236935120، `eea2ba8`) — نجح
35/35 (infra 2، auth 13، sync 4، core 6، crm 4، finance 4، realestate 1، files 1)، المزامنة بعد النسخ: outbox pending 0، النسخ متزامنة،
inbox مرة واحدة لكل حدث (core 18، crm 29، finance 23، realestate 28). بعد التحويل: orphans [] . R2 الحقيقي 3/3. لا أخطاء في سجل الـ API.

### 12.5 الأداء (run 49234395202 خطوة bench؛ الـ runner في أمريكا، Neon في eu-central-1، RTT ≈ 92 ms)
| الحالة | عملاء | تمريرات | ث | ms/عميل |
|---|---|---|---|---|
| قاعدة واحدة | 300 | 31 | 666.7 | 2222 |
| تقسيم | 300 | 51 | 1154.1 | 3847 |
| قاعدة واحدة | 1050 | 110 | 2347.8 | 2236 |
| تقسيم | 1050 | 191 | 4191.8 | 3992 |
| تقسيم (ضمن meta) | 150 | 26 | 583.1 | 3888 |

- النسبة ≈ **1.75×** (≈ 24 رحلة/عميل مقابل ≈ 43). التكلفة رحلات شبكة لا معالجة: على CI المحلي (RTT < 1 ms) 12–13 ms/عميل في الحالتين.
- **لا فقد ولا تكرار:** كل حالة أنهت N عميلاً بالضبط عبر حتى 191 تمريرة متوقفة ومستأنفة؛ فحص مباشر أثناء التشغيل: `count = count(DISTINCT meta_lead_id)`.
- الإسقاط للإنتاج (Vercel fra1 بجوار Neon، RTT ≈ 1–2 ms): ≈ 45–90 ms/عميل تحت التقسيم ⇒ تمريرة مجدولة 18 ث ≈ 200+ عميل؛ تراكم 1050 ≈ 5 تمريرات.
  **مقبول؛ لا تحسين إضافي مطلوب.**
- التوصية: إبقاء صفحات 100 عميل، ميزانية 20 ث يدوي / 18 ث مجدول، فحص الميزانية لكل عميل؛ إعادة المحاولة = التمريرة التالية
  (checkpoint idempotent + قفل استشاري لكل عميل)، بلا retries داخل الطلب.

### 12.6 CI على آخر الالتزامات
| commit | API (PG16/18) | Meta split | least-privilege | Editor | App |
|---|---|---|---|---|---|
| `2c1d75a` | 1205/0/3 (49234402718، push 49234395217) | 101/0/0 | 1205/0/2 | 14/14 | success (49234402920) |
| `eea2ba8` | 1205/0/3 (49236942474) | 101/0/0 | 1205/0/2 | 14/14 | success (49236942475) |

### 12.7 الحالة
- **Passed:** تدريب مخطط الإنتاج؛ Meta على Neon 101/101؛ staging 9 35/35 + R2 3/3؛ القياس الأربع حالات؛ CI.
- **Failed:** لا شيء متبقٍ (run 1 فشل جزئياً وأسبابه أُصلحت وأُعيد التشغيل المتأثر فقط).
- **Skipped:** prep-source في run 2 (المصدر جاهز من run 1).
- **Not Run (عمداً/خارج الصلاحية):** أي شيء على الإنتاج؛ فحوص §11.3 الستة (يدوية للمالك)؛ قياس من fra1 نفسه (يحتاج نشراً — مُسقط من عدد الرحلات).

### 12.8 القيود الباقية
1. قياس الأداء من runner أمريكي؛ رقم الإنتاج مُسقط لا مقاس.
2. فحوص `schema_migrations` الستة (§11.3) يدوية للمالك.
3. الإجراءات الأمنية في §10.1 (حماية الفروع/IP، تدوير كلمات الإنتاج) بيد المالك.

### 12.9 الحكم
**GO تقنياً لمعمارية الأربع قواعد** — كل القيود الثلاثة في §11.4 أُغلقت بأدلة على Neon. النقل الرسمي نفسه يبقى بيد المالك وبشروط:
فحوص §11.3 مطابقة، نقطة استعادة، 124/125 + سكربت الأدوار قبل الكود، إجراءات §10.1، ثم `schema prepare copy verify` من فرع إنتاج جديد لحظة النقل.

## 13. فحوص الإنتاج قبل النقل وقرار GO/NO-GO (2026-12-14)

بطلب المالك تنفيذ النقل الفعلي إن نجحت كل الشروط. نُفّذت فحوص **قراءة فقط** على الإنتاج (`br-gentle-violet-bhmyu1vs`) عبر Neon API،
وقراءة أسماء متغيرات Vercel وأسرار GitHub (بلا قيم). **لم يُغيَّر شيء في الإنتاج.**

- فحوص §11.3 الستة: **كلها مطابقة للمتوقع** (التفاصيل في `cutover-runbook-2026-12-14.md` §0).
- عوائق مفتوحة ⇒ **NO-GO** قبل نقطة الاستعادة:
  - B1 كلمات مرور الإنتاج (`neondb_owner`، `valunivo_app_v3`) لم تُدوَّر منذ 2026-11-27 رغم وجودها سابقاً في فروع/أسرار الاختبار.
  - B2 سر المستودع `BACKUP_TOKEN` غير موجود ⇒ `meta-sync.yml` و`files-health.yml` المجدولان يفشلان في الإنتاج الآن.
  - B3 لا قائمة IP ولا فروع محمية (خطة free).
  - B4 لا نسخ احتياطي خارج Neon (احتفاظ 6 ساعات؛ لا أسرار `BACKUP_DB_URL_*`/`R2_BACKUP_*`).
  - B5 حصة الفروع 9/10.
- B1 وB2 وأسرار الأهداف الأربعة تتطلب إدخال كلمات مرور/رموز إنتاجية — **خطوات المالك**؛ Claude لا يُدخل ولا يرى اعتماداً إنتاجياً.
- عيب كود وُجد وأُصلح: البناء كان سيُرحّل القاعدة الواحدة فقط في وضع التقسيم ⇒ `daaa5b0` (البناء لا يُرحّل حين `SPLIT_ENABLED=true`؛ `split.mts migrate` بدلاً منه) + حالات اختبار.
- **الـ Runbook النهائي بمراحله العشر وشروط البدء والمتوقع والرجوع وGO/NO-GO لكل مرحلة:** `docs/db-split/cutover-runbook-2026-12-14.md`.

**الحكم:** الجاهزية التقنية للمعمارية **GO** (§12). **النقل الرسمي: NO-GO الآن** — يبدأ من المرحلة 1 في الـ Runbook عند إغلاق B1–B5.

## 14. النقل الرسمي إلى الأربع قواعد — تم (2026-12-14)

بتفويض المالك الصريح («نفّذ النقل الرسمي إن نجحت كل الشروط»). كل كلمات المرور والأسرار الإنتاجية أدخلها المالك بنفسه؛ لم يرَ Claude أي
اعتماد إنتاجي ولم يُسجَّل أي اعتماد في سجل أو تقرير. B3 (لا قائمة IP / فروع محمية، خطة free) **قبله المالك صراحة**.

| المرحلة | الدليل | النتيجة |
|---|---|---|
| 0 فحوص §11.3 الستة | قراءة فقط على الإنتاج | ✔ كلها مطابقة |
| 1 B1 تدوير الكلمات | `neondb_owner` 13:08 ثم 13:51، `valunivo_app_v3` 13:10؛ Vercel `DATABASE_URL`/`MIGRATION_DATABASE_URL` محدّثان | ✔ (توقف ~20 دقيقة أثناء التدوير، انتهى) |
| 1 B2 `BACKUP_TOKEN` في GitHub | `meta-sync` و`files-health` يدوياً ⇒ نجاح (كانا يفشلان منذ 12-12) | ✔ |
| 1 B5 | حُذف فرعا اختبار منتهيان (`split-source-2026-11-30`، `r2only-rehearsal`) | ✔ |
| 2 نقطة استعادة | `pre-cutover-2026-12-14` (`br-falling-moon-bhj1pvs3`، بلا compute)؛ ابن مؤقت طابق الإنتاج (115 ترحيلاً، 8 موظفين، 49 عميلاً، 416 حضوراً، 1679 audit) ثم حُذف | ✔ |
| 3 124 + 125 + الأدوار | تمرين أولاً على `br-soft-bar` (13/13 trigger، 6/6 قيود) ثم الإنتاج: 117 ترحيلاً؛ `file_backfill` مقروء، لا DELETE على `meta_ad_sets` | ✔ |
| 4 الدمج والنشر | PR #94 ⇒ `6a76730`؛ Vercel `dpl_GuspwDJdtD57sS8sd9Pc4D14f45h` READY، «already up to date»، `split:"off"`؛ R2 health وMeta sync نجحا؛ الويب على Hostinger | ✔ |
| 5 الأهداف | `valunivo_core` (mute-salad/main)، `valunivo_crm` (curly-cake/main)، `valunivo_finance` (square-band/main)، `valunivo_realestate` (rapid-sun/main)؛ `valunivo_app_v4` في كلٍّ؛ `neondb_owner` دُوِّر في الثلاثة؛ بيئة `split-production` + الأسرار الخمسة؛ `targets` (run 49303038587) ✔ | ✔ |
| 6 التجميد (14:07 UTC) | تعطيل الجداول المجدولة؛ `valunivo_app_v3` NOLOGIN + إنهاء جلستين؛ نقطة استعادة ثانية `pre-split-frozen-2026-12-14` (`br-spring-feather-bhfr498a`) | ✔ |
| 7 النسخ والتحقق | run 49306754596: schema → prepare → copy **216 جدولاً / 11,746 صفاً** → verify `ok` (differing/unexpected/sequencesBehind/orphans/crossing = []) → orphans `ok` | ✔ |
| 8 التحويل (14:52 UTC) | المالك: `DATABASE_URL_CORE/_CRM/_FINANCE/_REALESTATE` (`valunivo_app_v4`)؛ Claude: `SPLIT_ENABLED=true` + Redeploy `dpl_5o7fgzxRcNFZhNW65dDHDtArYFn1` | ✔ `split:"on"` |
| 9 التحقق الحي | `/healthz/latency` 200 (2 ms)؛ لا أخطاء runtime؛ اتصالات `valunivo_app_v4` على core وcrm؛ outbox core سلّم 3 أحداث بعد التحويل، pending = 0 في core وcrm؛ `files-health` (R2) ✔؛ `meta-sync` ✔؛ `verify-after-switch` + `orphans` (run 49314501280) ✔؛ الويب `jaurea.com/valunivo` 200؛ القاعدة الواحدة مجمّدة بلا جلسات | ✔ |

**إصلاحات أثناء التنفيذ:** `daaa5b0` (البناء لا يُرحّل في وضع التقسيم — ظهر أثره: نشر التحويل لم يلمس القاعدة الواحدة)؛ workflow الإنتاج:
`PGSSLROOTCERT` = حزمة شهادات المُشغّل (pg_dump رفض `verify-full` بلا شهادة جذر؛ لم يُكتب شيء قبل الإصلاح)؛ أدوار `valunivo_app_v4` احتاجت
كلمة مرور عشوائية من داخل القاعدة (لم يرها أحد) حتى يقبل Neon «Reset password».

**التوقف:** 14:07 → 14:52 UTC (≈ 45 دقيقة) + ≈ 20 دقيقة أثناء تدوير B1.

**الرجوع (متاح):** قبل أي كتابة مهمة: حذف `SPLIT_ENABLED` + Redeploy + `ALTER ROLE valunivo_app_v3 LOGIN`. بعد كتابات جديدة:
`split.mts reverse-dry` ⇒ `reverse` ⇒ `verify-reverse` ثم الخطوات نفسها. نقطتا الاستعادة باقيتان.

**المتبقي (يدوي/لاحق):**
1. Android وWindows على جهاز فعلي (نفس الـ API الذي تحقق؛ لا تغيير في التطبيق) — المالك.
2. النسخ الاحتياطي اليومي خارج Neon: أسرار `BACKUP_DB_URL_*` و`R2_BACKUP_*` غير مضبوطة (حالياً نقاط استعادة فروع فقط) — المالك.
3. نبض `/backup/sweep` كل دقيقة (يصرّف ما لم يسلّمه الـ relay فوراً): تأكد أن المُنادي الخارجي يعمل.
4. فترة استقرار 7 أيام: القاعدة الواحدة تبقى مجمّدة، لا 126/127/128، ولا حذف لنقاط الاستعادة.
5. الأسرار الإنتاجية في بيئة `split-production` (owner لكل قاعدة): تُحذف بعد فترة الاستقرار أو تبقى لترحيلات `split.mts migrate` القادمة.

**الحكم: النقل الرسمي تم بنجاح، وVALUNIVO يعمل على الأربع قواعد في الإنتاج.**
