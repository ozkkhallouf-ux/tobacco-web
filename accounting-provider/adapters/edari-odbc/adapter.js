"use strict";
// محوّل القراءة للإداري (NexusDB 4.75 عبر خادمه على 127.0.0.1:16000 بمشغّل Devart ODBC).
//
// تقسيم المسؤوليات:
//   * tools/edari-read/edari-read-lib.ps1 وحده يتصل بالقاعدة، بأوامر SELECT فقط (حارس على مستوى الأمر).
//   * ملفات tools/edari-read/queries/<name>.sql تعطي أعمدتها أسماءً محايدة (item_id، qty ...)،
//     فهذا الملف لا يعرف أي اسم جدول أو حقل في الإداري.
//   * هنا: تحويل الصفوف المحايدة إلى أشكال عقد المزوّد (contract.js) مع رفض أي نقص بدل اختلاق قيمة.
//
// runQuery(name) يُحقن: في الإنتاج يقرأ لقطة JSON كتبها سكربت PowerShell، وفي الاختبار بيانات وهمية.
// mapping (config/edari-odbc.mapping.json): معنى رموز الدفاتر ومستويات الأسعار. كل قيمة null حتى دليل.

const QUERY_COLUMNS = Object.freeze({
  items: ["item_id", "code", "name", "unit1_name", "unit2_name", "unit2_factor", "unit3_name", "unit3_factor"],
  prices: ["item_id", "level", "unit1_price", "unit2_price", "unit3_price"],
  stock: ["item_id", "store_id", "qty"],
  balances: ["account_id", "code", "name", "balance", "currency"],
  invoices_changed: ["doc_id", "number", "book_code", "date", "party_id", "party_name", "store_id", "currency", "rate", "total", "discount", "extra", "paid", "posted", "created_at", "updated_at", "cursor"],
  invoice_lines: ["doc_id", "line_no", "item_id", "unit", "unit_factor", "qty", "price", "discount", "extra", "store_id", "unit_cost"],
});

class EdariAdapterError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "EdariAdapterError";
    this.code = code;
  }
}

const str = (v) => (v == null ? "" : String(v).trim());
function num(v, what) {
  if (v === null || v === undefined || v === "") throw new EdariAdapterError("BAD_ROW", `${what}: missing number`);
  const x = Number(v);
  if (!Number.isFinite(x)) throw new EdariAdapterError("BAD_ROW", `${what}: not a number (${v})`);
  return x;
}
const optNum = (v, what) => (v === null || v === undefined || v === "" ? null : num(v, what));

// تاريخ الإداري قد يصل "2026-11-30" أو "2026-11-30T00:00:00" أو "30/11/2026". لا تخمين لغير ذلك.
function isoDate(v, what) {
  const t = str(v);
  let m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t);
  if (m) return `${m[1]}-${m[2]}-${m[3]}`;
  m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(t);
  if (m) return `${m[3]}-${m[2]}-${m[1]}`;
  throw new EdariAdapterError("BAD_ROW", `${what}: unrecognized date ${t}`);
}

function checkColumns(name, rows) {
  if (!Array.isArray(rows)) throw new EdariAdapterError("BAD_RESULT", `${name}: rows must be an array`);
  const need = QUERY_COLUMNS[name];
  if (rows.length && need) {
    const missing = need.filter((c) => !(c in rows[0]));
    if (missing.length) throw new EdariAdapterError("BAD_RESULT", `${name}: missing columns ${missing.join(", ")}`);
  }
  return rows;
}

function validateMapping(mapping) {
  const m = mapping || {};
  const books = m.books && typeof m.books === "object" ? m.books : {};
  for (const [code, b] of Object.entries(books)) {
    if (b === null) continue;
    if (!b || !["sale", "sale_return", "purchase", "purchase_return", "other"].includes(b.kind) || !["wholesale", "retail", "none"].includes(b.channel)) {
      throw new EdariAdapterError("BAD_MAPPING", `book ${code}: needs kind and channel`);
    }
  }
  const levels = m.priceLevels || {};
  for (const k of ["wholesale", "retail"]) {
    const v = levels[k];
    if (v !== null && v !== undefined && !(Number.isInteger(v) && v >= 1 && v <= 5)) throw new EdariAdapterError("BAD_MAPPING", `priceLevels.${k} must be 1..5 or null`);
  }
  return { books, priceLevels: { wholesale: levels.wholesale ?? null, retail: levels.retail ?? null } };
}

function createEdariOdbcAdapter({ runQuery, mapping } = {}) {
  if (typeof runQuery !== "function") throw new EdariAdapterError("BAD_ADAPTER", "runQuery required");
  const map = validateMapping(mapping);
  const q = async (name) => checkColumns(name, await runQuery(name));

  async function getItems() {
    return (await q("items")).map((r, i) => ({
      itemId: str(r.item_id),
      code: str(r.code),
      name: str(r.name),
      units: [
        { unit: str(r.unit1_name) || "1", factor: 1 },
        ...(str(r.unit2_name) ? [{ unit: str(r.unit2_name), factor: num(r.unit2_factor, `items[${i}].unit2_factor`) }] : []),
        ...(str(r.unit3_name) ? [{ unit: str(r.unit3_name), factor: num(r.unit3_factor, `items[${i}].unit3_factor`) }] : []),
      ],
    }));
  }

  // كل المستويات الخمسة كما هي، بلا افتراض أن الصفر «غير مستخدم».
  async function getPrices() {
    return (await q("prices")).map((r, i) => {
      const level = num(r.level, `prices[${i}].level`);
      if (!Number.isInteger(level) || level < 1 || level > 5) throw new EdariAdapterError("BAD_ROW", `prices[${i}]: level ${level}`);
      return { itemId: str(r.item_id), level, unit1: num(r.unit1_price, `prices[${i}].unit1`), unit2: optNum(r.unit2_price, `prices[${i}].unit2`), unit3: optNum(r.unit3_price, `prices[${i}].unit3`) };
    });
  }

  // عقد write.prices: مستوى "wholesale"/"retail" كما في price-write-plan. بلا ربط مُثبت للمستوى = رفض.
  async function readPrices(itemIds) {
    const want = new Set((itemIds || []).map((x) => str(x).toLowerCase()));
    const all = await getPrices();
    const out = [];
    for (const label of ["wholesale", "retail"]) {
      const level = map.priceLevels[label];
      if (level === null) throw new EdariAdapterError("LEVEL_UNMAPPED", `price level for ${label} not verified`);
      for (const p of all) if (p.level === level && want.has(p.itemId.toLowerCase())) out.push({ itemId: p.itemId, level: label, unit1: p.unit1, unit2: p.unit2 });
    }
    return out;
  }

  async function getStock() {
    return (await q("stock")).map((r, i) => ({ itemId: str(r.item_id), storeId: str(r.store_id), qty: num(r.qty, `stock[${i}].qty`) }));
  }

  async function getBalances() {
    return (await q("balances")).map((r, i) => ({ accountId: str(r.account_id), code: str(r.code), name: str(r.name), balance: num(r.balance, `balances[${i}].balance`), currency: str(r.currency) || null }));
  }

  function bookOf(code) {
    const b = map.books[str(code)];
    if (!b) throw new EdariAdapterError("BOOK_UNMAPPED", `book ${str(code)} has no verified kind/channel`);
    return b;
  }

  function toRawInvoice(h, lines) {
    const b = bookOf(h.book_code);
    return {
      docId: str(h.doc_id),
      number: str(h.number),
      kind: b.kind,
      channel: b.channel,
      date: isoDate(h.date, `invoice ${str(h.doc_id)} date`),
      partyId: str(h.party_id) || null,
      partyName: str(h.party_name) || null,
      storeId: str(h.store_id) || null,
      currency: str(h.currency),
      rate: optNum(h.rate, "rate") ?? 1,
      total: num(h.total, `invoice ${str(h.doc_id)} total`),
      discount: optNum(h.discount, "discount") ?? 0,
      extra: optNum(h.extra, "extra") ?? 0,
      paid: optNum(h.paid, "paid") ?? 0,
      posted: h.posted === true || h.posted === 1 || str(h.posted).toLowerCase() === "true",
      createdAt: str(h.created_at) || null,
      updatedAt: str(h.updated_at) || null,
      lines: lines
        .sort((a, b2) => num(a.line_no, "line_no") - num(b2.line_no, "line_no"))
        .map((l) => ({
          itemId: str(l.item_id), unit: str(l.unit), unitFactor: optNum(l.unit_factor, "unit_factor") ?? 1,
          qty: num(l.qty, "qty"), price: num(l.price, "price"), discount: optNum(l.discount, "discount") ?? 0,
          extra: optNum(l.extra, "extra") ?? 0, storeId: str(l.store_id) || null, unitCost: optNum(l.unit_cost, "unit_cost"),
        })),
    };
  }

  // اللقطة تحمل الفواتير التي تغيّرت بعد cursor (يحدده الاستعلام نفسه)؛ هنا نرتّب ونجمع الأسطر.
  async function getInvoicesChangedSince(cursor) {
    const heads = await q("invoices_changed");
    const lines = await q("invoice_lines");
    const byDoc = new Map();
    for (const l of lines) {
      const k = str(l.doc_id);
      if (!byDoc.has(k)) byDoc.set(k, []);
      byDoc.get(k).push(l);
    }
    const c = cursor == null ? null : str(cursor);
    const fresh = heads.filter((h) => c === null || str(h.cursor) > c).sort((a, b) => (str(a.cursor) < str(b.cursor) ? -1 : 1));
    const items = fresh.map((h) => toRawInvoice(h, byDoc.get(str(h.doc_id)) || []));
    return { items, nextCursor: fresh.length ? str(fresh[fresh.length - 1].cursor) : c };
  }

  async function getInvoice(docId) {
    const page = await getInvoicesChangedSince(null);
    const hit = page.items.find((x) => x.docId.toLowerCase() === str(docId).toLowerCase());
    if (!hit) throw new EdariAdapterError("NOT_FOUND", `invoice ${docId} not in snapshot`);
    return hit;
  }

  // لا writePrices هنا: الكتابة على الإداري لم تُثبت بعد (اختبار النسخة المعزولة أولاً).
  return { id: "edari", getItems, getPrices, readPrices, getStock, getBalances, getInvoicesChangedSince, getInvoice };
}

module.exports = { QUERY_COLUMNS, EdariAdapterError, createEdariOdbcAdapter, isoDate };
