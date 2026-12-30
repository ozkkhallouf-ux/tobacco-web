"use strict";
// مصدر الإداري لأداة A4 اليدوية (المرحلة A من تبديل المزوّد) — قراءة فقط.
//
// متى يعمل: ملف أوضاع المزوّد المحلي (local-modes، مجال print_manual) صالح ويقول إن الطباعة اليدوية
// على الإداري. ملف غائب ⇒ الأمين تماماً كما اليوم (لا شيء هنا يُستدعى في مسار الأمين). ملف تالف أو يذكر
// الإداري بلا إثبات وصول رسمي ⇒ الأمين مع تحذير (قاعدة local-modes غير المتماثلة). الطباعة اليدوية off ⇒
// الأداة ترفض البحث برسالة واضحة.
//
// القراءة: لقطة موجّهة برقم الفاتورة (tools/edari-read/edari-snapshot.ps1 -Profile by_number): كل رأس بهذا
// الرقم في أي دفتر + أسطره + المواد والحسابات. كل استعلام SELECT واحد يمرّ بحارس الإداري قبل إرساله.
// الفاتورة الموحّدة من print-source.js نفسه، ثم «فاتورة طريق» بالليرة بالقاعدة نفسها لمسار الأمين
// (lib/syp-view.js) وبالقالب الرسمي نفسه. الواجهة لا تستلم أي مبلغ أو عملة.
//
// ما لا يُطبع أبداً (قاعدة المالك: المستندات التاريخية المنقولة من الأمين لا تُطبع ولا تُرسل):
//   • فاتورة تحمل وسم «أمين <النوع> <رقم>» في أول البيان (منقولة) — يُفحص الوسم من البيان الخام أولاً،
//     مستقلاً عن ترتيب الفحوص داخل print-source، فلا يسبقه أي رفض آخر.
//   • فاتورة قبل وقت التحويل (cutoverAt) بوقت إدخالها أو بتاريخها (يوم دمشق)، أو بلا وقت تحويل، أو بوقت
//     إدخال غير معروف — قرار emissionDecision نفسه الذي تتبعه بقية المُصدِرات.
//   • غير «مبيعات جملة»: مبيعات المركز للكاشير 80mm، والمرتجعات والمشتريات خارج A4 (كما في مسار الأمين).

const fs = require("fs");
const path = require("path");
const { execFile } = require("child_process");

const { loadModes, roleFor, DEFAULT_PATH: DEFAULT_MODES_PATH } = require("../../../accounting-provider/lib/local-modes");
const { loadEdariAccess } = require("../../../accounting-provider/lib/worker-gate");
const { activeAlias, aliasForYear, attachChart, activeMappingFile, BARE_ID_YEAR, loadFiscalYears, mappingFile, noBalanceList, readableYears, registeredYear, requestedYear, scopedId } = require("../../../accounting-provider/lib/fiscal-year");
const { buildCanonicalInvoices, assertPrintMapping } = require("../../../accounting-provider/adapters/edari-odbc/print-source");
const { invoices } = require("../../../accounting-provider/adapters/edari-odbc/normalize");
const { emissionDecision, consistencyIssues } = require("../../../accounting-provider/lib/canonical-invoice");
const { toPrintModel } = require("../../../accounting-provider/lib/print-model");
const { invoiceBalanceAt, balanceForPrint } = require("../../../accounting-provider/lib/invoice-balance");
const { parseAmeenMigrationTag } = require("../../../accounting-provider/lib/ameen-migration-tag");
const COMMITTED_MAPPING = require(activeMappingFile());

const { sypFactor, sypFromPricedItems, sypError } = require("./syp-view");
const { TOLERANCE } = require("./line-prices");

// معرّف المستند في الأداة والسجل المحلي: رقم الإداري الداخلي، ومعه السنة بعد 2026 (edari:2027:5)؛ الإداري يعيد الترقيم كل
// سنة، فالمعرّف نفسه بلا سنة يجعل فاتورة 2027 «مطبوعة سابقاً» لأن فاتورة 2026 حملت رقمها.
const DOC_ID_RE = /^edari:(?:(20[0-9]{2}):)?[0-9]{1,12}$/;
const docId = (year, seq) => `edari:${scopedId(year, seq)}`;
const yearOfDocId = (id) => Number((/^edari(?:-voucher:[a-z]+)?:(20[0-9]{2}):[0-9]+$/.exec(String(id || "")) || [])[1] || BARE_ID_YEAR);
// كائن السنوات للواجهة والمستمع: السنوات القابلة للقراءة والنشطة.
const yearsInfo = () => ({ years: readableYears(), activeYear: Number(loadFiscalYears().active) });
const str = (v) => (v == null ? "" : String(v).trim());

// ─── أي مصدر للطباعة اليدوية الآن؟ ──────────────────────────────────────────
// يرجع { source: ameen|edari|off, state, cutoverAt?, warning? }. ملف غائب ⇒ { source: "ameen", state: "missing" }.
function resolvePrintSource(modesFile = DEFAULT_MODES_PATH, { edariAccess = loadEdariAccess(), load = loadModes } = {}) {
  const loaded = load(modesFile, edariAccess);
  const ameen = roleFor("print_manual", "ameen", loaded);
  if (ameen.role === "produce") return { source: "ameen", state: loaded.state, warning: ameen.warning || null };
  const edari = roleFor("print_manual", "edari", loaded);
  if (edari.role === "produce") {
    const d = loaded.modes.domains;
    // كبوابة المُصدِرات (emitter-gate): وقت التحويل من مجال الفواتير أولاً.
    return { source: "edari", state: loaded.state, cutoverAt: d.invoices.cutoverAt || d.print_manual.cutoverAt || null, warning: null };
  }
  return { source: "off", state: loaded.state, warning: null };
}

// مجال إعادة طباعة الكاشير (reprint) في ملف الأوضاع نفسه: "edari" | "ameen" | "off". يعلنه مستمع OZK2026 لجهاز
// المحاسب كي لا تُطبع إعادةٌ عن بُعد ومجال reprint موقوف هنا (print_manual وحده لا يكفي). أي تعذّر ⇒ "off".
function resolveReprintRole(modesFile = DEFAULT_MODES_PATH, { edariAccess = loadEdariAccess(), load = loadModes } = {}) {
  try {
    const loaded = load(modesFile, edariAccess);
    if (roleFor("reprint", "edari", loaded).role === "produce") return "edari";
    if (roleFor("reprint", "ameen", loaded).role === "produce") return "ameen";
  } catch { /* ملف تالف أو غير مقروء ⇒ off */ }
  return "off";
}

// ─── اللقطة الموجّهة ─────────────────────────────────────────────────────────
function readSnapshotDir(dir) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8").replace(/^﻿/, ""));
  if (manifest.schema !== "ozk.edari-snapshot.v1") throw new Error("edari lookup: unknown snapshot schema");
  const raw = {};
  for (const name of Object.keys(manifest.queries || {})) {
    if (!/^[a-z_]{1,40}$/.test(name)) throw new Error(`edari lookup: bad query name ${name}`);
    raw[name] = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8").replace(/^﻿/, ""));
  }
  attachChart(raw, manifest.alias);
  raw.fiscal_year = registeredYear(manifest.alias);
  return raw;
}

// لقطة by_number ⇒ الأسماء التي يقرؤها normalize/print-source.
function fromByNumberSnapshot(snap) {
  for (const k of ["invoice_heads_by_number", "invoice_lines_by_number", "items_raw", "accounts_raw"]) {
    if (!Array.isArray(snap[k])) throw new Error(`edari lookup: ${k} missing`);
  }
  const raw = { invoice_heads_raw: snap.invoice_heads_by_number, invoice_lines_changed: snap.invoice_lines_by_number, items_raw: snap.items_raw, accounts_raw: snap.accounts_raw };
  // دفتر القيود (File12n) يثبت رصيد الزبون عند الفاتورة لـ«الفاتورة الأصلية»؛ غيابه ⇒ «الرصيد غير متاح»، لا رصيد «الآن».
  if (Array.isArray(snap.ledger_raw)) raw.ledger_raw = snap.ledger_raw;
  // أسعار الصرف التي يضبطها المستخدم في الإداري (File17n): سعر الليرة لفاتورة A4 بالليرة. غيابها ⇒ رفض لا تخمين.
  if (Array.isArray(snap.currency_rates)) raw.currency_rates = snap.currency_rates;
  if (snap.chart) raw.chart = snap.chart;
  if (snap.fiscal_year) raw.fiscal_year = snap.fiscal_year;
  return raw;
}

// يشغّل edari-snapshot.ps1 (PowerShell 5.1) بعملية مستقلة، يقرأ اللقطة ثم يحذف مجلدها (فيها أسماء زبائن).
// profile: by_number (فواتير) أو voucher_by_number (سندات القبض والدفع، قيود File12n بالرقم). قائمة مغلقة.
const LOOKUP_PROFILES = Object.freeze(["by_number", "voucher_by_number"]);
// خادم الإداري لم يجهز بعد (مستمع OZK2026 يبدأ عند الإقلاع قبل EdariNXServer أحياناً): فشل فتح الاتصال وحده
// (edari-read-lib: «edari connection: open failed») يُعاد بعد مهلة قصيرة. أي خطأ آخر (استعلام، مهلة، لقطة) يُرفع فوراً.
const EDARI_OPEN_FAILED = /edari connection: open failed/i;
const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// retry: { attempts (1-10، الافتراضي 1 = بلا إعادة), delayMs }.
function createSnapshotLookup({ script, alias, port = 16000, outRoot, timeoutMs = 120_000, run = execFile, profile = "by_number", retry = null, sleep = sleepMs }) {
  if (!LOOKUP_PROFILES.includes(profile)) throw new Error("edari lookup: unknown profile");
  const attempts = retry ? Math.max(1, Math.min(10, Math.trunc(Number(retry.attempts)) || 1)) : 1;
  const delayMs = retry ? Math.max(0, Math.min(60_000, Number(retry.delayMs) || 0)) : 0;
  // alias مسجَّل كسنة أو غائب ⇒ قاعدة السنة المطلوبة (الافتراضي النشطة)؛ alias غير مسجَّل (مختبر) كما هو.
  const aliasFor = (year) => (alias && registeredYear(alias) === null ? alias : year ? aliasForYear(year) : activeAlias());
  return async function lookup(number, year = null) {
    if (!Number.isInteger(number) || number < 1 || number > 999999999) throw new Error("edari lookup: bad number");
    fs.mkdirSync(outRoot, { recursive: true });
    const args = ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", script,
      "-Alias", String(aliasFor(year)), "-Profile", profile, "-Number", String(number), "-OutRoot", outRoot, "-Port", String(port)];
    const once = () => new Promise((resolve, reject) => {
      run("powershell.exe", args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 1024 * 1024, encoding: "utf8" }, (err, out) => (err ? reject(err) : resolve(String(out || ""))));
    });
    let stdout;
    for (let attempt = 1; ; attempt++) {
      try { stdout = await once(); break; } catch (err) {
        if (attempt >= attempts || !EDARI_OPEN_FAILED.test(String((err && err.message) || err))) throw err;
        await sleep(delayMs);
      }
    }
    const last = stdout.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop() || "";
    const dir = path.resolve(last);
    const root = path.resolve(outRoot);
    if (!last || path.dirname(dir) !== root) throw new Error("edari lookup: snapshot folder outside the lookup root");
    try {
      return readSnapshotDir(dir);
    } finally {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* يُنظَّف في المرة القادمة */ }
    }
  };
}

// ─── رؤوس البحث ──────────────────────────────────────────────────────────────
const TYPE_LABELS = Object.freeze({
  "sale:wholesale": "مبيعات جملة (الإداري)",
  "sale:retail": "مبيعات مركز (الإداري)",
  "sale_return:wholesale": "مرتجع مبيعات (الإداري)",
  "sale_return:retail": "مرتجع مبيعات مركز (الإداري)",
  "purchase:none": "مشتريات (الإداري)",
  "purchase_return:none": "مرتجع مشتريات (الإداري)",
});
function typeLabel(book) {
  if (!book) return "نوع غير معروف (الإداري)";
  return TYPE_LABELS[`${book.kind}:${book.channel}`] || "مستند مخزون (الإداري)";
}

// تاريخ يوم التحويل بتوقيت دمشق (UTC+3 ثابت منذ 2022) — كشرط accounting_reprint_authorize في Supabase.
function damascusDate(iso) {
  const t = Date.parse(iso || "");
  return Number.isFinite(t) ? new Date(t + 3 * 3600 * 1000).toISOString().slice(0, 10) : null;
}

const MSG = Object.freeze({
  migrated: "فاتورة تاريخية منقولة من الأمين — المستندات المنقولة لا تُطبع ولا تُرسل (قاعدة المالك).",
  unmapped: "طباعة فواتير الإداري غير مفعّلة بعد: حقول الطباعة في ربط الإداري غير مثبتة على الجهاز.",
  bookUnknown: "نوع فاتورة غير معروف في ربط الإداري — لا طباعة.",
  notWholesale: "نوع فاتورة غير مدعوم في طباعة A4",
  cashier: "فاتورة مبيعات المركز — تُطبع على طابعة الكاشير 80mm فقط",
  buildFailed: "تعذّر بناء الفاتورة من بيانات الإداري — لا طباعة.",
  noCutover: "لم يُحدَّد وقت التحويل إلى الإداري — لا طباعة من الإداري.",
  beforeCutover: "فاتورة قبل وقت التحويل إلى الإداري — لا تُطبع من الإداري.",
  unknownCreated: "وقت إدخال الفاتورة في الإداري غير معروف — لا طباعة.",
  badId: "معرّف فاتورة الإداري غير صالح — لا طباعة.",
});

const EMISSION_MSG = Object.freeze({
  suppress_migrated: MSG.migrated,
  suppress_no_cutover: MSG.noCutover,
  suppress_before_cutover: MSG.beforeCutover,
  suppress_unknown_created_at: MSG.unknownCreated,
});

// raw: لقطة بأسماء normalize. يرجع رؤوساً داخلية (للخادم)؛ publicHeader في server.js يقصّها للواجهة.
function buildEdariHeaders(raw, mapping, { number, cutoverAt = null, year = BARE_ID_YEAR } = {}) {
  const { heads, lines } = invoices(raw);
  const wanted = heads.filter((h) => str(h.number) === String(number));
  let built = null;
  let unmapped = false;
  try {
    built = buildCanonicalInvoices(raw, raw, mapping);
  } catch (err) {
    if (err && err.code === "PRINT_UNMAPPED") unmapped = true;
    else throw err;
  }
  const printable = new Map((built ? built.printable : []).map((p) => [p.canonical.docId, p]));
  const refused = new Map((built ? built.refused : []).map((r) => [str(r.docId).toLowerCase(), r]));
  const rawHeads = new Map((raw.invoice_heads_raw || []).map((h) => [str(h.Seq), h]));
  const lineCount = new Map();
  for (const l of lines) lineCount.set(l.doc_id, (lineCount.get(l.doc_id) || 0) + 1);
  const itemNames = new Map((raw.items_raw || []).map((r) => [str(r.Seq).toLowerCase(), str(r.Name1)]));
  const itemName = (id) => itemNames.get(String(id).toLowerCase());
  const cutDate = damascusDate(cutoverAt);

  return wanted.map((h) => {
    const docKey = h.doc_id.toLowerCase();
    const rh = rawHeads.get(h.doc_id) || {};
    const book = (mapping.books || {})[h.book_code];
    const item = printable.get(docKey) || null;
    let block = "";
    let reason = null; // للسجل المحلي وحده
    if (parseAmeenMigrationTag(rh.remarks)) block = MSG.migrated;
    else if (!/^[0-9]{1,12}$/.test(h.doc_id)) block = MSG.badId;
    else if (!book) block = MSG.bookUnknown;
    else if (book.kind === "sale" && book.channel === "retail") block = MSG.cashier;
    else if (book.kind !== "sale" || book.channel !== "wholesale") block = MSG.notWholesale;
    else if (unmapped) block = MSG.unmapped;
    else if (!item) {
      block = MSG.buildFailed;
      reason = (refused.get(docKey) || {}).reason || "not built";
    } else {
      const d = emissionDecision(item.canonical, { activeProvider: "edari", cutoverAt });
      if (d !== "emit") block = EMISSION_MSG[d] || MSG.beforeCutover;
      else if (!cutDate || item.canonical.date < cutDate) block = MSG.beforeCutover;
    }
    const n = Number(h.number);
    return {
      guid: docId(year, h.doc_id),
      number: Number.isFinite(n) ? n : h.number,
      date: String(h.date || "").slice(0, 10),
      typeName: typeLabel(book),
      isPosted: h.posted === true,
      customer: item ? str(item.canonical.partyName) : "",
      lineCount: lineCount.get(h.doc_id) || 0,
      printable: block === "",
      blockReason: block,
      refusedReason: reason,
      edari: block === "" ? { canonical: item.canonical, partyAccount: item.partyAccount, itemName, sypPerUsd: edariSypPerUsd(raw.currency_rates, item.canonical.date, mapping) } : null,
    };
  });
}

// ─── سعر الليرة المحدد في الإداري (طلب عمر 2026-12-10 11:16Z) ─────────────────────
// File17n سجلّ أسعار مؤرَّخ لا قيمة واحدة: Equal = دولار لكل ليرة، فالسعر = 1 / Equal، والعمود Date تاريخ سريان السعر
// (الصف الأول بلا تاريخ = السعر الأساسي). مثبت على OZK2026 في 2026-12-12: تغيير السعر صباحاً أضاف صفاً ثانياً للعملة 2
// (Date = 2026-12-12، 1/15,675) فوق الأساسي (بلا تاريخ، 1/15,500)، وفواتير المفرق بعده تحمل Equa الجديد.
// السعر المعتمد للفاتورة = صف الليرة الأحدث تاريخاً الذي لا يتجاوز تاريخ الفاتورة (الأساسي أقدم من أي مؤرَّخ).
// لا صف منطبق، أو صفّان بنفس أحدث تاريخ، أو خارج 5,000–50,000 ⇒ null، فترفض الفاتورة بالليرة صراحةً بدل أي سعر
// احتياطي. ليرة واحدة تُقرَّب لثلاث خانات ضد كسور 1/Equal العائمة.
// رمز الليرة وحدود سعرها من ربط شركة السنة: 2026 العملة 2 (5,000–50,000)، و2027 العملة 1 بالليرة الجديدة (50–1,000).
function sypRules(mapping) {
  const p = (mapping && mapping.print) || {};
  const codes = Object.entries(p.currencyByCurr || {}).filter(([, c]) => str(c).toUpperCase() === "SYP").map(([k]) => k);
  const r = p.retailSypRate || {};
  const min = r.min || 5000, max = r.max || 50000;
  return codes.length === 1 && min > 0 && max > min ? { curr: codes[0], min, max } : null;
}
const RATE_DAY = /^\d{4}-\d{2}-\d{2}/;
function edariSypPerUsd(rows, onDate, mapping = COMMITTED_MAPPING) {
  const rules = sypRules(mapping);
  if (!Array.isArray(rows) || !rules) return null;
  const day = str(onDate).slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) return null;
  const dated = [];
  for (const r of rows) {
    if (str(r && r.Curr) !== rules.curr) continue;
    const raw = str(r.Date);
    if (raw && !RATE_DAY.test(raw)) return null; // تاريخ غير مفهوم ⇒ لا تخمين
    const from = raw ? raw.slice(0, 10) : ""; // "" = الأساسي بلا تاريخ، أقدم من أي تاريخ
    if (from <= day) dated.push({ from, row: r });
  }
  if (dated.length === 0) return null;
  const latest = dated.reduce((m, x) => (x.from > m ? x.from : m), dated[0].from);
  const syp = dated.filter((x) => x.from === latest);
  if (syp.length !== 1) return null;
  const equal = Number(syp[0].row.Equal);
  if (!(equal > 0)) return null;
  const rate = Math.round((1 / equal) * 1000) / 1000;
  return rate >= rules.min && rate <= rules.max ? rate : null;
}

// ─── الفاتورة بالليرة من فاتورة الإداري الموحّدة ─────────────────────────
// القاعدة نفسها لمسار الأمين: أسعار الأسطر تُعرض فقط إذا طابق مجموعها إجمالي الفاتورة، والتحويل على الخادم.
// السعر: سعر الليرة المحدد في الإداري نفسه (header.edari.sypPerUsd من File17n)، لا ملف سعر الطريق ولا افتراضي.
// فاتورة بالليرة ⇒ مبالغها كما هي. سعر غير مقروء ⇒ رفض صريح.
// حسم الإداري السالب (DisCnt < 0، مثل −0.034 في الفاتورة 7187) جبرٌ للإجمالي إلى الأعلى لا حسم: يُعرض «تدوير» موجباً
// بدل أن يختفي سطره (القالب يطبع الحسم حين يكون موجباً وحده) فيبدو المتبقي أكبر من الإجمالي بلا تفسير. الصافي نفسه
// (الإجمالي − الحسم + التدوير) لا يتغيّر، ولا تُمسّ أي قيمة محاسبية.
function negativeDiscountAsExtra(m) {
  const d = Number(m.discount || 0);
  if (!(d < 0)) return m;
  return { ...m, discount: 0, extra: Math.round((Number(m.extra || 0) - d) * 1e6) / 1e6 };
}

function edariRoadInvoice(header) {
  if (!header || !header.edari) throw sypError("الفاتورة غير قابلة للطباعة.");
  const { canonical, partyAccount, itemName, sypPerUsd } = header.edari;
  const iso = str(canonical.currency).toUpperCase();
  if (iso === "USD" && !(sypPerUsd > 0)) throw sypError("سعر صرف الليرة غير مقروء من الإداري — لا تُطبع بالليرة.");
  // الإداري يحفظ فواتير الجملة بالدولار (عملة الأساس) أو بالليرة؛ غيرهما رفض.
  const k = sypFactor(iso, iso === "USD" ? 1 : NaN, sypPerUsd);
  if (consistencyIssues(canonical).some((i) => i.code === "NON_POSITIVE_QTY" || i.code === "NEGATIVE_PRICE")) {
    throw sypError("أسطر الفاتورة في الإداري غير صالحة للطباعة (كمية أو سعر غير صحيح).");
  }
  let pm;
  try {
    pm = toPrintModel(canonical, { itemName, partyPhone: partyAccount && partyAccount.phone });
  } catch {
    throw sypError("تعذّر تجهيز الفاتورة من الإداري (اسم صنف أو رقم ناقص) — لا تُطبع.");
  }
  const sum = pm.items.reduce((s, it) => s + it.lineTotal, 0);
  if (!Number.isFinite(sum) || Math.abs(sum - Number(canonical.total)) > TOLERANCE) {
    throw sypError("تعذّر إثبات أسعار الأسطر من الإداري (مجموعها لا يطابق إجمالي الفاتورة) — لا تُطبع بالليرة.");
  }
  const head = negativeDiscountAsExtra({ guid: header.guid, number: header.number, date: canonical.date, customer: pm.customer, total: canonical.total, discount: canonical.discount, extra: canonical.extra });
  return sypFromPricedItems(head, pm.items, k, pm.customerPhone);
}

// ─── الفاتورة الأصلية من الإداري (خيار المستخدم، 2026-12-10) ─────────────────────
// بعملة الفاتورة وقيمها المحاسبية كما هي (لا تحويل)، بنموذج الطباعة نفسه للطباعة الآلية A4 (toPrintModel)،
// ويرسمه الخادم بالقالب الرسمي نفسه (invoice-html.js بخياراته الافتراضية).
// الرصيد: من دفتر الإداري عند الفاتورة وحده (partyAccount.atInvoice، قاعدة balanceFor مع requireProof في
// accounting-provider/workers/edari-print-preview.js)، وإلا «غير متاح» بدل رصيد «الآن»؛ الحسابات النقدية (noBalance)
// بلا سطر رصيد. لا سعر صرف هنا: فاتورة الدولار بالدولار، وفاتورة الليرة بالليرة وسعرها في رأسها.
function provenBalance(canonical, partyAccount, noBalance) {
  // المصدر الموحّد نفسه للطباعة الآلية وإعادة الطباعة (طلب عمر 2026-12-15): رصيد الإداري الأصلي بعملة الحساب.
  // تقريب الليرة للعرض والطباعة وحدهما (قرار عمر 2026-12-15)؛ الإثبات نفسه بكامل الدقة.
  return balanceForPrint(invoiceBalanceAt({ canonical, partyAccount: partyAccount || {} }, noBalance), canonical);
}

const NO_BALANCE_SCHEMA = "ozk.no-balance-parties.v1";
function readNoBalanceParties(file, year = null) {
  const raw = JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
  if (!raw || raw.schema !== NO_BALANCE_SCHEMA || !Array.isArray(raw.parties)) throw new Error(`no-balance parties: ${NO_BALANCE_SCHEMA} with parties[] required`);
  const seqs = noBalanceList(raw, year).map((x) => str(x));
  if (seqs.some((x) => !/^\d+$/.test(x))) throw new Error("no-balance parties: Edari Seq numbers only");
  return new Set(seqs);
}

// الرصيد السابق والجديد من دفتر الإداري عند الفاتورة. قيد التطابق: السابق + المتبقي من الفاتورة = الجديد
// (أثر الفاتورة على الحساب)؛ أي فرق ⇒ «غير متاح» للرصيدين بدل رقمين لا يتسقان.
// فاتورة المشتريات: أثرها على حساب الطرف سالب (تُنقص ما عليه أو تزيد ما له)، فالقيد: السابق − المتبقي = الجديد.
function linkPreviousBalance(pm, canonical, balance) {
  if (!pm.customerBalanceFound || !Number.isFinite(balance.previous)) return;
  const remaining = Number(canonical.total) - Number(canonical.discount || 0) + Number(canonical.extra || 0) - Number(canonical.paid || 0);
  // أثر المستند على حساب الطرف (print-source.js PARTY_EFFECT_SIGN): المشتريات ومرتجع المبيعات يُنقصان ما على الطرف،
  // والبيع ومرتجع المشتريات يزيدانه. مرتجع المبيعات كان يُفحص بإشارة البيع فيسقط رصيده إلى «غير متاح» (2026-12-20).
  const sign = canonical.kind === "purchase" || canonical.kind === "sale_return" ? -1 : 1;
  const tol = str(canonical.currency).toUpperCase() === "USD" ? 0.02 : 0.02 * Number(canonical.rate || 1);
  if (Math.abs(balance.previous + sign * remaining - balance.current) <= tol) {
    pm.customerPreviousBalance = Math.round((balance.previous + Number.EPSILON) * 100) / 100;
  } else {
    pm.customerBalanceFound = false;
    pm.customerBalance = null;
  }
}

function edariOriginalInvoice(header, { noBalance = null } = {}) {
  if (!header || !header.edari) throw printRefusal("الفاتورة غير قابلة للطباعة.");
  const { canonical, partyAccount, itemName } = header.edari;
  if (consistencyIssues(canonical).some((i) => i.code === "NON_POSITIVE_QTY" || i.code === "NEGATIVE_PRICE")) {
    throw printRefusal("أسطر الفاتورة في الإداري غير صالحة للطباعة (كمية أو سعر غير صحيح).");
  }
  const balance = provenBalance(canonical, partyAccount, noBalance);
  let pm;
  try {
    pm = toPrintModel(canonical, { itemName, partyPhone: partyAccount && partyAccount.phone, balance });
  } catch {
    throw printRefusal("تعذّر تجهيز الفاتورة من الإداري (اسم صنف أو رقم ناقص) — لا تُطبع.");
  }
  // فاتورة الدولار التفصيلية (طلب المالك 2026-12-10): أسعار الأسطر وإجمالياتها من الإداري كما هي، ويجب أن يطابق
  // مجموعها إجمالي الفاتورة، وإلا رفض صريح بدل أسعار لا تفسّر الإجمالي (لا أسعار الموقع ولا الأسعار الحالية أبداً).
  const sum = pm.items.reduce((a, it) => a + it.lineTotal, 0);
  if (!Number.isFinite(sum) || Math.abs(sum - Number(canonical.total)) > TOLERANCE) {
    throw printRefusal("تعذّر إثبات أسعار الأسطر من الإداري (مجموعها لا يطابق إجمالي الفاتورة) — لا تُطبع.");
  }
  linkPreviousBalance(pm, canonical, balance);
  return negativeDiscountAsExtra(pm);
}

function printRefusal(message) {
  const e = new Error(message);
  e.code = "PRINT_REFUSED";
  return e;
}

function mappingReady(mapping) {
  try { assertPrintMapping(mapping); return true; } catch { return false; }
}

// lookup(number) ⇒ لقطة by_number خام. mapping: ربط الإداري الملتزم في المستودع (لا ملف محلي بديل).
// voucherLookup(number) ⇒ لقطة voucher_by_number خام (سندات القبض والدفع، lib/voucher-source.js).
function createEdariFlow({ lookup, voucherLookup = null, mapping = null }) {
  const forYear = (year) => mapping || require(mappingFile(year));
  return {
    voucherLookup,
    years: yearsInfo,
    mappingFor: forYear,
    isDocId: (id) => DOC_ID_RE.test(String(id || "")),
    mappingReady: () => mappingReady(forYear(yearsInfo().activeYear)),
    search: async (number, { cutoverAt = null, year = null } = {}) => {
      const y = requestedYear(year);
      const snap = await lookup(number, y);
      // اللقطة تحمل سنة قاعدتها: لقطة سنة أخرى تُرفض، فلا يُعرض مستند 2026 على أنه من 2027 أو العكس.
      if (snap.fiscal_year && Number(snap.fiscal_year) !== y) throw new Error(`edari lookup: snapshot year ${snap.fiscal_year}, asked ${y}`);
      return buildEdariHeaders(fromByNumberSnapshot(snap), forYear(y), { number, cutoverAt, year: y });
    },
    roadInvoice: edariRoadInvoice,
    originalInvoice: edariOriginalInvoice,
  };
}

module.exports = {
  DEFAULT_MODES_PATH, DOC_ID_RE, MSG, BARE_ID_YEAR, requestedYear, docId, yearOfDocId, yearsInfo,
  resolvePrintSource, resolveReprintRole, readSnapshotDir, fromByNumberSnapshot, createSnapshotLookup,
  buildEdariHeaders, edariRoadInvoice, edariOriginalInvoice, edariSypPerUsd, damascusDate, createEdariFlow, readNoBalanceParties,
  negativeDiscountAsExtra, linkPreviousBalance,
};
