# التنفيذ المستقل وآلية الصيانة المقيّدة (Windows)

> **الحالة (2026-12-10): مقترح بانتظار اعتماد عمر.** لا شيء من هذا مفعّل. القواعد أدناه لا تسري
> إلا بعد دمج هذا الملف بموافقة عمر **وتحديث تعليمات المشروع** بالنص المقترح في القسم 8، ولا
> يُثبَّت الوسيط إلا بيد عمر في جلسة مدير (القسم 7).

## 1. لماذا تتكرر الموافقات اليوم

| # | الموافقة المتكررة | السبب الجذري المثبت | يُزال؟ | كيف |
|---|---|---|---|---|
| 1 | `@codex review` من عمر بعد كل push | Codex يتجاهل تعليقات الحسابات الآلية، و«Automatic reviews» يراجع عند فتح الـPR للمراجعة فقط لا عند كل push | نعم | جلسات السحابة تعمل بتوكن حساب عمر نفسه (`gh api user` = `ozkkhallouf-ux`). بالتفويض الدائم ينشر Claude `@codex review` بعد كل push على PR مهمة معتمدة. وعمر يفعّل «Automatic reviews» مرة واحدة |
| 2 | تحديث الفرع وإعادة Codex بعد كل دمج | قاعدة main strict (`strict_required_status_checks_policy: true`) | نعم | Claude يحدّث الفرع (`update-branch`) ويعيد طلب Codex بنفسه، ضمن المهمة |
| 3 | الدمج إلى main | تعليمات المشروع («لا دمج بلا موافقة صريحة») وAGENTS.md («Claude لا يدمج») | نعم بتفويض المهمة | شروط القسم 3. **انتبه:** قاعدة main فيها bypass «always» لدور المدير، والتوكن مدير، فالدمج التقني يمكنه تجاوز الفحوص. الحماية اليوم إجرائية فقط. التوصية: حذف الـbypass (القسم 7، خطوة 2) |
| 4 | موافقة بيئة GitHub `windows-production` | مراجع مطلوب (عمر) مقصود في تصميم البوابة | **لا يُلتف عليه** | Claude يستطيع تقنياً الموافقة بتوكن عمر، لكن ذلك انتحال لموافقة بشرية وتجاوز لحماية GitHub، فهو ممنوع. البديل: ضغطة واحدة لكل إصدار Windows من تطبيق GitHub، أو قرار عمر بإزالة المراجع والاكتفاء بفحوص البوابة (أضعف) |
| 5 | تشغيل DeployGate (DryRun/Deploy/AckRestart/Rollback) كمسؤول | UAC مفعّل (`EnableLUA=1`, `ConsentPromptBehaviorAdmin=5`)، وجلسة Claude على OZK2026 تعمل كـLOQ بمستوى Medium، والبوابة محمية للمدير وحده | نعم | وسيط الصيانة (القسم 5): أفعال مسمّاة تعمل كـSYSTEM بلا UAC، بلا منفذ أوامر عام |
| 6 | إعادة تشغيل المهام بعد النشر | البوابة لا تعيد تشغيل شيء بنفسها (تصميم)، والمهام محمية | نعم | فعل `task-control` للمهام المسمّاة في الكتالوج فقط |
| 7 | تثبيت مكوّنات ProgramData (أداة A4...) | الكتابة في ProgramData تحتاج مديراً | نعم | فعل `install-component` (**معطّل في المرحلة الأولى**، انظر القسم 5) |
| 8 | رفض مصنّف auto mode لكتابة الإنتاج | قيد منصة Claude Code | **لا** | عمر يضيف قاعدة allow محددة بالحرف لـ`submit-request.ps1` وحده. Claude لا يعدّل إعداداته بنفسه، والرفض يبقى توقفاً نهائياً حتى رد عمر |
| 9 | OZKUSER: SSH بكلمة مرور يكتبها عمر | لا قناة بمفتاح مقيّد | نعم بعد الإعداد | وسيط على OZKUSER + قناة SSH بمفتاح مخصص بـ`ForceCommand` إلى `submit-request.ps1` (لا shell). القسم 6 |
| 10 | هجرات Supabase | أداة التأكيد لا تظهر لعمر، فالمسار ملف ذري يطلبه عمر | نعم بتفويض المهمة | `execute_sql` بملف ذري بحارس وتسجيل داخل المعاملة ولقطة قبل/تحقق بعد، **ما لم تمسّ بيانات محاسبية** |
| 11 | نشر Edge Functions من الـMac | عمر يشغّل الأمر | نعم | `deploy_edge_function` من السحابة ضمن المهمة، مع تحديث النسخة المرجعية في المستودع |

## 2. نطاق الموافقة على مهمة

موافقة عمر على مهمة واحدة تشمل، **داخل نطاقها فقط**: الفحص والتحليل؛ تعديل الكود والاختبارات؛
الـcommit والـpush وفتح PR وتحديثه؛ طلب `@codex review` ومعالجة ملاحظاته الصحيحة؛ تحديث الفرع بعد
دمج غيره؛ الدمج بشروط القسم 3؛ نشر الويب الناتج آلياً عن الدمج؛ إصدار Windows وتثبيت المكوّن
المعني عبر الوسيط؛ إعادة تشغيل المهام والخدمات المعنية المسمّاة في الكتالوج؛ التحقق وإصلاح الأخطاء
وإعادة الاختبار؛ الرجوع للإصدار السابق عند فشل التحديث.

**يبقى بموافقة خاصة دائماً، ولو داخل مهمة معتمدة:**

- أي كتابة أو تصحيح أو حذف على بيانات محاسبية: الأمين، الإداري، والجداول المالية في Supabase.
- حذف بيانات أو ملفات أو نسخ احتياطية، أو استعادة نسخة فوق الإنتاج.
- تغيير صلاحيات أو أسرار أو حسابات أو قواعد حماية (GitHub، Supabase، Windows، SQL).
- إعادة تشغيل جهاز (reboot)، أو لمس الدنغل والترخيص و`AmnHLKeyService` وخادم NexusDB وNordVPN.
- تعطيل UAC أو Defender أو الجدار الناري أو أي حماية، أو إضافة منفذ تنفيذ عام.
- أي عمل خارج نطاق المهمة كما كتبها عمر، أو خطر ظهر ولم يكن متوقعاً عند الموافقة.

## 3. شروط الدمج المستقل

يدمج Claude الـPR بنفسه فقط حين تتحقق كلها على **HEAD الحالي**:

1. الـPR ضمن مهمة معتمدة من عمر، وليس Draft، وفرعه للمهمة نفسها.
2. كل الفحوص المطلوبة `success` على الـHEAD: `check`، `validate`، `critical-journeys`، `توافق Windows PowerShell 5.1`، `Codex Review Gate`.
3. `mergeable_state = clean` من GitHub نفسه. **ممنوع** أي دمج يعتمد على bypass المدير، أو تعطيل فحص، أو تعديل قاعدة.
4. لا محادثة مراجعة مفتوحة، ولا ملاحظة Codex P0/P1 غير معالجة.
5. Squash، والتحقق بعد الدمج من commit الدمج على main ونجاح `Deploy TOBACCO Web` و`دخان ما بعد النشر`.
6. إن فشل النشر: إصلاح أمامي ضمن المهمة، أو `revert` لـcommit الدمج نفسه عبر PR يمرّ بالشروط نفسها.

## 4. النشر على Windows والرجوع

- الإصدار عبر `windows-release.yml` كما هو (فحص، موافقة البيئة، دفع Fast-Forward). لا تغيير على البوابة.
- بعد وصول الإصدار: `deploy-gate` بوضع `DryRun` ثم `Deploy` عبر الوسيط، ثم `AckRestart` بعد إعادة تشغيل المكوّن المعني. **في المرحلة الأولى `deploy-gate` معطّل في الوسيط** (انظر القسم 5)، فيبقى تشغيل البوابة خطوة عمر اليدوية كما هي اليوم.
- البوابة تأخذ نسخة احتياطية مع SHA256 قبل أي تبديل، و`Rollback -To <sha>` يرجع لإصدار ناجح سابق مسجَّل في `audit.jsonl`، و`Recover` يكمل تبديلاً منقطعاً. هذه آلية الرجوع الإلزامية.
- المكوّنات المثبّتة خارج المستودع (ProgramData) تُرجَع بمثبّتها: `install-component -Mode Rollback -BackupId <id>`.
- أي فشل لا يُصلح ضمن النطاق: رجوع، ثم تقرير لعمر.

## 5. وسيط الصيانة المقيّد (`tools/maintenance-broker/`)

| العنصر | التصميم |
|---|---|
| المكان | `C:\ProgramData\OZK-TOBACCO\Maintenance\`: كتابة لـSYSTEM والمديرين فقط. الدمج إلى main لا يغيّر النسخة المثبّتة (نموذج البوابة نفسه) |
| المشغّل | مهمة «OZK Maintenance Broker» بحساب SYSTEM وRunLevel Highest كل دقيقة، تشغّل `broker.ps1` المثبّت فقط |
| الطلب | ملف JSON يضعه LOQ في `inbox\` (إنشاء فقط: لا قراءة لطلبات غيره ولا حذف ولا إعادة تسمية). حقوله: `schema` و`id` و`action` و`params` و`reason` و`requestedBy`. أي حقل آخر يعني رفضاً |
| لا منفذ أوامر | لا حقل `command` أو `script` أو مسار. الفعل اسم من كتالوج مغلق، وكل وسيط بقائمة قيم (`enum`) أو نمط مثبّت (`pattern`) بطول محدود، مع منع علامات الاقتباس والفاصلة المنقوطة والأنابيب ومحارف التحكم |
| البصمات | `pins.json` تحمل SHA256 لكل ملف فعل وقت التثبيت. ملف معدّل يعني رفض `PIN_MISMATCH` |
| التدقيق | `audit.jsonl` بسلسلة بصمات (`prev` = SHA256 للسطر السابق)، وفيه الوقت والجهاز والمعرّف والفعل والوسائط والنتيجة وبصمة السكربت والسبب. النتيجة التفصيلية في `results\<id>.json` يقرؤها LOQ |
| الحمايات | اسم الجهاز يطابق `expectedHost`، قفل حصري، رفض المعرّف المكرر، مهلة لكل فعل، و`paused.flag` يوقف كل شيء فوراً |
| التحديث | تعديل الكتالوج أو الأفعال خطوة مدير (عمر) بـ`install.ps1`، لا من المستودع. `install-component` **معطّل** (`enabled: false`): شجرة المستودع قابلة للكتابة من LOQ وOZKSync، فالتحقق من HEAD والشجرة النظيفة لا يمنع تعديل ملف بين الفحص والتشغيل (TOCTOU) ولا العبث بـ`.git`. المرحلة الثانية: البوابة تكتب بيان SHA256 محمياً للشجرة المنشورة، والفعل يتحقق منه |

**الكتالوج الأول (OZK2026)** — كل شيء آخر غير موجود:

| الفعل | ما يفعله | الحدود |
|---|---|---|
| `deploy-gate` | يشغّل البوابة المثبّتة: DryRun، Deploy، AckRestart، Rollback، Recover | **معطّل في المرحلة الأولى** (ملاحظة Codex): البوابة تشغّل `git` داخل مستودع يكتبه LOQ وOZKSync، فإعدادات `.git/config` (`core.fsmonitor`، الـhooks، الـfilters) تنفّذ كود الطالب بصلاحية SYSTEM. يُفعَّل بعد أن تستعمل البوابة إعداد git محمياً (`-c core.fsmonitor= -c core.hooksPath=` وبلا filters/helpers، أو `GIT_CONFIG_NOSYSTEM` مع نسخة محمية) — تعديل البوابة نفسها مهمة منفصلة بموافقة |
| `task-control` | Restart/Start/Stop لمهمة واحدة | 14 مهمة قراءة/مزامنة مسمّاة في الكتالوج. مستثناة: كتّاب الأمين (Approved Prices Pull)، النسخ الاحتياطي، Documents Archive، Daily Git Pull، مهام الإداري. التفعيل والتعطيل يبقيان قرار عمر. لا يغيّر إجراء المهمة ولا حسابها ولا مشغّلها |
| `install-component` | DryRun/Apply/ApplyStopServer/Rollback لمكوّن | **معطّل** حتى المرحلة الثانية (بيان بصمات محمي من البوابة) |
| `collect-diagnostics` | لقطة قراءة فقط بصلاحية مرتفعة (المهام، حالة البوابة) | لا كتابة |
| `service-control` | Start/Stop/Restart لخدمة | **معطّل** (`enabled: false`) حتى يعتمد عمر قائمة. الدنغل `AmnHLKeyService*` و`EdariNXServer` وNexusDB خارج الكتالوج نهائياً |

**شروط تفعيل `deploy-gate` و`install-component` (ملزمة، 2026-12-12):** الفعلان معطّلان في المرحلة الأولى
(`"enabled": false` في `catalog.ozk2026.json`)، والوسيط المثبّت على OZK2026 (`bd3adc4`) يرفضهما بـ`ACTION_DISABLED`
قبل أي تحقق آخر — مثبت بالاختبار `Test-MaintenanceBroker.ps1` على الكتالوج المشحون نفسه، وبطلب `deploy-gate` حي رُفض على
الجهاز في 2026-12-12 (اختبار N1). لا يُفعَّل أيٌّ منهما إلا باجتماع الشروط الثلاثة كلها، ولكل فعل على حدة:
1. معالجة الثغرة الأمنية الخاصة به في الكود: لـ`deploy-gate` تشغيل git بإعداد محمي لا يقرأ `.git/config`
   القابل للكتابة (hooks وfsmonitor وfilters)؛ ولـ`install-component` بيان بصمات SHA256 محمي تكتبه البوابة
   للشجرة المنشورة، يتحقق منه الفعل قبل النسخ.
2. مراجعة Codex جديدة على PR التفعيل نفسه بلا ملاحظات مفتوحة، ونجاح كل الفحوص الإلزامية.
3. موافقة عمر الصريحة على التفعيل، منفصلة عن أي موافقة سابقة، ثم إعادة تثبيت بخطوات B1/B2 (بصمة manifest
   جديدة من قناة موثوقة). تغيير `"enabled"` يغيّر بصمة الكتالوج، فلا يصل إلى الجهاز إلا بهذا المسار.

**استخدامه من جلسة Claude على OZK2026:**

```powershell
powershell -NoProfile -File C:\ProgramData\OZK-TOBACCO\Maintenance\submit-request.ps1 `
  -Action collect-diagnostics -Param @{ Scope = 'gate' } -Reason 'check gate state' -Wait 180
```

## 6. OZKUSER

الآلية نفسها بكتالوج أضيق (مهام الطباعة المسمّاة والتشخيص فقط)، يُكتب بعد فحص قراءة على OZKUSER. القناة من
OZK2026 أو الـMac: حساب محلي غير مدير مخصص (`ozkmaint`) بمفتاح SSH مخصص، وفي `sshd_config`:
`Match User ozkmaint` مع `ForceCommand` إلى `submit-request.ps1` (يقرأ الطلب من stdin) و
`PermitTTY no` و`AllowTcpForwarding no`. أي أمر آخر يُتجاهل. يحتاج فحص قراءة على OZKUSER قبل
التصميم النهائي، ولا يُستعمل مفتاح `khalil_codex_ed25519` إطلاقاً (التوصية: إلغاؤه).

## 7. الإعداد الأولي — ينفّذه عمر بنفسه، بالترتيب، بعد اعتماد نتائج الاختبارات

كل خطوة مستقلة، ولكل خطوة رجوع. القراءة أولاً، ثم ما يحتاج Administrator. لا خطوة تُدخل كلمة مرور على loq.

### 7.1 قراءة فقط (لا تغيّر شيئاً)

**OZK2026 — PowerShell عادي:**
```powershell
hostname   # يجب OZK2026
cd C:\Users\LOQ\Documents\OZK-TOBACCO\tobacco-web\tools\maintenance-broker
powershell -NoProfile -ExecutionPolicy Bypass -File .\remediate-elevated-tasks.ps1            # يرفض بلا مدير: متوقّع
powershell -NoProfile -ExecutionPolicy Bypass -File .\host-readonly-audit.ps1 -Out C:\OZK-MIG\audit-ozk2026.json
```

**OZKUSER — PowerShell عادي (قراءة فقط، لا ينقل شيئاً من OZK2026):** انسخ الملف وحده
`tools\maintenance-broker\host-readonly-audit.ps1` إلى `C:\OZK-MIG\` ثم:
```powershell
hostname
powershell -NoProfile -ExecutionPolicy Bypass -File C:\OZK-MIG\host-readonly-audit.ps1 -Out C:\OZK-MIG\audit-ozkuser.json
```
النتيجة تُرسل إلى Claude لتصميم كتالوج OZKUSER. لا مفاتيح تُطبع (تعليق المفتاح فقط).

### 7.2 GitHub (من حساب عمر)

1. **Codex:** إعدادات Codex ← هذا المستودع ← تفعيل «Automatic reviews». بلا رجوع لازم (تعطيله بالمكان نفسه).
2. **حذف bypass المدير من قاعدة main `21808376`** (نسخة القاعدة قبل التغيير محفوظة في
   `/mnt/project-files/autonomous-execution/`). يُنفّذ من أي طرفية فيها `gh` بحساب عمر:
   ```bash
   gh api repos/ozkkhallouf-ux/tobacco-web/rulesets/21808376 > ruleset-main-before.json
   jq '{name,target,enforcement,conditions,rules,bypass_actors:[]}' ruleset-main-before.json \
     | gh api -X PUT repos/ozkkhallouf-ux/tobacco-web/rulesets/21808376 --input -
   gh api repos/ozkkhallouf-ux/tobacco-web/rulesets/21808376 --jq '[.bypass_actors, .current_user_can_bypass]'   # المتوقّع: [] و never
   ```
   **الرجوع:**
   ```bash
   jq '{name,target,enforcement,conditions,rules,bypass_actors}' ruleset-main-before.json \
     | gh api -X PUT repos/ozkkhallouf-ux/tobacco-web/rulesets/21808376 --input -
   ```
   **مسار الطوارئ بعد الحذف (مُتحقَّق منه):** الـbypass يخص الدفع والدمج فقط؛ تعديل القواعد صلاحية
   المدير ولا يحتاجه. فعند عطل يمنع إصلاحاً عاجلاً (فحص معطّل في GitHub مثلاً) يفتح عمر
   Settings ← Rules ← القاعدة، ويجعل Enforcement «Disabled» أو يعيد الـbypass بأمر الرجوع، يدمج
   الإصلاح عبر PR، ثم يعيد القاعدة فوراً. لا workflow في المستودع يدفع إلى main
   (`ozk-autorepair` يدفع إلى `autorepair/*` فقط، و`windows-release` إلى `windows-production` بقواعده
   المستقلة `24129918` و`25566085`)، فالحذف لا يكسر أي أتمتة.
3. **بيئة `windows-production`:** تبقى بمراجع بشري مطلوب (قرار عمر). لا تغيير.

### 7.3 OZK2026 — Administrator (نقرة UAC واحدة لنافذة PowerShell كمسؤول)

**الخطوة A — إغلاق مسارات رفع الصلاحية (قبل الوسيط، شرط 3):**
```powershell
hostname   # OZK2026
cd C:\Users\LOQ\Documents\OZK-TOBACCO\tobacco-web\tools\maintenance-broker
powershell -NoProfile -ExecutionPolicy Bypass -File .\remediate-elevated-tasks.ps1          # معاينة
powershell -NoProfile -ExecutionPolicy Bypass -File .\remediate-elevated-tasks.ps1 -Apply   # تنفيذ
```
ما تفعله: نسخة XML لكل مهمة معنية في `C:\ProgramData\OZK-TOBACCO\Maintenance-prep\tasks-<وقت>\`،
تثبيت المُشعِر المحمي، تحويل `-NotifyScript` لمهمتي النسخ الاحتياطي إليه (تبقيان Highest)، وتحويل
المهام غير المحفوظة بكلمة مرور إلى Limited. لا تعطيل ولا تشغيل ولا إيقاف لأي مهمة، ولا كلمة مرور.
المهام بـLogonType=Password **تُتخطى بلا أي محاولة دخول**: `schtasks /RL` عليها يطلب كلمة المرور، وتغذيته
بقيمة فارغة كانت تُسجَّل دخولاً فاشلاً لحساب LOQ (حدث مرة في 10/12، 3 محاولات بلا قفل، وأُصلح السكربت).
هذه يحوّلها عمر يدوياً: «برنامج جدولة المهام» كمسؤول ← خصائص المهمة ← عام ← إزالة «تشغيل بأعلى
الامتيازات» ← موافق ← كلمة مرور LOQ؛ مهمة واحدة ثم التحقق من تشغيلها التالي قبل التي بعدها.
المعاينة (بلا مدير) تصدّر XML إلى `C:\OZK-MIG\remediation-preview-*` وتثبت صلاحيتها وتفحص اعتماديات المهام. **التحقق:** بعد الدورة التالية لكل مهمة
`Get-ScheduledTaskInfo -TaskName '<اسم>' | Select LastRunTime,LastTaskResult` = `0`، ورسالة النسخ
الاحتياطي تصل Telegram كالمعتاد بعد 23:00. **الرجوع:**
`.\remediate-elevated-tasks.ps1 -Rollback 'C:\ProgramData\OZK-TOBACCO\Maintenance-prep\tasks-<وقت>'`.

**الخطوة B — تثبيت الوسيط (بعد نجاح A ونجاح اختبارات PS 5.1):**
المصدر لا يُثبَّت من مستودع يكتبه LOQ مباشرة. الطريق:
1. تُنزَّل ملفات `tools/maintenance-broker/` من الـcommit المراجَع (بايتات GitHub الخام) إلى مجلد مؤقت.
2. عمر (مرتفع) ينسخها إلى مجلد للمدير وحده `C:\ProgramData\OZK-TOBACCO\Maintenance-src\<sha>\` ويتحقق
   من `Get-FileHash install.ps1` مقابل القيمة المنشورة مع الـcommit.
3. التثبيت بقيمة `-ManifestSha256` المنشورة مع الـcommit (لا تُحسب من النسخة المحلية):
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -ExpectedHost OZK2026 -Requester LOQ -ManifestSha256 <64 hex>          # معاينة: كل سطر source ok
powershell -NoProfile -ExecutionPolicy Bypass -File .\install.ps1 -ExpectedHost OZK2026 -Requester LOQ -ManifestSha256 <64 hex> -Apply
```
`install.ps1` ينسخ ثم يتحقق من **النسخ المثبّتة** مقابل `install-manifest.json` (SHA256 بعد توحيد CRLF→LF)،
ويرفض أي فعل غير مُدرج. عدم التطابق ⇒ `paused.flag` ولا مهمة مسجّلة. مُختبر في CI (`Test-MaintenanceBrokerAcl.ps1`:
نسخة معدّلة تُرفض، وقيمة خاطئة تُرفض).
**الخطوة C — إثبات الأذونات (PowerShell عادي غير مرتفع، حساب LOQ، شرط 4):**
```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File C:\ProgramData\OZK-TOBACCO\Maintenance\probe-requester-access.ps1
```
المتوقّع: كل سطر OK أو DENIED كما هو مكتوب، ورمز خروج 0. أي GAP = توقف وإبلاغ. الطلب التجريبي
يُرفض من الوسيط خلال دقيقة بـ`UNKNOWN_ACTION` ويظهر في `audit.jsonl`.

**الخطوة D — أول طلب حقيقي:**
```powershell
powershell -NoProfile -File C:\ProgramData\OZK-TOBACCO\Maintenance\submit-request.ps1 -Action collect-diagnostics -Param @{ Scope = 'gate' } -Reason 'first run' -Wait 180
```
**إيقاف فوري في أي وقت:** `install.ps1 -Disable -Apply` (يعطّل المهمة ويكتب `paused.flag`، لا يحذف شيئاً).

**الخطوة E — SSH (قرار عمر):** مراجعة `C:\ProgramData\ssh\administrators_authorized_keys`، وجعل
`PasswordAuthentication no` في `C:\ProgramData\ssh\sshd_config` ثم `Restart-Service sshd` (الوصول الحالي
بالمفتاح لا يتأثر؛ اختبر `ssh ozk2026 hostname` من الـMac في نافذة جديدة قبل إغلاق القديمة).

### 7.4 إعدادات Claude Code على OZK2026 (يحرّرها عمر بنفسه)

1. من `tobacco-web\.claude\settings.local.json` احذف من allow: `schtasks *` و`icacls *` و`wevtutil sl *`، وأضفها إلى deny.
2. أضف allow واحدة بالحرف: `powershell -NoProfile -File C:\ProgramData\OZK-TOBACCO\Maintenance\submit-request.ps1 *`.

### 7.5 تعليمات المشروع

استبدال بند Production Safety بالنص في القسم 8 (من إعدادات المشروع)، وتأكيد CLAUDE.md القسم 1.0 بالدمج.

## 8. النص المقترح لتعليمات المشروع (بديل البند 5)

```
## 5. التنفيذ المستقل وحدوده
- موافقة عمر على مهمة تشمل كل مراحلها داخل نطاقها: الفحص، التعديل، الاختبار، الـPR، طلب @codex review
  ومعالجته، تحديث الفرع، الدمج، النشر والتثبيت، إعادة تشغيل المهام المعنية، التحقق، والرجوع عند الفشل.
  المرجع: docs/ai/topics/autonomous-execution.md.
- الدمج فقط حين تكون كل الفحوص المطلوبة ناجحة على HEAD الحالي وmergeable_state=clean. ممنوع تجاوز حماية
  GitHub أو تعطيل فحص أو استعمال bypass المدير أو الموافقة على بيئة windows-production نيابة عن عمر.
- صلاحية المدير على Windows عبر وسيط الصيانة وكتالوجه المغلق فقط. ممنوع تعطيل UAC أو أي حماية، وممنوع
  أي منفذ لتنفيذ أوامر عشوائية بصلاحية مدير.
- موافقة خاصة دائماً: أي كتابة على بيانات محاسبية (الأمين، الإداري، المالية في Supabase)، حذف بيانات أو
  نسخ، استعادة فوق الإنتاج، تغيير صلاحيات أو أسرار أو قواعد حماية، reboot، الدنغل والترخيص وNexusDB
  وNordVPN، وأي عمل خارج النطاق أو خطر غير متوقع.
- كل تحديث إنتاجي بنسخة احتياطية وآلية رجوع مجرّبة. لا كشف لكلمات مرور أو مفاتيح.
- رفض الحماية أو المصنّف = توقف حتى رد عمر الجديد، بلا إعادة صياغة للأمر.
```

## 9. مخاطر قائمة على OZK2026 وخطة معالجتها (فحص قراءة 2026-12-10، جولتان)

LOQ مدير، وجلسة Claude عليه Medium. فأي مهمة لـLOQ بـRunLevel Highest تشغّل ملفاً يستطيع LOQ (أو
OZKSync) تعديله = رفع صلاحية صامت. مهام OZKSync المعلّمة Highest **ليست** مساراً (OZKSync مستخدم
عادي، وHighest لا يرفع إلا حساباً مديراً). نتائج الجولة الثانية للمهام العشر المرتفعة:

| المهمة | الحساب | ما الخطر | المعالجة |
|---|---|---|---|
| OZK Ameen Verified Backup | LOQ (S4U) | `-NotifyScript` من المستودع | R2: مُشعِر محمي في `ProgramData\OZK-TOBACCO\Backup\notify\`؛ تبقى Highest (تكتب حالة النسخ المحمية وتستعمل Integrated Security) |
| OZK Ameen Backup Health Monitor | LOQ (S4U) | كذلك | R2 |
| TOBACCO Documents Archive | LOQ (Password) | تعمل من `.copilot\repos` (نسخة قديمة يملكها LOQ) | R1: Limited (لا عملية تحتاج مديراً) |
| TOBACCO Ameen Item Snapshot Refresh | LOQ (Password) | `run-repo-task` وأبناؤه بلا بصمة | R1 |
| TOBACCO Sales Line Items Push | LOQ (Password) | كذلك | R1 |
| OZK-PriceListSync | LOQ | معطّلة | R1 (لا تُفعَّل) |

- **R1** و**R2**: `remediate-elevated-tasks.ps1` (القسم 7.3 A) بنسخة XML ورجوع.
- **الحالة (2026-12-10، نُفّذت بموافقة عمر):** R2 مطبّق (المُشعِر المحمي بصمته `c36c65c1…2ca48`، كتابة للمدير
  وSYSTEM فقط). R1 مطبّق: PriceListSync بالسكربت، والثلاث بكلمة مرور يدوياً من عمر؛ كل تشغيل بعدها `0x0`.
  مهام LOQ المرتفعة الباقية: مهمتا النسخ الاحتياطي فقط (لازمتان). نسخ XML قبل التغيير:
  `C:\ProgramData\OZK-TOBACCO\Maintenance-prep\tasks-20261210T180622Z\`. ملاحظة: المُشعِر المحمي يقرأ
  `tools\.env` الذي يكتبه LOQ كبيانات فقط؛ تعديله قد يوقف التنبيهات لكنه لا يشغّل كوداً.
- **R3 (اختياري، قرار عمر):** إزالة SIDين مجهولين من ACL المستودع، ثم تضييق Modify لـOZKSync إلى ما
  تحتاجه مهامه (يحتاج جرداً منفصلاً قبل أي تغيير).
- `C:\ProgramData\OZK` يرث Write للمستخدمين: لا يُستعمل لأي شيء يعمل مرتفعاً (الوسيط في `OZK-TOBACCO\Maintenance` بـACL محمية).

**مخاطر متبقية تُعرض على عمر (لا تُعالج آلياً):**
1. **UAC بمستوى 5** (`ConsentPromptBehaviorAdmin=5`): عملية مدير بسلامة Medium تستطيع تجاوز UAC
   بصمت عبر برامج Windows ذاتية الرفع. التوصية: «Always notify» (`ConsentPromptBehaviorAdmin=2`)، وهو
   **تشديد لا تعطيل**؛ أو تشغيل جلسة Claude بحساب عادي مستقبلاً. القرار لعمر. الوسيط لا يعتمد على هذا.
2. **SSH:** مفتاح LOQ يعطي مديراً كاملاً بلا UAC. يبقى قناة المالك وحده، و`PasswordAuthentication yes` يُغلق (7.3 E).
3. قواعد allow الواسعة في `.claude/settings.local.json` (`schtasks *`، `icacls *`، `wevtutil sl *`؛ الأخيرة تسمح بتعطيل سجلات الأحداث): 7.4.
4. **البوابة نفسها حين يشغّلها عمر مرتفعاً:** الخطر نفسه الذي أوقف `deploy-gate` في الوسيط قائم اليوم في تشغيل عمر
   اليدوي للبوابة من نافذة مدير (git يقرأ `.git/config` من مستودع يكتبه LOQ وOZKSync). التوصية: مهمة لاحقة
   تجعل git داخل البوابة بإعداد محمي. لا تغيير على البوابة ضمن هذا الـPR.
5. ملاحظات بلا تغيير: `deploy-gate.lock` يحمل pid 15008 غير موجود (قفل متروك محتمل)، `AmnHLKeyService`
   عالقة Start Pending (لا تُلمس)، «OZK Drive Invoice Archive (DryRun)» يعمل فعلياً `-AllowedModes live`.

## 10. ما لا يمكن إزالته (قيود منصة)

- Codex لا يراجع تلقائياً بعد كل push. البديل: Claude ينشر `@codex review` من حساب عمر داخل مهمة اعتمدها عمر فقط (التعليق يظهر باسمه).
- موافقة بيئة GitHub تبقى بشرية ما دام المراجع مطلوباً.
- مصنّف auto mode في Claude Code قد يرفض أمراً ولو كان مشمولاً. الرفض لا يُلتف عليه. البديل: قواعد allow محددة يضيفها عمر.
- مطالبات Remote Control أو موافقة المجلد تظهر عند أول استعمال لمجلد جديد فقط.
- UAC يبقى مفعّلاً. الوسيط لا يتجاوزه؛ هو مهمة SYSTEM يثبّتها مدير مرة واحدة، بكتالوج محدود.

## الملفات والفحوص

- `tools/maintenance-broker/`: `broker.ps1`، `submit-request.ps1`، `install.ps1`، `probe-requester-access.ps1`، `host-readonly-audit.ps1`، `remediate-elevated-tasks.ps1`، `protected/send-telegram-protected.ps1`، `actions/*.ps1`، `catalog.ozk2026.json`.
- `tools/tests/Test-MaintenanceBroker.ps1` و`Test-MaintenanceBrokerAcl.ps1` (مستخدم محلي غير مدير مؤقت يثبت حدود ACL فعلياً) في وظيفة `توافق Windows PowerShell 5.1`.
