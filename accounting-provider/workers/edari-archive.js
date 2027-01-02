"use strict";
// مصدر الإداري لعامل أرشفة الفواتير على Google Drive + إرسالها على تيليغرام (المرحلة A) — مسودة، غير مجدول.
//
// لا يغيّر عامل الأمين (tools/drive-invoice-archive/worker.js): ذاك يبقى كما هو ويصير idle حين يقول ملف الأوضاع
// إن الأرشفة على الإداري. هذا عامل مستقل يعيد استعمال مراحل الأمين نفسها حرفياً (store + archiver.uploadStage
// + notifyStage + reportStage + Drive + دالة Edge)، ويستبدل مرحلة «الرصد» وحدها بمصدر الإداري:
//
//   لقطة الإداري (edari-snapshot.ps1) ← edari-sync-state (ADDED/CHANGED مقابل خط الأساس) ← الفاتورة الموحّدة
//   ← فاتورة بيع جملة وحدها (قرار المالك الدائم 2026-12-12 17:31Z: فواتير المفرق لا تُرسل أبداً، لا PDF ولا نصاً) ← emissionDecision (لا منقول من الأمين،
//   لا قبل التحويل) ← ثبات stableSeconds ← PDF بالقالب الرسمي A4 ← طابور الأمين نفسه
//   ← قبل الرفع: مطالبة دفتر المُصدِرات «archive» ← رفع ← تأكيد (finish)
//   ← قبل الإرسال: مطالبة «telegram» (حين يتبع مجال telegram الإداري) ← إرسال ← تأكيد.
//
// النسخ: عامل الأمين يؤرشف الفاتورة المعدّلة نسخةً جديدة (V2) بجانب الأولى إن تغيّرت بصمتها. هنا كذلك. وتعديل مستند
// تاريخي (سابق لخط الأساس، ولو أُنشئ قبل 10/12) بعد التفعيل يُرسل «معدّلاً» V2 (قرار المالك 2026-12-13)، بشرط تغيّر
// محتواه فعلاً عن مرجع المحتوى المحفوظ مع خط الأساس (إعادة الحفظ بلا تغيير لا تُرسل)، والمنقول من الأمين ممنوع دائماً.
// الإداري يعيد إنشاء أسطر الفاتورة المعدّلة بوقت إنشاء جديد، فتعديل فاتورة تاريخية لا يجعلها «جديدة» أبداً.
//
// القالب (طلب المالك 2026-12-12): فاتورة الدولار بالقالب الرسمي نفسه لأداة A4 اليدوية — edariOriginalInvoice
// (tools/manual-a4-print/lib/edari-source.js) ثم buildInvoiceHtml بـusdDetail + flowPages: أسعار الأسطر وإجمالياتها من
// الإداري كما هي، الرصيد السابق والجديد من دفتر الإداري عند الفاتورة أو «غير متاح»، ولا رصيد للحسابات النقدية، والحسم
// السالب «تدوير». فاتورة لا تقبلها الأداة (مجموع أسطر لا يطابق الإجمالي...) لا تُرسل أيضاً.
// السندات (القبض والدفع) من workers/edari-archive-vouchers.js بتصنيف الأداة نفسها وقالبها.
// قبل الرفع: فحص المحتوى (workers/edari-archive-check.js) — الأرقام في النموذج مقابل الإداري، ثم في نص الصفحة التي
// طُبع منها الـPDF. أي فرق ⇒ لا رفع ولا إرسال لذلك المستند.
//
// اللحاق (قرار المالك 2026-12-12 16:41Z): المستندات منذ 10/12 التي لم تصل لا تُرسل آلياً أبداً (خط الأساس يجعلها
// تاريخية). --list-since يكتب قائمتها للمراجعة (قراءة فقط)، و--catch-up <ملف> يرسل أرقام الملف وحدها مرة واحدة بالترتيب.
//
// التشغيل الحقيقي (رفع أو إرسال) يتطلب الأمرين معاً: وضع العامل drive|live في الإعداد (مفتاح العامل القائم)
// وملف C:\ProgramData\OZK-TOBACCO\EdariArchive\archive-enabled.flag. غياب أيهما ⇒ dry-run (PDF محلي فقط).
//
//   node edari-archive.js --baseline --snap <لقطة full>     خط الأساس (قراءة فقط، بلا أي أثر) — قبل التحويل
//   node edari-archive.js --once --snap <لقطة> [--ref <لقطة مرجعية>]   دورة واحدة
//   node edari-archive.js --status
//   node edari-archive.js --check-modes                     هل الأرشفة على الإداري؟ (ملف الأوضاع المحلي وحده)
//   node edari-archive.js --list-since 2026-12-10 --snap <لقطة full> --out <ملف>   قائمة اللحاق (قراءة فقط)
//   node edari-archive.js --catch-up <ملف> --snap <لقطة full>   إرسال أرقام القائمة المعتمدة وحدها

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const { loadModes, roleFor, DEFAULT_PATH: MODES_PATH } = require("../lib/local-modes");
const { loadEdariAccess } = require("../lib/worker-gate");
const { createEmitterLedger, MODES: LEDGER_MODES } = require("../lib/emitter-ledger-client");
const { emissionDecision, accountingDocKey, fingerprint } = require("../lib/canonical-invoice");
const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source");
const syncState = require("./edari-sync-state");
const { activeMappingFile, BARE_ID_YEAR, scopedId, yearStateDir, requireActiveAlias } = require("../lib/fiscal-year");
const { readNoBalanceParties } = require("./edari-print-preview");
const { invoiceBalanceAt } = require("../lib/invoice-balance");
const vouchers = require("./edari-archive-vouchers");
const { invoiceExpectations, voucherExpectations, renderAndCheck } = require("./edari-archive-check");
const { loadSnapshot } = require("./edari-shadow-sync");
const { damascusDate } = require("./edari-reprint");

const DA = path.join(__dirname, "..", "..", "tools", "document-archive", "lib");
const { createStore, STATUS } = require(path.join(DA, "store"));
const { createArchiver } = require(path.join(DA, "archiver"));
const { MODES, DEFAULTS, APPROVED_ACCOUNT, BASE_DIR: DRIVE_BASE_DIR } = require(path.join(DA, "config"));
const { jobIdFor, sha256 } = require(path.join(DA, "fingerprint"));
const template = require(path.join(__dirname, "..", "..", "tools", "invoice-print", "invoice-html.js"));
const { edariOriginalInvoice } = require(path.join(__dirname, "..", "..", "tools", "manual-a4-print", "lib", "edari-source.js"));
// خيارات قالب فاتورة الدولار الرسمي (server.js في أداة A4: edariInvoiceFor، الوضع «original»).
const INVOICE_HTML_OPTIONS = Object.freeze({ usdDetail: true, flowPages: true });
// فاتورة المشتريات (طلب المالك 2026-12-19): القالب الرسمي نفسه بعنوان «فاتورة مشتريات» وصفوف حساب الطرف بحالة الرصيد.
const PURCHASE_HTML_OPTIONS = Object.freeze({ ...INVOICE_HTML_OPTIONS, purchase: true });
// مرتجع المبيعات (طلب المالك 2026-12-20): القالب نفسه بعنوان «فاتورة مرتجع مبيعات» وصفوف حساب الزبون بحالة الرصيد.
const SALE_RETURN_HTML_OPTIONS = Object.freeze({ ...INVOICE_HTML_OPTIONS, saleReturn: true });
const CATCH_UP_SCHEMA = "ozk.edari-archive-catchup.v1";
// صف النبضة في document_archive_heartbeat مفتاحه اسم الجهاز: عامل الأمين يكتب «OZK2026»، فهذا العامل يكتب
// «OZK2026-EDARI» كي لا يتناوب العاملان على الصف نفسه.
const HOST_SUFFIX = "-EDARI";

const DOC_TYPE = "wholesale_invoice"; // المجلد نفسه على Drive والنوع نفسه في جدول الأرشيف
// فواتير المشتريات (2026-12-19): نوع مستقل في Drive وتيليغرام والجدول (الهجرة 60) ومفتاح دفتر مستقل (purchase:none:…).
const PURCHASE_DOC_TYPE = "purchase_invoice";
// مرتجع المشتريات (طلب عمر 2026-12-19، المرحلة الثانية): نوع مستقل، وأثره على الطرف +1 (يعكس المشتريات).
const PURCHASE_RETURN_DOC_TYPE = "purchase_return";
const PURCHASE_KINDS = Object.freeze(["purchase", "purchase_return"]);
const isPurchaseKind = (k) => PURCHASE_KINDS.includes(k);
const PURCHASE_TYPE_BY_KIND = Object.freeze({ purchase: PURCHASE_DOC_TYPE, purchase_return: PURCHASE_RETURN_DOC_TYPE });
const KINDS_WITH_PURCHASES = Object.freeze(["sale", "sale_return", ...PURCHASE_KINDS]);
// مرتجع مبيعات الجملة (طلب المالك 2026-12-20): نوع مستقل sale_return (الهجرة المقترحة 61)، أثره على الزبون −1. مرتجع
// المفرق (دفتر 5:0) لا يُرسل أبداً كبقية المفرق (قرار المالك الدائم 2026-12-12).
const SALE_RETURN_DOC_TYPE = "sale_return";
// المستندات المفعّلة بمفتاح مستقل لكل مجموعة: خط أساس عند التفعيل (لا إرسال تاريخي)، رصيد مثبت أو حجز + تنبيه، إشعار
// إلغاء بعد الإرسال. مفتاح الحالة لكل مجموعة مستقل، فتفعيل المرتجعات لا يمسّ خط أساس المشتريات القائم.
const GATED_GROUPS = Object.freeze([
  Object.freeze({ name: "purchases", flag: "purchases", stateKey: "purchases", kinds: PURCHASE_KINDS, channel: null, event: "purchase" }),
  Object.freeze({ name: "saleReturns", flag: "saleReturns", stateKey: "saleReturns", kinds: Object.freeze(["sale_return"]), channel: "wholesale", event: "sale_return" }),
]);
const GATED_TYPE_BY_KIND = Object.freeze({ ...PURCHASE_TYPE_BY_KIND, sale_return: SALE_RETURN_DOC_TYPE });
const GATED_DOC_TYPES = Object.freeze(Object.values(GATED_TYPE_BY_KIND));
const DOC_LABELS = Object.freeze({ purchase_invoice: "فاتورة مشتريات", purchase_return: "مرتجع مشتريات", sale_return: "مرتجع مبيعات" });
const groupFor = (kind, channel) => GATED_GROUPS.find((g) => g.kinds.includes(kind) && (!g.channel || g.channel === channel)) || null;
// إشعار الإلغاء (حذف أو إلغاء ترحيل فاتورة مشتريات أُرسلت): يُعاد عرضه على المشغّل هذه المدة، ومفتاح منع التكرار على
// الخادم (notify_telegram) يمنع الرسالة الثانية؛ انقطاع الإنترنت يؤخرها ولا يضيعها.
const NOTICE_WINDOW_DAYS = 3;
const HASH_SCHEMA = "edari-canonical-v2-a4"; // v2: قالب A4 الرسمي (usdDetail + flowPages)
const VOUCHER_HASH_SCHEMA = "edari-voucher-v1";
const PROGRAM_DATA = process.env.ProgramData || process.env.PROGRAMDATA || path.join(os.homedir(), ".ozk");
const EDARI_DIR = path.join(PROGRAM_DATA, "OZK-TOBACCO", "EdariArchive");
const FLAG_FILE = path.join(EDARI_DIR, "archive-enabled.flag");
const CONFIG_FILE = path.join(EDARI_DIR, "config.json");

const EDARI_DEFAULTS = Object.freeze({
  mode: "dry-run",
  ledgerMode: "off",
  stableSeconds: 180,
  dataDir: path.join(EDARI_DIR, "data"),
  secretDir: DRIVE_BASE_DIR, // نفس أسرار عامل الأمين (حساب Google المعتمد وسرّ دالة الإشعار)
  modesPath: MODES_PATH,
  mappingPath: "",
  noBalancePartiesPath: "",
  lockPort: 47618,
  maxPendingDays: 7,
  // سندات «وحدة السندات» (R.V/P.V، ForBill=2) في الأرشفة وتيليغرام (قرار المالك 2026-12-14: الجديد فقط، بلا لحاق).
  // أول دورة بعد التفعيل خط أساس منفصل لها بلا إرسال؛ الإطفاء يمحو ذلك الأساس فيأخذ التفعيل التالي أساساً جديداً.
  vouchersUnit: false,
  // فواتير المشتريات (طلب المالك 2026-12-19): مطفأة حتى الهجرة 60 ونشر document-archive-notify وموافقة المالك.
  // أول دورة بعد التفعيل خط أساس لها بلا إرسال (لا إرسال تاريخي دفعة واحدة)؛ الإطفاء يمحو ذلك الأساس.
  purchases: false,
  // مرتجعات مبيعات الجملة (طلب المالك 2026-12-20): مطفأة حتى الهجرة 61 ونشر document-archive-notify وموافقة المالك.
  // أول دورة بعد التفعيل خط أساس لها بلا إرسال؛ الإطفاء يمحو ذلك الأساس.
  saleReturns: false,
  // كل نسخة معدّلة برسالة مستقلة مع ملفها (قرار المالك 2026-12-12): لا «تحديث جماعي» نصي بلا PDF كعامل الأمين.
  burstNotifyThreshold: 1000000,
  // حماية القفل العالق (حادثة 18/12: دورة علقت ~16 ساعة فأمسكت القفل وتخطّت كل الدورات بعدها بنجاح ظاهري):
  // الدورة الآلية تُنهي نفسها بعد هذه المهلة (رمز 124)، والمشغّل يقتلها بعد مهلته الأطول إن لم تنتهِ.
  cycleTimeoutSeconds: 240,
  // مستند جديد لم يصل (لم يُرسل، أو لم يُرفع حين تيليغرام ليس على الإداري) بعد هذه الدقائق يُبلَّغ عنه في مخرج
  // الدورة (backlog) فيرسل المشغّل تنبيهاً. ما أقدم من النافذة لا يُعاد التبليغ عنه كل دورة.
  lateMinutes: 15,
  backlogWindowDays: 3,
});

// رمز خروج الدورة التي تجاوزت مهلتها (كـtimeout في GNU): المشغّل يعدّه فشلاً وينبّه.
const EXIT_CYCLE_TIMEOUT = 124;
// الوعد الرئيسي لم يُحسم ولا شيء يُبقي العملية حية: Node كان سيخرج بالرمز 0 بلا مخرج (نجاح كاذب).
const EXIT_UNSETTLED = 125;

// UUID ثابت بنمط الإصدار 5 من sha256 (كمعرّف سند القبض المشتق): جدول الأرشيف ودالة Edge يطلبان source_guid
// وcustomer_guid بصيغة UUID، ومعرّفات الإداري أرقام (Seq). البادئة تمنع أي تصادم مع معرّف أمين.
// fiscalYear: سنة قاعدة الإداري المفتوحة. 2026 كما كانت بايتاً ببايت، وما بعدها مسبوق بالسنة (Seq يبدأ من جديد كل سنة).
function derivedGuid(kind, id, fiscalYear = BARE_ID_YEAR) {
  id = scopedId(fiscalYear, id);
  const h = crypto.createHash("sha256").update(`ozk-edari-${kind}|${String(id).trim().toLowerCase()}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

// بصمة نسخة السند. #540 أضاف إلى كائن السند الحقلين voucherNo وsource؛ قيد اليومية يُبصم بدونهما (كما قبل #540) فلا
// تصير إعادة حفظ سند أُرسل قبله «سند معدّل» بلا تغيير. البصمة الكاملة مقبولة أيضاً «نفسها» لما أُرسل بين نشر #540
// وهذا الإصلاح. سند الوحدة يُبصم كاملاً: رقم R.V/P.V جزء مما يُطبع.
function voucherVersionHashes(v, balance) {
  const h = (x) => sha256(Buffer.from(JSON.stringify({ s: VOUCHER_HASH_SCHEMA, v: x, b: balance })));
  if (v.source === "voucher_unit") return [h(v)];
  const { voucherNo, source, ...legacy } = v; // eslint-disable-line no-unused-vars
  return [h(legacy), h(v)];
}

// خيارات بناء الفاتورة الموحّدة، مشتركة مع عامل بوت الموظفين كي تتطابق البصمتان.
// سطر الهدية (OBonus) بلا قيمة: المشتريات دائماً، والمرتجعان حين يُفعَّل مفتاح كلٍّ منهما (2026-12-20).
function canonicalOptions(cfg) {
  const bonusKinds = ["purchase", ...(cfg.purchases === true ? ["purchase_return"] : []), ...(cfg.saleReturns === true ? ["sale_return"] : [])];
  return { ...(cfg.purchases === true ? { kinds: KINDS_WITH_PURCHASES } : {}), bonusKinds };
}

function validateEdariConfig(cfg) {
  const errors = [];
  if (!MODES[cfg.mode]) errors.push(`mode غير معروف: ${cfg.mode}`);
  if (!LEDGER_MODES.includes(cfg.ledgerMode)) errors.push(`ledgerMode يجب أن يكون ${LEDGER_MODES.join("|")}`);
  if (String(cfg.expectedAccountEmail || "").trim().toLowerCase() !== APPROVED_ACCOUNT) errors.push("expectedAccountEmail يجب أن يكون الحساب المعتمد وحده");
  if (!(Number(cfg.stableSeconds) >= 60)) errors.push("stableSeconds لا يقل عن 60");
  if (MODES[cfg.mode] && MODES[cfg.mode].notify && !cfg.edgeUrl) errors.push("live يتطلب edgeUrl");
  if (!(Number(cfg.cycleTimeoutSeconds) >= 60 && Number(cfg.cycleTimeoutSeconds) <= 1800)) errors.push("cycleTimeoutSeconds بين 60 و1800");
  if (!(Number(cfg.lateMinutes) >= 5)) errors.push("lateMinutes لا يقل عن 5");
  if (!(Number(cfg.backlogWindowDays) >= 1)) errors.push("backlogWindowDays لا يقل عن 1");
  if (errors.length) throw new Error(`إعداد أرشيف الإداري غير صالح: ${errors.join("؛ ")}`);
  return cfg;
}

// إعداد العامل: افتراضات عامل الأمين (المحاولات، التراجع، التجميع...) + مفاتيح الإداري. لا حصر تجربة ولا
// لقطة أساس أمين هنا: نطاق الإنتاج = خط أساس edari-sync-state + cutoverAt + emissionDecision.
function edariConfig(user = {}) {
  const cfg = { ...DEFAULTS, ...EDARI_DEFAULTS, ...user, receipts: { ...DEFAULTS.receipts, enabled: false } };
  cfg.burstNotifyThreshold = EDARI_DEFAULTS.burstNotifyThreshold; // قاعدة المالك الدائمة: لا يُخفَّض من الإعداد
  cfg.pilotInvoiceGuids = [];
  cfg.baselineGuids = [];
  cfg.newInvoicesFrom = "";
  return validateEdariConfig(cfg);
}

// الوضع الفعلي: التشغيل الحقيقي يحتاج مفتاح العامل القائم (mode) وملف التفعيل معاً.
function effectiveMode(cfgMode, flagPresent) {
  return flagPresent && MODES[cfgMode] ? cfgMode : "dry-run";
}

function createEdariArchive({ cfg, store, renderer, paper, getDrive = () => null, edge = null, rpc = null, connectLedger = null, log = () => {}, now = () => Date.now(),
  loadModesFile = () => loadModes(cfg.modesPath, loadEdariAccess()), flagPresent = () => fs.existsSync(FLAG_FILE), mapping, noBalance = null,
  fiscalYear = BARE_ID_YEAR, syncFile = path.join(yearStateDir(cfg.dataDir, fiscalYear), "edari-sync-state.json") }) {
  const yearGuid = (kind, id) => derivedGuid(kind, id, fiscalYear);
  // الحالة (المعلّق، بصمات القيود، الإشعارات) مفاتيحها Seq ورقم القيد: سجل منفصل لكل سنة بعد 2026.
  const stateKey = fiscalYear === BARE_ID_YEAR ? "edari" : `edari${fiscalYear}`;
  fs.mkdirSync(path.dirname(syncFile), { recursive: true });
  const ledger = createEmitterLedger({ mode: cfg.ledgerMode, rpc, log: (e) => emit("ledger", e) });

  function emit(event, data) {
    log({ at: new Date(now()).toISOString(), event, provider: "edari", ...data });
  }

  function edState() {
    const s = store.state;
    const ed = s[stateKey] = s[stateKey] || {};
    ed.pending = ed.pending || {};
    ed.skipped = ed.skipped || {};
    ed.vouchers = ed.vouchers || { baselinedAt: null, fingerprints: {}, pending: {}, skipped: {} };
    ed.notices = ed.notices || {};
    return ed;
  }

  const vopt = () => ({ unit: cfg.vouchersUnit === true });
  const vRows = (snap) => vouchers.voucherRows(snap, vopt());

  // خط أساس سندات الوحدة وحدها (قرار المالك 2026-12-14: لا لحاق): كل سند وحدة موجود الآن تاريخي — تُدمج بصمته
  // ومرجع محتواه في حالة السندات فلا يراه الفرق «جديداً»، ولا يُرسل شيء. بصمات قيود اليومية لا تُلمس.
  function unitBaseline(snap, cur) {
    const v = edState().vouchers;
    const content = vouchers.contents(snap, { unit: true });
    const nums = vouchers.unitNumbers(snap);
    v.contentRef = v.contentRef || {};
    for (const num of nums) {
      v.fingerprints[num] = cur[num];
      v.contentRef[num] = content[num];
    }
    v.unitBaselinedAt = new Date(now()).toISOString();
    emit("edari_voucher_unit_baseline", { historical: nums.length });
    return nums.length;
  }

  // خط الأساس: قراءة فقط. لقطة كاملة إلزامية، ولا كتابة فوق خط أساس قائم (لا «أساس» يمحو ما ينتظر).
  // السندات معها: كل قيد يومية موجود الآن تاريخي.
  function baseline(snap) {
    const prev = syncState.loadState(syncFile);
    if (prev.baselinedAt) throw new Error("خط الأساس موجود مسبقاً؛ لا كتابة فوقه");
    const r = syncState.advance(prev, snap, { now: new Date(now()).toISOString() });
    const vb = voucherBaseline(snap);
    const built = buildInvoices(snap, snap);
    if (built) setInvoiceContentRef(built);
    store.saveState();
    syncState.saveState(syncFile, r.state);
    emit("edari_baseline", { historical: r.historical, historicalVouchers: vb });
    return { status: "baseline", historical: r.historical, historicalVouchers: vb };
  }

  function voucherBaseline(snap) {
    const v = edState().vouchers;
    v.fingerprints = vouchers.fingerprints(snap, vopt());
    v.baselinedAt = new Date(now()).toISOString();
    if (vopt().unit) v.unitBaselinedAt = v.baselinedAt;
    setVoucherContentRef(snap);
    return Object.keys(v.fingerprints).length;
  }

  // مرجع المحتوى للمستندات التاريخية (قرار المالك 2026-12-13): يُرسل تعديلها بعد التفعيل فقط إن تغيّر محتواها فعلاً
  // عن خط الأساس؛ إعادة حفظ بلا تغيير (رقم إصدار الأسطر، Seq جديدة) لا تُرسل. عامل أُخذ أساسه قبل هذا المرجع يأخذه
  // من أول دورة بعد التحديث (حدث edari_content_ref_initialized).
  function setInvoiceContentRef(built) {
    const ed = edState();
    ed.contentRef = {};
    for (const x of built.printable) if (archivableSale(x.canonical)) ed.contentRef[x.canonical.docId] = fingerprint(x.canonical);
    ed.contentRefAt = new Date(now()).toISOString();
    return Object.keys(ed.contentRef).length;
  }
  function setVoucherContentRef(snap) {
    const v = edState().vouchers;
    v.contentRef = vouchers.contents(snap, vopt());
    v.contentRefAt = new Date(now()).toISOString();
    return Object.keys(v.contentRef).length;
  }

  // فاتورة بيع جملة وحدها. المفرق لا يُرشَّح أبداً (قرار المالك الدائم 2026-12-12 17:31Z)، بلا مفتاح يعيده.
  function archivableSale(c) {
    return c.kind === "sale" && c.channel === "wholesale";
  }
  // فاتورة مشتريات من الإداري، حين يُفعَّل مفتاحها وحده. البيع كما كان.
  // ومرتجع مبيعات الجملة حين يُفعَّل مفتاحه (2026-12-20).
  const groupEnabled = (g) => Boolean(g && cfg[g.flag] === true);
  const gatedGroup = (c) => { const g = c ? groupFor(c.kind, c.channel) : null; return groupEnabled(g) ? g : null; };
  function archivablePurchase(c) {
    return Boolean(gatedGroup(c));
  }
  function archivable(c) {
    return archivableSale(c) || archivablePurchase(c);
  }
  function invoiceDocType(c) { return (c && GATED_TYPE_BY_KIND[c.kind]) || DOC_TYPE; }
  // المعرّف المشتق ببادئة النوع: Seq الإداري فريد في File15n لكل الدفاتر، والبادئة ضمان إضافي ألا تلتقي فاتورة مشتريات
  // بفاتورة بيع ولو تشابه الرقم (الرقم وحده لا يُستعمل هوية أبداً).
  function invoiceGuid(c, id) { return yearGuid(c && GATED_TYPE_BY_KIND[c.kind] ? c.kind : "invoice", id); }
  function latestInvoice(id) {
    return store.latestVersion(DOC_TYPE, yearGuid("invoice", id)) || store.latestVersion(PURCHASE_DOC_TYPE, yearGuid("purchase", id))
      || store.latestVersion(PURCHASE_RETURN_DOC_TYPE, yearGuid("purchase_return", id))
      || store.latestVersion(SALE_RETURN_DOC_TYPE, yearGuid("sale_return", id));
  }

  // ─── المستندات المفعّلة بمفتاح (المشتريات ومرتجعها، مرتجع المبيعات): خط الأساس والإلغاء ─────────────────────────────
  const groupBooks = (g) => new Set(Object.entries((mapping && mapping.books) || {})
    .filter(([, b]) => g.kinds.includes(b.kind) && (!g.channel || b.channel === g.channel)).map(([k]) => k));
  const purchaseBooks = () => groupBooks(GATED_GROUPS[0]);
  // مجموعة مفعّلة لدفتر مستند رفضه مصدر الطباعة («Kind:Book»).
  const enabledGroupForBook = (code) => GATED_GROUPS.find((g) => groupEnabled(g) && groupBooks(g).has(String(code))) || null;
  function groupHeadIds(g, snap) {
    const books = groupBooks(g);
    return (snap.invoice_heads_raw || snap.invoice_heads_changed || [])
      .filter((h) => books.has(`${String(h.Kind).trim()}:${String(h.Book).trim()}`))
      .map((h) => String(h.Seq).trim().toLowerCase());
  }
  function groupState(g) {
    const ed = edState();
    ed[g.stateKey] = ed[g.stateKey] || { baselinedAt: null, historical: {} };
    return ed[g.stateKey];
  }
  // أول دورة بعد التفعيل: كل مستند من المجموعة موجود الآن تاريخي، لا يُرسل ولا يُرسل تعديله (لم يُرسل أصلاً). يتطلب لقطة
  // كاملة كي لا يفوت الأساس مستنداً قديماً. الإطفاء يمحوه، فالتفعيل التالي يأخذ أساساً جديداً (لا ما أُنشئ أثناء الإطفاء).
  function groupBaseline(g, snap) {
    if (!groupEnabled(g)) {
      if (edState()[g.stateKey] && edState()[g.stateKey].baselinedAt) { delete edState()[g.stateKey]; emit(`edari_${g.event}s_disabled`, {}); }
      return null;
    }
    const gs = groupState(g);
    if (gs.baselinedAt) return null;
    if (!Array.isArray(snap.invoice_heads_raw)) return "needs_full";
    gs.historical = Object.fromEntries(groupHeadIds(g, snap).map((id) => [id, true]));
    gs.baselinedAt = new Date(now()).toISOString();
    emit(`edari_${g.event}_baseline`, { historical: Object.keys(gs.historical).length });
    return Object.keys(gs.historical).length;
  }
  const groupHistorical = (g, id) => Boolean(g && groupEnabled(g) && groupState(g).historical[id]);
  // مستند مفعّل بمفتاح (مشتريات، مرتجع) أُرسل (أو رُفع) ثم حُذف أو أُلغي ترحيله في الإداري: إشعار صريح للمالك مرة واحدة.
  function noteCancellation(id, kind, latest) {
    if (!latest || !GATED_DOC_TYPES.includes(latest.docType)) return false;
    if (![STATUS.UPLOADED, STATUS.NOTIFIED].includes(latest.status)) return false;
    const ed = edState();
    const key = `${latest.docType}:${latest.sourceGuid}:${kind}:v${latest.version}`;
    if (ed.notices[key]) return false;
    ed.notices[key] = { kind, docType: latest.docType, number: String(latest.number), date: latest.date, party: latest.customerName || "", version: latest.version, at: new Date(now()).toISOString() };
    emit("edari_purchase_cancelled", { docId: id, number: latest.number, kind });
    return true;
  }
  function cancelledVersion(latest) {
    const key = `${latest.docType}:${latest.sourceGuid}:unposted:v${latest.version}`;
    return Boolean(edState().notices[key]);
  }
  function noticeText(n) {
    const what = n.kind === "deleted" ? "حُذفت من الإداري" : "أُلغي ترحيلها في الإداري";
    const label = DOC_LABELS[n.docType] || "مستند";
    return `⛔ ${label} رقم ${n.number} (${n.date}) — ${n.party || "طرف غير محدد"}: أُرسلت سابقاً (V${n.version}) ثم ${what}. اعتبر ملفها المرسل ملغى؛ الأرشيف على Drive باقٍ بلا تغيير.`;
  }
  function pendingNotices() {
    const out = [];
    for (const [key, n] of Object.entries(edState().notices)) {
      const age = now() - Date.parse(n.at);
      if (!(age <= NOTICE_WINDOW_DAYS * 86_400_000)) continue;
      out.push({ key: `edari-purchase-${crypto.createHash("sha256").update(key).digest("hex").slice(0, 24)}`, text: noticeText(n) });
    }
    return out;
  }
  // فاتورة مشتريات لا يُرسل رصيدها إلا مثبتاً من الدفتر (طلب المالك): حساب كاش (بلا سطر رصيد) أو رصيدان مثبتان.
  function purchaseBalanceReady(model) {
    return Boolean(model && (model.customerBalanceHidden === true
      || (model.customerBalanceFound === true && Number.isFinite(model.customerPreviousBalance) && Number.isFinite(model.customerBalance))));
  }
  // دفتر مستند مرفوض من مصدر الطباعة («Kind:Book») مربوط بالمفرق ⇒ لا يظهر في القائمة (المفرق لا يُرسل أبداً).
  // دفتر غير مربوط يظهر بسببه (BOOK_UNMAPPED) كي لا تختفي فاتورة جملة محتملة.
  function retailBook(code) {
    const b = mapping && mapping.books ? mapping.books[String(code)] : null;
    return Boolean(b && b.channel === "retail");
  }

  // الجديد يُحدَّد بوقت الإنشاء وحده (قرار المالك 2026-12-12 17:17Z)، والتاريخ المحاسبي الأصلي يبقى كما هو في الـPDF:
  // المنقول من الأمين أبداً، وما أُنشئ قبل وقت التحويل لا يُرسل. تنبيه: دفتر المُصدِرات على الخادم يرفض أيضاً تاريخاً
  // محاسبياً قبل يوم التحويل، فمستند جديد مؤرَّخ بتاريخ أقدم يُوقَف هناك في الدورة الآلية (اللحاق لا يمر بالدفتر).
  function decide(c, cutoverAt) {
    return emissionDecision(c, { activeProvider: "edari", cutoverAt });
  }

  // نموذج فاتورة الدولار الرسمي (أداة A4). رفض الأداة ⇒ لا أرشفة ولا إرسال لهذه النسخة.
  function invoiceModel(item, itemName) {
    return edariOriginalInvoice({ edari: { canonical: item.canonical, partyAccount: item.partyAccount, itemName } }, { noBalance });
  }

  // فاتورة ظهرت في الفرق: تُقيَّم مرة، وتنتظر الثبات في pending (مع نسخة من مدخلات الرسم)، أو تُستبعد نهائياً.
  function consider(id, kind, item, refused, cutoverAt, itemName) {
    const ed = edState();
    if (ed.skipped[id]) return "skipped";
    const latest = latestInvoice(id);
    // فاتورة مشتريات (مبنية، أو رفضها مصدر الطباعة من دفتر مشتريات): سابقة لتفعيلها ⇒ لا تُرسل ولا تعديلها (لم تُرسل
    // أصلاً)، ولا «تعديل تاريخي» لها أبداً — بلا نسخة مرسلة هي جديدة أو تاريخية فقط.
    // مرتجع المبيعات المفعّل (2026-12-20) يتبع القاعدة نفسها بخط أساسه المستقل.
    const gGroup = item ? gatedGroup(item.canonical) : refused ? enabledGroupForBook(refused.book) : null;
    const purchaseDoc = item ? Boolean(gGroup) || isPurchaseKind(item.canonical.kind) : Boolean(gGroup || (refused && purchaseBooks().has(String(refused.book))));
    if (gGroup && !latest && groupHistorical(gGroup, id)) {
      delete ed.pending[id];
      emit(`edari_${gGroup.event}_historical`, { docId: id, number: item ? item.canonical.number : refused.number, kind });
      return gGroup.name === "purchases" ? "purchase_historical" : `${gGroup.event}_historical`;
    }
    // تعديل فعلي بعد التفعيل لفاتورة سابقة لخط الأساس (قرار المالك 2026-12-13): يُرسل «فاتورة معدّلة» ولو أُنشئت
    // قبل 10/12. ما لم يتغيّر لا يظهر في الفرق أصلاً، فلا يُعاد إرسال الأرشيف القديم. المنقول من الأمين يبقى ممنوعاً.
    // مستند تاريخي يبقى تاريخياً في كل نسخه اللاحقة (V3...): الدفتر يرى وقت إنشاء النسخة لا الأصل (Codex P1 على 1913b970).
    const hist = latest ? Boolean(latest.historicalEdit)
      : !purchaseDoc && ((kind === "changed" && !ed.pending[id]) || Boolean(ed.pending[id] && ed.pending[id].historicalEdit));
    const setPending = (p) => { ed.pending[id] = hist ? { ...p, historicalEdit: true } : p; };
    if (!item) {
      if (refused) {
        setPending({ reason: "refused", detail: String(refused.reason).slice(0, 120), observedAt: now(), ...(purchaseDoc ? { purchase: true, number: String(refused.number), ...(gGroup ? { docType: GATED_TYPE_BY_KIND[(mapping.books[String(refused.book)] || {}).kind] || null } : {}) } : {}) });
        emit("edari_invoice_refused", { docId: id, number: refused.number, reason: refused.reason });
        return "refused";
      }
      // لم تعد فاتورة قابلة للرسم (أُزيلت أسطرها والرأس باقٍ): النسخة المنتظرة قديمة ولا تُؤرشف ولا تُرسل أبداً
      // (Codex على 7b019dfc). تُعلَّق كما المرفوضة حتى يعيدها تعديل لاحق إلى الفرق، أو تنتهي مهلتها.
      if (ed.pending[id]) {
        setPending({ reason: "not_printable", observedAt: now() });
        emit("edari_pending_superseded", { docId: id, reason: "not_printable" });
        return "pending_superseded";
      }
      return "not_invoice";
    }
    const c = item.canonical;
    if (!archivable(c)) { delete ed.pending[id]; return "not_archivable_sale"; }
    // إلغاء ترحيل فاتورة مشتريات أُرسلت: إشعار صريح (الحذف في الدورة).
    if (gatedGroup(c) && latest && !c.posted) noteCancellation(id, "unposted", latest);
    if (hist && !latest && ed.contentRef && ed.contentRef[id] === fingerprint(c)) {
      delete ed.pending[id];
      emit("edari_historical_unchanged", { docId: id, number: c.number });
      return "historical_unchanged";
    }
    // الفاتورة الأصلية (V1) فقط تمرّ بقرار التحويل؛ نسخة لاحقة لفاتورة أرشفها العامل لا تُرفض لأن الإداري
    // أعاد إنشاء أسطرها. المنقول يبقى ممنوعاً في كل حال.
    const decision = latest || hist ? (c.migratedFromAmeen ? "suppress_migrated" : "emit") : decide(c, cutoverAt);
    if (decision !== "emit") {
      delete ed.pending[id];
      ed.skipped[id] = { decision, number: c.number, at: new Date(now()).toISOString() };
      emit("edari_invoice_suppressed", { docId: id, number: c.number, decision });
      return decision;
    }
    if (!c.posted) { setPending({ reason: "unposted", observedAt: now() }); return "unposted"; }
    let model;
    try {
      model = invoiceModel(item, itemName);
    } catch (err) {
      if (!err || err.code !== "PRINT_REFUSED") throw err;
      setPending({ reason: "print_refused", detail: String(err.message).slice(0, 120), observedAt: now(), ...(gatedGroup(c) ? { purchase: true, number: String(c.number), docType: invoiceDocType(c) } : {}) });
      emit("edari_invoice_print_refused", { docId: id, number: c.number, message: err.message });
      return "print_refused";
    }
    setPending({ reason: null, observedAt: now(), canonical: c, model });
    return hist ? "pending_historical_edit" : "pending";
  }

  // تعديل لا يراه فرق المزامنة (حادثة 7310، 2026-12-26): بصمة edari-sync-state مجاميع (عدد الأسطر، مجموع القيمة والكمية)
  // بلا «المدفوع» ولا هوية الصنف وسعره، وVersion الأسطر المعاد إنشاؤها يرجع 1. فتبديل صنف بآخر بالسعر نفسه أو تغيير المدفوع
  // لا يصنع نسخة، بينما يسحب بوت الموظفين رسالته بالبصمة الكاملة ولا يصله بديل. هنا تُقارَن بصمة المحتوى الكاملة لآخر نسخة
  // مؤرشفة من فواتير الجملة ومرتجعاتها بالحالية. ما كان مختلفاً لحظة أول دورة بعد التحديث يُحفظ مرجعاً ولا يُرسل (لا دفعة
  // تاريخية). بصمة المزامنة نفسها لا تُغيَّر: تغييرها يجعل كل الفواتير القديمة «معدّلة» عند كل مستهلك لها.
  function undetectedEdits(byDoc) {
    const ed = edState();
    const first = !ed.contentDrift;
    if (first) ed.contentDrift = { at: new Date(now()).toISOString(), ref: {} };
    const { ref } = ed.contentDrift;
    const out = [];
    const archived = new Set(store.jobs().filter((j) => j.provider === "edari" && [DOC_TYPE, SALE_RETURN_DOC_TYPE].includes(j.docType)).map((j) => String(j.edariDocId).toLowerCase()));
    for (const id of archived) {
      const item = byDoc.get(id);
      const p = ed.pending[id];
      if (!item || !archivable(item.canonical) || ed.skipped[id] || (p && !["refused", "not_printable"].includes(p.reason))) continue;
      const latest = latestInvoice(id);
      const cur = fingerprint(item.canonical);
      if (!latest || latest.versionHash === cur || ref[id] === cur) continue;
      if (first) { ref[id] = cur; continue; }
      delete ref[id];
      out.push(id);
    }
    if (first) emit("edari_content_drift_initialized", { historical: Object.keys(ref).length });
    return out;
  }

  // الرسم ثم الفحص: الخط الرسمي مضمَّن، صفحات > 0، والأرقام المتوقعة كلها في نص الصفحة التي طُبع منها الـPDF.
  const renderChecked = (html, expected, outPath) => renderAndCheck({ renderer, paper, requireOfficialFont: cfg.requireOfficialFont }, html, expected, outPath);

  // وقت تعديل النسخة لرسالة «فاتورة معدّلة»/«سند معدّل»: آخر تعديل في الإداري، أو لحظة الرصد إن غاب.
  // تعديل مستند تاريخي: وقت تعديل أقدم من رصد التغيير الأول بدورة كاملة لا يُصدَّق (طابع لم يتحرك) ⇒ لحظة الرصد.
  function editedAtFor(version, updatedAt, p = {}) {
    if (version <= 1) return null;
    const t = Date.parse(updatedAt || "");
    if (p.historicalEdit && (!Number.isFinite(t) || t < Date.parse(edState().contentRefAt || edState().vouchers.contentRefAt || ""))) return new Date(p.observedAt || now()).toISOString();
    return new Date(Number.isFinite(t) ? t : now()).toISOString();
  }

  function newJob(fields) {
    return {
      provider: "edari", status: STATUS.RENDERED, createdAt: new Date(now()).toISOString(),
      attempts: 0, nextAttemptAt: 0, failed: false, drive: null, telegram: null, ledger: {}, fiscalYear, ...fields,
    };
  }

  // اللحاق المعتمد لنسخة موجودة بالبصمة نفسها (Codex 69489a82): مهمة أوقفها رفض الدفتر قبل أي أثر (لا رفع ولا
  // إرسال) تُعاد تأهيلها لمسار اللحاق. ما رُفع أو أُرسل أو فشل لسبب آخر يبقى كما هو ("same") فلا تكرار.
  function adoptForCatchUp(latest) {
    const job = store.jobs().find((j) => j.jobId === latest.jobId);
    const ledgerHeld = job && job.provider === "edari" && job.status === STATUS.RENDERED && !job.drive && !job.telegram
      && job.ownerRetryOnly && /^ledger_/.test(String(job.lastError || ""));
    if (!ledgerHeld) return "same";
    Object.assign(job, { catchUp: true, ownerRetryOnly: false, failed: false, failedAt: null, lastError: null, attempts: 0, nextAttemptAt: 0 });
    store.saveJob(job);
    emit("catch_up_adopted", { jobId: job.jobId, number: job.number });
    return "adopted";
  }

  // تعديل مستند تاريخي: الأصل (V1) لم يُؤرشف من هنا، فأول نسخة يرسلها العامل هي V2 «معدّلة».
  function versionFor(docType, sourceGuid, p) {
    const next = store.nextVersionNumber(docType, sourceGuid);
    return p.historicalEdit ? Math.max(2, next) : next;
  }

  // مادة بلا معامل كرتونة في بطاقتها: إجمالي الكمية «غير متاح»، وتُبلَّغ باسمها.
  function reportMissingCartons(jobId, number, items) {
    const missing = template.missingCartonItems(items);
    if (missing.length) emit("invoice_carton_factor_missing", { jobId, number, items: missing });
  }

  // فاتورة ثابتة: نسخة جديدة فقط إن اختلفت بصمتها عن آخر نسخة (كما يفعل عامل الأمين).
  async function archiveInvoice(id, p, { catchUp = false } = {}) {
    const c = p.canonical;
    const docType = invoiceDocType(c);
    const sourceGuid = invoiceGuid(c, id);
    const versionHash = fingerprint(c);
    const latest = store.latestVersion(docType, sourceGuid);
    // فاتورة مشتريات أُلغي ترحيلها بعد إرسالها ثم أُعيد ترحيلها بالمحتوى نفسه: نسخة جديدة كي يعرف المالك أنها عادت
    // سارية بعد إشعار الإلغاء (لا صمت بعد «ملغاة»).
    const reposted = latest && latest.versionHash === versionHash && cancelledVersion(latest);
    if (latest && latest.versionHash === versionHash && !reposted) return catchUp ? adoptForCatchUp(latest) : "same";
    const expected = invoiceExpectations(p.model, c); // قبل الرسم: النموذج مقابل الإداري
    const version = versionFor(docType, sourceGuid, p);
    const jobId = jobIdFor(docType, sourceGuid, versionHash, version);
    const html = template.buildInvoiceHtml(p.model, isPurchaseKind(c.kind) ? PURCHASE_HTML_OPTIONS : c.kind === "sale_return" ? SALE_RETURN_HTML_OPTIONS : INVOICE_HTML_OPTIONS);
    const checked = await renderChecked(html, expected, store.pdfPath(jobId));
    const pdf = fs.readFileSync(store.pdfPath(jobId));
    store.saveJob(newJob({
      jobId, docType, sourceGuid,
      edariDocId: c.docId, edariDocKey: accountingDocKey(c), edariCreatedAt: c.createdAt,
      number: c.number, date: c.date, typeGuid: null,
      customerGuid: c.partyId ? yearGuid("party", c.partyId) : "", customerName: c.partyName || "",
      amount: Math.round(template.invoiceSummary(p.model).net * 1000) / 1000, currencyIso: p.model.currencyIso,
      version, versionHash, hashSchema: HASH_SCHEMA, changeKind: version > 1 ? "edited" : "new",
      previousJobId: latest ? latest.jobId : null, pdfSha256: sha256(pdf), pdfBytes: pdf.length,
      contentChecked: checked.checked, editedAt: editedAtFor(version, c.updatedAt, p), ...(catchUp ? { catchUp: true } : {}),
      ...(p.historicalEdit ? { historicalEdit: true } : {}),
    }));
    reportMissingCartons(jobId, c.number, p.model.items);
    emit(version > 1 ? "invoice_edited" : "invoice_detected", { jobId, docType, number: c.number, version, checked: checked.checked, catchUp });
    return "created";
  }

  // سند ثابت: نسخة جديدة إن تغيّر ما يُطبع (السند أو رصيداه).
  async function archiveVoucher(num, p, { catchUp = false } = {}) {
    const v = p.voucher;
    const docType = p.docType;
    const sourceGuid = derivedGuid("voucher", `${v.fiscalYear}:${num}`);
    const [versionHash, ...alsoSame] = voucherVersionHashes(v, p.balance);
    const latest = store.latestVersion(docType, sourceGuid);
    if (latest && [versionHash, ...alsoSame].includes(latest.versionHash)) return catchUp ? adoptForCatchUp(latest) : "same";
    const expected = voucherExpectations(v, p.balance);
    const version = versionFor(docType, sourceGuid, p);
    const jobId = jobIdFor(docType, sourceGuid, versionHash, version);
    const checked = await renderChecked(p.html, expected, store.pdfPath(jobId));
    const pdf = fs.readFileSync(store.pdfPath(jobId));
    const created = Date.parse(p.createdAt || "");
    store.saveJob(newJob({
      jobId, docType, sourceGuid,
      edariDocId: `voucher:${num}`, edariDocKey: `voucher:${v.kind}:${num}:${v.date}`,
      edariCreatedAt: Number.isFinite(created) ? new Date(created).toISOString() : null,
      number: String(num), date: v.date, typeGuid: null,
      customerGuid: yearGuid("party", v.party.seq), customerName: v.party.name || "",
      amount: Math.round(Number(v.amount) * 1000) / 1000, currencyIso: v.currencyIso,
      version, versionHash, hashSchema: VOUCHER_HASH_SCHEMA, changeKind: version > 1 ? "edited" : "new",
      previousJobId: latest ? latest.jobId : null, pdfSha256: sha256(pdf), pdfBytes: pdf.length,
      // مدخلات الرسم لنسخة الزبون في عامل بوت الموظفين (edari-archive-staff.js)؛ لا يقرؤها مسار المالك.
      voucherDoc: { voucher: v, balance: p.balance },
      contentChecked: checked.checked, editedAt: editedAtFor(version, p.updatedAt, p), ...(catchUp ? { catchUp: true } : {}),
      ...(p.historicalEdit ? { historicalEdit: true } : {}),
    }));
    emit(version > 1 ? "voucher_edited" : "voucher_detected", { jobId, number: num, kind: v.kind, version, checked: checked.checked, catchUp });
    return "created";
  }

  function backoff(p, err, label) {
    p.attempts = (p.attempts || 0) + 1;
    p.nextAt = now() + Math.min(3600, 60 * 2 ** Math.min(p.attempts, 6)) * 1000;
    p.lastError = String((err && (err.check || err.code)) || "ERROR").slice(0, 40);
    emit(err && err.code === "VERIFY" ? "content_check_failed" : "detect_error", { ...label, code: err && err.code, check: err && err.check, message: err && err.message });
  }

  // الرصيد على الفاتورة/السند يُثبت من لقطتين منفصلتين (حادثة 7211، 2026-12-13): اللقطة تقرأ بطاقة الطرف (Tot1−Tot2)
  // والدفتر بأمرين متتاليين، وحفظ في الإداري بينهما يعطي بطاقة لا تحمل الفاتورة ودفتراً يحملها، فيُطبع رصيد جديد ناقص
  // أثرها (والسابق متسق معه فيمرّ فحص الاتساق). الرصيد «عند المستند» ثابت لا يتغير بحركة لاحقة (يُطرح أثرها)، فاختلافه
  // بين لقطة الرصد ولقطة الأرشفة دليل لقطة غير متسقة: يُعاد بناء النموذج من اللقطة الحالية وينتظر مهلة ثبات جديدة.
  const balanceSig = (model) => JSON.stringify([Boolean(model && model.customerBalanceFound), model ? model.customerBalance : null, model ? model.customerPreviousBalance : null]);

  // يرجع "ready" (النموذج الحالي في p) أو "unsettled" أو "unavailable" (المستند غائب عن اللقطة الحالية هذه الدورة).
  function settleInvoice(id, p, current) {
    if (!current) return "ready"; // استدعاء بلا لقطة (اختبارات قديمة): السلوك السابق
    const item = current.byDoc.get(id);
    if (!item) return "unavailable";
    let model;
    try {
      model = invoiceModel(item, current.itemName);
    } catch (err) {
      if (!err || err.code !== "PRINT_REFUSED") throw err;
      return "unavailable";
    }
    if (fingerprint(item.canonical) === fingerprint(p.canonical) && balanceSig(model) === balanceSig(p.model)) {
      p.canonical = item.canonical;
      p.model = model;
      return "ready";
    }
    Object.assign(p, { canonical: item.canonical, model, observedAt: now() });
    emit("edari_balance_unsettled", { docId: id, number: item.canonical.number });
    return "unsettled";
  }

  function settleVoucher(num, p, current) {
    if (!current || !current.snap) return "ready";
    const r = vouchers.classify(current.snap, num, { cutoverAt: current.cutoverAt, mapping, noBalance, ignoreCreated: Boolean(p.historicalEdit), ...vopt() });
    if (!r.printable || !r.posted) return "unavailable";
    if (JSON.stringify([r.voucher, r.balance]) === JSON.stringify([p.voucher, p.balance])) return "ready";
    Object.assign(p, { voucher: r.voucher, balance: r.balance, html: r.html, docType: r.docType, createdAt: r.createdAt, observedAt: now() });
    emit("edari_balance_unsettled", { voucher: num });
    return "unsettled";
  }

  async function processPending(current = null) {
    const ed = edState();
    let created = 0;
    const stableMs = cfg.stableSeconds * 1000;
    const due = (p, updatedAt) => {
      const updated = Date.parse(updatedAt || "");
      if (now() - p.observedAt < stableMs || (Number.isFinite(updated) && now() - updated < stableMs)) return false;
      return !(p.nextAt && now() < p.nextAt);
    };
    for (const [id, p] of Object.entries(ed.pending)) {
      if (now() - p.observedAt > cfg.maxPendingDays * 86400_000) { delete ed.pending[id]; emit("edari_pending_expired", { docId: id, reason: p.reason }); continue; }
      if (p.reason) continue; // غير مرحّلة أو مرفوضة: تنتظر تعديلاً يعيدها إلى الفرق
      if (!due(p, p.canonical.updatedAt)) continue;
      try {
        if (settleInvoice(id, p, current) !== "ready") continue;
        const pg = gatedGroup(p.canonical);
        if (pg && !purchaseBalanceReady(p.model)) {
          // لا رصيد خاطئ ولا رصيد ناقص: تبقى منتظرة وتُعاد محاولة الإثبات كل دورة من اللقطة الحالية، ويُبلَّغ المالك.
          const item = current && current.byDoc ? current.byDoc.get(id) : null;
          const bal = item ? invoiceBalanceAt(item, noBalance) : null;
          p.lastError = "balance_unverified";
          p.balanceReason = String((bal && bal.reason) || "balance_unproven").slice(0, 60);
          p.unverifiedSince = p.unverifiedSince || now();
          emit(`edari_${pg.event}_balance_unverified`, { docId: id, number: p.canonical.number, reason: p.balanceReason });
          continue;
        }
        if ((await archiveInvoice(id, p)) === "created") created++;
        delete ed.pending[id];
      } catch (err) {
        backoff(p, err, { docId: id, number: p.canonical.number });
      }
    }
    const vs = ed.vouchers;
    for (const [num, p] of Object.entries(vs.pending)) {
      if (now() - p.observedAt > cfg.maxPendingDays * 86400_000) { delete vs.pending[num]; emit("edari_voucher_pending_expired", { number: num, reason: p.reason }); continue; }
      if (p.reason) continue;
      if (!due(p, p.updatedAt)) continue;
      try {
        if (settleVoucher(num, p, current) !== "ready") continue;
        if ((await archiveVoucher(num, p)) === "created") created++;
        delete vs.pending[num];
      } catch (err) {
        backoff(p, err, { voucher: num });
      }
    }
    return created;
  }

  // سند ظهر في الفرق: قرار الأداة نفسها. غير المرحّل ينتظر، وما ليس سنداً (مناقلة، قيد بلا صندوق...) لا يُسجَّل.
  function considerVoucher(num, kind, snap, cutoverAt) {
    const vs = edState().vouchers;
    if (vs.skipped[num]) return "skipped";
    const jobs = store.jobs().filter((j) => j.provider === "edari" && j.edariDocId === `voucher:${num}`);
    // تعديل فعلي بعد التفعيل لسند سابق لخط الأساس (قرار المالك 2026-12-13) ⇒ «سند معدّل»، بلا شرط وقت الإنشاء،
    // ويبقى كذلك في نسخه اللاحقة.
    const hist = jobs.length ? jobs.some((j) => j.historicalEdit)
      : (kind === "changed" && !vs.pending[num]) || Boolean(vs.pending[num] && vs.pending[num].historicalEdit);
    const setPending = (p) => { vs.pending[num] = hist ? { ...p, historicalEdit: true } : p; };
    if (hist && !jobs.length && vs.contentRef && vs.contentRef[num] === vouchers.voucherContent(vRows(snap).get(String(num)) || [])) {
      delete vs.pending[num];
      emit("edari_voucher_historical_unchanged", { number: num });
      return "historical_unchanged";
    }
    const r = vouchers.classify(snap, num, { cutoverAt, mapping, noBalance, ignoreCreated: hist, ...vopt() });
    if (!r.printable) {
      delete vs.pending[num];
      if (["migrated", "before_cutover", "no_cutover", "unknown_created", "undated", "other_year"].includes(r.kind)) {
        vs.skipped[num] = { decision: r.kind, at: new Date(now()).toISOString() };
        emit("edari_voucher_suppressed", { number: num, decision: r.kind });
        return `suppress_${r.kind}`;
      }
      // سند حقيقي بشكل غير مدعوم (عدة حسابات، عملات مختلطة، غير متوازن): يُبلَّغ في السجل ولا يُرسل.
      if (["receipt", "payment"].includes(r.kind)) emit("edari_voucher_unsupported", { number: num, kind: r.kind, reason: r.blockReason });
      return `not_voucher_${r.kind}`;
    }
    if (!r.posted) { setPending({ reason: "unposted", observedAt: now() }); return "unposted"; }
    const rows = vRows(snap).get(String(num)) || [];
    const updatedAt = rows.map((x) => x.DtModified || x.DtCreated).filter(Boolean).sort().pop() || null;
    setPending({ reason: null, observedAt: now(), voucher: r.voucher, balance: r.balance, html: r.html, docType: r.docType, createdAt: r.createdAt, updatedAt });
    return hist ? "pending_historical_edit" : "pending";
  }

  // مستند الدفتر: النسخة الأولى بمعرّف الإداري ومفتاحه المحاسبي، والنسخ اللاحقة بلاحقة :vN (الدفتر فريد لكل مستند).
  function ledgerDoc(job) {
    const suffix = job.version > 1 ? `:v${job.version}` : "";
    // سنة المهمة لا سنة الدورة: مهمة 2026 معلّقة تُكمل بمعرّفها نفسه بعد التحويل إلى سنة جديدة.
    return { fiscalYear: job.fiscalYear || BARE_ID_YEAR, docType: job.docType || DOC_TYPE, docId: `${job.edariDocId}${suffix}`, docKey: `${job.edariDocKey}${suffix}`, docDate: job.date,
      // نسخة معدّلة (V2+) أو تعديل مستند تاريخي: لحظة الإصدار هي لحظة إنشاء هذه النسخة في العامل (بعد التفعيل حتماً)،
      // لا إنشاء الأصل. وإلا رفض الدفتر تعديل مستند أُنشئ قبل وقت تحويل تيليغرام، ومنه كل ما أرسله اللحاق (حادثة C2 13/12).
      createdAt: job.historicalEdit || job.version > 1 ? job.createdAt : job.edariCreatedAt, migrated: false, fingerprint: job.versionHash };
  }

  // رقم أُعيد استعماله (حادثة 7294، 2026-12-22): فاتورة أُرشفت ثم حُذفت من الإداري، وسُجّلت أخرى بالرقم والتاريخ
  // نفسيهما، فيرفض الدفتر مفتاحها المحاسبي (doc_key_conflict). ومثلها فاتورتان قائمتان معاً بالرقم والتاريخ نفسيهما
  // (7348، 2026-12-29: واحدة بالليرة وأخرى بالدولار). هوية المستند سنته ونوعه ومعرّفه الداخلي لا رقمه (قرار المالك
  // 2026-12-30): تُطالَب الثانية بمفتاح مميَّز بمعرّفها إن كان صاحب المفتاح مهمة معروفة هنا ومحتواها مختلف عنه. المحتوى
  // نفسه بمعرّف آخر = إدخال مكرر ⇒ الحجب لقرار المالك. سطر الدفتر القديم وملفه لا يُمسّان.
  const baseDocKey = (k) => String(k || "").trim().toLowerCase().split("~")[0];
  function reusedNumberDecision(job) {
    const id = (j) => scopedId(j.fiscalYear || BARE_ID_YEAR, String(j.edariDocId).trim().toLowerCase());
    const holders = store.jobs().filter((j) => j.provider === "edari" && j.docType === job.docType && id(j) !== id(job)
      && baseDocKey(j.edariDocKey) === baseDocKey(job.edariDocKey) && j.ledger && Object.keys(j.ledger).length > 0);
    if (!holders.length) return { distinct: false, reason: "doc_key_conflict_unknown_holder" };
    if (holders.some((j) => j.versionHash === job.versionHash)) return { distinct: false, reason: "doc_key_reuse_same_content" };
    return { distinct: true, docKey: `${baseDocKey(job.edariDocKey)}~${String(job.edariDocId).trim().toLowerCase()}`, previous: holders.map((j) => j.edariDocId) };
  }

  // قبل الأثر: مطالبة لكل مهمة لم يُطالَب لها بعد. «لا» صريحة ⇒ المهمة موقوفة لإعادة المالك وحدها.
  // مستندات اللحاق المعتمدة (catchUp) لا تمرّ بالدفتر: الخادم يرفض كل ما قبل وقت التحويل، وهي قائمة صريحة
  // اعتمدها المالك. منع تكرارها: الصندوق المحلي (البصمة) + حجز الإرسال في دالة Edge بمعرّف المهمة.
  async function claimStage(emitter, status) {
    let blocked = 0;
    for (const job of store.jobs()) {
      if (job.provider !== "edari" || job.status !== status || job.ownerRetryOnly || job.catchUp) continue;
      job.ledger = job.ledger || {};
      if (job.ledger[emitter]) continue;
      let r = await ledger.claim(emitter, { provider: "edari", ...ledgerDoc(job) });
      if (!r.emit && r.reason === "doc_key_conflict") {
        const reuse = reusedNumberDecision(job);
        if (reuse.distinct) {
          // المفتاح المميَّز يُحفظ في المهمة: مرحلة تيليغرام والتأكيد يستعملانه نفسه.
          job.edariDocKey = reuse.docKey;
          emit("ledger_number_reused", { jobId: job.jobId, number: job.number, emitter, previous: reuse.previous });
          r = await ledger.claim(emitter, { provider: "edari", ...ledgerDoc(job) });
        } else {
          r = { ...r, reason: reuse.reason };
        }
      }
      if (r.emit) {
        job.ledger[emitter] = { token: r.token, reason: r.reason, at: new Date(now()).toISOString() };
      } else {
        blocked++;
        job.failed = true;
        job.ownerRetryOnly = true;
        job.failedAt = new Date(now()).toISOString();
        job.lastError = `ledger_${emitter}:${r.reason}`.slice(0, 120);
        emit("ledger_refused", { jobId: job.jobId, number: job.number, emitter, reason: r.reason });
      }
      store.saveJob(job);
    }
    return blocked;
  }

  // بعد الأثر: تأكيد كل مطالبة وصلت مهمتها إلى الحالة المطلوبة.
  async function finishStage(emitter, doneStatuses) {
    for (const job of store.jobs()) {
      const l = job.provider === "edari" && job.ledger && job.ledger[emitter];
      if (!l || !l.token || l.finished || !doneStatuses.includes(job.status)) continue;
      l.finished = await ledger.finish(emitter, { provider: "edari", ...ledgerDoc(job) }, { token: l.token }, true);
      store.saveJob(job);
    }
  }

  // هل في الصندوق مهمة قد تُطالَب أو تُؤكَّد في هذه الدورة؟ أوسع من اللازم عمداً: الزيادة دخول واحد، والنقص مطالبة بلا جلسة مؤكدة.
  function ledgerWork() {
    return store.jobs().some((j) => j.provider === "edari" && (
      (!j.ownerRetryOnly && !j.catchUp && (j.status === STATUS.RENDERED || (j.status === STATUS.UPLOADED && !(j.ledger && j.ledger.telegram))))
      || Object.values(j.ledger || {}).some((l) => l && l.token && !l.finished)));
  }

  // المراحل الخارجية (رفع، إرسال، تقرير) بعد الرصد، مشتركة بين الدورة واللحاق.
  async function effects(out, { mode, telegramOn, archiver, host, version }) {
    // دورة بلا مستند ينتظر الدفتر لا تسجّل الدخول (كانت دخولاً كل دقيقة بلا أي استدعاء). ومتى وُجد عمل فالدخول هنا قبل
    // أول مطالبة: فشله يوقف الدورة قبل الرفع والإرسال، ولا يُعامل كدفتر غير متاح (وإلا رُفع المستند بلا مطالبة).
    if (connectLedger && MODES[mode].upload && ledgerWork()) await connectLedger();
    if (MODES[mode].upload) {
      out.ledgerBlocked = await claimStage("archive", STATUS.RENDERED);
      out.upload = await archiver.uploadStage();
      await finishStage("archive", [STATUS.UPLOADED, STATUS.NOTIFIED]);
    }
    if (MODES[mode].notify && telegramOn && edge) {
      out.ledgerBlocked = (out.ledgerBlocked || 0) + await claimStage("telegram", STATUS.UPLOADED);
      out.notify = await archiver.notifyStage();
      await finishStage("telegram", [STATUS.NOTIFIED]);
    }
    out.report = await archiver.reportStage(host, version);
    out.driveState = archiver.driveState;
    return out;
  }

  function context() {
    const loaded = loadModesFile();
    const archiveRole = roleFor("archive", "edari", loaded).role;
    if (archiveRole !== "produce") return { idle: { status: "idle", modesState: loaded.state, role: archiveRole } };
    const telegramOn = roleFor("telegram", "edari", loaded).role === "produce";
    const mode = effectiveMode(cfg.mode, flagPresent());
    if (mode !== cfg.mode) emit("edari_dry_run_forced", { configured: cfg.mode, flag: false });
    const archiver = createArchiver({ cfg: { ...cfg, mode }, store, ameen: null, renderer, template, paper, getDrive, edge, log, now });
    return { loaded, telegramOn, mode, archiver, cutoverAt: loaded.modes.domains.invoices.cutoverAt || null };
  }

  function buildInvoices(snap, refRaw) {
    try {
      return buildCanonicalInvoices(snap, refRaw, mapping, canonicalOptions(cfg));
    } catch (err) {
      if (err && err.code === "PRINT_UNMAPPED") { emit("edari_print_unmapped", { missing: err.missing }); return null; }
      throw err;
    }
  }

  function itemNames(refRaw) {
    const names = new Map((refRaw.items_raw || []).map((r) => [String(r.Seq).trim().toLowerCase(), String(r.Name1 || "").trim()]));
    return (id) => names.get(String(id).trim().toLowerCase());
  }

  // المستندات المتأخرة (طلب المالك 2026-12-19): مستند رُصد ولم يصل إلى غايته (تيليغرام حين يتبع الإداري، وإلا
  // Drive) بعد lateMinutes، أو ينتظر الأرشفة (مرحّل وثابت) منذ أكثر منها. الموقوف لإعادة المالك يُعدّ متأخراً أيضاً
  // (held). قراءة فقط: لا يغيّر أي مهمة ولا يعيد إرسال شيء. dry-run ⇒ لا شيء متوقَّع وصوله ⇒ null.
  function purchaseHeld() {
    const out = [];
    for (const p of Object.values(edState().pending)) {
      const c = p.canonical;
      const docType = c ? invoiceDocType(c) : p.docType || PURCHASE_DOC_TYPE;
      const tag = { docType, label: DOC_LABELS[docType] || "مستند" };
      if (p.lastError === "balance_unverified" && c && gatedGroup(c)) out.push({ number: String(c.number), reason: p.balanceReason || "balance_unproven", ...tag });
      else if (p.purchase && (p.reason === "refused" || p.reason === "print_refused")) out.push({ number: p.number || "?", reason: `${p.reason}: ${String(p.detail || "").slice(0, 60)}`, ...tag });
    }
    return out.slice(0, 10);
  }

  function backlog({ mode, telegramOn }) {
    const m = MODES[mode];
    if (!m || !m.upload) return null;
    const done = m.notify && telegramOn && edge ? [STATUS.NOTIFIED] : [STATUS.UPLOADED, STATUS.NOTIFIED];
    const items = [...lateJobs(done), ...latePending()];
    items.sort((a, b) => b.ageMinutes - a.ageMinutes || a.number.localeCompare(b.number));
    return { count: items.length, oldestMinutes: items.length ? items[0].ageMinutes : 0, lateMinutes: cfg.lateMinutes, items: items.slice(0, 10) };
  }
  // عمر المستند بالدقائق إن كان متأخراً وضمن النافذة، وإلا null.
  function lateAge(since) {
    const t = typeof since === "number" ? since : Date.parse(since || "");
    const age = now() - t;
    if (!Number.isFinite(age) || age < cfg.lateMinutes * 60_000 || age > cfg.backlogWindowDays * 86_400_000) return null;
    return Math.floor(age / 60_000);
  }
  function lateJobs(done) {
    const out = [];
    for (const j of store.jobs()) {
      const ageMinutes = j.provider === "edari" && !done.includes(j.status) ? lateAge(j.createdAt) : null;
      if (ageMinutes === null) continue;
      out.push({ docType: j.docType, number: String(j.number), stage: j.status, held: Boolean(j.ownerRetryOnly), error: j.lastError ? String(j.lastError).slice(0, 60) : null, ageMinutes });
    }
    return out;
  }
  // المنتظر للأرشفة وحده (مرحّل وبلا سبب توقف)؛ غير المرحّل والمرفوض ليسا تأخراً من العامل.
  function latePending() {
    const ed = edState();
    const entries = [
      ...Object.values(ed.pending).filter((p) => !p.reason && p.canonical).map((p) => [p, invoiceDocType(p.canonical), p.canonical.number]),
      ...Object.entries(ed.vouchers.pending).filter(([, p]) => !p.reason && p.voucher).map(([num, p]) => [p, p.docType || "voucher", num]),
    ];
    const out = [];
    for (const [p, docType, number] of entries) {
      const ageMinutes = lateAge(p.observedAt);
      if (ageMinutes !== null) out.push({ docType, number: String(number), stage: "pending", held: false, error: p.lastError || null, ageMinutes });
    }
    return out;
  }

  async function cycle({ snap, ref = null, host = "", version = "dev" }) {
    const ctx = context();
    if (ctx.idle) return ctx.idle;
    const { mode, telegramOn, archiver, cutoverAt } = ctx;
    const prev = syncState.loadState(syncFile);
    if (!prev.baselinedAt) { emit("edari_needs_baseline", {}); return { status: "needs_baseline", mode }; }
    const refRaw = ref || snap;
    const built = buildInvoices(snap, refRaw);
    if (!built) return { status: "unmapped", mode };
    if (!edState().contentRefAt) emit("edari_content_ref_initialized", { invoices: setInvoiceContentRef(built) });
    const adv = syncState.advance(prev, snap, { now: new Date(now()).toISOString() });
    // خط أساس المشتريات قبل النظر في الفرق: ما وُجد لحظة التفعيل تاريخي (لا إرسال تاريخي دفعة واحدة).
    const bases = new Map(GATED_GROUPS.map((g) => [g.name, groupBaseline(g, snap)]));
    for (const g of GATED_GROUPS) if (bases.get(g.name) === "needs_full") emit(`edari_${g.event}_needs_full`, {});
    const byDoc = new Map(built.printable.map((x) => [x.canonical.docId, x]));
    const refusedByDoc = new Map(built.refused.map((x) => [String(x.docId).toLowerCase(), x]));
    const itemName = itemNames(refRaw);
    const outcomes = {};
    for (const [kind, ids] of [["added", adv.added], ["changed", adv.changed]]) {
      for (const raw of ids) {
        const id = String(raw).toLowerCase();
        // قبل أخذ أساس المشتريات (لقطة غير كاملة): لا يُنظر في فاتورة مشتريات أبداً، كي لا تُعدّ «جديدة» قديمةٌ.
        const wg = byDoc.get(id) ? gatedGroup(byDoc.get(id).canonical) : null;
        if (wg && bases.get(wg.name) === "needs_full") { const k = wg.name === "purchases" ? "purchase_wait_baseline" : `${wg.event}_wait_baseline`; outcomes[k] = (outcomes[k] || 0) + 1; continue; }
        const o = consider(id, kind, byDoc.get(id), refusedByDoc.get(id), cutoverAt, itemName);
        outcomes[o] = (outcomes[o] || 0) + 1;
      }
    }
    for (const id of undetectedEdits(byDoc)) {
      const o = consider(id, "changed", byDoc.get(id), null, cutoverAt, itemName);
      emit("edari_undetected_edit", { docId: id, number: byDoc.get(id).canonical.number, outcome: o });
      outcomes.undetected_edit = (outcomes.undetected_edit || 0) + 1;
    }
    // فاتورة حُذفت من الإداري قبل أرشفتها: تخرج من الانتظار فلا تُرسم ولا تُرفع ولا يُرسل عنها شيء.
    for (const raw of adv.deleted) {
      const id = String(raw).toLowerCase();
      const ed = edState();
      if (ed.pending[id]) {
        delete ed.pending[id];
        emit("edari_invoice_deleted_pending", { docId: id });
        outcomes.deleted_pending = (outcomes.deleted_pending || 0) + 1;
      }
      if (noteCancellation(id, "deleted", latestInvoice(id))) outcomes.purchase_cancelled = (outcomes.purchase_cancelled || 0) + 1;
    }
    // السندات: خط أساس عند أول دورة بعد التحديث (عامل أُخذ أساسه قبل دعم السندات)، ثم الفرق بالبصمة.
    const vs = edState().vouchers;
    const vOutcomes = {};
    let vFingerprints = null;
    if (cfg.vouchers !== false) {
      vFingerprints = vouchers.fingerprints(snap, vopt());
      // الإطفاء بعد تفعيل: أساس الوحدة يسقط، فلا يُرسل عند إعادة التفعيل ما أُنشئ أثناء الإطفاء دفعة واحدة.
      if (!vopt().unit && vs.unitBaselinedAt) { delete vs.unitBaselinedAt; emit("edari_voucher_unit_disabled", {}); }
      if (!vs.baselinedAt) {
        vs.fingerprints = vFingerprints;
        vs.baselinedAt = new Date(now()).toISOString();
        setVoucherContentRef(snap);
        emit("edari_voucher_baseline", { historical: Object.keys(vFingerprints).length });
        vOutcomes.baseline = Object.keys(vFingerprints).length;
      } else {
        if (!vs.contentRefAt) emit("edari_voucher_content_ref_initialized", { vouchers: setVoucherContentRef(snap) });
        if (vopt().unit && !vs.unitBaselinedAt) vOutcomes.unitBaseline = unitBaseline(snap, vFingerprints);
        const d = vouchers.diff(vs.fingerprints, vFingerprints);
        for (const [kind, nums] of [["added", d.added], ["changed", d.changed]]) {
          for (const num of nums) {
            const o = considerVoucher(num, kind, snap, cutoverAt);
            vOutcomes[o] = (vOutcomes[o] || 0) + 1;
          }
        }
        for (const num of d.deleted) {
          if (vs.pending[num]) { delete vs.pending[num]; emit("edari_voucher_deleted_pending", { number: num }); vOutcomes.deleted_pending = (vOutcomes.deleted_pending || 0) + 1; }
        }
      }
    }
    const created = await processPending({ byDoc, itemName, snap: cfg.vouchers !== false ? snap : null, cutoverAt });
    if (vFingerprints) vs.fingerprints = vFingerprints;
    store.saveState();
    syncState.saveState(syncFile, adv.state); // آخر خطوة: انقطاع قبلها يعيد الفرق نفسه، والبصمة تمنع أي تكرار
    const out = { status: "ok", mode, telegram: telegramOn, detect: { added: adv.added.length, changed: adv.changed.length, created, outcomes, vouchers: vOutcomes }, upload: null, notify: null, report: null };
    await effects(out, { mode, telegramOn, archiver, host, version });
    out.backlog = backlog({ mode, telegramOn });
    // للمشغّل: إشعارات الإلغاء، وفواتير المشتريات المحجوزة لتعذّر إثبات الرصيد أو لرفض بنائها (تنبيه صريح للمالك).
    out.notices = MODES[mode].upload ? pendingNotices() : [];
    out.purchaseHeld = purchaseHeld();
    if (out.backlog && out.backlog.count) emit("edari_backlog", { count: out.backlog.count, oldestMinutes: out.backlog.oldestMinutes, numbers: out.backlog.items.map((x) => x.number) });
    return out;
  }

  // ─── اللحاق ────────────────────────────────────────────────────────────────
  // بداية يوم دمشق (UTC+3 ثابت) لتاريخ «من»: حدّ الإنشاء والتاريخ معاً، كوقت تحويل خاص بالقائمة.
  // أو لحظة دقيقة بصيغة ISO بمنطقة زمنية (لحظة التحويل 2026-12-10T09:00:37Z: ما قبلها يغطيه الأمين).
  function dayStart(from) {
    const f = String(from || "");
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/.test(f) && Number.isFinite(Date.parse(f))) return new Date(f).toISOString();
    if (!/^\d{4}-\d{2}-\d{2}$/.test(f)) throw new Error("catch-up: from must be YYYY-MM-DD or an ISO instant with a zone");
    return new Date(`${f}T00:00:00+03:00`).toISOString();
  }

  // كل ما يُرسل لو اعتُمد: فواتير جملة البيع ثم السندات منذ «من»، مع قرار كل واحد وسببه. قراءة فقط.
  function listSince(snap, from, ref = null) {
    const fromAt = dayStart(from);
    const refRaw = ref || snap;
    const built = buildInvoices(snap, refRaw);
    if (!built) return { status: "unmapped" };
    const itemName = itemNames(refRaw);
    const invoicesOut = [];
    const retail = { count: 0 }; // المفرق لا يُرسل أبداً: يُعدّ فقط
    for (const item of built.printable) {
      const c = item.canonical;
      // بوقت الإنشاء (قرار المالك): ما أُنشئ قبل «من» خارج القائمة أياً كان تاريخه المحاسبي.
      const created = Date.parse(c.createdAt || "");
      if (Number.isFinite(created) ? created < Date.parse(fromAt) : c.date < damascusDate(fromAt)) continue;
      if (c.kind === "sale" && c.channel === "retail") { retail.count++; continue; }
      if (!archivableSale(c)) continue;
      let decision = decide(c, fromAt);
      let model = null;
      if (decision === "emit") {
        if (!c.posted) decision = "unposted";
        else {
          try { model = invoiceModel(item, itemName); invoiceExpectations(model, c); } catch (err) { decision = err && err.code === "VERIFY" ? `check_${err.check}` : "print_refused"; }
        }
      }
      const archived = store.latestVersion(invoiceDocType(c), yearGuid("invoice", c.docId));
      invoicesOut.push({
        number: String(c.number), docId: c.docId, channel: c.channel, date: c.date, createdAt: c.createdAt, customer: c.partyName || "",
        currency: c.currency, net: model ? Math.round(template.invoiceSummary(model).net * 100) / 100 : null,
        lines: c.lines.length, decision, alreadySent: Boolean(archived && archived.status === STATUS.NOTIFIED),
      });
    }
    // فاتورة لم يقبلها مصدر الطباعة (مثل RETAIL_SYP_RATE_MISSING) تظهر في القائمة بقرار refused وسببه، لا تختفي.
    const heads = new Map((snap.invoice_heads_raw || []).map((h) => [String(h.Seq).trim().toLowerCase(), h]));
    for (const r of built.refused) {
      if (retailBook(r.book)) continue;
      const h = heads.get(String(r.docId).trim().toLowerCase());
      const date = h ? String(h.Date || "").slice(0, 10) : "";
      if (date && date < damascusDate(fromAt)) continue;
      invoicesOut.push({ number: String(r.number), docId: String(r.docId), book: r.book, date: date || null, createdAt: null, decision: "refused", reason: r.code || String(r.reason || "").slice(0, 120), alreadySent: false });
    }
    const vouchersOut = [];
    for (const num of vRows(snap).keys()) {
      const r = vouchers.classify(snap, num, { cutoverAt: fromAt, mapping, noBalance, ...vopt() });
      if (!r.printable && !["receipt", "payment"].includes(r.kind)) continue; // قبل «من» أو منقول أو ليس سنداً
      vouchersOut.push(r.printable
        ? { number: String(num), kind: r.kind, date: r.voucher.date, createdAt: r.createdAt, party: r.voucher.party.name, amount: r.voucher.amount, currency: r.voucher.currencyIso, decision: r.posted ? "emit" : "unposted" }
        : { number: String(num), kind: r.kind, decision: "unsupported", reason: r.blockReason });
    }
    const byTime = (a, b) => String(a.createdAt || a.date).localeCompare(String(b.createdAt || b.date)) || Number(a.number) - Number(b.number);
    invoicesOut.sort(byTime);
    vouchersOut.sort(byTime);
    return {
      schema: "ozk.edari-archive-catchup-list.v1", from, fromAt, generatedAt: new Date(now()).toISOString(),
      invoices: invoicesOut, vouchers: vouchersOut, retailExcluded: retail.count,
      suggested: { schema: CATCH_UP_SCHEMA, from, invoices: invoicesOut.filter((x) => x.decision === "emit" && !x.alreadySent).map((x) => x.docId), vouchers: vouchersOut.filter((x) => x.decision === "emit").map((x) => x.number) },
    };
  }

  // طابور اللحاق: بنود القائمة الموجودة في اللقطة، بالترتيب الزمني. البند معرّف المستند (docId، ما تقترحه القائمة)
  // أو رقمه. رقم يطابق أكثر من فاتورة (الجملة والمفرق دفتران) ⇒ لا إرسال له، ويظهر «ambiguous_number» كي يُكتب
  // معرّفه بدلاً منه.
  function catchUpQueue(snap, built, want, results) {
    const sales = built.printable.filter((item) => archivableSale(item.canonical));
    const byNumber = new Map();
    for (const { canonical: c } of sales) byNumber.set(String(c.number), (byNumber.get(String(c.number)) || 0) + 1);
    const queue = [];
    const found = { invoices: new Set(), vouchers: new Set() };
    for (const item of sales) {
      const c = item.canonical;
      const key = [String(c.docId), String(c.number)].find((k) => want.invoices.has(k));
      if (!key) continue;
      found.invoices.add(key);
      if (key === String(c.number) && byNumber.get(key) > 1) { results.push({ kind: "invoice", number: key, result: "ambiguous_number" }); continue; }
      queue.push({ kind: "invoice", at: c.createdAt || c.date, number: String(c.number), docId: c.docId, item });
    }
    const rowsByNum = vRows(snap);
    for (const num of want.vouchers) {
      const rows = rowsByNum.get(num);
      if (!rows) continue;
      found.vouchers.add(num);
      queue.push({ kind: "voucher", at: rows.map((x) => x.DtCreated).filter(Boolean).sort()[0] || "", number: num });
    }
    queue.sort((a, b) => String(a.at).localeCompare(String(b.at)) || Number(a.number) - Number(b.number));
    const missing = [...[...want.invoices].filter((n) => !found.invoices.has(n)).map((n) => ({ kind: "invoice", number: n })),
      ...[...want.vouchers].filter((n) => !found.vouchers.has(n)).map((n) => ({ kind: "voucher", number: n }))];
    return { queue, missing };
  }

  // بند لحاق واحد ⇒ نتيجته («created»، «same»، أو سبب عدم الإرسال).
  async function catchUpInvoice(q, fromAt, itemName) {
    const c = q.item.canonical;
    const d = decide(c, fromAt);
    if (d !== "emit") return d;
    if (!c.posted) return "unposted";
    const updated = Date.parse(c.updatedAt || "");
    if (Number.isFinite(updated) && now() - updated < cfg.stableSeconds * 1000) return "unstable_retry_later";
    return archiveInvoice(c.docId, { canonical: c, model: invoiceModel(q.item, itemName) }, { catchUp: true });
  }
  async function catchUpVoucher(q, snap, fromAt) {
    const r = vouchers.classify(snap, q.number, { cutoverAt: fromAt, mapping, noBalance, ...vopt() });
    if (!r.printable) return `refused_${r.kind}`;
    if (!r.posted) return "unposted";
    return archiveVoucher(q.number, { voucher: r.voucher, balance: r.balance, html: r.html, docType: r.docType, createdAt: r.createdAt }, { catchUp: true });
  }

  // إرسال القائمة المعتمدة وحدها: بنودها فقط، بالترتيب الزمني، مرة واحدة (البصمة تمنع أي تكرار عند إعادة التشغيل).
  // نفس القالب والفحص والوضع وملف التفعيل ومجال تيليغرام؛ الفرق الوحيد أن «من» يحل محل وقت التحويل.
  async function catchUp({ snap, ref = null, list, host = "", version = "dev" }) {
    if (!list || list.schema !== CATCH_UP_SCHEMA) throw new Error(`catch-up: ${CATCH_UP_SCHEMA} required`);
    const ctx = context();
    if (ctx.idle) return ctx.idle;
    const { mode, telegramOn, archiver } = ctx;
    const fromAt = dayStart(list.from);
    const want = { invoices: new Set((list.invoices || []).map(String)), vouchers: new Set((list.vouchers || []).map(String)) };
    const refRaw = ref || snap;
    const built = buildInvoices(snap, refRaw);
    if (!built) return { status: "unmapped", mode };
    const itemName = itemNames(refRaw);
    const results = [];
    const { queue, missing } = catchUpQueue(snap, built, want, results);
    for (const q of queue) {
      try {
        const result = q.kind === "invoice" ? await catchUpInvoice(q, fromAt, itemName) : await catchUpVoucher(q, snap, fromAt);
        results.push({ kind: q.kind, number: q.number, result });
      } catch (err) {
        emit(err && err.code === "VERIFY" ? "content_check_failed" : "catch_up_error", { kind: q.kind, number: q.number, code: err && err.code, check: err && err.check, message: err && err.message });
        results.push({ kind: q.kind, number: q.number, result: `error_${(err && (err.check || err.code)) || "ERROR"}` });
      }
    }
    store.saveState();
    emit("catch_up", { requested: want.invoices.size + want.vouchers.size, created: results.filter((r) => r.result === "created").length, adopted: results.filter((r) => r.result === "adopted").length, missing: missing.length });
    const out = { status: "ok", mode, telegram: telegramOn, catchUp: { from: list.from, results, missing }, upload: null, notify: null, report: null };
    return effects(out, { mode, telegramOn, archiver, host, version });
  }

  return { cycle, baseline, catchUp, listSince, derivedGuid, ledgerDoc, backlog: (mode = cfg.mode, telegramOn = true) => backlog({ mode, telegramOn }) };
}

// حارس المهلة للدورة كلها: لا يعتمد على مهلة كل اتصال وحدها (رسم Edge، دفتر، Drive، Edge...). عند انقضائها
// onTimeout (في main: سطر سجل ثم process.exit(124)) — لا شيء يُحفظ بعدها، وكل ما سبقها محفوظ مهمةً مهمة،
// فالدورة التالية تكمل: ملف Drive يُعثر عليه بمعرّف المهمة، وحجز Edge بمعرّف المهمة يمنع رسالة ثانية.
function armWatchdog(seconds, onTimeout, { setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  const ms = Math.max(1, Number(seconds) || 0) * 1000;
  let fired = false;
  const handle = setTimer(() => { fired = true; onTimeout(); }, ms);
  return { cancel: () => { if (!fired) clearTimer(handle); }, get fired() { return fired; } };
}

// نسخة واحدة: منفذ محلي يحرّره النظام لحظة موت العملية (نمط عامل الأمين، بمنفذ مختلف كي لا يتصادما).
function acquireLock(port) {
  return new Promise((resolve, reject) => {
    const srv = require("net").createServer();
    srv.once("error", (err) => reject(err.code === "EADDRINUSE" ? new Error("نسخة أخرى من عامل أرشيف الإداري تعمل") : err));
    srv.listen(port, "127.0.0.1", () => resolve(srv));
  });
}

function readUserConfig(file = process.env.OZK_EDARI_ARCHIVE_CONFIG || CONFIG_FILE) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : {};
}

// بديل الدفتر لأوامر لا تتصل بـSupabase (تجربة جافة، قائمة اللحاق): يرفض كل استدعاء ⇒ مغلق عند الفشل.
const NO_LEDGER_RPC = async (name) => { throw new Error(`no ledger connection in this run (${name})`); };

async function main(argv) {
  const arg = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const cfg = edariConfig(readUserConfig());
  // للمشغّل قبل أخذ أي لقطة: الأرشفة على الإداري الآن؟ (ملف الأوضاع المحلي وحده، بلا شبكة)
  if (argv.includes("--check-modes")) {
    const loaded = loadModes(cfg.modesPath, loadEdariAccess());
    return { modesState: loaded.state, archive: roleFor("archive", "edari", loaded).role, telegram: roleFor("telegram", "edari", loaded).role };
  }
  const store = createStore(cfg.dataDir);
  if (argv.includes("--status")) {
    const ed = store.state.edari || {};
    return { mode: cfg.mode, flag: fs.existsSync(FLAG_FILE), ...store.summary({ notifyEnabled: MODES[cfg.mode].notify }), pending: Object.keys(ed.pending || {}).length, pendingVouchers: Object.keys((ed.vouchers || {}).pending || {}).length };
  }
  const snapDir = arg("snap");
  if (!snapDir) throw new Error("--snap required");
  const mapping = JSON.parse(fs.readFileSync(cfg.mappingPath || activeMappingFile(), "utf8"));
  // قائمة الحسابات النقدية إلزامية: بلاها قد يُطبع رصيد لحساب نقدي (حادثة 7225 في الطباعة الآلية).
  if (!cfg.noBalancePartiesPath) throw new Error("noBalancePartiesPath required (no-balance-parties.json)");
  const noBalance = readNoBalanceParties(cfg.noBalancePartiesPath);
  const listSince = arg("list-since");
  if (listSince) {
    // قراءة فقط: لا قفل ولا رسم ولا شبكة ولا كتابة في الصندوق.
    // القائمة لا تلمس الدفتر؛ مع إعداد enforce يرفض عميل الدفتر البدء بلا rpc (حادثة C1 2026-12-13) ⇒ بديل يرفض كل استدعاء.
    const ea = createEdariArchive({ cfg, store, renderer: null, paper: null, mapping, noBalance, rpc: NO_LEDGER_RPC });
    const r = ea.listSince(loadSnapshot(snapDir).raw, listSince, arg("ref") ? loadSnapshot(arg("ref")).raw : null);
    const outFile = arg("out");
    if (outFile) fs.writeFileSync(outFile, JSON.stringify(r, null, 2));
    return { status: r.status || "ok", invoices: (r.invoices || []).length, vouchers: (r.vouchers || []).length, retailExcluded: r.retailExcluded, out: outFile || null };
  }
  const lock = await acquireLock(cfg.lockPort);
  const logDir = path.join(cfg.dataDir, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const log = (e) => { try { fs.appendFileSync(path.join(logDir, `edari-archive-${new Date().toISOString().slice(0, 10)}.jsonl`), `${JSON.stringify(e)}\n`); } catch { /* السجل لا يوقف العامل */ } };
  // المهلة: للدورة الآلية دائماً (cycleTimeoutSeconds)، ولخط الأساس واللحاق اليدويين فقط إن طُلبت بـ--timeout-seconds.
  const manual = argv.includes("--baseline") || argv.includes("--catch-up");
  const timeoutSeconds = Number(arg("timeout-seconds", manual ? 0 : cfg.cycleTimeoutSeconds));
  const watchdog = timeoutSeconds > 0 ? armWatchdog(timeoutSeconds, () => {
    log({ at: new Date().toISOString(), event: "cycle_timeout", provider: "edari", seconds: timeoutSeconds });
    console.error(`edari-archive: cycle timeout after ${timeoutSeconds}s`);
    process.exit(EXIT_CYCLE_TIMEOUT);
  }) : null;
  const host = `${os.hostname()}${HOST_SUFFIX}`.slice(0, 64);
  try {
    const loaded = loadSnapshot(snapDir);
    const snap = loaded.raw;
    const fiscalYear = requireActiveAlias(loaded.manifest.alias); // سنة غير نشطة أو قاعدة مجهولة ⇒ لا أرشفة ولا إرسال
    const { createRenderer, puppeteerPath } = require(path.join(DA, "renderer"));
    const { paperFor } = require(path.join(DA, "..", "..", "manual-a4-print", "lib", "paper"));
    const renderer = createRenderer({ browserPath: cfg.browserPath });
    const mode = effectiveMode(cfg.mode, fs.existsSync(FLAG_FILE));
    const deps = { getDrive: () => null, edge: null, rpc: null };
    if (MODES[mode].upload) {
      const { readSecret } = require(path.join(DA, "secrets"));
      const { createDrive } = require(path.join(DA, "drive"));
      let drive = null;
      deps.getDrive = () => drive || (drive = createDrive({ credentials: readSecret("google-oauth", cfg.secretDir), expectedEmail: cfg.expectedAccountEmail }));
      if (MODES[mode].notify) {
        const secret = readSecret("notify", cfg.secretDir);
        if (!secret) throw new Error("سرّ دالة الإشعار غير محفوظ (set-secret.ps1 -Name notify)");
        deps.edge = require(path.join(DA, "edge")).createEdge({ url: cfg.edgeUrl, secret, host });
      }
      if (cfg.ledgerMode !== "off") {
        const { supabaseRpcFromEnv, workerIdentity, RPC_TIMEOUT_MS } = require("./worker-rpc");
        workerIdentity(); // هوية ناقصة تُفشل الدورة من أولها كما كانت، لا عند أول مستند
        let session = null;
        deps.connectLedger = () => (session ||= supabaseRpcFromEnv(process.env, globalThis.fetch, RPC_TIMEOUT_MS));
        deps.rpc = async (name, args) => (await deps.connectLedger())(name, args);
      }
    } else if (cfg.ledgerMode !== "off") {
      // تجربة جافة (بلا الملف المفعِّل) مع إعداد enforce: لا تسجيل دخول ولا اتصال. عميل الدفتر يرفض البدء بلا rpc
      // (حادثة B1 2026-12-13: «rpc required unless mode is off» أوقف خط الأساس). بديل يرفض كل استدعاء ⇒ مغلق عند
      // الفشل: لو ظهر الملف المفعِّل أثناء هذه العملية لا يُرفع ولا يُرسل شيء بلا دفتر.
      deps.rpc = NO_LEDGER_RPC;
    }
    const ea = createEdariArchive({ cfg, store, renderer, paper: paperFor("A4", { papers: ["A4"] }), log, mapping, noBalance, fiscalYear, ...deps });
    try {
      if (argv.includes("--baseline")) return ea.baseline(snap);
      // تبعية الرسم تُحمَّل كسولاً عند أول مستند: غيابها كان يُفشل كل مستند بـMODULE_NOT_FOUND بينما تنجح الدورة
      // (حادثة C2 2026-12-13: tools/drive-invoice-archive/node_modules غير مثبّت في نسخة المستودع على الجهاز).
      // فحص مبكر ⇒ الدورة كلها تفشل برسالة واضحة، ولا يُقرأ فرق ولا يُحفظ شيء. خط الأساس لا يرسم فلا يحتاجها.
      try { puppeteerPath(); } catch (err) {
        const e = new Error(`puppeteer-core غير مثبّت لعامل الأرشيف (npm ci --omit=dev في tools/drive-invoice-archive): ${String(err && err.message).split("\n")[0]}`);
        e.code = "RENDER_DEPENDENCY_MISSING";
        throw e;
      }
      const ref = arg("ref") ? loadSnapshot(arg("ref")).raw : null;
      const catchUpFile = arg("catch-up");
      if (catchUpFile) {
        const list = JSON.parse(fs.readFileSync(catchUpFile, "utf8").replace(/^\uFEFF/, ""));
        return await ea.catchUp({ snap, ref, list, host, version: "edari-archive" });
      }
      return await ea.cycle({ snap, ref, host, version: "edari-archive" });
    } finally {
      await renderer.close().catch(() => {});
    }
  } finally {
    if (watchdog) watchdog.cancel();
    lock.close();
  }
}

if (require.main === module) {
  let settled = false;
  process.on("beforeExit", () => {
    if (settled) return;
    console.error("edari-archive: main never settled (nothing left to wait for)");
    process.exit(EXIT_UNSETTLED);
  });
  require("./worker-rpc").thenEndSessions(main(process.argv.slice(2))).then((r) => { settled = true; console.log(JSON.stringify(r)); process.exit(0); }, (e) => { settled = true; console.error(e && e.message); process.exit(1); });
}

module.exports = { DOC_TYPE, PURCHASE_DOC_TYPE, PURCHASE_RETURN_DOC_TYPE, SALE_RETURN_DOC_TYPE, PURCHASE_HTML_OPTIONS, SALE_RETURN_HTML_OPTIONS, FLAG_FILE, CONFIG_FILE, EDARI_DEFAULTS, CATCH_UP_SCHEMA, HOST_SUFFIX, INVOICE_HTML_OPTIONS, EXIT_CYCLE_TIMEOUT, EXIT_UNSETTLED, derivedGuid, voucherVersionHashes, edariConfig, effectiveMode, createEdariArchive, armWatchdog, canonicalOptions, readUserConfig, main };
