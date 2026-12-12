# OZK Maintenance Broker — نسخة مرجعية

المرجع الكامل: [`docs/ai/topics/autonomous-execution.md`](../../docs/ai/topics/autonomous-execution.md).

هذه الملفات **لا تعمل من هنا**. يثبّتها عمر مرة واحدة بـ`install.ps1` في جلسة مدير إلى
`C:\ProgramData\OZK-TOBACCO\Maintenance\`، وبعدها لا يغيّرها أي دمج إلى main.

| الملف | الدور |
|---|---|
| `broker.ps1` | يعمل كـSYSTEM كل دقيقة. يقرأ طلبات `inbox\`، يرفض أي فعل أو وسيط خارج الكتالوج، يتحقق من بصمة الفعل، يشغّله بمهلة، ويسجّل في `audit.jsonl` بسلسلة بصمات |
| `submit-request.ps1` | للحساب غير المدير (LOQ): ينشئ ملف طلب واحداً وينتظر نتيجته. لا يشغّل شيئاً بنفسه |
| `install.ps1` | تثبيت مرة واحدة بيد المالك: معاينة افتراضياً، و`-Apply` للتنفيذ، و`-Disable -Apply` للإيقاف بلا حذف |
| `catalog.ozk2026.json` | الكتالوج المغلق للأفعال ووسائطها المسموحة |
| `actions/*.ps1` | الأفعال: `task-control`، `collect-diagnostics`؛ ومعطّلة في المرحلة الأولى: `deploy-gate` (git في مستودع قابل للكتابة)، `install-component` (لا بيان بصمات محمي)، `service-control` (لا قائمة معتمدة). شروط تفعيلها: `docs/ai/topics/autonomous-execution.md` القسم 5 |

لا يوجد فعل يقبل أمراً أو مساراً أو نصاً حراً. إضافة فعل أو مهمة إلى الكتالوج = خطوة مدير.

```powershell
# اختبار السلوك على Windows PowerShell 5.1 (مجلد مؤقت، بلا مهمة ولا ارتفاع)
powershell.exe -NoProfile -ExecutionPolicy Bypass -File tools\tests\Test-MaintenanceBroker.ps1
```
