"use strict";
// عامل الطباعة الآلية لفواتير الإداري (A4 للجملة + 80mm للمفرق) — تحضير، المرحلة A (2026-12-05).
// لا يعمل قبل موافقة المالك: لا مهمة مسجّلة، وقسم print في edari-odbc.mapping.json فارغ عمداً (PRINT_UNMAPPED).
//
// دورة واحدة:
//   0. قسم print مثبت؟ وإلا PRINT_UNMAPPED ولا شيء آخر (--mapping <ملف مرشّح> للمعاينة والاختبار فقط).
//   1. ملف الأوضاع المحلي (fail closed للإداري): print_auto = edari وإلا idle بلا أي اتصال بالإداري، وcutoverAt إلزامي.
//   2. سجل الطباعة المحلي: أي سطر «dispatching» من دورة انقطعت = in_doubt، لا يُعاد تلقائياً أبداً (قد يكون الورق خرج).
//   3. لقطة جديدة (edari-snapshot.ps1: تزايدية كل دورة، ومرور كامل دوري يكشف الحذف) ← edari-sync-state:
//      أول تشغيل = خط أساس فقط، لا طباعة لأي فاتورة تاريخية.
//   4. لكل فاتورة بيع «مضافة»: emissionDecision (منقولة / قبل التحويل / بلا تحويل ⇒ مكتومة) ← الرسم بنفس دالة
//      المعاينة (renderDocuments) ← هدف القناة (جملة A4، مفرق 80mm) ← دفتر المُصدِرات (claim ثم begin_effect)
//      ← سطر «dispatching» محفوظ ذرّياً ← الإرسال للطابعة ← «printed» أو «failed» ← finish.
//   5. المعدّلة لا تُطبع آلياً أبداً (لإعادة الطباعة اليدوية)، والمحذوفة تُسجَّل فقط.
//   6. حفظ حالة المزامنة بعد سجل الطباعة: انقطاع قبلها يعيد اكتشاف الفاتورة، وسجل الطباعة يمنع تكرارها.
//
// الطباعة الفعلية تحتاج الشروط كلها معاً، وإلا تُكتب الملفات المرسومة في مجلد out فقط (تشغيل جاف):
//   --print  +  ملف <state-dir>\print-enabled.flag  +  دفتر المُصدِرات بوضع enforce (الطريق الوحيد الذي يفحص
//   أوضاع Supabase: claim يرفض إن لم يكن print_auto/invoices على الإداري في Supabase). تعذّر الوصول للدفتر ⇒ لا طباعة
//   الآن (تأجيل وإعادة محاولة)، خلافاً لعامل الأمين: مسار جديد قبل التحويل يفشل مغلقاً.
//
//   node accounting-provider/workers/edari-autoprint.js --config <json> [--state-dir <dir>] [--mapping <json>]
//        [--modes <modes.json>] [--print]
//   البيئة (للدفتر فقط، enforce): TOBACCO_SUPABASE_PUBLIC_KEY، ACCOUNTING_WORKER_EMAIL، ACCOUNTING_WORKER_PASSWORD.

const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { createReceiptStream, StreamError } = require("./receipt-stream-client");
const { createReceiptLink, LinkError } = require("./receipt-link");
const { createDirectReceiptSender } = require("./receipt-direct-ssh");
const { assertPrintMapping, buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source");
const { emissionDecision, accountingDocKey, fingerprint } = require("../lib/canonical-invoice");
const { loadModes, roleFor, DEFAULT_PATH: MODES_PATH } = require("../lib/local-modes");
const { createWorkerGate, loadEdariAccess } = require("../lib/worker-gate");
const { loadState, saveState, advance } = require("./edari-sync-state");
const { activeAlias, activeMappingFile, BARE_ID_YEAR, requireActiveAlias, yearStateDir } = require("../lib/fiscal-year");
const { renderDocuments, readNoBalanceParties } = require("./edari-print-preview");
const { unverifiedAlert } = require("../lib/invoice-balance");

// صفّ تنبيهات «تعذّر التحقق من الرصيد» للمالك: سطر JSON لكل تنبيه، يرسله غلاف PowerShell بعد الدورة
// (send-telegram-notification.ps1، تكرار مكبوح لكل حساب) ثم يحذف الملف. فشل الكتابة لا يوقف الطباعة.
const BALANCE_ALERTS_FILE = "balance-alerts.jsonl";
function queueBalanceAlert(stateDir, alert) {
  try { fs.appendFileSync(path.join(stateDir, BALANCE_ALERTS_FILE), `${JSON.stringify(alert)}\n`, "utf8"); } catch { /* السجل يحمل السبب */ }
}

const REPO = path.join(__dirname, "..", "..");
const DEFAULT_STATE_DIR = path.join(process.env.ProgramData || "C:\\ProgramData", "OZK-TOBACCO", "EdariAutoPrint");
const FLAG_NAME = "print-enabled.flag";
const LOG_SCHEMA = "ozk.edari-autoprint-log.v1";
const TARGETS = Object.freeze(["a4", "receipt", "none"]);
const DEFAULT_TARGETS = Object.freeze({ wholesale: "a4", retail: "receipt" });

// أسباب «لا» من الدفتر: مؤقتة ⇒ تأجيل وإعادة في الدورة التالية؛ غير محسومة ⇒ in_doubt للمصالحة اليدوية؛ غير ذلك ⇒ تخطٍّ نهائي.
const DEFER_REASONS = new Set(["ledger_unreachable", "in_progress", "retry", "in_progress_other_provider"]);
// صفوف سجل الطباعة التي تحمل مطالبة قائمة في الدفتر (أُرسلت أو بقيت معلّقة): وحدها تُعدّ «صاحبة» المفتاح المحاسبي.
const LEDGER_HOLDER_STATES = new Set(["printed", "in_doubt", "dispatching"]);
const DOUBT_REASONS = new Set(["in_doubt", "claim_stale", "effect_already_started", "already_claimed"]);

const emptyLog = () => ({ schema: LOG_SCHEMA, entries: {} });

// سجل غائب = فارغ. سجل تالف = رفض الدورة كلها: بلا سجل موثوق لا يُعرف ما طُبع، فلا طباعة.
function loadPrintLog(file) {
  if (!fs.existsSync(file)) return emptyLog();
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!s || s.schema !== LOG_SCHEMA || typeof s.entries !== "object" || s.entries === null) throw new Error("print log: bad file");
  return s;
}

function bump(map, key) { map[key] = (map[key] || 0) + 1; }

function validateTargets(t) {
  const targets = { ...DEFAULT_TARGETS, ...t };
  for (const [k, v] of Object.entries(targets)) if (!TARGETS.includes(v)) throw new Error(`targets.${k} must be one of ${TARGETS}`);
  return targets;
}

const pendingRetry = (e) => e.state === "failed" || e.state === "deferred";

// خطة القراءة لهذه الدورة (مصدر واحد للعامل ولمراقب -Watch الذي يقرأ اللقطة مسبقاً باتصاله المفتوح):
// أول تشغيل ⇒ خط أساس؛ محاولة معلّقة أو مرور 10 دقائق ⇒ مرور كامل (يكشف الحذف)؛ المؤشر = مؤشر المزامنة،
// أو أقدم مؤشر لفاتورة تنتظر الترحيل (ما لم تتجاوز مهلتها فتُترك للطباعة اليدوية في الدورة نفسها).
function snapshotPlan({ sync, printLog, printEnabled, now, fullPassMinutes = 10, awaitingPostDays = 3 }) {
  const t = now.getTime();
  const retryPending = Boolean(printEnabled) && Object.values(printLog.entries).some(pendingRetry);
  const lastFull = Date.parse(printLog.lastFullPassAt || 0);
  const fullPass = !sync.baselinedAt || retryPending || !(t - lastFull < fullPassMinutes * 60000);
  let cursor = sync.cursor || null;
  for (const w of Object.values(printLog.awaitingPost || {})) {
    if (!(t - Date.parse(w.firstSeenAt || 0) <= awaitingPostDays * 86400000)) continue;
    if (w.sinceCursor && cursor && Date.parse(w.sinceCursor) < Date.parse(cursor)) cursor = w.sinceCursor;
  }
  return { baseline: !sync.baselinedAt, cursor, fullPass, retryPending };
}

// لحظة بدء عملية node نفسها (قبل تحميل أي وحدة): تفصل «بدء العملية» عن «التنفيذ» في القياس.
const PROCESS_STARTED_MS = Math.round(Date.now() - process.uptime() * 1000);

// م0 (قياس فقط، لا يدخل أي قرار طباعة): تحليل مسار الفاتورة الحرج إلى مراحل لا تتداخل، مجموعها يساوي الزمن الكلي
// من لحظة رؤية المراقب للحفظ حتى تأكيد الطابور. أي فرق لا تفسّره حدود القياس يذهب إلى حقل «غير منسوب» صريح
// بدل أن يُخفى أو يُحسب مرتين. المراحل المتداخلة (الـssh داخل PowerShell، والتصيير داخل انتظار الخادم) تُطرح من
// حاضنتها: coldStartMs = ما يتكرر لكل فاتورة بلا عمل فعلي (بدء node وتسجيل الدخول وبدء PowerShell ومصافحة ssh
// وبدء الخادم)، وworkMs = العمل الفعلي (القراءة والمطالبة والتصيير ومراقبة الطابور).
function receiptPhases({ detectedAtMs, startup, snapshotMs, claimStartMs, claimEndMs, claimRpcs, sendStartMs, sendEndMs, remote, printedAtMs }) {
  const num = (v) => (Number.isFinite(v) ? v : null);
  const d = (a, c) => (Number.isFinite(a) && Number.isFinite(c) ? c - a : null);
  const r = remote || {};
  const sshRound = num(r.sshRoundTripMs), serveWait = num(r.serveWaitMs), render = num(r.renderMs), watch = num(r.watchMs);
  const st = startup || {};
  const signIn = num(st.signInMs);
  const snap = num(snapshotMs);
  const preClaimTotal = d(st.mainAtMs, claimStartMs);
  const sendTotal = d(sendStartMs, sendEndMs);
  const phases = {
    detectToProcessStartMs: d(detectedAtMs, st.processStartedAtMs),
    nodeBootMs: d(st.processStartedAtMs, st.mainAtMs),
    signInMs: signIn,
    snapshotMs: snap,
    preClaimOtherMs: preClaimTotal === null ? null : preClaimTotal - (signIn || 0) - (snap || 0),
    claimMs: d(claimStartMs, claimEndMs),
    claimRpcs: Array.isArray(claimRpcs) && claimRpcs.length ? claimRpcs : undefined,
    claimToSendMs: d(claimEndMs, sendStartMs),
    powershellSpawnMs: sendTotal === null || sshRound === null ? null : sendTotal - sshRound,
    sshHandshakeAndServeStartMs: sshRound === null || serveWait === null ? null : sshRound - serveWait,
    serveOtherMs: serveWait === null ? null : serveWait - (render || 0) - (watch || 0),
    renderMs: render,
    queueWatchMs: watch,
    afterSendMs: d(sendEndMs, printedAtMs),
  };
  const known = Object.entries(phases).filter(([k, v]) => k !== "claimRpcs" && Number.isFinite(v)).reduce((a, [, v]) => a + v, 0);
  const total = d(detectedAtMs, printedAtMs);
  const coldStartMs = [phases.nodeBootMs, phases.signInMs, phases.powershellSpawnMs, phases.sshHandshakeAndServeStartMs].filter(Number.isFinite).reduce((a, v) => a + v, 0);
  const workMs = [phases.snapshotMs, phases.claimMs, phases.renderMs, phases.queueWatchMs, phases.serveOtherMs].filter(Number.isFinite).reduce((a, v) => a + v, 0);
  return { ...phases, totalFromDetectMs: total, coldStartMs, workMs, unattributedMs: total === null ? null : total - known };
}

// يلفّ rpc لتسجيل زمن كل استدعاء ضمن مصفوفة (للقياس فقط؛ يمرّر النتيجة والخطأ كما هما).
function timedRpc(rpc, log) {
  if (typeof rpc !== "function") return rpc;
  return async (name, args) => {
    const t = Date.now();
    try { return await rpc(name, args); } finally { log.push({ name, ms: Date.now() - t }); }
  };
}

// القياس فقط (لا يدخل أي قرار طباعة).
function printTimings(e, { detectedAt, cycle, claimMs, dispatchMs, phasesInput }) {
  return {
    phases: phasesInput ? receiptPhases({ ...phasesInput, detectedAtMs: Date.parse(detectedAt || ""), printedAtMs: Date.parse(e.printedAt || "") }) : undefined,
    savedAt: e.savedAt || null, savedCompleteAt: e.savedCompleteAt || null, detectedAt: detectedAt || null, snapshotMs: cycle.snapshotMs ?? null,
    snapshotSource: cycle.snapshotSource || null, claimMs, dispatchMs,
    fromSaveStartMs: sinceMs(e.savedAt, e.printedAt), fromSaveCompleteMs: sinceMs(e.savedCompleteAt, e.printedAt), fromDetectMs: sinceMs(detectedAt, e.printedAt),
    remote: e.job && e.job.timing ? e.job.timing : undefined,
  };
}

// رقم فاتورة أعاد الإداري استعماله (قرار المالك 2026-12-12 بعد 13824 = 7238): الدفتر يرفض المفتاح المحاسبي
// (نوع+قناة+رقم+تاريخ) لأن مستنداً آخر من الإداري طُبع به (doc_key_conflict). هوية المستند معرّفه
// الداخلي لا رقمه (قرار المالك 2026-12-30)، سواء حُذف صاحب الرقم أو بقي. يُسمح بالطباعة فقط إن:
//   * صاحب المفتاح سطر معروف في سجل الطباعة نفسه، بمعرّف داخلي مختلف (هوية مختلفة)، وحمل مطالبة في الدفتر؛ و
//   * محتواها (بصمة الفاتورة المحاسبية) يختلف عن المحذوفة: المحتوى نفسه بمعرّف جديد = البيعة نفسها أُعيد إدراجها ⇒ حجب.
// عندها تُطالَب الفاتورة الجديدة بمفتاح مميَّز بمعرّفها (<المفتاح>~<المعرّف>، اصطلاح distinct_document نفسه)، فلا يُمسّ
// سطر الدفتر القديم ولا سجل الطباعة التاريخي، ويبقى منع التكرار بمعرّف المستند كما هو. صاحب المفتاح مجهول ⇒ الحجب كما هو
// والطباعة يدوية.
// المفتاح المحاسبي الأصلي بلا لاحقة «~<المعرّف>»: بديل طُبع سابقاً بمفتاح مميَّز (A حُذفت ⇒ B طُبعت) يبقى صاحباً للرقم
// نفسه، فيدخل فحص الوجود والبصمة لأي بديل لاحق (Codex P2 على #509: B حُذفت وأُعيد إدراجها C بالمحتوى نفسه).
const baseDocKey = (k) => String(k).trim().toLowerCase().split("~")[0];

function reusedNumberDecision(e, printLog) {
  const key = baseDocKey(e.ledgerDoc.docKey);
  const id = (x) => String(x).trim().toLowerCase();
  const holders = Object.values(printLog.entries).filter((x) => x !== e && x.ledgerDoc && LEDGER_HOLDER_STATES.has(x.state)
    && baseDocKey(x.ledgerDoc.docKey) === key && id(x.docId) !== id(e.docId));
  const previous = holders.map((x) => ({ docId: x.docId, number: x.number }));
  if (!holders.length) return { decision: "blocked", reason: "doc_key_conflict_unknown_holder", previous };
  // المحتوى نفسه بمعرّف جديد (حذف وإعادة إدراج للبيعة نفسها) ليس بيعة جديدة ⇒ لا ورق ثانٍ.
  const fp = e.ledgerDoc.fingerprint;
  if (fp && holders.some((x) => x.ledgerDoc.fingerprint === fp)) return { decision: "blocked", reason: "doc_key_reuse_same_content", previous };
  return { decision: "distinct", reason: "other_document", docKey: `${key}~${id(e.docId)}`.slice(0, 200), previous };
}

// المطالبة بالدفتر، ومع doc_key_conflict يُحسم «رقم أُعيد استعماله» بـreusedNumberDecision (مطالبة ثانية بمفتاح مميَّز أو رفض).
async function claimAllowingReusedNumber({ gate, key, e, printLog, report, at }) {
  const claim = await gate.claim(e.ledgerDoc);
  if (claim.emit || claim.reason !== "doc_key_conflict") return claim;
  const reuse = reusedNumberDecision(e, printLog);
  e.numberReuse = { decision: reuse.decision, reason: reuse.reason, previous: reuse.previous, at };
  report.numberReuse.push({ key, number: e.number, decision: reuse.decision, reason: reuse.reason, previous: reuse.previous });
  if (reuse.decision !== "distinct") return { emit: false, reason: reuse.reason, token: null };
  e.ledgerDoc = { ...e.ledgerDoc, docKey: reuse.docKey };
  return gate.claim(e.ledgerDoc);
}

const reuseSummary = (list) => (list && list.length ? list.map((x) => ({ number: x.number, decision: x.decision, reason: x.reason })) : undefined);

const sinceMs = (a, b) => { const x = Date.parse(a), y = Date.parse(b); return Number.isFinite(x) && Number.isFinite(y) ? y - x : null; };

// deps:
//   mapping, modesLoaded ({state, modes}), edariAccess, takeSnapshot({ baseline, cursor, fullPass }) ⇒ { raw, ref, cleanup? },
//   stateDir, printRequested, ledgerMode, rpc, dispatch { a4(artifact, meta), receipt(artifact, meta) },
//   noBalance (Set|null), retailSypRateFallback, targets, fullPassMinutes, maxAttempts, retryWindowMinutes, now(), log(),
//   detectedAt (ISO: لحظة رأى المراقب الحفظ، للقياس فقط)
// حارس التقادم (قرار المالك 2026-12-10 19:05Z بعد نافذة 19:01Z التي طبعت 7229 المحفوظة والمراقب متوقف):
//   * بداية الحفظ = أقدم DtCreated بين أسطر الفاتورة (createdAt)، واكتماله = أحدث DtCreated/DtModified (updatedAt).
//   * فاتورة بدأ حفظها قبل بدء نافذة التشغيل (windowStart = لحظة إقلاع المراقب) ⇒ لا ورق تلقائي مهما كان عمرها.
//   * اكتمل حفظها قبل أكثر من maxSaveAgeMinutes من هذه الدورة (تأخّر/انقطاع) ⇒ لا ورق تلقائي.
//   * لا وقت مقروء، أو لا windowStart ⇒ لا ورق (fail closed). كلها تُترك لإعادة الطباعة اليدوية.
const DEFAULT_MAX_SAVE_AGE_MINUTES = 5;
function staleSave(c, at, { windowStart = null, maxMinutes = DEFAULT_MAX_SAVE_AGE_MINUTES } = {}) {
  const limit = Number.isFinite(Number(maxMinutes)) && Number(maxMinutes) > 0 ? Math.min(Number(maxMinutes), 60) : DEFAULT_MAX_SAVE_AGE_MINUTES;
  const start = Date.parse(c.createdAt || "");
  const done = Date.parse(c.updatedAt || c.createdAt || "");
  if (!Number.isFinite(start) || !Number.isFinite(done)) return "stale_unknown_save_time";
  const ws = Date.parse(windowStart || "");
  if (!Number.isFinite(ws)) return "stale_no_window_start";
  if (start < ws) return "stale_saved_before_window";
  if (at.getTime() - done > limit * 60000) return "stale_saved_too_long_ago";
  return null;
}

async function runCycle(deps) {
  const {
    startup = null, rpcLog = [], mapping, modesLoaded, edariAccess = null, takeSnapshot, stateDir, printRequested = false, ledgerMode = "off", ledgerMergedClaim = false, rpc = null,
    dispatch = {}, noBalance = null, retailSypRateFallback = null, fullPassMinutes = 10, maxAttempts = 3, retryWindowMinutes = 120, awaitingPostDays = 3,
    now = () => new Date(), log = () => {}, detectedAt = null, maxSaveAgeMinutes = DEFAULT_MAX_SAVE_AGE_MINUTES, windowStart = null, fiscalYear = BARE_ID_YEAR,
  } = deps;
  const report = { status: null, timings: {}, printMode: "dry_run", dryRunReasons: [], added: 0, changed: [], deleted: [], printed: [], dryRun: [], duplicate: 0, suppressed: {}, refused: {}, refusedDocs: [], deferred: [], failed: [], inDoubt: [], abandoned: [], stale: [], numberReuse: [], balanceUnverified: [], retried: 0, skipped: {} };

  try { assertPrintMapping(mapping); } catch (err) {
    if (err.code !== "PRINT_UNMAPPED") throw err;
    return { ...report, status: "refused_print_unmapped", missing: err.missing };
  }
  const targets = validateTargets(deps.targets);
  const role = roleFor("print_auto", "edari", modesLoaded);
  if (role.role !== "produce") return { ...report, status: "idle", modesState: modesLoaded.state, role: role.role };
  const cutoverAt = modesLoaded.modes.domains.invoices.cutoverAt || modesLoaded.modes.domains.print_auto.cutoverAt || null;
  if (!cutoverAt) return { ...report, status: "idle_no_cutover" };

  const gate = createWorkerGate({ providerId: "edari", domain: "print_auto", ledgerMode, ledgerMergedClaim, rpc, log, fiscalYear, edariAccess, load: () => modesLoaded });
  const flagPresent = fs.existsSync(path.join(stateDir, FLAG_NAME));
  if (!printRequested) report.dryRunReasons.push("no_print_switch");
  if (!flagPresent) report.dryRunReasons.push("flag_absent");
  if (gate.ledgerMode !== "enforce") report.dryRunReasons.push("ledger_not_enforced");
  if (!Number.isFinite(Date.parse(windowStart || ""))) report.dryRunReasons.push("no_window_start");
  const printEnabled = report.dryRunReasons.length === 0;
  if (printEnabled) report.printMode = "print";

  // سجل الطباعة وبصماتها مفاتيحهما Seq: لكل سنة ملفاها. القفل وملف التفعيل مشتركان في stateDir.
  const yearDir = yearStateDir(stateDir, fiscalYear);
  fs.mkdirSync(yearDir, { recursive: true });
  const logFile = path.join(yearDir, "print-log.json");
  const syncFile = path.join(yearDir, "sync-state.json");
  const outDir = path.join(stateDir, "out", now().toISOString().slice(0, 10));
  const printLog = loadPrintLog(logFile);
  const persistLog = () => saveState(logFile, printLog);

  // دورة انقطعت بين «dispatching» و«printed»: لا يُعرف إن خرج الورق ⇒ in_doubt، لا إعادة تلقائية أبداً.
  let recovered = false;
  for (const [key, e] of Object.entries(printLog.entries)) {
    if (e.state === "dispatching") { e.state = "in_doubt"; e.reason = "interrupted_during_dispatch"; recovered = true; }
    if (e.state === "in_doubt" && !e.reported) { report.inDoubt.push({ key, number: e.number, reason: e.reason }); e.reported = true; recovered = true; }
  }
  if (recovered) persistLog();

  async function effect(key, e) {
    const tClaim = Date.now();
    const rpc0 = rpcLog.length;
    const claim = await claimAllowingReusedNumber({ gate, key, e, printLog, report, at: now().toISOString() });
    const claimEndMs = Date.now();
    const claimMs = claimEndMs - tClaim;
    const claimRpcs = rpcLog.slice(rpc0);
    if (!claim.emit || claim.reason === "ledger_unreachable") {
      const reason = claim.reason || "ledger_refused";
      e.lastReason = reason;
      if (DEFER_REASONS.has(reason)) { e.state = "deferred"; report.deferred.push({ key, number: e.number, reason }); }
      else if (DOUBT_REASONS.has(reason)) { e.state = "in_doubt"; e.reason = reason; e.reported = true; report.inDoubt.push({ key, number: e.number, reason }); }
      else { e.state = "skipped"; e.reason = reason; bump(report.skipped, reason); }
      if (claim.emit) await gate.finish(e.ledgerDoc, claim, false);
      persistLog();
      return;
    }
    e.state = "dispatching";
    e.attempts = (e.attempts || 0) + 1;
    e.dispatchAt = now().toISOString();
    try { persistLog(); } catch (err) {
      // لا سجل دائم ⇒ لا ورق: الإرسال بلا أثر محفوظ يعني إعادة طباعة بعد أي انقطاع.
      await gate.finish(e.ledgerDoc, claim, false);
      throw new Error(`print log not writable; nothing printed: ${err.message}`);
    }
    let ok = false;
    const tSend = Date.now();
    try {
      const fn = dispatch[e.target];
      if (typeof fn !== "function") throw new Error(`no dispatcher for ${e.target}`);
      e.job = (await fn(e.artifact, { key, number: e.number, channel: e.channel, attempt: e.attempts })) || null;
      const sendEndMs = Date.now();
      e.state = "printed";
      e.printedAt = now().toISOString();
      ok = true;
      // القياس (طلب المالك 16:09Z): من بدء الحفظ في الإداري (DtCreated) ومن لحظة رآه المراقب حتى تأكيد الطابور.
      e.timings = printTimings(e, { detectedAt, cycle: report.timings, claimMs, dispatchMs: sendEndMs - tSend,
        phasesInput: { startup, snapshotMs: report.timings.snapshotMs, claimStartMs: tClaim, claimEndMs, claimRpcs, sendStartMs: tSend, sendEndMs, remote: e.job && e.job.timing } });
      report.printed.push({ key, number: e.number, target: e.target, timings: e.timings });
    } catch (err) {
      markDispatchFailure(key, e, err, report);
    }
    persistLog();
    // أُرسلت ولم يثبت خروج الورقة: المطالبة تبقى «بدأ الأثر» بلا إنهاء ⇒ in_doubt في الدفتر أيضاً حتى مصالحة المالك.
    if (e.state !== "in_doubt") await gate.finish(e.ledgerDoc, claim, ok);
  }

  // ما فشل أو تأجّل من دورات سابقة لا يُعاد قبل قراءة الإداري الآن (مراجعة Codex على c2b227de): الملف المرسوم
  // لقطة قديمة، والفاتورة قد تكون حُذفت أو عُدّلت أو أُلغي ترحيلها بعدها. فدورة فيها محاولة معلّقة تطلب مروراً كاملاً
  // (وحده يكشف الحذف)، وتُعاد الطباعة فقط إن بقيت بصمة الفاتورة كما كانت لحظة الرسم.
  const sync = loadState(syncFile);
  const { fullPass, retryPending } = snapshotPlan({ sync, printLog, printEnabled, now: now(), fullPassMinutes, awaitingPostDays });
  // فاتورة تنتظر الترحيل: أسطرها أقدم من المؤشر الحالي، فتُقرأ الأسطر من مؤشر أول ظهورها كي تُبنى حين تُرحَّل.
  // انتظار أطول من awaitingPostDays ⇒ تُترك للطباعة اليدوية (لا قراءة موسّعة بلا نهاية).
  const awaitingNow = printLog.awaitingPost || {};
  for (const [id, w] of Object.entries(awaitingNow)) {
    if (!(now().getTime() - Date.parse(w.firstSeenAt || 0) <= awaitingPostDays * 86400000)) {
      delete awaitingNow[id];
      report.abandoned.push({ key: id, number: w.number, reason: "unposted_too_long_manual_print_needed" });
      persistLog();
    }
  }
  let readCursor = sync.cursor;
  for (const w of Object.values(awaitingNow)) {
    if (w.sinceCursor && readCursor && Date.parse(w.sinceCursor) < Date.parse(readCursor)) readCursor = w.sinceCursor;
  }
  const tSnap = Date.now();
  const snapshot = await takeSnapshot({ baseline: !sync.baselinedAt, cursor: readCursor, fullPass });
  report.timings.snapshotMs = Date.now() - tSnap;
  report.timings.snapshotSource = snapshot.source || "spawn";
  try {
    const adv = advance(sync, snapshot.raw, { now: now().toISOString() });
    if (adv.baseline) {
      saveState(syncFile, adv.state);
      printLog.lastFullPassAt = now().toISOString();
      persistLog();
      return { ...report, status: "baseline", historical: adv.historical };
    }
    if (retryPending) {
      for (const [key, e] of Object.entries(printLog.entries)) {
        if (!pendingRetry(e)) continue;
        const age = now().getTime() - Date.parse(e.firstSeenAt || 0);
        if ((e.attempts || 0) >= maxAttempts || !(age <= retryWindowMinutes * 60000) || !fs.existsSync(e.artifact)) {
          e.state = "abandoned";
          report.abandoned.push({ key, number: e.number, reason: "manual_print_needed" });
          persistLog();
          continue;
        }
        // حارس التقادم نفسه على الإعادة (مراجعة Codex على 48b5c441): محاولة فشلت أو تأجّلت ثم أُعيد تشغيل المراقب أو
        // عاد الاتصال بعد دقائق لا تُطبع إن سبق حفظها بداية هذه النافذة أو مضى على اكتماله أكثر من الحد.
        const staleRetry = staleSave({ createdAt: e.savedAt, updatedAt: e.savedCompleteAt }, now(), { windowStart, maxMinutes: maxSaveAgeMinutes });
        if (staleRetry) {
          e.state = "abandoned";
          e.reason = staleRetry;
          bump(report.skipped, staleRetry);
          report.stale.push({ docId: e.docId, number: e.number, savedAt: e.savedAt || null, savedCompleteAt: e.savedCompleteAt || null, windowStart, reason: staleRetry, action: "manual_reprint_only" });
          report.abandoned.push({ key, number: e.number, reason: `${staleRetry}_manual_print_needed` });
          persistLog();
          continue;
        }
        // لقطة غير كاملة (لا تكشف الحذف) ⇒ لا إعادة الآن ولا تُحتسب محاولة؛ النافذة الزمنية تحسم إن طال ذلك.
        if (!adv.full) { bump(report.skipped, "retry_waits_full_pass"); continue; }
        const current = adv.state.fingerprints[String(e.docId).trim()];
        if (current === undefined) {
          e.state = "cancelled";
          e.reason = "deleted_before_retry";
          report.abandoned.push({ key, number: e.number, reason: "deleted_before_retry" });
          persistLog();
          continue;
        }
        if (!e.syncFp || current !== e.syncFp) {
          // عُدّلت (أو أُلغي ترحيلها، أو سطر قديم بلا بصمة) ⇒ لا ورق من الملف القديم؛ الطباعة اليدوية من الحالية.
          e.state = "abandoned";
          e.reason = e.syncFp ? "changed_before_retry" : "no_render_fingerprint";
          report.abandoned.push({ key, number: e.number, reason: `${e.reason}_manual_print_needed` });
          persistLog();
          continue;
        }
        report.retried++;
        await effect(key, e);
      }
    }
    report.added = adv.added.length;
    report.changed = adv.changed.map((docId) => ({ docId, action: "manual_reprint_only" }));
    report.deleted = adv.deleted.map((docId) => ({ docId, action: "logged_only" }));
    // فاتورة غير مرحّلة تنتظر هنا ولا تُطبع؛ ترحيلها يغيّر بصمتها فتعود في «changed» وتُطبع حينها مرة واحدة.
    const awaiting = printLog.awaitingPost || (printLog.awaitingPost = {});
    for (const rawId of adv.deleted) {
      const id = String(rawId).trim().toLowerCase();
      if (awaiting[id]) { delete awaiting[id]; bump(report.skipped, "deleted_while_unposted"); }
    }
    const candidates = [...adv.added, ...adv.changed.filter((rawId) => awaiting[String(rawId).trim().toLowerCase()])];
    if (candidates.length) {
      const built = buildCanonicalInvoices(snapshot.raw, snapshot.ref || snapshot.raw, mapping, { retailSypRateFallback });
      const byDoc = new Map(built.printable.map((x) => [x.canonical.docId, x]));
      const refusedByDoc = new Map(built.refused.map((r) => [String(r.docId).toLowerCase(), r]));
      const suppressedByDoc = new Map(built.suppressed.map((r) => [String(r.docId).toLowerCase(), r]));
      const itemNames = new Map(((snapshot.ref || snapshot.raw).items_raw || []).map((r) => [String(r.Seq).trim().toLowerCase(), String(r.Name1 || "").trim()]));
      const itemName = (id) => itemNames.get(id);
      for (const rawId of candidates) {
        const docId = String(rawId).trim().toLowerCase();
        if (suppressedByDoc.has(docId)) { bump(report.suppressed, suppressedByDoc.get(docId).reason); continue; }
        if (refusedByDoc.has(docId)) {
          const r = refusedByDoc.get(docId);
          bump(report.refused, r.code || "OTHER");
          report.refusedDocs.push({ docId, number: r.number, code: r.code || "OTHER", reason: r.reason });
          continue;
        }
        const item = byDoc.get(docId);
        if (!item) { bump(report.skipped, "not_a_printable_sale"); continue; }
        const c = item.canonical;
        if (c.kind !== "sale") { bump(report.skipped, `${c.kind}_not_auto_printed`); continue; }
        const emission = emissionDecision(c, { activeProvider: "edari", cutoverAt });
        if (emission !== "emit") { delete awaiting[docId]; bump(report.suppressed, emission); continue; }
        if (!c.posted) {
          if (!awaiting[docId]) awaiting[docId] = { number: c.number, firstSeenAt: now().toISOString(), sinceCursor: sync.cursor };
          bump(report.skipped, "awaiting_post");
          continue;
        }
        delete awaiting[docId];
        // حارس التقادم (قرار المالك 2026-12-10 بعد نافذة 19:01Z): لا ورق تلقائي لفاتورة آخر حفظ لها أقدم من
        // maxSaveAgeMinutes لحظة هذه الدورة — مثل فاتورة حُفظت والمراقب متوقف ثم رآها عند إقلاعه. تُترك للطباعة اليدوية.
        const stale = staleSave(c, now(), { windowStart, maxMinutes: maxSaveAgeMinutes });
        if (stale) {
          bump(report.skipped, stale);
          report.stale.push({ docId: c.docId, number: c.number, savedAt: c.createdAt || null, savedCompleteAt: c.updatedAt || null, windowStart, reason: stale, action: "manual_reprint_only" });
          continue;
        }
        const target = targets[c.channel] || "none";
        if (target === "none") { bump(report.skipped, `no_target_${c.channel}`); continue; }
        if (printLog.entries[c.key]) { report.duplicate++; continue; }
        const docs = renderDocuments(item, { itemName, noBalance, requireProof: true });
        // زبون فعلي تعذّر إثبات رصيده (طلب عمر 2026-12-15، البند 9): الإيصال يحمل عبارة «تعذّر التحقق» بلا رقم،
        // ويُسجَّل السبب ويُصفّ تنبيه للمالك (balance-alerts.jsonl يرسله run-edari-autoprint.ps1 بعد الدورة).
        if (docs.balance && docs.balance.unverified) {
          const alert = unverifiedAlert(item, docs.balance, { path: "autoprint" });
          report.balanceUnverified.push(alert);
          log(`balance unverified: invoice ${c.number} party ${alert.partySeq} reason ${alert.reason}`);
          if (printEnabled) queueBalanceAlert(stateDir, alert);
        }
        fs.mkdirSync(path.join(outDir, target), { recursive: true });
        const artifact = target === "a4" ? path.join(outDir, "a4", `${docs.fileBase}.html`) : path.join(outDir, "receipt", `${docs.fileBase}.json`);
        fs.writeFileSync(artifact, target === "a4" ? docs.a4Html : JSON.stringify(docs.receipt, null, 1));
        if (!printEnabled) { report.dryRun.push({ key: c.key, number: c.number, target, artifact }); continue; }
        const e = {
          docId: c.docId, number: c.number, channel: c.channel, target, artifact, firstSeenAt: now().toISOString(), attempts: 0, savedAt: c.createdAt || null, savedCompleteAt: c.updatedAt || null,
          // بصمة المزامنة لحظة الرسم: أي إعادة لاحقة تشترط بقاءها كما هي (لا ورق لفاتورة حُذفت أو تغيّرت بعد الرسم).
          syncFp: adv.state.fingerprints[String(c.docId).trim()] || null,
          sypRateSource: item.sypRate ? item.sypRate.source : undefined,
          ledgerDoc: { docType: "invoice", docId: c.docId, docKey: accountingDocKey(c), docDate: c.date, createdAt: c.createdAt, migrated: c.migratedFromAmeen, fingerprint: fingerprint(c) },
        };
        printLog.entries[c.key] = e;
        await effect(c.key, e);
      }
    }
    if (adv.full) printLog.lastFullPassAt = now().toISOString();
    persistLog();
    // بعد سجل الطباعة دائماً: انقطاع قبل هذا السطر يعيد «مضافة» في الدورة التالية، والسجل يمنع تكرارها.
    saveState(syncFile, adv.state);
  } finally {
    if (typeof snapshot.cleanup === "function") snapshot.cleanup();
  }
  report.status = "ok";
  return report;
}

// ---- مكوّنات حقيقية (Windows) — لا تُستدعى في الاختبارات ----------------------------------------------

// ledger_raw: لإثبات رصيد كل فاتورة عند سندها (adapters/edari-odbc/ledger-running.js)، لا رصيد البطاقة «الآن».
// التسريع (طلب المالك 2026-12-10 16:09Z): الدورات تقرأ بملف التعريف autoprint (tools/edari-read/edari-autoprint-snapshot.ps1)
// الفواتير المتغيرة وحدها وموادها وحسابات زبائنها وكل قيود حسابات أولئك الزبائن (الإثبات يحتاج تاريخ الحساب كاملاً)،
// بأسماء الملفات نفسها أدناه، فالبناء والإثبات ومنع التكرار لا تتغيّر. يُستثنى من القيود فقط حسابات «بلا رصيد»
// (no-balance-parties.json) لأن رصيدها لا يُطبع أصلاً. خط الأساس يبقى كما هو.
const INCREMENTAL_QUERIES = ["lines_watermark", "invoice_heads_changed", "invoice_lines_changed", "items_raw", "accounts_raw", "ledger_raw", "currency_rates"];
const FULL_QUERIES = ["lines_watermark", "invoice_heads_raw", "invoice_fingerprint", "invoice_lines_changed", "items_raw", "accounts_raw", "ledger_raw", "currency_rates"];
const BASELINE_QUERIES = ["lines_watermark", "invoice_heads_raw", "invoice_fingerprint"];
const PRETAKEN_MAX_AGE_MS = 120000;

// لقطة قرأها مراقب -Watch مسبقاً باتصاله المفتوح (بلا تشغيل PowerShell جديد ولا اتصال جديد). تُقبل فقط إن طابقت
// خطة هذه الدورة تماماً (نفس المؤشر ونوع المرور وقائمة الاستثناء) وكانت حديثة وداخل مجلد اللقطات؛ وإلا تُحذف
// وتُقرأ لقطة جديدة كالمعتاد. السبب يُسجَّل ولا يوقف الدورة.
function acceptPreTaken(dir, { outRoot, plan, skip, now = Date.now(), loadSnapshot }) {
  const why = (() => {
    if (path.resolve(path.dirname(dir)) !== path.resolve(outRoot)) return "outside_snapshot_root";
    let m;
    try { m = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8").replace(/^\uFEFF/, "")); } catch { return "manifest_unreadable"; }
    if (m.profile !== "autoprint") return "wrong_profile";
    let p;
    try { p = JSON.parse(m.plan || "null"); } catch { return "plan_unreadable"; }
    if (!p || p.baseline !== false || p.cursor !== plan.cursor || p.fullPass !== plan.fullPass || m.fullPass !== plan.fullPass) return "plan_mismatch";
    const want = [...skip].map(String).sort().join(",");
    const got = (Array.isArray(m.skipLedgerAccounts) ? m.skipLedgerAccounts : [m.skipLedgerAccounts]).filter((x) => x !== null && x !== undefined && x !== "").map(String).sort().join(",");
    if (want !== got) return "skip_list_mismatch";
    const finished = Date.parse(m.finishedAt || "");
    if (!Number.isFinite(finished) || now - finished > PRETAKEN_MAX_AGE_MS || finished - now > 5000) return "stale";
    return null;
  })();
  if (why) return { ok: false, why };
  return { ok: true, raw: loadSnapshot(dir).raw };
}

function createSnapshotTaker({ alias, outRoot, run = spawnSync, skipLedgerAccounts = null, preTakenDir = null, log = () => {}, loadSnapshot = null }) {
  if (!/^[A-Za-z0-9_]{1,60}$/.test(String(alias || ""))) throw new Error("bad alias");
  const script = path.join(REPO, "tools", "edari-read", "edari-snapshot.ps1");
  const load = loadSnapshot || require("./edari-shadow-sync").loadSnapshot;
  const skip = [...(skipLedgerAccounts || [])].map(String);
  if (skip.some((x) => !/^\d+$/.test(x))) throw new Error("skipLedgerAccounts: Edari Seq numbers only");
  const removeDir = (dir) => () => fs.rmSync(dir, { recursive: true, force: true });
  return async ({ baseline, cursor, fullPass }) => {
    if (preTakenDir) {
      const pre = preTakenDir;
      preTakenDir = null; // مرة واحدة فقط
      if (!baseline) {
        let verdict;
        try { verdict = acceptPreTaken(pre, { outRoot, plan: { cursor, fullPass }, skip, loadSnapshot: load }); }
        catch (err) { verdict = { ok: false, why: `load_failed ${String(err.message).slice(0, 80)}` }; }
        if (verdict.ok) return { raw: verdict.raw, ref: verdict.raw, source: "watcher", cleanup: removeDir(pre) };
        log(`pre-taken snapshot not used: ${verdict.why}`);
      }
      // اللقطة تحمل أسماء وأرصدة: لا تبقى على القرص إن لم تُستعمل.
      if (path.resolve(path.dirname(pre)) === path.resolve(outRoot)) fs.rmSync(pre, { recursive: true, force: true });
    }
    const args = ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Alias", alias, "-OutRoot", outRoot];
    if (baseline) args.push("-Query", BASELINE_QUERIES.join(","), "-Profile", "fingerprint");
    else {
      args.push("-Profile", "autoprint", "-Since", String(cursor));
      if (fullPass) args.push("-FullPass");
      if (skip.length) args.push("-SkipLedgerAccounts", skip.join(","));
    }
    const r = run("powershell.exe", args, { encoding: "utf8", maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    if (r.error) throw r.error;
    if (r.status !== 0) throw new Error(`edari snapshot failed: ${String(r.stderr || r.stdout).slice(0, 400)}`);
    const dir = String(r.stdout).trim().split(/\r?\n/).pop();
    if (!dir || path.resolve(path.dirname(dir)) !== path.resolve(outRoot)) throw new Error("edari snapshot: unexpected output folder");
    const { raw } = load(dir);
    // اللقطة تحمل أسماء وأرصدة: لا تبقى على القرص بعد الدورة.
    return { raw, ref: raw, source: "spawn", cleanup: removeDir(dir) };
  };
}

// A4: نفس محوّل PDF وطابعة Canon عبر SumatraPDF في أداة A4 اليدوية (tools/manual-a4-print/server.js)، مع فحص
// جاهزية الطابعة قبل كل إرسال (لا طابعة افتراضية، لا منفذ RDP). 80mm: Send-OzkReceiptToPrinter من الرسّام الحي
// (ozk-print-bridge/live-renderer) عبر tools/edari-read/print-edari-receipt.ps1، والرسّام نفسه يقصر الطابعة على XPRINTER.
function createRealDispatch(cfg, run = spawnSync) {
  const out = {};
  if (cfg.a4 && cfg.a4.printerName) {
    const manual = require(path.join(REPO, "tools", "manual-a4-print", "server.js"));
    const { paperFor } = require(path.join(REPO, "tools", "manual-a4-print", "lib", "paper.js"));
    const a4cfg = { printerName: cfg.a4.printerName, sumatraPath: cfg.a4.sumatraPath, browserPath: cfg.a4.browserPath, printerHost: cfg.a4.printerHost || "", printerHostPort: cfg.a4.printerHostPort || 631 };
    const renderer = manual.createRenderer(a4cfg);
    const printer = manual.createPrinter(a4cfg);
    out.a4 = async (artifact) => {
      const paper = paperFor("A4");
      const pdf = artifact.replace(/\.html$/i, ".pdf");
      const r = await renderer.render(fs.readFileSync(artifact, "utf8"), paper, pdf);
      if (!r.fontOk) throw new Error("official font not loaded; not printed");
      const p = printer.probe();
      if (p.state !== "ready") throw new Error(`printer not ready: ${p.state} ${p.reason || ""}`);
      printer.send(pdf, paper, 1);
      return { pages: r.pages, printer: cfg.a4.printerName };
    };
    out.close = () => renderer.close();
  }
  if (cfg.receipt && cfg.receipt.dispatch === "remote") {
    out.receipt = createRemoteReceiptDispatch(cfg.receipt, run);
  } else if (cfg.receipt && cfg.receipt.printerName) {
    const script = path.join(REPO, "tools", "edari-read", "print-edari-receipt.ps1");
    out.receipt = async (artifact) => {
      const r = run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-ReceiptPath", artifact, "-PrinterName", cfg.receipt.printerName, "-ConfirmPhysicalPrint"], { encoding: "utf8", timeout: 60000, windowsHide: true });
      if (r.error) throw r.error;
      if (r.status !== 0) throw new Error(`receipt print failed: ${String(r.stderr || r.stdout).slice(0, 300)}`);
      return { printer: cfg.receipt.printerName, out: String(r.stdout).trim().slice(-200) };
    };
  }
  return out;
}

// 80mm عند المحاسب (قرار المالك 2026-12-10 13:33Z: الإيصال يخرج على XPRINTER الموصولة بجهاز المحاسب OZKUSER، لا على
// OZK2026). الإيصال يُرسم هنا (خادم الإداري) ويُرسل نموذجه الجاهز عبر قناة إعادة طباعة الكاشير المجرّبة:
// cashier-reprint.ps1 -Mode SendReceipt (ssh مقيّد بحساب ozk-reprint-svc) ← Serve ← تذكرة ← عامل الطباعة بجلسة المحاسب
// يطبعه بالرسّام المعتمد المثبّت ببصمته ويراقب طابور Windows.
// النجاح = تأكيد أن المهمة غادرت الطابور بلا خطأ (spooler_completed). رفض مؤكد قبل الطابور ⇒ خطأ عادي (إعادة لاحقة).
// أي شيء آخر (أُرسل ولم يُؤكَّد، عالقة، خطأ طابعة، انقطع الرد) ⇒ inDoubt: لا إعادة تلقائية.
const REMOTE_NOT_SENT = new Set(["failed", "not_received", "expired", "agent_unavailable", "blocked", "busy", "rejected", "not_supported", "invalid_input"]);

function receiptRequestId(key, attempt) {
  const h = crypto.createHash("sha256").update(`ozk-edari-autoprint|${key}|${attempt || 1}`).digest("hex");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function classifyRemoteReceipt(reply) {
  const status = String((reply && reply.Status) || "");
  const confirmation = String((reply && reply.Confirmation) || "");
  if (status === "sent" && confirmation === "spooler_completed") return { ok: true };
  if (REMOTE_NOT_SENT.has(status)) return { ok: false, inDoubt: false, reason: status };
  return { ok: false, inDoubt: true, reason: status === "sent" ? `sent_${confirmation || "unconfirmed"}` : (status || "no_reply") };
}

// آخر سطر JSON في مخرجات الأداة (Out-Result)، أو null.
function lastJsonLine(stdout) {
  const lines = String(stdout || "").split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
  if (!lines.length) return null;
  try { return JSON.parse(lines[lines.length - 1]); } catch { return null; }
}

// قنوات الإيصال المقيمة تعيش مع عملية --serve عبر الدورات (مفتاحها جذر أداة الكاشير).
let residentMode = false;
const sharedStreams = new Map();
// خيارات القناة من إعداد الطباعة التلقائية (receipt):
// - streamSshPath: عميل ssh للقناة وحدها (مسار مطلق لملف موجود)، والمسار الفردي يبقى على عميله كما هو. ضُبط ولم
//   يوجد ⇒ لا قناة. غائب ⇒ العميل الافتراضي كما كان.
// - streamReplySeconds: مهلة رد الإطار (افتراضياً 20 ث، 5..120) بدل مهلة المسار الفردي (180 ث) التي كانت توقف الدورة.
function streamOptionsFrom(rcfg) {
  const r = rcfg || {};
  const opts = { replyTimeoutMs: Math.max(5, Math.min(120, Number(r.streamReplySeconds) || 20)) * 1000 };
  if (r.streamSshPath !== undefined && r.streamSshPath !== null && r.streamSshPath !== "") {
    const p = String(r.streamSshPath);
    if (!path.win32.isAbsolute(p) && !path.isAbsolute(p)) return null;
    try { if (!fs.statSync(p).isFile()) return null; } catch { return null; }
    opts.sshPath = p;
  }
  return opts;
}
function sharedStreamFor(root, rcfg = null) {
  const opts = streamOptionsFrom(rcfg);
  const key = `${root}|${(opts && opts.sshPath) || ""}`;
  if (sharedStreams.has(key)) return sharedStreams.get(key);
  let st = null;
  try { st = opts ? createReceiptStream(JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8").replace(/^\uFEFF/, "")), opts) : null; }
  catch { st = null; } // إعداد غير صالح ⇒ المسار الفردي (لا يغيّر أي حماية)
  sharedStreams.set(key, st);
  return st;
}
// القناة الدائمة (receipt.link): تعيش مع عملية --serve وحدها، ويفتحها تسخين الإقلاع.
let sharedLink = null;
function openReceiptLink(rcfg, factory = createReceiptLink) {
  const c = rcfg && rcfg.link;
  if (sharedLink || !residentMode || !rcfg || rcfg.dispatch !== "remote" || !c || c.enabled !== true) return Boolean(sharedLink);
  sharedLink = factory(c, { log: (m) => console.error(m) });
  return true;
}
function closeSharedStreams() { if (sharedLink) { sharedLink.close(); sharedLink = null; } for (const st of sharedStreams.values()) if (st) st.close(); sharedStreams.clear(); }

// M2: rcfg.stream === true ⇒ قناة ssh مقيمة (أمر stream) بدل PowerShell+ssh لكل فاتورة. تفشل قبل أي كتابة ⇒ المسار الفردي؛
// تفشل بعد الكتابة ⇒ in_doubt بلا إعادة. `streamFactory` للاختبار.
function createRemoteReceiptDispatch(rcfg, run = spawnSync, streamFactory = null, directFactory = null, { link = sharedLink, sleep = (ms) => new Promise((r) => setTimeout(r, ms)) } = {}) {
  const script = path.join(REPO, "tools", "cashier-reprint", "cashier-reprint.ps1");
  const root = rcfg.cashierRoot || path.join(process.env.ProgramData || "C:\\ProgramData", "OZK", "CashierReprint");
  const timeoutMs = Math.max(30, Math.min(600, Number(rcfg.timeoutSeconds) || 240)) * 1000;
  let streamer = null;
  let streamFallbacks = 0;
  let streamRecoveries = 0;
  // receipt.directSsh === true ⇒ node يرسل بـssh مباشرة (receipt-direct-ssh.js) بدل PowerShell وسيط لكل فاتورة.
  // أي تعذّر قبل الاتصال (إعداد، ssh غير موجود، نموذج إيصال لا يجتازه) ⇒ المسار القديم كما كان، ولم يُرسل شيء.
  let direct = null;
  let directTried = false;
  let directFallbacks = 0;
  let directSends = 0;
  const getDirect = () => {
    if (direct || directTried) return direct;
    directTried = true;
    if (!rcfg || rcfg.directSsh !== true) return null;
    try { direct = directFactory ? directFactory(root) : createDirectReceiptSender(root); } catch { direct = null; directFallbacks += 1; }
    return direct;
  };
  let streamTried = false;
  const linkFallbacks = {};
  // سؤال جهاز الطابعة عن المعرّف (قراءة فقط، أمر status الفردي). null = تعذّر السؤال أو رد من جهاز آخر.
  const askStatus = (requestId) => {
    const r = run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Mode", "Status", "-Root", root, "-RequestId", requestId], { encoding: "utf8", timeout: 60000, windowsHide: true }) || {};
    if (r.error) return null;
    const reply = lastJsonLine(r.stdout) || {};
    let expected = null;
    try { expected = JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8").replace(/^\uFEFF/, "")).remoteExpectedHostName || null; } catch { expected = null; }
    return expected && reply.Host === expected ? reply : null;
  };
  // «not_received» وحده يعني يقيناً أنه لم يصل؛ أي رد آخر أو تعذّر السؤال ⇒ يبقى غير مؤكد (in_doubt) كما كان.
  const requestNeverArrived = (requestId) => (askStatus(requestId) || {}).Status === "not_received";
  // القناة الدائمة (receipt-link.js) بعد إذن الطباعة ثم انقطاعها: يُسأل الجهاز عن المعرّف مرات قليلة، ولا يُعاد
  // الإرسال أبداً مهما كان الجواب. بلا نتيجة نهائية مسجّلة هناك ⇒ in_doubt.
  const outcomeAfterGo = async (requestId) => {
    for (let i = 0; i < 3; i++) {
      await sleep(1500);
      const s = askStatus(requestId);
      if (s && s.Status && !["in_progress", "not_received", "unknown"].includes(s.Status)) return s;
    }
    return { Status: "link_unconfirmed" };
  };
  const getStreamer = () => {
    if (streamer || streamTried) return streamer;
    streamTried = true;
    if (streamFactory) { streamer = streamFactory(); return streamer; }
    // القناة المقيمة لا معنى لها في عملية تنتهي بعد دورة واحدة (وعملية ssh حيّة تمنع خروجها): تُستعمل داخل --serve وحده.
    if (rcfg.stream !== true || !residentMode) return null;
    streamer = sharedStreamFor(root, rcfg);
    return streamer;
  };
  const dispatch = async (artifact, meta = {}) => {
    if (!meta.key) throw new Error("remote receipt: invoice key required");
    const requestId = receiptRequestId(meta.key, meta.attempt);
    if (link) {
      const t0 = Date.now();
      let reply = null;
      try { reply = await link.send({ requestId, payload: fs.readFileSync(artifact) }); }
      catch (e) {
        if (!(e instanceof LinkError)) throw e; // ملف الإيصال نفسه غير مقروء: لم يُرسل شيء
        if (e.phase === "after_go") reply = await outcomeAfterGo(requestId);
        else { // لم يُؤذن بالطباعة: المسار التالي بالمعرّف نفسه
          linkFallbacks[e.reason] = (linkFallbacks[e.reason] || 0) + 1;
          console.error(`receipt link not used (${e.reason}); falling back to ssh`);
        }
      }
      if (reply) {
        const verdict = classifyRemoteReceipt(reply);
        if (verdict.ok) return { printer: "remote", host: reply.Host || null, requestId, confirmation: reply.Confirmation, timing: { viaLink: true, ...reply.Timing, sshRoundTripMs: Date.now() - t0 } };
        const err = new Error(`remote receipt ${verdict.reason}: ${String(reply.Message || "").slice(0, 200)}`);
        err.inDoubt = verdict.inDoubt;
        err.reason = verdict.reason;
        err.requestId = requestId;
        throw err;
      }
    }
    const streamer = getStreamer();
    if (streamer) {
      const t0 = Date.now();
      let reply = null;
      try {
        reply = await streamer.send({ requestId, payload: fs.readFileSync(artifact) });
      } catch (e) {
        if (!(e instanceof StreamError) || e.phase === "connect") {
          streamFallbacks += 1; // لم يُكتب شيء: المسار الفردي القديم كما كان (المعرّف نفسه، لم يصل أصلاً).
        } else if (requestNeverArrived(requestId)) {
          // كُتب الإطار ثم انقطعت القناة (وقُتل عميلها)، وجهاز الطابعة يؤكد أن المعرّف لم يصله ولا هو في طابور عامله ⇒
          // لا شيء طُبع: المسار الفردي بالمعرّف نفسه. إن وصل الإطار القديم متأخراً يرفضه الخادم كمعرّف مكرر.
          streamFallbacks += 1;
          streamRecoveries += 1;
        } else {
          const err = new Error(`remote receipt stream_${e.reason || "unconfirmed"}: ${e.message}`.slice(0, 260));
          err.inDoubt = true;
          err.reason = "stream_unconfirmed";
          err.requestId = requestId;
          throw err;
        }
      }
      if (reply) {
        const verdict = classifyRemoteReceipt(reply);
        if (verdict.ok) return { printer: "remote", host: reply.Host || null, requestId, confirmation: reply.Confirmation, timing: { ...reply.Timing, sshRoundTripMs: Date.now() - t0, viaStream: true } };
        const err = new Error(`remote receipt ${verdict.reason}: ${String(reply.Message || "").slice(0, 200)}`);
        err.inDoubt = verdict.inDoubt;
        err.reason = verdict.reason;
        err.requestId = requestId;
        throw err;
      }
    }
    const sender = getDirect();
    if (sender) {
      let reply = null;
      try { reply = sender.send(artifact, requestId); } catch { reply = null; directFallbacks += 1; } // يرمي قبل الاتصال فقط
      if (reply) {
        directSends += 1;
        const verdict = classifyRemoteReceipt(reply);
        if (verdict.ok) return { printer: "remote", host: reply.Host || null, requestId, confirmation: reply.Confirmation, timing: reply.Timing ? { ...reply.Timing, viaDirectSsh: true } : undefined };
        const err = new Error(`remote receipt ${verdict.reason}: ${String(reply.Message || "").slice(0, 200)}`);
        err.inDoubt = verdict.inDoubt;
        err.reason = verdict.reason;
        err.requestId = requestId;
        throw err;
      }
    }
    const r = run("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", script, "-Mode", "SendReceipt", "-Root", root, "-ReceiptPath", artifact, "-RequestId", requestId], { encoding: "utf8", timeout: timeoutMs, windowsHide: true }) || {};
    const reply = lastJsonLine(r.stdout) || {};
    const verdict = r.error ? { ok: false, inDoubt: true, reason: "send_process_error" } : classifyRemoteReceipt(reply);
    if (verdict.ok) return { printer: "remote", host: reply.Host || null, requestId, confirmation: reply.Confirmation, timing: reply.Timing || undefined };
    const err = new Error(`remote receipt ${verdict.reason}: ${String(reply.Message || r.stderr || "").slice(0, 200)}`);
    err.inDoubt = verdict.inDoubt;
    err.reason = verdict.reason;
    err.requestId = requestId;
    throw err;
  };
  // تسخين القناة قبل أول فاتورة (يفتح ssh ويتحقق من التحية فقط؛ لا يرسل شيئاً) وإغلاقها.
  dispatch.warm = async () => { const st = getStreamer(); if (st) { try { await st.warm(); } catch { /* يُفتح عند الحاجة */ } } };
  dispatch.close = () => { if (streamFactory && streamer) streamer.close(); };
  dispatch.streamStats = () => ({ fallbacks: streamFallbacks, recoveries: streamRecoveries, open: Boolean(streamer && streamer.isOpen()) });
  dispatch.linkStats = () => ({ ...linkFallbacks });
  dispatch.directStats = () => ({ sends: directSends, fallbacks: directFallbacks });
  return dispatch;
}

// فشل الإرسال: مؤكد قبل الطابور ⇒ failed (إعادة لاحقة بعد مرور كامل)؛ أُرسل ولم يُؤكَّد (عالقة، خطأ طابعة،
// انقطاع الرد) ⇒ in_doubt بلا إعادة تلقائية أبداً.
function markDispatchFailure(key, e, err, report) {
  e.error = String((err && err.message) || err).slice(0, 300);
  if (err && err.inDoubt) {
    e.state = "in_doubt";
    e.reason = err.reason || "print_unconfirmed";
    e.reported = true;
    report.inDoubt.push({ key, number: e.number, reason: e.reason, error: e.error });
    return;
  }
  e.state = "failed";
  report.failed.push({ key, number: e.number, error: e.error });
}

// قفل نسخة واحدة: ملف بـPID. عملية حيّة (أو EPERM = موجودة بحساب آخر) ⇒ رفض؛ قفل عملية ميتة يُستولى عليه.
function acquireLock(file) {
  for (let i = 0; i < 2; i++) {
    try {
      const fd = fs.openSync(file, "wx");
      fs.writeSync(fd, String(process.pid));
      fs.closeSync(fd);
      return () => { try { if (fs.readFileSync(file, "utf8") === String(process.pid)) fs.unlinkSync(file); } catch {} };
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
      const pid = Number(fs.readFileSync(file, "utf8"));
      let alive = false;
      try { process.kill(pid, 0); alive = true; } catch (e) { alive = e.code === "EPERM"; }
      if (alive) { const e = new Error(`another edari autoprint is running (pid ${pid})`); e.code = "LOCK_HELD"; throw e; }
      fs.unlinkSync(file);
    }
  }
  throw new Error("lock: could not acquire");
}

// --plan: خطة القراءة للدورة التالية من ملفات الحالة وحدها (لا قفل، لا كتابة، لا اتصال بالإداري).
function planOnly({ cfg, stateDir, fiscalYear = BARE_ID_YEAR, noBalance, modesFile, print, windowStart = null, fullPassMinutes = 10 }) {
  const modesLoaded = loadModes(modesFile, loadEdariAccess());
  const domains = roleFor("print_auto", "edari", modesLoaded).role === "produce" ? modesLoaded.modes.domains : null;
  const cutoverAt = domains ? (domains.invoices.cutoverAt || domains.print_auto.cutoverAt || null) : null;
  if (!cutoverAt) return { status: "plan", plan: { read: false } };
  // نفس شروط runCycle (ومنها windowStart) حتى تطابق خطة القراءة المسبقة خطة الدورة.
  const printEnabled = print && fs.existsSync(path.join(stateDir, FLAG_NAME)) && (cfg.ledgerMode || "off") === "enforce" && Number.isFinite(Date.parse(windowStart || ""));
  const sync = loadState(path.join(yearStateDir(stateDir, fiscalYear), "sync-state.json"));
  const printLog = loadPrintLog(path.join(yearStateDir(stateDir, fiscalYear), "print-log.json"));
  const p = snapshotPlan({ sync, printLog, printEnabled, now: new Date(), fullPassMinutes });
  return { status: "plan", plan: { read: !p.baseline && Boolean(p.cursor), baseline: p.baseline, cursor: p.cursor, fullPass: p.fullPass, skipLedgerAccounts: [...(noBalance || [])] } };
}

// م1: جلسة Supabase دافئة للعامل المقيم. تسجيل الدخول مرة واحدة وإعادته عند بلوغ العمر الأقصى أو عند رفض 401
// (يُرفض الطلب قبل تنفيذه فإعادته آمنة). بيانات الهوية تُقرأ مرة واحدة من البيئة ثم تُمسح منها.
function createResidentRpc({ env = process.env, signIn = (e) => require("./edari-price-live").supabaseRpcFromEnv(e), now = Date.now, maxAgeMs = 40 * 60 * 1000 } = {}) {
  let identity = null;
  if (env.TOBACCO_SUPABASE_PUBLIC_KEY) {
    identity = { SUPABASE_URL: env.SUPABASE_URL, TOBACCO_SUPABASE_PUBLIC_KEY: env.TOBACCO_SUPABASE_PUBLIC_KEY, ACCOUNTING_WORKER_EMAIL: env.ACCOUNTING_WORKER_EMAIL, ACCOUNTING_WORKER_PASSWORD: env.ACCOUNTING_WORKER_PASSWORD };
    for (const k of ["TOBACCO_SUPABASE_PUBLIC_KEY", "ACCOUNTING_WORKER_EMAIL", "ACCOUNTING_WORKER_PASSWORD"]) delete env[k];
  }
  let inner = null, last = null, signedAt = 0, pending = null;
  const fresh = async () => {
    if (!identity) throw new Error("resident worker has no identity");
    if (!pending) pending = (async () => {
      const old = last;
      inner = last = await signIn(identity); signedAt = now();
      if (old && old.signOut) old.signOut(); // الجلسة المستبدلة لا تبقى مفتوحة
    })().finally(() => { pending = null; });
    await pending;
  };
  const ensure = async () => { if (!inner || now() - signedAt > maxAgeMs) await fresh(); };
  const provider = async () => {
    await ensure();
    return async (name, args) => {
      await ensure();
      try { return await inner(name, args); }
      catch (err) {
        if (!/HTTP 401/.test(String(err && err.message))) throw err;
        inner = null; await fresh();
        return inner(name, args);
      }
    };
  };
  provider.warm = async () => { try { await ensure(); return true; } catch { return false; } };
  // اتصال HTTPS الدافئ: node يغلقه بعد ثوانٍ من الخمول، فأول طلب بعدها يدفع مصافحة جديدة (~670 بدل ~210 ms إلى
  // us-west-2، قياس 31/12). يُستدعى لحظة رؤية فاتورة جديدة، بالتوازي مع قراءتها، فتجد المطالبةُ الاتصال مفتوحاً.
  provider.touch = async (fetchImpl = globalThis.fetch) => {
    if (!identity) return;
    const base = String(identity.SUPABASE_URL || "https://dyxbirfpxeocqffnfdeb.supabase.co").replace(/\/$/, "");
    try { await (await fetchImpl(`${base}/auth/v1/health`, { headers: { apikey: identity.TOBACCO_SUPABASE_PUBLIC_KEY }, signal: AbortSignal.timeout(5000) })).text(); } catch { /* المطالبة تفتح اتصالها */ }
  };
  provider.hasIdentity = () => Boolean(identity);
  return provider;
}

// --serve: عامل مقيم يقرأ طلباً JSON في كل سطر من stdin ({id, argv} أو {op:"warm"}) وينفّذه بالتتابع بنفس main(argv)
// الذي تنفّذه العملية العادية (القفل واللقطة والخط الأساسي وسجل الطباعة والعلم تُقرأ كلها من جديد في كل دورة)،
// ويردّ بسطر JSON ({id, code, summary}). ينتهي بإغلاق stdin (موت المراقب) فلا يبقى يتيماً. الفرق الوحيد عن العملية
// العادية أن جلسة Supabase تبقى دافئة.
async function serve(input = process.stdin, output = process.stdout, { rpcProvider = createResidentRpc() } = {}) {
  const readline = require("node:readline");
  const send = (o) => output.write(JSON.stringify(o) + "\n");
  send({ ready: true, pid: process.pid, identity: rpcProvider.hasIdentity() });
  residentMode = true;
  const rl = readline.createInterface({ input, crlfDelay: Infinity });
  try {
  for await (const line of rl) {
    if (!line.trim()) continue;
    let req;
    try { req = JSON.parse(line); } catch { send({ id: null, code: 2, error: "bad request" }); continue; }
    if (req.op === "warm") {
      const ok = await rpcProvider.warm();
      // اختياري: req.config = ملف إعداد العامل ⇒ تُفتح قناة الإيصال المقيمة الآن (تحية فقط، بلا إرسال).
      let stream = null;
      let link = null;
      if (req.config) {
        try { link = openReceiptLink((JSON.parse(fs.readFileSync(req.config, "utf8").replace(/^\uFEFF/, "")) || {}).receipt); }
        catch (e) { link = false; console.error(`receipt link: off (${e.message})`); }
        try { stream = await warmReceiptStream(req.config); } catch { stream = false; }
      }
      send({ id: req.id || null, warm: ok, stream, link });
      continue;
    }
    // خطة القراءة من العملية المقيمة بدل node جديد لكل فاتورة (~0.3 ث)، ومعها إيقاظ اتصال الدفتر.
    if (req.op === "plan" && rpcProvider.touch) rpcProvider.touch();
    try {
      const r = await main(req.argv || [], { rpcProvider, requestAtMs: Date.now() });
      send({ id: req.id || null, code: r.status === "refused_print_unmapped" ? 3 : 0, summary: summary(r) });
    } catch (e) {
      send({ id: req.id || null, code: e.code === "LOCK_HELD" ? 4 : 2, error: String((e && e.message) || e).slice(0, 300) });
    }
  }
  } finally { residentMode = false; closeSharedStreams(); }
}

async function warmReceiptStream(configFile) {
  const cfg = JSON.parse(fs.readFileSync(configFile, "utf8").replace(/^\uFEFF/, ""));
  const r = cfg.receipt;
  if (!r || r.dispatch !== "remote" || r.stream !== true) return null;
  const root = r.cashierRoot || path.join(process.env.ProgramData || "C:\\ProgramData", "OZK", "CashierReprint");
  const st = sharedStreamFor(root, r);
  if (!st) return false;
  await st.warm();
  return true;
}

async function main(argv, { rpcProvider = null, requestAtMs = null } = {}) {
  const mainAtMs = requestAtMs || Date.now();
  const rpcLog = [];
  let signInMs = null;
  const arg = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const cfg = arg("config") ? JSON.parse(fs.readFileSync(arg("config"), "utf8").replace(/^\uFEFF/, "")) : {};
  const stateDir = arg("state-dir", cfg.stateDir || DEFAULT_STATE_DIR);
  const fiscalYear = requireActiveAlias(cfg.alias || activeAlias()); // سنة غير نشطة ⇒ لا لقطة ولا طباعة
  const mapping = JSON.parse(fs.readFileSync(arg("mapping", activeMappingFile()), "utf8"));
  // قرار المالك (2026-12-07): سعر ليرة المفرق من الفاتورة نفسها حصراً (عملة الليرة وسعرها في رأسها، أو البيان)،
  // بلا أي احتياطي من خارجها. إعداد يضبط retailSypRateFallback يُرفض قبل أي اتصال بدل أن يُطبع سعر غير فعلي.
  if (cfg.retailSypRateFallback) return { status: "refused_retail_syp_fallback_forbidden" };
  // قرار المالك: الحسابات النقدية تُطبع بلا أي سطر رصيد. طباعة فعلية بلا قائمتها = رفض قبل أي اتصال (7225 طُبعت برصيد).
  if (argv.includes("--print") && !cfg.noBalancePartiesFile) return { status: "refused_no_balance_parties_missing" };
  // قبل أي شيء آخر: بلا قسم print مثبت لا قفل ولا لقطة ولا اتصال.
  try { assertPrintMapping(mapping); } catch (err) { if (err.code === "PRINT_UNMAPPED") return { status: "refused_print_unmapped", missing: err.missing }; throw err; }
  const noBalance = readNoBalanceParties(cfg.noBalancePartiesFile || null);
  // المرور الكامل (~2 ث إضافية، كل 10 دقائق) يكشف الحذف ولا يلزم فاتورة جديدة: --new-invoice يؤجّله إلى أول دورة خاملة
  // (كل 30 ث)، وبحدّ أقصى ضعف المدة كي لا يؤجَّل بلا نهاية في الازدحام.
  const fullPassMinutes = (cfg.fullPassMinutes || 10) * (argv.includes("--new-invoice") ? 2 : 1);
  // --plan: خطة القراءة فقط (لا قفل، لا كتابة، لا اتصال)، كي يقرأ مراقب -Watch اللقطة باتصاله المفتوح قبل الدورة.
  // read=false ⇒ الدورة خاملة أو خط أساس، فلا قراءة مسبقة (الخمول لا يتصل بالإداري).
  if (argv.includes("--plan")) return planOnly({ cfg, stateDir, fiscalYear, noBalance, modesFile: arg("modes", MODES_PATH), print: argv.includes("--print"), windowStart: arg("window-start"), fullPassMinutes });
  fs.mkdirSync(stateDir, { recursive: true });
  const release = acquireLock(path.join(stateDir, "autoprint.lock"));
  let dispatch = {};
  try {
    const edariAccess = loadEdariAccess();
    const modesLoaded = loadModes(arg("modes", MODES_PATH), edariAccess);
    const printRequested = argv.includes("--print");
    const ledgerMode = cfg.ledgerMode || "off";
    const flagPresent = fs.existsSync(path.join(stateDir, FLAG_NAME));
    let rpc = null;
    const wantsPrint = printRequested && flagPresent && ledgerMode === "enforce" && roleFor("print_auto", "edari", modesLoaded).role === "produce";
    if (wantsPrint) {
      const tSign = Date.now();
      rpc = timedRpc(await (rpcProvider ? rpcProvider() : require("./edari-price-live").supabaseRpcFromEnv()), rpcLog);
      signInMs = Date.now() - tSign;
      dispatch = createRealDispatch(cfg);
    }
    const report = await runCycle({
      startup: { processStartedAtMs: requestAtMs || PROCESS_STARTED_MS, mainAtMs, signInMs, resident: Boolean(requestAtMs) }, rpcLog,
      mapping, modesLoaded, edariAccess, stateDir, fiscalYear, printRequested, ledgerMode, ledgerMergedClaim: cfg.ledgerMergedClaim === true, rpc, dispatch,
      takeSnapshot: createSnapshotTaker({
        alias: cfg.alias || activeAlias(), outRoot: path.join(stateDir, "snapshots"), skipLedgerAccounts: noBalance,
        preTakenDir: arg("snapshot-dir"), log: (m) => console.error(m),
      }),
      noBalance, detectedAt: arg("detected-at"), windowStart: arg("window-start"),
      retailSypRateFallback: cfg.retailSypRateFallback || null,
      targets: cfg.targets, fullPassMinutes, maxSaveAgeMinutes: cfg.maxSaveAgeMinutes,
      log: (m) => console.error(typeof m === "string" ? m : JSON.stringify(m)),
    });
    fs.writeFileSync(path.join(stateDir, "last-report.json"), JSON.stringify(report, null, 1));
    return report;
  } finally {
    if (dispatch.close) await dispatch.close().catch(() => {});
    release();
  }
}

function summary(r) {
  if (r.status === "plan") return r.plan;
  return { status: r.status, printMode: r.printMode, dryRunReasons: r.dryRunReasons, added: r.added, printed: (r.printed || []).length, dryRun: (r.dryRun || []).length, changed: (r.changed || []).length, deleted: (r.deleted || []).length, suppressed: r.suppressed, refused: r.refused, deferred: (r.deferred || []).length, failed: (r.failed || []).length, balanceUnverified: (r.balanceUnverified || []).length || undefined, inDoubt: (r.inDoubt || []).length, abandoned: (r.abandoned || []).length, stale: (r.stale || []).length, numberReuse: reuseSummary(r.numberReuse), missing: r.missing,
    snapshotMs: r.timings ? r.timings.snapshotMs : undefined, snapshotSource: r.timings ? r.timings.snapshotSource : undefined,
    timings: (r.printed || []).length ? r.printed.map((p) => ({ number: p.number, ...p.timings })) : undefined };
}

if (require.main === module && process.argv.includes("--serve")) {
  // stderr الخاص بالعامل المقيم إلى ملف (لا أنبوب يمتلئ فيعلّق العامل): تسجيل الدورة كما كان يصل إلى stderr.
  const sf = process.argv.indexOf("--stderr-file");
  if (sf >= 0 && process.argv[sf + 1]) {
    const file = process.argv[sf + 1];
    console.error = (...m) => { try { fs.appendFileSync(file, m.map((x) => (typeof x === "string" ? x : JSON.stringify(x))).join(" ") + "\n"); } catch {} };
  }
  require("./worker-rpc").thenEndSessions(serve()).then(() => process.exit(0), (e) => { console.error(e.message); process.exit(2); });
} else if (require.main === module) {
  // بعد main: القفل محرَّر والطباعة انتهت، فإنهاء الجلسة لا يؤخّر إيصالاً.
  require("./worker-rpc").thenEndSessions(main(process.argv.slice(2))).then((r) => {
    console.log(JSON.stringify(summary(r)));
    process.exit(r.status === "refused_print_unmapped" ? 3 : 0);
  }, (e) => { console.error(e.message); process.exit(e.code === "LOCK_HELD" ? 4 : 2); });
}

module.exports = {
  createResidentRpc, serve, openReceiptLink, receiptPhases, queueBalanceAlert, BALANCE_ALERTS_FILE, timedRpc, reusedNumberDecision, FLAG_NAME, LOG_SCHEMA, DEFAULT_TARGETS, INCREMENTAL_QUERIES, FULL_QUERIES, BASELINE_QUERIES, PRETAKEN_MAX_AGE_MS, DEFAULT_MAX_SAVE_AGE_MINUTES, staleSave, loadPrintLog, runCycle, snapshotPlan, acceptPreTaken, createSnapshotTaker, createRealDispatch, createRemoteReceiptDispatch, streamOptionsFrom, classifyRemoteReceipt, receiptRequestId, acquireLock, main, summary };
