# يتأكد أن سلسلة مزامنة الأمين → Supabase حيّة، ويعالج التوقف تلقائياً.
# يفحص أمرين:
#   1) الوصول الشبكي لقاعدة الأمين — SQL يعمل على جهاز آخر (OZK-TOBACCO) لا على هذا الجهاز،
#      فالفحص هو فتح المنفذ 1433 عبر الشبكة لا حالة خدمة محلية.
#   2) مهام المزامنة الحرجة — يعيد تشغيل ما تأخّر أو فشل منها.
# يرسل تنبيه تيليغرام واحداً مجمّعاً إذا بقي شيء معطّلاً بعد المحاولة (مرة كل ساعة).
# تشغّله مهمة «TOBACCO Sync Watchdog» كل 5 دقائق (سجّلها عبر register-ameen-sync-watchdog.ps1).
param(
  [string]$SqlHost = "OZK-TOBACCO",
  [int]$SqlPort = 1433,
  [string]$MainComputerName = "OZK-TOBACCO"
)

$ErrorActionPreference = "Continue"
# الأمين متقاعد: لا قراءة ولا رفع ولا تنبيه (tools/lib/ameen-retired.ps1).
$ameenRetiredLib = Join-Path $PSScriptRoot 'lib\ameen-retired.ps1'
if ($MyInvocation.InvocationName -ne '.' -and (Test-Path -LiteralPath $ameenRetiredLib)) {
  . $ameenRetiredLib
  if (Test-OzkAmeenRetired -ScriptName 'ensure-ameen-sync') { exit 0 }
}

$logDirectory = Join-Path $PSScriptRoot "logs"
if (-not (Test-Path -LiteralPath $logDirectory)) {
  New-Item -ItemType Directory -Force -Path $logDirectory | Out-Null
}
$logPath = Join-Path $logDirectory "ameen-sync-watchdog.log"

function Write-Log([string]$Line) {
  $stamp = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  Add-Content -LiteralPath $logPath -Value "$stamp $Line"
}

# أقصى عمر مسموح لكل مهمة بالدقائق — ضعف دورتها تقريباً مع هامش
$criticalTasks = @(
  @{ Name = "TOBACCO Ameen Sync";              MaxAgeMinutes = 10 },
  @{ Name = "TOBACCO Invoice Series Push";     MaxAgeMinutes = 20 },
  @{ Name = "TOBACCO Approved Prices Pull";    MaxAgeMinutes = 20 },
  @{ Name = "TOBACCO Customer Movements Push"; MaxAgeMinutes = 20 },
  # Codex P1، 2026-08-30، جولة ٣: أُضيفت لسدّ ثغرة غياب أي مراقبة صحة لمهمة
  # تدقيق خليل — تعمل كل دقيقتين، هامش 10 دقائق كافٍ.
  @{ Name = "TOBACCO Khalil Audit Sync";       MaxAgeMinutes = 10 }
)

# مهام عطّلها المالك عمداً: ما دامت Disabled لا تُعدّ عطلاً ولا يُحاوَل تشغيلها (التشغيل يفشل أصلاً
# بـ«The task is disabled» فيصير الحارس إنذاراً كاذباً كل ساعة ورمز 0x1 دائماً). إن أُعيد تفعيلها تعود
# مراقبتها كالمعتاد. لا يفعّل الحارس ولا يعطّل أي مهمة.
#   TOBACCO Approved Prices Pull: كاتب الأسعار على الأمين؛ أوقفه المالك 2026-12-10 01:22Z عند اعتماد
#   الإداري وتجميد الأمين للقراءة فقط (حالة المهمة تُنشر من فحص 3ج أدناه).
$ownerDisabledTasks = @("TOBACCO Approved Prices Pull")

function Test-OwnerDisabledTask([string]$Name, [string]$State, [string[]]$OwnerDisabled) {
  return ($OwnerDisabled -contains $Name) -and ($State -eq "Disabled")
}

# رموز Task Scheduler التي نحتاج تمييزها — لا نعتبرها كلها نجاحاً:
#   0x00000000 نجاح فعلي
#   0x00041301 قيد التشغيل الآن — سليم فقط إن كان انطلق حديثاً، وعالق إن طال
#   0x00041303 لم تعمل بعد — عطل بالنسبة لمهمة دورتها دقائق
$RESULT_SUCCESS = 0
$RESULT_RUNNING = 267009
$RESULT_NEVER_RAN = 267011

# LastRunTime يعود بقيمة حارسة قديمة جداً حين لم تعمل المهمة قط
$neverRanBefore = (Get-Date).AddYears(-1)

function Get-TaskRunAge($Info) {
  if (-not $Info.LastRunTime -or $Info.LastRunTime -lt $neverRanBefore) { return $null }
  return [math]::Round(((Get-Date) - $Info.LastRunTime).TotalMinutes, 1)
}

$problems = New-Object System.Collections.Generic.List[string]

# ---------- 1) الوصول لقاعدة الأمين عبر الشبكة ----------
# محاولتان بفاصل قصير — كي لا يطلق تعثّر شبكي عابر إنذاراً.
$sqlReachable = $false
foreach ($attempt in 1..2) {
  $probe = Test-NetConnection -ComputerName $SqlHost -Port $SqlPort -WarningAction SilentlyContinue -ErrorAction SilentlyContinue
  if ($probe -and $probe.TcpTestSucceeded) {
    $sqlReachable = $true
    break
  }
  if ($attempt -eq 1) { Start-Sleep -Seconds 10 }
}
if (-not $sqlReachable) {
  $problems.Add("تعذّر الوصول لقاعدة الأمين على $SqlHost منفذ $SqlPort — تأكد أن جهاز الأمين يعمل وأنه على نفس الشبكة")
  Write-Log "FAIL: SQL host $SqlHost`:$SqlPort unreachable (2 attempts)"
}

# ---------- 2) مهام المزامنة ----------
$restarted = New-Object System.Collections.Generic.List[hashtable]

$isMainComputer = [string]::Equals(
  [string]$env:COMPUTERNAME,
  [string]$MainComputerName,
  [StringComparison]::OrdinalIgnoreCase
)
# Fallback: the real sync host is the computer where the TOBACCO tasks are registered locally,
# even if its name differs from $MainComputerName (old name). Without this the watchdog skips
# task health checks on the machine that actually runs them.
if (-not $isMainComputer) {
  $hasLocalSyncTasks = [bool](Get-ScheduledTask -TaskName "TOBACCO Ameen Sync" -ErrorAction SilentlyContinue)
  if ($hasLocalSyncTasks) {
    $isMainComputer = $true
    Write-Log "INFO: local TOBACCO tasks found on $($env:COMPUTERNAME) - treating this computer as the sync host"
  }
}

if (-not $isMainComputer) {
  Write-Log "INFO: secondary computer $($env:COMPUTERNAME) — remote SQL reachability only; local scheduled tasks belong to $MainComputerName and are not inspected here"
}

foreach ($entry in $(if ($isMainComputer) { $criticalTasks } else { @() })) {
  $name = $entry.Name
  if ($ownerDisabledTasks -contains $name) {
    $ownerTask = Get-ScheduledTask -TaskName $name -ErrorAction SilentlyContinue
    if ($ownerTask -and (Test-OwnerDisabledTask $name ([string]$ownerTask.State) $ownerDisabledTasks)) {
      Write-Log "INFO: $name disabled by the owner (intentional) - not checked, not started"
      continue
    }
  }
  $info = Get-ScheduledTaskInfo -TaskName $name -ErrorAction SilentlyContinue
  if (-not $info) {
    $problems.Add("المهمة «$name» غير مسجّلة")
    Write-Log "FAIL: task not registered — $name"
    continue
  }

  $ageMinutes = Get-TaskRunAge $info
  $isStale = ($null -eq $ageMinutes) -or ($ageMinutes -gt $entry.MaxAgeMinutes)

  # مهمة عالقة قيد التشغيل: إعادة التشغيل لا تنفع (MultipleInstances = IgnoreNew)،
  # فنبلّغ عنها مباشرة بدل محاولة عبثية.
  if ($info.LastTaskResult -eq $RESULT_RUNNING -and $isStale) {
    $since = if ($null -eq $ageMinutes) { "وقت غير معروف" } else { "$ageMinutes دقيقة" }
    $problems.Add("«$name» عالقة قيد التشغيل منذ $since — أنهِ العملية يدوياً")
    Write-Log "FAIL: $name hung in running state ($since)"
    continue
  }

  $reasons = New-Object System.Collections.Generic.List[string]
  if ($null -eq $ageMinutes) {
    $reasons.Add("لم تعمل قط")
  } elseif ($ageMinutes -gt $entry.MaxAgeMinutes) {
    $reasons.Add("تأخّرت $ageMinutes دقيقة")
  }
  if ($info.LastTaskResult -eq $RESULT_NEVER_RAN) {
    $reasons.Add("لم تُنفَّذ بعد (0x00041303)")
  } elseif ($info.LastTaskResult -ne $RESULT_SUCCESS -and $info.LastTaskResult -ne $RESULT_RUNNING) {
    $code = "0x{0:X8}" -f $info.LastTaskResult
    $reasons.Add("آخر نتيجة $code")
  }

  if ($reasons.Count -eq 0) { continue }

  $why = ($reasons -join "، ")
  Write-Log "task needs revival — $name ($why)"
  $attemptedAt = Get-Date
  try {
    Start-ScheduledTask -TaskName $name -ErrorAction Stop
    $restarted.Add(@{ Name = $name; At = $attemptedAt })
  } catch {
    $problems.Add("«$name» ($why) وتعذّر تشغيلها: $($_.Exception.Message)")
    Write-Log "FAIL: could not start $name — $($_.Exception.Message)"
  }
}

# تحقق فعلي بعد المحاولة — لا نكتفي بإطلاق المهمة.
# الشرط: تشغيل جديد فعلاً (LastRunTime بعد لحظة الطلب) ونتيجته نجاح أو ما زال جارياً.
if ($restarted.Count -gt 0) {
  Start-Sleep -Seconds 30
  foreach ($item in $restarted) {
    $name = $item.Name
    $info = Get-ScheduledTaskInfo -TaskName $name -ErrorAction SilentlyContinue
    $ranAfterRequest = $info -and $info.LastRunTime -and $info.LastRunTime -ge $item.At.AddSeconds(-5)
    $resultOk = $info -and ($info.LastTaskResult -eq $RESULT_SUCCESS -or $info.LastTaskResult -eq $RESULT_RUNNING)

    if ($ranAfterRequest -and $resultOk) {
      Write-Log "task revived — $name"
      continue
    }

    if (-not $info) {
      $problems.Add("«$name» أُعيد تشغيلها وتعذّر قراءة حالتها بعدها")
      Write-Log "FAIL: $name unreadable after restart"
    } elseif (-not $ranAfterRequest) {
      $problems.Add("«$name» طُلب تشغيلها ولم تنطلق فعلياً")
      Write-Log "FAIL: $name did not actually start after request"
    } else {
      $code = "0x{0:X8}" -f $info.LastTaskResult
      $problems.Add("«$name» أُعيد تشغيلها وما زالت تفشل ($code)")
      Write-Log "FAIL: $name still failing after restart ($code)"
    }
  }
}

# ---------- 2ب) TOBACCO Ameen Read Worker — فحص heartbeat (267009 وحدها لا تكفي) ----------
# العامل حلقة while($true) طويلة العمر — Task Scheduler يريها "Running" دائماً حتى لو تجمّدت
# فعلياً (تعليق شبكي بلا timeout قبل هذا الإصلاح). المقياس الموثوق الوحيد هو heartbeat محلي
# يكتبه العامل نفسه بعد كل دورة poll/idle ناجحة (انظر ameen-read-worker.ps1).
$ameenWorkerTaskName = "TOBACCO Ameen Read Worker"
$ameenWorkerHeartbeatPath = Join-Path $PSScriptRoot "logs\ameen-read-worker.heartbeat.json"
$ameenWorkerIncidentStatePath = Join-Path $logDirectory "ameen-read-worker-incident-state.json"
# 5 دقائق: دورة العامل الطبيعية ثوانٍ معدودة (PollSeconds افتراضي 3، وسقف Timeout لكل نداء شبكة 30 ثانية
# بحد أقصى)، فخمس دقائق تعطي هامشاً كبيراً (عشرات أضعاف الدورة الطبيعية) ضد أي تعثّر عابر، وبنفس الوقت
# أقصر من أي فاصل تشغيل معقول لهذا الحارس فلا تفوت حادثة كاملة.
$ameenWorkerStaleThresholdMinutes = 5

# قراءة حقل من ملف حالة الحادثة؛ JSON تالف = كأن لا حالة (مع تسجيل Verbose لا صمت فارغ).
function Read-AmeenWorkerIncidentField([string]$Path, [string]$Field) {
  if (-not (Test-Path -LiteralPath $Path)) { return $null }
  try {
    $obj = Get-Content -LiteralPath $Path -Raw | ConvertFrom-Json
    return $obj.$Field
  } catch {
    Write-Verbose "تجاهل حالة حادثة تالفة ($Field): $($_.Exception.Message)"
    return $null
  }
}

if ($isMainComputer) {
  $workerTask = Get-ScheduledTask -TaskName $ameenWorkerTaskName -ErrorAction SilentlyContinue
  if (-not $workerTask) {
    # احتياط: البحث بالاسم المباشر يفشل أحياناً في جلسة المُجدوِل غير التفاعلية، فنمر على القائمة الكاملة.
    $workerTask = Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object { $_.TaskName -eq $ameenWorkerTaskName } | Select-Object -First 1
  }
  $workerInfo = $null
  if ($workerTask) {
    $workerInfo = $workerTask | Get-ScheduledTaskInfo -ErrorAction SilentlyContinue
    if (-not $workerInfo) { $workerInfo = Get-ScheduledTaskInfo -TaskName $ameenWorkerTaskName -ErrorAction SilentlyContinue }
  }

  # جلسة المُجدوِل غير التفاعلية لا ترى أحياناً كل المهام المسجّلة، فلا نعتبر غياب كائن المهمة
  # دليل عطل ما دام العامل يكتب نبضه. النبض هو المصدر الموثوق لصحة العامل.
  $heartbeatFreshEarly = $false
  if (Test-Path -LiteralPath $ameenWorkerHeartbeatPath) {
    try {
      $hbEarly = Get-Content -LiteralPath $ameenWorkerHeartbeatPath -Raw | ConvertFrom-Json
      $hbEarlyTime = [datetime]::Parse([string]$hbEarly.timestampUtc, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
      $hbEarlyAge = [math]::Round(((Get-Date).ToUniversalTime() - $hbEarlyTime.ToUniversalTime()).TotalMinutes, 1)
      # الطزاجة وحدها = "العملية حيّة" (status=ok أو auth_retry كلاهما نبض حقيقي من نفس العملية) —
      # القسم ٤: لا نخلط هذا بـ"صحة المزامنة"؛ ذاك يُقرَّر لاحقاً من قيمة status نفسها.
      $heartbeatFreshEarly = ($hbEarlyAge -le $ameenWorkerStaleThresholdMinutes)
      if ((-not $workerTask) -and $heartbeatFreshEarly) { Write-Log ("INFO: worker task not visible in this session but heartbeat is fresh (" + $hbEarlyAge + " min) - treated as healthy") }
    } catch {
      Write-Verbose "تجاهل نبض عامل تالف أثناء الفحص المبكر: $($_.Exception.Message)"
    }
  }

  # Get-ScheduledTask في جلسة المُجدوِل قد يُخفي المهمة؛ لا ندّعي «غير مسجّلة»
  # إلا بعد إثبات مستقل بـschtasks.exe. إن وُجدت هناك بلا نبض = عطل رؤية/تشغيل لا غياب تسجيل.
  # 2026-09-24: الحارس يعمل بحساب OZKSync، ومهمة العامل بحساب LOQ لا تمنحه قراءتها، فيرجع
  # schtasks «Access is denied» برمز غير صفري — وكان يُقرأ «غير مسجّلة» فلا تُفتح حادثة ولا
  # يصل تنبيه عودة. الرفض ليس غياباً: نمرّره لمسار النبض والحادثة العادي بلا أي محاولة
  # تشغيل أو رفع صلاحيات من هذا الحساب؛ الاستعادة يتولاها محفّز التكرار في المهمة نفسها.
  $workerTaskAccessDenied = $false
  if ((-not $workerTask) -and (-not $heartbeatFreshEarly)) {
    $schtasksOut = & schtasks.exe /Query /TN $ameenWorkerTaskName 2>&1 | Out-String
    $schtasksExitCode = $LASTEXITCODE
    $workerTaskAccessDenied = ($schtasksExitCode -ne 0) -and ($schtasksOut -match 'Access is denied|0x80070005')
    if ($workerTaskAccessDenied) {
      Write-Log ("ACCESS DENIED: this account cannot read [" + $ameenWorkerTaskName + "] - registration not disproved; no restart attempted from here | " + ($schtasksOut -replace "\s+", " ").Trim())
    }
  }

  if ((-not $workerTask) -and (-not $heartbeatFreshEarly) -and (-not $workerTaskAccessDenied)) {
    $schtasksMissing = ($schtasksExitCode -ne 0)
    if ($schtasksMissing) {
      $problems.Add("المهمة «$ameenWorkerTaskName» غير مسجّلة (أثبت schtasks.exe غيابها) — لا نبض حديث يناقض ذلك")
      Write-Log ("FAIL: task not registered (schtasks proved missing) — [" + $ameenWorkerTaskName + "] | " + ($schtasksOut -replace "\s+", " ").Trim())
    } else {
      $problems.Add("المهمة «$ameenWorkerTaskName» غير مرئية عبر Get-ScheduledTask رغم وجودها في schtasks — لا نبض حديث")
      Write-Log ("FAIL: task invisible to Get-ScheduledTask but present in schtasks — [" + $ameenWorkerTaskName + "] | attempting schtasks /Run")
      try {
        & schtasks.exe /Run /TN $ameenWorkerTaskName 2>&1 | Out-Null
        Write-Log "RECOVERY ATTEMPT: schtasks /Run $ameenWorkerTaskName"
      } catch {
        Write-Log "FAIL: schtasks /Run could not start $ameenWorkerTaskName — $($_.Exception.Message)"
      }
    }
    $diagAll = @(Get-ScheduledTask -ErrorAction SilentlyContinue); $diagNames = @($diagAll | Where-Object { $_.TaskName -like "TOBACCO *" } | ForEach-Object { $_.TaskName }); Write-Log ("DIAG: enumerated=" + $diagAll.Count + " | tobacco=" + ($diagNames -join ", "))
  } else {
    $heartbeatAgeMinutes = $null
    $heartbeatStatus = $null
    if (Test-Path -LiteralPath $ameenWorkerHeartbeatPath) {
      try {
        $hb = Get-Content -LiteralPath $ameenWorkerHeartbeatPath -Raw | ConvertFrom-Json
        $hbTime = [datetime]::Parse([string]$hb.timestampUtc, [System.Globalization.CultureInfo]::InvariantCulture, [System.Globalization.DateTimeStyles]::RoundtripKind)
        $heartbeatAgeMinutes = [math]::Round(((Get-Date).ToUniversalTime() - $hbTime.ToUniversalTime()).TotalMinutes, 1)
        $heartbeatStatus = [string]$hb.status
      } catch {
        Write-Log "WARN: could not parse Ameen worker heartbeat — $($_.Exception.Message)"
      }
    }

    # عالقة/ميتة فعلاً = المهمة تظهر Running لكن لا نبض حديث إطلاقاً من العملية (لا "ok" ولا
    # "auth_retry") — أي انقطاع النبض نفسه، لا محتواه. القسم ٤: عملية تعيد محاولة المصادقة
    # ما زالت تكتب نبضاً (auth_retry) فتبقى طازجة هنا فلا تُعتبر عالقة ولا تُعاد.
    $workerNotRunning = ($workerTask -and ([string]$workerTask.State -ne "Running"))
    $heartbeatFresh = (($null -ne $heartbeatAgeMinutes) -and ($heartbeatAgeMinutes -le $ameenWorkerStaleThresholdMinutes))
    $workerStuck = $workerNotRunning -or (-not $heartbeatFresh)
    # متدهورة لا عالقة: حيّة وتكتب نبضاً طازجاً، لكن status يقول إنها تعيد محاولة مصادقة —
    # لا مزامنة فعلية تحدث الآن، لكن لا فائدة من إعادة تشغيلها (العطل خارجي).
    $workerDegraded = (-not $workerStuck) -and ($heartbeatStatus -eq "auth_retry")

    # قراءة حالة الحادثة السابقة: أي JSON تالف يُتجاهل ونبدأ كأن لا حالة محفوظة.
    $prevIncidentActive = [bool](Read-AmeenWorkerIncidentField $ameenWorkerIncidentStatePath "stuck")
    $prevDegradedActive = [bool](Read-AmeenWorkerIncidentField $ameenWorkerIncidentStatePath "degraded")
    # منفصل عن prevDegradedActive عمداً: يتتبّع نجاح التنبيه فعلياً لا استمرار الحالة
    # المرصودة وحدها — Codex P1: كان degraded=true يُسجَّل حتى لو فشل TELEGRAM-NOTIFY،
    # فتُحسب "تم التنبيه" رغم عدم الوصول ولا تُعاد المحاولة أبداً.
    $prevDegradedAlerted = [bool](Read-AmeenWorkerIncidentField $ameenWorkerIncidentStatePath "degradedAlerted")
    # Codex P1 (جولة جديدة): مفتاح dedupe الثابت "ameen-read-worker-degraded" كان يجعل
    # notify_telegram_dispatch يُسقط بصمت أي تنبيه لحادثة degraded ثانية تقع خلال أقل من
    # 60 دقيقة من تنبيه حادثة سابقة — حتى لو تعافت العملية فعلياً بينهما (state المحلي
    # يعيد التصفير بشكل صحيح، لكن مفتاح الـdedupe على مستوى SQL لا يميّز حادثة عن أخرى).
    # الحل: هوية incident مستقلة (تُنشأ لحظة الدخول الفعلي في degraded، وتُحمَل في الحالة
    # طالما الحادثة نفسها مستمرة) تُلحَق بالمفتاح، فكل حادثة تحصل على نافذة dedupe خاصة بها.
    $prevDegradedIncidentId = Read-AmeenWorkerIncidentField $ameenWorkerIncidentStatePath "degradedIncidentId"
    if ($null -ne $prevDegradedIncidentId) { $prevDegradedIncidentId = [string]$prevDegradedIncidentId }
    # نفس علاج degradedAlerted لكن لفرع stuck — Codex P1 (الجولة الثالثة): كان
    # stuck=true يُسجَّل بلا شرط بعد كل محاولة تنبيه، فيقرأ التشغيل التالي
    # $prevIncidentActive=true ويكتم المحاولة إلى الأبد حتى لو فشل الإرسال الأول
    # فعلياً (SKIPPED/FAILED). stuckAlerted منفصل: يتتبّع نجاح الإرسال فعلياً لا
    # استمرار الحالة العالقة وحدها، فتُعاد المحاولة كل دورة طالما لم يُؤكَّد الإرسال.
    $prevStuckAlerted = [bool](Read-AmeenWorkerIncidentField $ameenWorkerIncidentStatePath "stuckAlerted")
    # Codex P1 (جولة جديدة): نفس علاج degradedIncidentId لكن لفرع stuck — مفتاح dedupe
    # الثابت "ameen-read-worker-stuck" كان يجعل notify_telegram_dispatch يُسقط بصمت أي
    # تنبيه لحادثة stuck ثانية تقع خلال أقل من نافذة الـdedupe (1440 دقيقة) من حادثة
    # سابقة — حتى لو تعافى العامل فعلياً بينهما (stuckAlerted يعاد تصفيره بشكل صحيح في
    # فرع else، لكن مفتاح الـdedupe على مستوى SQL لا يميّز حادثة عن أخرى فيُسقَط الإرسال
    # الجديد ويُسجَّل stuckAlerted=true رغم عدم وصوله فعلياً). الحل: هوية incident مستقلة
    # (تُنشأ لحظة الدخول الفعلي في stuck، وتُحمَل في الحالة طالما الحادثة نفسها مستمرة)
    # تُلحَق بالمفتاح، فكل حادثة stuck تحصل على نافذة dedupe خاصة بها.
    $prevStuckIncidentId = Read-AmeenWorkerIncidentField $ameenWorkerIncidentStatePath "stuckIncidentId"
    if ($null -ne $prevStuckIncidentId) { $prevStuckIncidentId = [string]$prevStuckIncidentId }

    if ($workerStuck) {
      $ageText = if ($null -eq $heartbeatAgeMinutes) { "heartbeat غير موجود" } else { "آخر heartbeat منذ $heartbeatAgeMinutes دقيقة" }
      Write-Log "STUCK: $ameenWorkerTaskName ($ageText)"
      # يُضاف للمجموع العام أيضاً — قناة احتياطية مستقلة (مفتاح dedupe "ameen-sync-watchdog"
      # الخاص بها، 60 دقيقة) كي لا يبقى التوقف بلا أي تنبيه إن استمرت إعادة التشغيل بالفشل
      # وتعذّر إرسال تنبيه الحادثة المخصّص أعلاه أيضاً (Codex P1، الجولة الثالثة).
      if ($workerTaskAccessDenied) {
        $problems.Add("Ameen Read Worker متوقفة/عالقة — $ageText (لا صلاحية لهذا الحساب على المهمة؛ لم تُجرَ محاولة تشغيل من هنا)")
      } else {
        $problems.Add("Ameen Read Worker متوقفة/عالقة — $ageText")
      }

      # حادثة جديدة فقط إذا لم تكن stuck مستمرة أصلاً من التشغيل السابق — الاستمرار
      # (retry ضمن نفس الحادثة) يحمل نفس الهوية بلا تغيير كي لا يتولّد مفتاح جديد لكل دورة.
      $stuckIncidentId = if ($prevIncidentActive -and $prevStuckIncidentId) { $prevStuckIncidentId } else { (Get-Date).ToUniversalTime().Ticks.ToString() }
      $stuckAlerted = $prevStuckAlerted
      if (-not $prevStuckAlerted) {
        # تنبيه واحد فقط بعد أول نجاح إرسال فعلي — لا يتكرر كل تشغيل للحارس طالما الحادثة مستمرة
        $stuckMsg = "🚨 توقف/تعليق Ameen Read Worker — $ageText."
        $notifyPathWorker = Join-Path $PSScriptRoot "send-telegram-notification.ps1"
        if (Test-Path -LiteralPath $notifyPathWorker) {
          $stuckNotifyOutput = & $notifyPathWorker -Message $stuckMsg -EventType "windows" -DedupeKey "ameen-read-worker-stuck:$stuckIncidentId" -DedupeMinutes 1440 2>&1 6>&1
          $stuckNotifyText = ($stuckNotifyOutput | Out-String).Trim()
          # نفس معيار degradedAlerted: النجاح يُعرَّف من نص الإخراج (TELEGRAM-NOTIFY OK) لا من
          # رمز الخروج (best-effort دائماً exit 0). فشل أو تخطٍّ يترك stuckAlerted=false كي
          # تُعاد المحاولة بالدورة التالية.
          $stuckAlerted = ($stuckNotifyText -match "TELEGRAM-NOTIFY OK")
          Write-Log ("ALERT sent for Ameen worker stuck incident — " + ($stuckNotifyText -replace "\s+", " "))
        }
      }

      # استعادة محددة لهذه المهمة فقط: لا kill عام لعمليات powershell، لا إعادة تشغيل لأي مهمة أخرى.
      # مع رفض الصلاحية لا نحاول أصلاً (محاولة محكومة بالفشل)؛ محفّز التكرار في المهمة يعيد العامل.
      if ($workerTaskAccessDenied) {
        Write-Log "RECOVERY SKIPPED: $ameenWorkerTaskName not accessible to this account - relying on the task's own recovery trigger"
      } else {
        try {
          if ([string](Get-ScheduledTask -TaskName $ameenWorkerTaskName -ErrorAction SilentlyContinue).State -eq "Running") { Stop-ScheduledTask -TaskName $ameenWorkerTaskName -ErrorAction Stop }
          $waitDeadline = (Get-Date).AddSeconds(30)
          do {
            Start-Sleep -Seconds 2
            $stillRunning = ([string](Get-ScheduledTask -TaskName $ameenWorkerTaskName -ErrorAction SilentlyContinue).State) -eq "Running"
          } while ($stillRunning -and (Get-Date) -lt $waitDeadline)

          Start-ScheduledTask -TaskName $ameenWorkerTaskName -ErrorAction Stop
          Write-Log "RECOVERY ATTEMPT: restarted $ameenWorkerTaskName"
        } catch {
          Write-Log "FAIL: could not restart $ameenWorkerTaskName — $($_.Exception.Message)"
        }
      }

      @{ stuck = $true; degraded = $false; stuckAlerted = $stuckAlerted; stuckIncidentId = $stuckIncidentId; since = (Get-Date).ToUniversalTime().ToString("o") } | ConvertTo-Json | Set-Content -LiteralPath $ameenWorkerIncidentStatePath -Encoding utf8
    } elseif ($workerDegraded) {
      # القسم ٤: حيّة وتحاول المصادقة بلا نجاح — لا نعيد التشغيل (لا يفيد) ولا نسكت عن الأمر
      # (لا نطلق أيضاً تنبيه "عاد للعمل" الآن، لأنها لم تعد فعلياً بعد).
      Write-Log "DEGRADED: $ameenWorkerTaskName still retrying auth (heartbeat fresh, status=auth_retry)"
      # حادثة جديدة فقط إذا لم تكن degraded مستمرة أصلاً من التشغيل السابق — الاستمرار
      # (retry ضمن نفس الحادثة) يحمل نفس الهوية بلا تغيير كي لا يتولّد مفتاح جديد لكل دورة.
      $degradedIncidentId = if ($prevDegradedActive -and $prevDegradedIncidentId) { $prevDegradedIncidentId } else { (Get-Date).ToUniversalTime().Ticks.ToString() }
      $degradedAlerted = $prevDegradedAlerted
      if (-not $prevDegradedAlerted) {
        $degradedMsg = "⚠️ Ameen Read Worker حيّة لكنها تعيد محاولة تسجيل الدخول بلا نجاح — لا مزامنة تحدث الآن."
        $notifyPathWorker = Join-Path $PSScriptRoot "send-telegram-notification.ps1"
        if (Test-Path -LiteralPath $notifyPathWorker) {
          $degradedNotifyOutput = & $notifyPathWorker -Message $degradedMsg -EventType "windows" -DedupeKey "ameen-read-worker-degraded:$degradedIncidentId" -DedupeMinutes 60 2>&1 6>&1
          $degradedNotifyText = ($degradedNotifyOutput | Out-String).Trim()
          # send-telegram-notification.ps1 يخرج exit 0 دائماً (best-effort)، حتى عند الفشل —
          # فالنجاح يُعرَّف من نص الإخراج (TELEGRAM-NOTIFY OK) لا من رمز الخروج. فشل أو تخطٍّ
          # (FAILED/SKIPPED) يترك degradedAlerted=false كي تُعاد المحاولة بالدورة التالية.
          $degradedAlerted = ($degradedNotifyText -match "TELEGRAM-NOTIFY OK")
          Write-Log ("ALERT sent for Ameen worker degraded (auth_retry) — " + ($degradedNotifyText -replace "\s+", " "))
        }
      }
      @{ stuck = $false; degraded = $true; degradedAlerted = $degradedAlerted; degradedIncidentId = $degradedIncidentId; since = (Get-Date).ToUniversalTime().ToString("o") } | ConvertTo-Json | Set-Content -LiteralPath $ameenWorkerIncidentStatePath -Encoding utf8
    } else {
      if ($prevIncidentActive) {
        # عاد للعمل بعد حادثة — تنبيه واحد فقط عند لحظة العودة. Codex P1 (جولة جديدة):
        # مفتاح dedupe ثابت "ameen-read-worker-recovered" كان يجعل حادثتي تعافٍ خلال أقل
        # من 60 دقيقة تتشاركان نفس المفتاح — فيُسقَط تنبيه العودة الثاني بصمت رغم أن
        # العامل تعافى فعلاً مرتين منفصلتين. الحل: إلحاق هوية الحادثة (stuckIncidentId
        # المُحمَّلة من الحالة السابقة) بالمفتاح، كما جرى مسبقاً مع مفاتيح stuck/degraded.
        $recoverMsg = "✅ عاد Ameen Read Worker للعمل."
        $notifyPathWorker = Join-Path $PSScriptRoot "send-telegram-notification.ps1"
        $recoverConfirmed = $false
        if (Test-Path -LiteralPath $notifyPathWorker) {
          $recoverNotifyOutput = & $notifyPathWorker -Message $recoverMsg -EventType "windows" -DedupeKey "ameen-read-worker-recovered:$prevStuckIncidentId" -DedupeMinutes 60 2>&1 6>&1
          $recoverNotifyText = ($recoverNotifyOutput | Out-String).Trim()
          # Codex P1 (جولة جديدة): كانت الحادثة تُمسَح بلا شرط حتى لو فشل الاتصال بـSupabase
          # أثناء إرسال تنبيه العودة (send-telegram-notification.ps1 يخرج exit 0 دائماً)، فيضيع
          # آخر تنبيه فعلي للمالك ويبقى يقرأ "توقف" رغم تعافي العامل. النجاح يُعرَّف من نص
          # الإخراج (TELEGRAM-NOTIFY OK) كبقية الفروع — فشل أو تخطٍّ يُبقي الحادثة قائمة كي
          # تُعاد محاولة تنبيه العودة بالدورة التالية بدل مسحها صامتاً.
          $recoverConfirmed = ($recoverNotifyText -match "TELEGRAM-NOTIFY OK")
          Write-Log ("RECOVERY " + $(if ($recoverConfirmed) { "CONFIRMED" } else { "PENDING (send failed/skipped)" }) + " for Ameen worker — " + ($recoverNotifyText -replace "\s+", " "))
        }
        if ($recoverConfirmed) {
          @{ stuck = $false; degraded = $false } | ConvertTo-Json | Set-Content -LiteralPath $ameenWorkerIncidentStatePath -Encoding utf8
        } else {
          @{ stuck = $true; degraded = $false; stuckAlerted = $true; stuckIncidentId = $prevStuckIncidentId; since = (Get-Date).ToUniversalTime().ToString("o") } | ConvertTo-Json | Set-Content -LiteralPath $ameenWorkerIncidentStatePath -Encoding utf8
        }
      } elseif ($prevDegradedActive) {
        # تعافت من auth_retry دون أن تمرّ بحالة stuck — نفس علاج المفتاح أعلاه، بهوية
        # الحادثة degradedIncidentId هذه المرة، كي لا تتشارك حادثتا تعافٍ منفصلتان نفس
        # نافذة الـdedupe (Codex P1، نفس الجولة).
        $recoverMsg = "✅ عاد Ameen Read Worker لتسجيل الدخول بنجاح."
        $notifyPathWorker = Join-Path $PSScriptRoot "send-telegram-notification.ps1"
        $recoverConfirmed = $false
        if (Test-Path -LiteralPath $notifyPathWorker) {
          $recoverNotifyOutput = & $notifyPathWorker -Message $recoverMsg -EventType "windows" -DedupeKey "ameen-read-worker-recovered:$prevDegradedIncidentId" -DedupeMinutes 60 2>&1 6>&1
          $recoverNotifyText = ($recoverNotifyOutput | Out-String).Trim()
          # نفس علاج فرع stuck أعلاه (Codex P1، جولة جديدة): لا نمسح حادثة degraded إلا
          # بعد تأكيد إرسال تنبيه العودة فعلياً.
          $recoverConfirmed = ($recoverNotifyText -match "TELEGRAM-NOTIFY OK")
          Write-Log ("RECOVERY " + $(if ($recoverConfirmed) { "CONFIRMED" } else { "PENDING (send failed/skipped)" }) + " for Ameen worker (from auth_retry) — " + ($recoverNotifyText -replace "\s+", " "))
        }
        if ($recoverConfirmed) {
          @{ stuck = $false; degraded = $false } | ConvertTo-Json | Set-Content -LiteralPath $ameenWorkerIncidentStatePath -Encoding utf8
        } else {
          @{ stuck = $false; degraded = $true; degradedAlerted = $true; degradedIncidentId = $prevDegradedIncidentId; since = (Get-Date).ToUniversalTime().ToString("o") } | ConvertTo-Json | Set-Content -LiteralPath $ameenWorkerIncidentStatePath -Encoding utf8
        }
      } else {
        @{ stuck = $false; degraded = $false } | ConvertTo-Json | Set-Content -LiteralPath $ameenWorkerIncidentStatePath -Encoding utf8
      }
    }
  }
}

# ---------- 3) كل مهام المشروع المسجّلة ----------
# نراقب تلقائياً أي مهمة TOBACCO موجودة على الجهاز الرئيسي حتى لا تحتاج
# إضافة اسمها يدوياً عند توسع المشروع. المهمة القديمة لفواتير الزبائن
# متقاعدة عمداً لأن رفعها أصبح جزءاً من TOBACCO Ameen Sync.
if ($isMainComputer) {
  $retiredTasks = @("TOBACCO Customer Invoices Push")
  $criticalNames = @($criticalTasks | ForEach-Object { [string]$_.Name })

  $projectTasks = @(Get-ScheduledTask -ErrorAction SilentlyContinue | Where-Object {
    $_.TaskName -like "TOBACCO *" -and
    $_.TaskName -notin $retiredTasks -and
    $_.TaskName -ne "TOBACCO Sync Watchdog" -and
    $_.TaskName -ne "TOBACCO Local Web Server" -and   # مهمة خادم دائمة الحياة: تُفحص بالمنفذ لا بـ LastTaskResult
    $_.TaskName -ne $ameenWorkerTaskName   # يُفحص بفحص heartbeat مخصص أدقّ بالقسم ٢ب أعلاه — LastTaskResult=267009 وحده لا يكفي لمهمة تعمل بحلقة while($true)
  })

  foreach ($task in $projectTasks) {
    $name = [string]$task.TaskName
    if ($name -in $criticalNames) { continue }

    if ([string]$task.State -eq "Disabled") {
      $problems.Add("«$name» معطّلة في Windows Task Scheduler")
      Write-Log "FAIL: discovered project task disabled — $name"
      continue
    }

    $info = Get-ScheduledTaskInfo -TaskName $name -ErrorAction SilentlyContinue
    if (-not $info) {
      $problems.Add("«$name» مسجّلة لكن تعذّرت قراءة حالتها")
      Write-Log "FAIL: discovered project task unreadable — $name"
      continue
    }

    if ($info.LastTaskResult -ne $RESULT_SUCCESS -and
        $info.LastTaskResult -ne $RESULT_RUNNING -and
        $info.LastTaskResult -ne $RESULT_NEVER_RAN) {
      $code = "0x{0:X8}" -f $info.LastTaskResult
      $age = Get-TaskRunAge $info
      $since = if ($null -eq $age) { "وقت غير معروف" } else { "منذ $age دقيقة" }
      $problems.Add("«$name» فشلت — آخر نتيجة $code، آخر تشغيل $since")
      Write-Log "FAIL: discovered project task failed — $name ($code, $since)"
    }
  }
}

# ---------- 3ب) سيرفر الموقع المحلي ----------
# مهمة «TOBACCO Local Web Server» تُبقي عملية node حيّة، فكل تشغيل جديد كل 5 دقائق يُرفض
# بالرمز 0x800710E0 لأن نسخة تعمل أصلاً — وهذه صحة لا عطل. المؤشر الحقيقي هو المنفذ.
if ($isMainComputer) {
  $localWebServerPort = 5173
  $localServerListening = Get-NetTCPConnection -LocalPort $localWebServerPort -State Listen -ErrorAction SilentlyContinue
  if (-not $localServerListening) {
    $problems.Add("سيرفر الموقع المحلي لا يستمع على المنفذ $localWebServerPort")
    Write-Log "FAIL: local web server not listening on port $localWebServerPort"
  }
}
# ---------- 3ج) نبض مهمة مزامنة الأسعار (قراءة فقط) ----------
# المهمة المعطّلة لا تكتب نبضها، فيُنشر فحص حالتها من هنا كي يميّز الموقع DISABLED عن STALE
# (حادثة 2026-10-18). best-effort: لا يضيف مشكلة ولا يغيّر رمز الخروج ولا يرسل تنبيهاً.
# التوثيق: docs/ai/topics/price-sync-heartbeat.md
if ($isMainComputer) {
  $priceHeartbeatPath = Join-Path $PSScriptRoot "publish-price-sync-heartbeat.ps1"
  if (Test-Path -LiteralPath $priceHeartbeatPath) {
    try {
      $priceProbeOutput = (& $priceHeartbeatPath -Mode TaskProbe 2>&1 | Out-String)
      if ($priceProbeOutput -notmatch "PRICE-SYNC-HEARTBEAT (OK|SKIPPED)") {
        Write-Log ("WARN: price sync task probe — " + ($priceProbeOutput.Trim() -replace "\s+", " "))
      }
    } catch {
      Write-Log "WARN: price sync task probe threw — $($_.Exception.Message)"
    }
  }
}

# ---------- 4) التنبيه ----------
if ($problems.Count -eq 0) {
  exit 0
}

$message = "🚨 مزامنة الأمين متعثّرة على جهاز Windows:" + [Environment]::NewLine + (($problems | ForEach-Object { "• $_" }) -join [Environment]::NewLine)

# send-telegram-notification.ps1 لا يرمي استثناء ولا يعيد رمز خروج غير الصفر بالتصميم،
# فالدليل الوحيد على الإرسال هو نصّ مخرجاته — لا نسجّل «أُرسل» إلا إن رأيناه.
$notifySucceeded = $false
$notifyPath = Join-Path $PSScriptRoot "send-telegram-notification.ps1"
if (Test-Path -LiteralPath $notifyPath) {
  $notifyOutput = & $notifyPath -Message $message -EventType "windows" -DedupeKey "ameen-sync-watchdog" -DedupeMinutes 60 2>&1 6>&1
  $notifyText = ($notifyOutput | Out-String)
  if ($notifyText -match "TELEGRAM-NOTIFY OK") {
    $notifySucceeded = $true
  } else {
    Write-Log ("FAIL: telegram notify did not confirm — " + ($notifyText.Trim() -replace "\s+", " "))
  }
} else {
  Write-Log "FAIL: send-telegram-notification.ps1 not found at $notifyPath"
}

if ($notifySucceeded) {
  Write-Log "ALERT sent with $($problems.Count) problem(s)"
} else {
  Write-Log "ALERT NOT sent (delivery unconfirmed) with $($problems.Count) problem(s)"
}

exit 1
