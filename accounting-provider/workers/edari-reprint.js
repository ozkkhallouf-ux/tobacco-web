"use strict";
// إعادة طباعة إيصال كاشير من الإداري (المرحلة A) — يستدعيه tools/cashier-reprint/cashier-reprint-edari.ps1
// بعملية node مستقلة. لا يطبع ولا يتصل بطابعة: يقرّر ويجهّز ملف الإيصال JSON فقط، والطباعة يجريها
// الرسّام الحي نفسه (ozk-print-bridge/live-renderer/OzkReceiptRenderer.psm1) من أداة الكاشير بعد التأكيد.
//
//   node edari-reprint.js role    --modes <modes.json>
//   node edari-reprint.js resolve --snap <لقطة موجّهة> [--ref <لقطة مرجعية>] --number N [--date YYYY-MM-DD]
//        [--modes <modes.json>] [--mapping <json>] [--no-balance-parties <json>]
//   node edari-reprint.js prepare  (وسائط resolve) --request-id <guid> --out <receipt.json> [--ledger off|observe|enforce]
//
// القواعد (قرار المالك):
//   * المجال reprint يجب أن يكون على الإداري (local-modes)، وإلا لا شيء.
//   * فاتورة كاشير وحدها: بيع (sale) في دفتر المفرق (channel=retail، «مبيعات مركز»). فاتورة الجملة لا تصل الحرارية.
//   * المنقول من الأمين (وسم البيان) لا يُطبع أبداً، ولا ما أُنشئ قبل التحويل (cutoverAt) أو تاريخه قبل يومه.
//   * prepare مع الدفتر مضبوطاً: accounting_reprint_authorize لكل طلب (request_id) مرة واحدة، ويُسجَّل في Supabase.
//     enforce: «لا» صريحة أو تعذّر الوصول ⇒ لا طباعة (الطلب يدوي ويمكن إعادته بأمان). observe: يُسأل ويُسجّل فقط.
// الخرج سطر JSON واحد بمحارف ASCII (\uXXXX للعربية) كي يقرأه Windows PowerShell 5.1 بلا تشويه ترميز.

const { activeAlias, BARE_ID_YEAR, mappingFile, readableYears, registeredYear, scopedId } = require("../lib/fiscal-year");
const fs = require("fs");
const path = require("path");
const { loadModes, roleFor, DEFAULT_PATH } = require("../lib/local-modes");
const { loadEdariAccess } = require("../lib/worker-gate");
const { emissionDecision } = require("../lib/canonical-invoice");
const { toReceiptModel } = require("../lib/receipt-model");
const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source");
const { readNoBalanceParties } = require("./edari-print-preview");
const { invoiceBalanceAt, balanceForPrint, unverifiedAlert, withUnverifiedNotice } = require("../lib/invoice-balance");
const { loadSnapshot } = require("./edari-shadow-sync");

const DOC_TYPE = "retail_invoice";
const LEDGER_MODES = Object.freeze(["off", "observe", "enforce"]);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const s = (v) => (v == null ? "" : String(v).trim());

// اليوم بتوقيت دمشق (UTC+3 ثابت منذ 2022) كما يحسبه accounting_reprint_authorize: (cutover at time zone 'Asia/Damascus')::date.
function damascusDate(iso) {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? new Date(t + 3 * 3600_000).toISOString().slice(0, 10) : null;
}

// مصدر إعادة الطباعة الآن: edari | ameen | off. ملف غائب أو تالف ⇒ الأمين (القاعدة غير المتماثلة في local-modes).
function reprintProvider(loaded) {
  if (roleFor("reprint", "edari", loaded).role === "produce") return "edari";
  if (roleFor("reprint", "ameen", loaded).role === "produce") return "ameen";
  return "off";
}

// نفس شروط accounting_reprint_authorize محلياً: المنقول، وما قبل التحويل بوقت الإنشاء وبتاريخ الفاتورة.
function reprintDecision(c, cutoverAt) {
  const d = emissionDecision(c, { activeProvider: "edari", cutoverAt: cutoverAt || null });
  if (d !== "emit") return d;
  if (c.date < damascusDate(cutoverAt)) return "suppress_historical_date";
  return "emit";
}

// رصيد إعادة الطباعة = رصيد الطباعة الآلية نفسه (طلب عمر 2026-12-15، البند 2): من دفتر الإداري عند الفاتورة بعملة
// الحساب (lib/invoice-balance.js)، فتعطي الفاتورة الرصيدين نفسيهما مهما تأخرت إعادة طباعتها ومهما تلتها حركات. لقطة
// by_number تحمل الدفتر كاملاً (ledger_raw). تعذّر الإثبات ⇒ لا رقم، وعبارة «تعذّر التحقق» على الإيصال. الكاش مخفي.
function reprintBalance(item, noBalance) {
  return invoiceBalanceAt(item, noBalance);
}

const REFUSAL = Object.freeze({
  suppress_migrated: ["refused_migrated", (n) => `الفاتورة رقم ${n} منقولة من الأمين (أرشيف تاريخي) ولا تُعاد طباعتها من الإداري. اطبعها من أرشيف الأمين إن لزم.`],
  suppress_before_cutover: ["refused_before_cutover", (n) => `الفاتورة رقم ${n} أُنشئت في الإداري قبل لحظة التحويل المعتمدة، فلا تُعاد طباعتها من هنا.`],
  suppress_historical_date: ["refused_before_cutover", (n) => `تاريخ الفاتورة رقم ${n} قبل يوم التحويل إلى الإداري، فلا تُعاد طباعتها من هنا.`],
  suppress_no_cutover: ["refused_before_cutover", () => "لا لحظة تحويل معتمدة للإداري في ملف الأوضاع، فلا تُطبع أي فاتورة إداري."],
  suppress_unknown_created_at: ["refused_before_cutover", (n) => `وقت إنشاء الفاتورة رقم ${n} غير معروف، فلا يمكن التحقق أنها بعد التحويل. لم يُطبع شيء.`],
  suppress_inactive_provider: ["not_active", () => "إعادة الطباعة ليست على الإداري الآن. لم يُطبع شيء."],
});

function result(Status, Message, extra = {}) {
  return { Status, Message, Provider: "edari", ...extra };
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
}

// opts: { snapDir, refDir?, number, date?, modesPath?, mapping?, noBalance?, now?, loaded?, snap?, ref? }
function resolveReceipt(opts) {
  const bad = invalidInput(opts);
  if (bad) return bad;
  const loaded = opts.loaded || loadModes(opts.modesPath || DEFAULT_PATH, loadEdariAccess());
  if (reprintProvider(loaded) !== "edari") return result("not_active", "إعادة الطباعة ليست على الإداري الآن (ملف الأوضاع). لم يُطبع شيء.");
  const cutoverAt = (loaded.modes.domains.invoices && loaded.modes.domains.invoices.cutoverAt) || null;
  const now = opts.now || Date.now();
  let snap = opts.snap, ref = opts.ref;
  let year = opts.year || null;
  try {
    if (!snap) {
      const loadedSnap = loadSnapshot(opts.snapDir, { now });
      snap = loadedSnap.raw;
      // السنة من القاعدة المقروءة فعلاً. alias غير مسجَّل (مختبر) ⇒ السنة النشطة.
      year = registeredYear(loadedSnap.manifest.alias) || registeredYear(activeAlias());
    }
    if (!ref) ref = opts.refDir ? loadSnapshot(opts.refDir, { now }).raw : snap;
  } catch (err) {
    return result("connection_failed", `تعذّرت قراءة لقطة الإداري (${s(err && err.message).slice(0, 80)}). لم يُطبع شيء.`);
  }
  return resolveFromRaw({ ...opts, snap, ref, year, cutoverAt, now });
}

function invalidInput(opts) {
  const number = Number(opts.number);
  if (!Number.isInteger(number) || number <= 0) return result("invalid_input", "أدخل رقم فاتورة صحيحاً.");
  const date = s(opts.date);
  if (date && !DAY.test(date)) return result("invalid_input", "صيغة التاريخ يجب أن تكون yyyy-MM-dd.");
  return null;
}

// الحسم من لقطة خام جاهزة ووقت تحويل معروف — مشترك بين اللقطة المحلية (OZK2026) ولقطة by_number عن بُعد
// (جهاز المحاسب عبر مستمع OZK2026، edari-reprint-remote.js). كل قواعد الرفض أدناه واحدة للمسارين.
// year: سنة الشركة المقروءة؛ تحدّد mapping (إن لم يُمرَّر) وتسبق المعرّف بعد 2026 (2027:5)، فلا يصطدم إذن أو قفل أو
// «آخر إعادة طباعة» لفاتورة 2027 بفاتورة 2026 حملت الرقم الداخلي نفسه.
// opts: { snap, ref, number, date?, year?, cutoverAt, mapping?, now? }
function resolveFromRaw(opts) {
  const bad = invalidInput(opts);
  if (bad) return bad;
  const number = Number(opts.number);
  const date = s(opts.date);
  const { snap, ref, cutoverAt } = opts;
  const year = opts.year || BARE_ID_YEAR;
  const now = opts.now || Date.now();
  let built;
  try {
    built = buildCanonicalInvoices(snap, ref, opts.mapping || readJson(mappingFile(year)));
  } catch (err) {
    if (err && err.code === "PRINT_UNMAPPED") return result("unmapped", "قواعد طباعة الإداري غير مثبتة بعد على هذا الجهاز (PRINT_UNMAPPED). لم يُطبع شيء.");
    throw err;
  }
  const sameNumber = (x) => s(x) === String(number);
  const all = built.printable.filter((x) => sameNumber(x.canonical.number) && (!date || x.canonical.date === date));
  const cashier = all.filter((x) => x.canonical.kind === "sale" && x.canonical.channel === "retail");
  const dateText = date ? ` بتاريخ ${date}` : "";
  if (cashier.length > 1) {
    const dates = [...new Set(cashier.map((x) => x.canonical.date))];
    if (dates.length === cashier.length) return result("ambiguous", `يوجد أكثر من فاتورة كاشير بالرقم ${number} (بتواريخ: ${dates.join("، ")}). اختر التاريخ الصحيح.`, { Dates: dates });
    return result("ambiguous", `يوجد أكثر من فاتورة كاشير بالرقم ${number}${dateText} وبالتاريخ نفسه. لن تُطبع أي فاتورة؛ راجع الإداري.`, { Dates: [] });
  }
  if (cashier.length === 0) {
    const refused = built.refused.filter((r) => sameNumber(r.number));
    if (refused.length) return result("refused_invoice", `فاتورة الإداري رقم ${number} لا يمكن تحويلها إلى إيصال كاشير (${s(refused[0].reason).slice(0, 120)}). لم يُطبع شيء.`);
    if (all.length) return result("not_cashier", `الرقم ${number}${dateText} يخص فاتورة جملة أو مرتجعاً وليست فاتورة كاشير «مبيعات مركز». لا تُطبع على الطابعة الحرارية.`);
    return result("not_found", `لا توجد فاتورة كاشير بالرقم ${number}${dateText} في لقطة الإداري الحديثة.${otherYearHint(year)}`);
  }
  const item = cashier[0];
  const c = item.canonical;
  if (!c.posted) return result("not_posted", `فاتورة الكاشير رقم ${number}${dateText} في الإداري غير مرحّلة، فلا تُطبع.`);
  const decision = reprintDecision(c, cutoverAt);
  const created = Date.parse(c.createdAt || "");
  const invoice = {
    Number: number, Date: c.date, Total: Math.round((c.total - c.discount + c.extra) * 100) / 100, Currency: c.currency,
    Customer: c.partyName || "-", AgeSeconds: Number.isFinite(created) ? Math.round((now - created) / 1000) : null,
    DocId: scopedId(year, c.docId), CreatedAt: c.createdAt,
  };
  if (decision !== "emit") {
    const [status, msg] = REFUSAL[decision] || ["refused", () => `الفاتورة رقم ${number} لا تُطبع (${decision}).`];
    return result(status, msg(number), { Decision: decision, Invoice: invoice });
  }
  return result("ok", "", { Decision: decision, Invoice: invoice, year, item, itemName: itemNameResolver(ref) });
}

// بعد الانتقال السنوي الرقم نفسه موجود في السنتين: بلا تاريخ يُبحث في السنة النشطة وحدها.
function otherYearHint(year) {
  const others = readableYears().filter((y) => y !== year);
  return others.length ? ` البحث كان في سنة ${year}؛ لفاتورة من سنة ${others.join(" أو ")} أدخل تاريخها.` : "";
}

function itemNameResolver(ref) {
  const names = new Map((ref.items_raw || []).map((r) => [s(r.Seq).toLowerCase(), s(r.Name1)]));
  return (id) => names.get(id);
}

// accounting_reprint_authorize: كل request_id يُسمح مرة واحدة ويُسجَّل بهوية العامل.
async function authorize(ledgerMode, rpc, c, requestId, year = BARE_ID_YEAR) {
  if (ledgerMode === "off") return { mode: "off", go: true, reason: "ledger_off" };
  let r;
  try {
    r = await rpc("accounting_reprint_authorize", {
      p_provider: "edari", p_doc_type: DOC_TYPE, p_doc_id: scopedId(year, c.docId), p_request_id: requestId,
      p_doc_date: c.date, p_created_at: c.createdAt, p_migrated: c.migratedFromAmeen === true,
    });
  } catch (err) {
    if (ledgerMode === "observe") return { mode: ledgerMode, go: true, reason: "observe:unreachable" };
    return { mode: ledgerMode, go: false, reason: "unreachable", error: s(err && err.message).slice(0, 120) };
  }
  const go = !!(r && r.go);
  const reason = s(r && r.reason) || (go ? "reprint_authorized" : "refused");
  if (ledgerMode === "observe") return { mode: ledgerMode, go: true, reason: `observe:${reason}` };
  return { mode: ledgerMode, go, reason };
}

// opts: resolveReceipt + { requestId, outFile, ledgerMode, rpc, noBalance }
async function prepareReceipt(opts) {
  const requestId = s(opts.requestId);
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)) return result("invalid_input", "معرّف الطلب غير صالح.");
  const ledgerMode = opts.ledgerMode || "off";
  if (!LEDGER_MODES.includes(ledgerMode)) return result("blocked", `وضع الدفتر غير معروف: ${ledgerMode}`);
  if (!opts.outFile) return result("blocked", "مسار ملف الإيصال مطلوب.");
  // resolver: حسم بديل (المسار البعيد يحسم من لقطة by_number جلبها مسبقاً). الافتراضي: اللقطة المحلية وملف الأوضاع.
  const r = (opts.resolver || resolveReceipt)(opts);
  if (r.Status !== "ok") return r;
  const { item, itemName } = r;
  const c = item.canonical;
  let auth;
  if (ledgerMode === "off") auth = await authorize("off", null, c, requestId);
  else {
    let rpc = opts.rpc;
    try {
      if (!rpc) rpc = await require("./worker-rpc").supabaseRpcFromEnv();
    } catch (err) {
      rpc = async () => { throw err; };
    }
    auth = await authorize(ledgerMode, rpc, c, requestId, r.year);
  }
  const base = { Decision: r.Decision, Invoice: r.Invoice, Authorization: auth };
  if (!auth.go) {
    if (auth.reason === "unreachable") return result("authorization_unavailable", "تعذّر التحقق من إذن إعادة الطباعة في دفتر المُصدِرات. لم يُطبع شيء؛ أعد المحاولة بعد عودة الاتصال.", base);
    if (auth.reason === "request_already_authorized") return result("duplicate_request", "هذا الطلب أُذن به سابقاً (إعادة محاولة تقنية). لم تُرسل طباعة ثانية. لطباعة نسخة جديدة اضغط «طباعة» من جديد.", base);
    const mapped = REFUSAL[auth.reason];
    if (mapped) return result(mapped[0], mapped[1](r.Invoice.Number), base);
    return result("authorization_refused", `رفض دفتر المُصدِرات إعادة الطباعة (${auth.reason}). لم يُطبع شيء.`, base);
  }
  let receipt, balance;
  try {
    const noBalance = typeof opts.noBalance === "function" ? opts.noBalance(r.year) : opts.noBalance;
    balance = reprintBalance(item, noBalance || null);
    receipt = toReceiptModel(c, { itemName, partyPhone: item.partyAccount.phone, balance: balanceForPrint(balance, c) });
    if (balance.unverified) receipt.Description = withUnverifiedNotice(receipt.Description);
  } catch (err) {
    return result("refused_invoice", `تعذّر بناء الإيصال من فاتورة الإداري (${s(err && err.message).slice(0, 120)}). لم يُطبع شيء.`, base);
  }
  fs.mkdirSync(path.dirname(path.resolve(opts.outFile)), { recursive: true });
  fs.writeFileSync(opts.outFile, JSON.stringify(receipt), { encoding: "utf8", flag: "wx" });
  // زبون فعلي تعذّر إثبات رصيده: يُطبع الإيصال بالعبارة الصريحة، ويُعاد السبب للواجهة وسجلّها (لا وصول للمالك من هنا).
  const extra = balance.unverified ? { BalanceUnverified: unverifiedAlert(item, balance, { path: "reprint" }) } : {};
  return result("ready", "", { ...base, ...extra, ReceiptPath: path.resolve(opts.outFile) });
}

function asciiJson(obj) {
  return JSON.stringify(obj).replace(/[\u007f-￿]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

function publicResult(r) {
  const { item, itemName, year, ...rest } = r; // eslint-disable-line no-unused-vars
  return rest;
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const arg = (k, d = null) => { const i = rest.indexOf(`--${k}`); return i >= 0 ? rest[i + 1] : d; };
  const modesPath = arg("modes", DEFAULT_PATH);
  if (cmd === "role") {
    const loaded = loadModes(modesPath, loadEdariAccess());
    return { Status: "ok", Provider: reprintProvider(loaded), ModesState: loaded.state };
  }
  if (cmd !== "resolve" && cmd !== "prepare") throw new Error("usage: edari-reprint.js role|resolve|prepare ...");
  const opts = {
    snapDir: arg("snap"), refDir: arg("ref"), number: arg("number"), date: arg("date"), modesPath,
    mapping: arg("mapping") ? readJson(arg("mapping")) : null, noBalance: (year) => readNoBalanceParties(arg("no-balance-parties"), year),
  };
  if (!opts.snapDir) throw new Error("--snap required");
  if (cmd === "resolve") return publicResult(resolveReceipt(opts));
  return publicResult(await prepareReceipt({ ...opts, requestId: arg("request-id"), outFile: arg("out"), ledgerMode: arg("ledger", "off") }));
}

if (require.main === module) {
  require("./worker-rpc").thenEndSessions(main(process.argv.slice(2))).then(
    (r) => { process.stdout.write(`${asciiJson(r)}\n`); process.exit(0); },
    (e) => { process.stdout.write(`${asciiJson({ Status: "error", Provider: "edari", Message: `خطأ في عامل إعادة طباعة الإداري: ${s(e && e.message).slice(0, 160)}` })}\n`); process.exit(2); },
  );
}

module.exports = { otherYearHint, reprintBalance, DOC_TYPE, damascusDate, reprintProvider, reprintDecision, resolveReceipt, resolveFromRaw, prepareReceipt, publicResult, readJson, authorize, asciiJson, main };
