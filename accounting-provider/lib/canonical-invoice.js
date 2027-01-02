"use strict";
// نموذج الفاتورة الموحّد (Canonical Invoice v1) وقواعد منع التكرار عند تبديل المزوّد.
//
// كل مزوّد يحوّل بياناته إلى هذا الشكل؛ الطباعة والأرشفة والأحداث والموقع
// تستهلكه وحده. المفتاح (provider, docId) لا رقم الفاتورة: الأمين يعيد استخدام
// الرقم بعد الحذف (docs/ai/topics/printing.md، 2026-11-12)، وسلوك الإداري غير معروف.

const crypto = require("crypto");

const KINDS = Object.freeze(["sale", "sale_return", "purchase", "purchase_return", "other"]);
const CHANNELS = Object.freeze(["wholesale", "retail", "none"]);

const s = (v) => (v == null ? "" : String(v).trim());
const n = (v, field) => {
  const x = Number(v);
  if (!Number.isFinite(x)) throw invalid(`${field} must be a finite number`);
  return x;
};
function invalid(msg) {
  const e = new Error(`canonical invoice: ${msg}`);
  e.code = "INVALID_INVOICE";
  return e;
}

function sheetOf(x, i) {
  if (!s(x.unit)) throw invalid(`line ${i}: sheet unit required`);
  return {
    unit: s(x.unit), factor: n(x.factor, `line ${i} sheet factor`), qty: n(x.qty, `line ${i} sheet qty`),
    price: n(x.price, `line ${i} sheet price`), cartons: x.cartons == null ? null : n(x.cartons, `line ${i} sheet cartons`),
  };
}

// raw: كائن محايد يجهّزه المزوّد. يرمي عند أي نقص بدل اختلاق قيمة.
function toCanonical(provider, raw) {
  if (provider !== "ameen" && provider !== "edari") throw invalid(`unknown provider ${provider}`);
  if (!raw || typeof raw !== "object") throw invalid("raw must be an object");
  const docId = s(raw.docId).toLowerCase();
  if (!docId) throw invalid("docId required (stable provider id, never the invoice number)");
  if (!KINDS.includes(raw.kind)) throw invalid(`kind must be one of ${KINDS}`);
  if (!CHANNELS.includes(raw.channel)) throw invalid(`channel must be one of ${CHANNELS}`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s(raw.date))) throw invalid("date must be YYYY-MM-DD");
  if (!s(raw.currency)) throw invalid("currency required");
  const lines = Array.isArray(raw.lines) ? raw.lines : [];
  if (lines.length === 0) throw invalid("at least one line required");
  const canonLines = lines.map((l, i) => {
    if (!s(l.itemId)) throw invalid(`line ${i}: itemId required`);
    if (!s(l.unit)) throw invalid(`line ${i}: unit (entry unit) required`);
    return {
      lineNo: i + 1,
      itemId: s(l.itemId).toLowerCase(),
      unit: s(l.unit),
      unitFactor: n(l.unitFactor ?? 1, `line ${i} unitFactor`),
      qty: n(l.qty, `line ${i} qty`),
      price: n(l.price, `line ${i} price`),
      discount: n(l.discount ?? 0, `line ${i} discount`),
      extra: n(l.extra ?? 0, `line ${i} extra`),
      storeId: s(l.storeId).toLowerCase() || null,
      unitCost: l.unitCost == null ? null : n(l.unitCost, `line ${i} unitCost`),
      // سطر هدية (فاتورة مشتريات من الإداري، 2026-12-19): كمية مسلّمة بلا قيمة. الحقل غائب لكل سطر عادي.
      ...(l.bonus === true ? { bonus: true } : {}),
      // سطر ورقة A4 الجملة كما أُدخل (print-source.js، 2027-01-02): للرسم وحده وخارج البصمة، فلا تُحسب الفاتورة المؤرشفة «معدّلة».
      ...(l.sheet ? { sheet: sheetOf(l.sheet, i) } : {}),
    };
  });
  return {
    schema: "ozk.canonical-invoice.v1",
    provider,
    docId,
    key: `${provider}:${docId}`,
    number: s(raw.number) || null,
    kind: raw.kind,
    channel: raw.channel,
    date: s(raw.date),
    partyId: s(raw.partyId).toLowerCase() || null,
    partyName: s(raw.partyName) || null,
    storeId: s(raw.storeId).toLowerCase() || null,
    currency: s(raw.currency),
    rate: n(raw.rate ?? 1, "rate"),
    total: n(raw.total, "total"),
    discount: n(raw.discount ?? 0, "discount"),
    extra: n(raw.extra ?? 0, "extra"),
    paid: n(raw.paid ?? 0, "paid"),
    posted: raw.posted === true,
    createdAt: s(raw.createdAt) || null,
    updatedAt: s(raw.updatedAt) || null,
    migratedFromAmeen: raw.migratedFromAmeen === true,
    // مرجع مستند الأمين الأصلي من وسم البيان (lib/ameen-migration-tag.js)؛ خارج البصمة.
    ameenRef: s(raw.ameenRef) || null,
    lines: canonLines,
  };
}

// بصمة المحتوى المحاسبي فقط (لا createdAt/updatedAt): تتغير بتغيّر أي قيمة مطبوعة.
function fingerprint(inv) {
  const body = {
    number: inv.number, kind: inv.kind, channel: inv.channel, date: inv.date, partyId: inv.partyId,
    storeId: inv.storeId, currency: inv.currency, rate: inv.rate, total: inv.total, discount: inv.discount,
    extra: inv.extra, paid: inv.paid, posted: inv.posted,
    // علامة الهدية تُلحق بسطرها وحده، فبصمة كل فاتورة بلا هدية لا تتغيّر.
    lines: inv.lines.map((l) => [l.itemId, l.unit, l.unitFactor, l.qty, l.price, l.discount, l.extra, l.storeId, ...(l.bonus ? ["bonus"] : [])]),
  };
  return crypto.createHash("sha256").update(JSON.stringify(body)).digest("hex");
}

// الهوية المحاسبية المشتركة بين الأمين والإداري: نوع + قناة (دفتر) + رقم + تاريخ.
// لا تحمل معرّف أي مزوّد، فالفاتورة المنقولة برقمها وتاريخها تحمل المفتاح نفسه في البرنامجين،
// والدفتر (unique emitter, doc_type, doc_key) يمنع إصدارها مرة ثانية من المزوّد الآخر.
function accountingDocKey({ kind, channel, number, date }) {
  const k = s(kind), c = s(channel), no = s(number), d = s(date);
  if (!KINDS.includes(k)) throw invalid(`accountingDocKey: kind must be one of ${KINDS}`);
  if (!CHANNELS.includes(c)) throw invalid(`accountingDocKey: channel must be one of ${CHANNELS}`);
  if (!no) throw invalid("accountingDocKey: number required");
  if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw invalid("accountingDocKey: date must be YYYY-MM-DD");
  return `${k}:${c}:${no}:${d}`.toLowerCase();
}

// هل يُصدر هذا المستند حدثاً/طباعة/أرشفة/إشعاراً؟
// ctx: { activeProvider, cutoverAt (ISO أو null) }
function emissionDecision(inv, ctx) {
  if (inv.provider !== ctx.activeProvider) return "suppress_inactive_provider";
  if (inv.migratedFromAmeen) return "suppress_migrated";
  if (inv.provider === "edari") {
    if (!ctx.cutoverAt) return "suppress_no_cutover";
    const created = Date.parse(inv.createdAt || "");
    if (!Number.isFinite(created)) return "suppress_unknown_created_at";
    if (created < Date.parse(ctx.cutoverAt)) return "suppress_before_cutover";
  }
  return "emit";
}

// seen: Map(key → fingerprint) من سجل الطباعة. يرجع new | changed | duplicate.
function printDecision(seen, inv) {
  const prev = seen.get(inv.key);
  const fp = fingerprint(inv);
  if (prev === undefined) return { decision: "new", fingerprint: fp };
  if (prev === fp) return { decision: "duplicate", fingerprint: fp };
  return { decision: "changed", fingerprint: fp };
}

// فحص اتساق حسابي للفاتورة الموحّدة قبل الطباعة — مأخوذ من validatePrintableInvoice في
// PR #459 بعد تكييفه: لا يرمي ولا يصحّح، يُبلغ فقط. درس الطباعة (docs/ai/topics/printing.md):
// قيمة السطر قد تكون مبنية على وحدة غير وحدة الإدخال، فلا حكم على سطر بعينه، بل على
// مطابقة مجموع الأسطر لإجمالي الفاتورة وحدها.
const CONSISTENCY_TOLERANCE = 0.01;
function consistencyIssues(inv) {
  const issues = [];
  inv.lines.forEach((l) => {
    if (!(l.qty > 0)) issues.push({ line: l.lineNo, code: "NON_POSITIVE_QTY" });
    if (l.price < 0) issues.push({ line: l.lineNo, code: "NEGATIVE_PRICE" });
  });
  const linesNet = inv.lines.reduce((sum, l) => sum + l.qty * l.price - l.discount + l.extra, 0);
  const expected = linesNet - inv.discount + inv.extra;
  if (Math.abs(expected - inv.total) > CONSISTENCY_TOLERANCE) {
    issues.push({ code: "TOTAL_MISMATCH", expected: Math.round(expected * 100) / 100, total: inv.total });
  }
  return issues;
}

module.exports = { KINDS, CHANNELS, CONSISTENCY_TOLERANCE, accountingDocKey, toCanonical, fingerprint, emissionDecision, printDecision, consistencyIssues };
