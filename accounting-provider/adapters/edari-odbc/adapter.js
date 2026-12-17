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

const { isVoucherLine } = require("../../lib/edari-voucher-unit");

const QUERY_COLUMNS = Object.freeze({
  items: ["item_id", "code", "name", "unit1_name", "unit2_name", "unit2_factor", "unit3_name", "unit3_factor"],
  prices: ["item_id", "level", "unit1_price", "unit2_price", "unit3_price"],
  stock: ["item_id", "store_id", "qty"],
  balances: ["account_id", "code", "name", "balance", "currency"],
  invoices_changed: ["doc_id", "number", "book_code", "date", "party_id", "party_name", "store_id", "currency", "rate", "total", "discount", "extra", "paid", "posted", "created_at", "updated_at", "cursor"],
  invoice_lines: ["doc_id", "line_no", "item_id", "unit", "unit_factor", "qty", "price", "discount", "extra", "store_id", "unit_cost"],
  parties: ["account_id", "code", "name", "kind", "currency"],
  accounts: ["account_id", "code", "name", "master", "currency"],
  ledger: ["entry_id", "voucher_no", "date", "account_id", "contra_id", "debit", "amount", "rate", "amount_usd", "currency", "bill_kind", "posted", "cursor"],
});

// الحسابات الأب في دليل الإداري (File11n.Master). قابلة للتجاوز من mapping.accountMasters.
const DEFAULT_MASTERS = Object.freeze({ customers: ["82", "83"], cash: ["7"], expenses: ["44"] });
const round = (x, d = 6) => Math.round(x * 10 ** d) / 10 ** d;
const bool = (v) => v === true || v === 1 || String(v).toLowerCase() === "true";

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

// تاريخ فارغ أو قيمة الإداري الحارسة 1899-12-30 (= لا تاريخ). نفس قاعدة getDailyProfit.
const isUndated = (v) => v == null || str(v) === "" || /^1899-12-30/.test(str(v));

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
  const am = m.accountMasters || {};
  const accountMasters = {};
  for (const k of ["customers", "cash", "expenses"]) {
    if (am[k] == null) continue;
    if (!Array.isArray(am[k]) || !am[k].length) throw new EdariAdapterError("BAD_MAPPING", `accountMasters.${k} must be a non-empty array`);
    accountMasters[k] = am[k];
  }
  const ja = m.journalAdjustments || {};
  const journalAdjustments = {};
  for (const k of ["discountAccountCodes", "extraAccountCodes", "invoiceDiscountExpenseCodes"]) {
    if (ja[k] == null) { journalAdjustments[k] = null; continue; }
    if (!Array.isArray(ja[k]) || !ja[k].length || ja[k].some((c) => typeof c !== "string" || !c.trim())) throw new EdariAdapterError("BAD_MAPPING", `journalAdjustments.${k} must be a non-empty array of account codes or null`);
    journalAdjustments[k] = ja[k].map((c) => c.trim());
  }
  const inc = m.ledgerIncludesUnposted;
  if (inc !== undefined && inc !== null && typeof inc !== "boolean") throw new EdariAdapterError("BAD_MAPPING", "ledgerIncludesUnposted must be true, false or null");
  // رموز عملات File12n.Curr / File17n.Curr (mapping.print.currencyByCurr، المثبتة لمسار الطباعة): 0 دولار، 2 ليرة.
  const currencyByCurr = {};
  for (const [k, v] of Object.entries((m.print && m.print.currencyByCurr) || { 0: "USD", 2: "SYP" })) currencyByCurr[String(k)] = String(v).toUpperCase();
  return { books, priceLevels: { wholesale: levels.wholesale ?? null, retail: levels.retail ?? null }, accountMasters, ledgerIncludesUnposted: inc === true, journalAdjustments, currencyByCurr };
}

// مجموع بعملة كل سطر (Am) لا يُجمع عبر العملات: المفتاح رمز العملة الخام في القيد (File12n.Curr) كما هو،
// بلا تخمين لاسمه؛ القيمة الموحدة عبر العملات هي amountUsd وحدها.
function sumByCurrency(rows, value) {
  const out = {};
  for (const r of rows) {
    const t = (out[r.currency || "?"] ||= { count: 0, amount: 0 });
    t.count++; t.amount = round(t.amount + value(r));
  }
  return out;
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
      groupName: str(r.group_name),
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
    return (await q("balances")).map((r, i) => ({
      accountId: str(r.account_id), code: str(r.code), name: str(r.name), balance: num(r.balance, `balances[${i}].balance`), currency: str(r.currency) || null,
      accountCurrency: str(r.account_currency) || null, balanceNative: r.balance_native == null ? null : Number(r.balance_native),
    }));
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
    // رأس بلا تاريخ (Seq 40/41 على الإنتاج 2026-12-07: ODBC يعيد null أو 1899-12-30) لا يُسقط ولا يوقف القراءة كلها:
    // يُعاد في undated (مرفوض: بلا تاريخ) فلا يُطبع ولا يُؤرشف ولا يُرسل، ويبقى ظاهراً لمن يراجع. باقي القيم تبقى صارمة.
    const items = [];
    const undated = [];
    for (const h of fresh) {
      if (isUndated(h.date)) undated.push({ docId: str(h.doc_id), number: str(h.number), bookCode: str(h.book_code), total: optNum(h.total, `invoice ${str(h.doc_id)} total`), reason: "undated" });
      else items.push(toRawInvoice(h, byDoc.get(str(h.doc_id)) || []));
    }
    return { items, undated, nextCursor: fresh.length ? str(fresh[fresh.length - 1].cursor) : c };
  }

  async function getInvoice(docId) {
    const page = await getInvoicesChangedSince(null);
    const want = str(docId).toLowerCase();
    if (page.undated.some((x) => x.docId.toLowerCase() === want)) throw new EdariAdapterError("UNDATED", `invoice ${docId} has no date in Edari`);
    const hit = page.items.find((x) => x.docId.toLowerCase() === want);
    if (!hit) throw new EdariAdapterError("NOT_FOUND", `invoice ${docId} not in snapshot`);
    return hit;
  }

  // ---- الذمم: الأطراف ودفتر الأستاذ والمقبوضات ----
  const masters = {
    customers: (map.accountMasters?.customers || DEFAULT_MASTERS.customers).map(String),
    cash: (map.accountMasters?.cash || DEFAULT_MASTERS.cash).map(String),
    expenses: (map.accountMasters?.expenses || DEFAULT_MASTERS.expenses).map(String),
  };
  // ميزان المراجعة الرسمي في الإداري يحتسب القيود غير المرحّلة (UnPosted) مع المرحّلة: ثُبت على OZK2026
  // 2026-12-02 بمطابقة 385/385 حساباً (الرصيد = الافتتاحي + كل أسطر File12n). mapping.ledgerIncludesUnposted
  // = true يعتمدها بالطريقة نفسها، مرة واحدة (كل سطر قيد يُعدّ مرة واحدة سواء رُحّل أم لا). غيابه = المرحّل وحده.
  const counted = (e) => e.posted || map.ledgerIncludesUnposted;
  async function accountIndex() {
    const byId = new Map();
    for (const a of await q("accounts")) {
      const master = str(a.master);
      const ancestors = Array.isArray(a.ancestors) && a.ancestors.length ? a.ancestors.map(str) : [master];
      byId.set(str(a.account_id), { ...a, account_id: str(a.account_id), master, ancestors });
    }
    return byId;
  }
  const entryDate = (e) => (e.date == null || str(e.date) === "" ? null : isoDate(e.date, `ledger ${str(e.entry_id)} date`));
  function toEntry(e, acc) {
    const a = acc.get(str(e.account_id));
    const id = str(e.entry_id);
    return {
      entryId: id, voucherNo: str(e.voucher_no), date: entryDate(e),
      accountId: str(e.account_id), accountName: a ? str(a.name) : null,
      contraId: str(e.contra_id) || null, debit: bool(e.debit),
      amount: num(e.amount, `ledger ${id} amount`), rate: optNum(e.rate, `ledger ${id} rate`) ?? 1,
      amountUsd: num(e.amount_usd, `ledger ${id} amount_usd`), currency: str(e.currency) || null,
      billKind: optNum(e.bill_kind, `ledger ${id} bill_kind`) ?? 0, billSeq: str(e.bill_seq) || null, billNo: str(e.bill_no) || null,
      forBill: optNum(e.for_bill, `ledger ${id} for_bill`),
      remarks: str(e.remarks) || null, posted: bool(e.posted),
      createdAt: str(e.created_at) || null, updatedAt: str(e.updated_at) || null, cursor: str(e.cursor),
    };
  }
  async function allEntries() {
    const acc = await accountIndex();
    return { acc, entries: (await q("ledger")).map((e) => toEntry(e, acc)) };
  }
  // عضوية مجموعة عبر سلسلة الآباء كلها، لا الأب المباشر وحده.
  const inGroup = (acc, id, group) => { const a = acc.get(str(id)); return !!a && a.ancestors.some((m) => group.includes(m)); };
  const byDateThenId = (a, b) => (str(a.date) < str(b.date) ? -1 : str(a.date) > str(b.date) ? 1 : Number(a.entryId) - Number(b.entryId));

  async function getParties() {
    return (await q("parties")).map((p) => ({
      partyId: str(p.account_id), code: str(p.code), name: str(p.name), kind: str(p.kind), currency: str(p.currency) || null,
    }));
  }

  // كشف حساب: accountId اختياري، والتاريخ بصيغة YYYY-MM-DD (from/to شاملان). غير المرحّل حسب ledgerIncludesUnposted.
  async function getLedger({ accountId = null, from = null, to = null } = {}) {
    const { entries } = await allEntries();
    return entries
      .filter((e) => counted(e) && (accountId == null || e.accountId === str(accountId))
        && (from == null || (e.date && e.date >= from)) && (to == null || (e.date && e.date <= to)))
      .sort(byDateThenId);
  }

  // المقبوض = قيد دائن (معتمد حسب ledgerIncludesUnposted) على حساب زبون في سند لا فاتورة. الصندوق: الحساب المقابل إن كان
  // صندوقاً، وإلا أول قيد مدين على صندوق في السند نفسه. لا صندوق ⇒ cashboxId = null (تسوية، لا قبض نقدي).
  // «سند» = قيد يومية (BillKind 0)، أو سند قبض/دفع من وحدة السندات في الإداري: BillKind 1/2 وBillSeq لا يقابل أي رأس
  // فاتورة في File15n (مثبت على OZK2026 2026-12-13: 58 سطراً منذ 08/12، منها سندا قبض اليوم إلى الصندوق 134
  // كانا يسقطان من دفعات اليوم). سطر فاتورة شراء/مرتجع له رأس فيبقى فاتورة. منذ 2026-12-17 الحكم بـForBill = 2
  // (lib/edari-voucher-unit.js): رقم السند صار يصادف رؤوس فواتير قديمة، فالتعريف بالرؤوس احتياط للقطة بلا ForBill.
  async function voucherTest() {
    const heads = new Set((await q("invoices_changed")).map((h) => str(h.doc_id)));
    return (e) => isVoucherLine(e, (seq) => heads.has(seq));
  }
  async function receipts() {
    const { acc, entries } = await allEntries();
    const isVoucher = await voucherTest();
    const isCash = (id) => inGroup(acc, id, masters.cash);
    const isCustomer = (id) => inGroup(acc, id, masters.customers);
    const cashByVoucher = new Map();
    for (const e of entries) if (counted(e) && e.debit && isCash(e.accountId) && !cashByVoucher.has(e.voucherNo)) cashByVoucher.set(e.voucherNo, e.accountId);
    return entries.filter((e) => counted(e) && !e.debit && isVoucher(e) && isCustomer(e.accountId)).map((e) => {
      const box = e.contraId && isCash(e.contraId) ? e.contraId : cashByVoucher.get(e.voucherNo) || null;
      return {
        docId: `${e.voucherNo}:${e.entryId}`, voucherNo: e.voucherNo, date: e.date,
        partyId: e.accountId, partyName: e.accountName, cashboxId: box, cashboxName: box ? str(acc.get(box)?.name) || null : null,
        amount: e.amount, currency: e.currency, amountUsd: e.amountUsd, remarks: e.remarks,
        createdAt: e.createdAt, updatedAt: e.updatedAt, cursor: e.cursor,
      };
    });
  }
  async function getReceiptsChangedSince(cursor) {
    const c = cursor == null ? null : str(cursor);
    const fresh = (await receipts()).filter((r) => c === null || r.cursor > c)
      .sort((a, b) => (a.cursor < b.cursor ? -1 : a.cursor > b.cursor ? 1 : a.docId < b.docId ? -1 : a.docId > b.docId ? 1 : 0));
    return { items: fresh, nextCursor: fresh.length ? fresh[fresh.length - 1].cursor : c };
  }

  // ---- الصناديق والملخص اليومي (شكل تقرير الحركة اليومية في الأمين) ----
  // المبالغ بمكافئ الدولار (Am × Equal): الإداري يسجّل أغلب حركات الصناديق السورية بالدولار ويخلط العملات
  // داخل الصندوق الواحد (مطابقة 2026-12-02)، فجمع Am الخام يخلط عملتين. currency = عملة بطاقة الحساب،
  // وamountCurrency = عملة المبالغ (USD دائماً). المناقلة = قيد مقابله صندوق آخر.
  //
  // الرصيد = رصيد الإداري الرسمي (Tot1 − Tot2) لا مجموع الأسطر المؤرَّخة وحدها (تصحيح 2026-12-13): يدخل الافتتاحي
  // الرصيد الافتتاحي من بطاقة الحساب (−Bal) والأسطر بلا تاريخ (قيم 1899-12-30، كقيود إعداد الإداري على 131). كان
  // الصندوق 136 يظهر سالباً لأن الرصيد الافتتاحي في بطاقته (Bal، تاريخ التثبيت 12/12) لم يُقرأ، و131 يظهر برصيد
  // بدل صفر لأن سطريه غير المؤرَّخين سقطا. bookCheck يقارن الإغلاق بالبطاقة فيظهر أي انحراف بدل أن يمرّ صامتاً.
  //
  // الصندوق بعملة الليرة يحمل أيضاً native: رصيده بالليرة كما يحفظه الإداري (CTot1 − CTot2): سطر بالليرة بمبلغه،
  // وسطر بعملة أخرى بمكافئه الدولاري على السعر الأساسي للّيرة (صف File17n بلا تاريخ)، ناقص CBal (51/51 على OZK2026).
  // بلا ذلك السعر لا يُخمَّن الرصيد بالليرة (native = null).
  async function getCashMovement(date) {
    const day = isoDate(date, "date");
    const { acc, entries } = await allEntries();
    const isCash = (id) => inGroup(acc, id, masters.cash);
    const boxes = [...acc.values()].filter((a) => a.ancestors.some((m) => masters.cash.includes(m)))
      .sort((a, b) => Number(a.account_id) - Number(b.account_id));
    const counts = entries.filter((e) => counted(e));
    const currencyCode = map.currencyByCurr;
    const sypCode = Object.keys(currencyCode).find((k) => currencyCode[k] === "SYP");
    const rates = await q("currency_rates").catch(() => []);
    const baseRow = (rates || []).filter((r) => str(r.Curr) === sypCode && !str(r.Date));
    const baseEqual = baseRow.length === 1 && Number(baseRow[0].Equal) > 0 ? Number(baseRow[0].Equal) : null;
    const cashboxes = boxes.map((b) => {
      const id = b.account_id;
      const mine = counts.filter((e) => e.accountId === id);
      const signed = (e) => (e.debit ? e.amountUsd : -e.amountUsd);
      const cardOpening = b.opening_balance == null ? 0 : Number(b.opening_balance);
      const before = mine.filter((e) => !e.date || e.date < day);
      const opening = round(cardOpening + before.reduce((s, e) => s + signed(e), 0));
      const today = mine.filter((e) => e.date === day).sort(byDateThenId);
      const sum = (f) => round(today.filter(f).reduce((s, e) => s + e.amountUsd, 0));
      const transfer = (e) => e.contraId != null && e.contraId !== id && isCash(e.contraId);
      const incoming = sum((e) => e.debit), outgoing = sum((e) => !e.debit);
      const closing = round(opening + incoming - outgoing);
      // التحقق من البطاقة: كل الأسطر (حتى المؤرَّخة بعد اليوم) + الافتتاحي = Tot1 − Tot2. يوم في الماضي يختلف بقيود ما بعده.
      const allLines = round(cardOpening + mine.reduce((s, e) => s + signed(e), 0));
      const later = round(mine.filter((e) => e.date && e.date > day).reduce((s, e) => s + signed(e), 0));
      const bookCheck = b.book_balance == null ? null : { bookBalance: round(Number(b.book_balance), 2), diff: round(allLines - Number(b.book_balance), 2), laterEntries: later };
      let native = null;
      if (b.currency === "SYP" && baseEqual) {
        const nat = (e) => (str(e.currency) === sypCode ? e.amount : (e.amount * (e.rate || 1)) / baseEqual) * (e.debit ? 1 : -1);
        const cardNative = b.opening_balance_native == null ? 0 : Number(b.opening_balance_native);
        const nOpen = round(cardNative + before.reduce((s, e) => s + nat(e), 0), 2);
        const nIn = round(today.filter((e) => e.debit).reduce((s, e) => s + nat(e), 0), 2);
        const nOut = round(-today.filter((e) => !e.debit).reduce((s, e) => s + nat(e), 0), 2);
        const nAll = round(cardNative + mine.reduce((s, e) => s + nat(e), 0), 2);
        native = {
          currency: "SYP", opening: nOpen, incoming: nIn, outgoing: nOut, closing: round(nOpen + nIn - nOut, 2),
          baseSypPerUsd: round(1 / baseEqual, 3),
          bookCheck: b.book_balance_native == null ? null : { bookBalance: round(Number(b.book_balance_native), 2), diff: round(nAll - Number(b.book_balance_native), 2) },
        };
      }
      return {
        accountId: id, code: str(b.code), name: str(b.name), currency: str(b.currency) || null, amountCurrency: "USD",
        rateToUsd: 1,
        opening, incoming, outgoing, closing,
        externalIncoming: sum((e) => e.debit && !transfer(e)), externalOutgoing: sum((e) => !e.debit && !transfer(e)),
        transferIn: sum((e) => e.debit && transfer(e)), transferOut: sum((e) => !e.debit && transfer(e)),
        cardOpening: round(cardOpening, 2), bookCheck, native,
        entries: today.map((e) => ({
          entryId: e.entryId, voucherNo: e.voucherNo, debit: e.debit, amount: e.amount, amountUsd: e.amountUsd, currency: e.currency,
          contraId: e.contraId, contraName: e.contraId ? str(acc.get(e.contraId)?.name) || null : null, remarks: e.remarks,
        })),
      };
    });
    const cashTotals = {};
    for (const b of cashboxes) {
      const t = (cashTotals[b.currency || "?"] ||= { opening: 0, incoming: 0, outgoing: 0, closing: 0 });
      for (const f of ["opening", "incoming", "outgoing", "closing"]) t[f] = round(t[f] + b[f]);
    }
    const payments = (await receipts()).filter((r) => r.date === day && r.cashboxId);
    const perCustomer = new Map();
    for (const p of payments) {
      const k = p.partyName || p.partyId;
      perCustomer.set(k, round((perCustomer.get(k) || 0) + p.amountUsd));
    }
    return {
      date: day, generatedAt: new Date().toISOString(), source: "edari",
      payments, paymentSummary: { count: payments.length, totalUsd: round(payments.reduce((s, p) => s + p.amountUsd, 0)), byCurrency: sumByCurrency(payments, (p) => p.amount) },
      usdPayments: [...perCustomer].map(([customer, paid]) => ({ customer, paid })),
      cashboxes, cashTotals,
      sypRates: (rates || []).filter((r) => str(r.Curr) === sypCode).map((r) => ({ from: str(r.Date).slice(0, 10) || null, equal: Number(r.Equal) })),
    };
  }

  // ---- الربح اليومي والكلفة الوسطية (شكل ameen_daily_profit، بالدولار) ----
  // الكلفة = (الكمية + البونص) × الكلفة الوسطية المخزّنة على السطر. سطر بلا كلفة يُعدّ ولا يُخمَّن.
  async function getDailyProfit(date) {
    const day = isoDate(date, "date");
    // الرأس بلا تاريخ (ODBC يعيد null لبعض الرؤوس، phase shadow 2026-12-02) لا يقع في أي يوم: لا يُرمى
    // خطأ على كل التقرير بسببه. سند غير البيع يُتجاهل كما كان؛ فاتورة بيع/مرتجع بلا تاريخ تُعدّ في
    // undated_sale_bills ليظهر النقص بدل أن يختفي.
    let undated = 0;
    const heads = [];
    for (const h of await q("invoices_changed")) {
      const kind = bookOf(h.book_code).kind;
      if (kind !== "sale" && kind !== "sale_return") continue;
      if (isUndated(h.date)) { undated++; continue; }
      if (isoDate(h.date, `invoice ${str(h.doc_id)} date`) === day) heads.push(h);
    }
    const byDoc = new Map();
    for (const l of await q("invoice_lines")) {
      const k = str(l.doc_id);
      if (!byDoc.has(k)) byDoc.set(k, []);
      byDoc.get(k).push(l);
    }
    const r = { sales_gross: 0, sales_cost: 0, discounts: 0, sales_extras: 0, returns: 0, returns_cost: 0 };
    let sales = 0, rets = 0, lineCount = 0, missing = 0;
    for (const h of heads) {
      const kind = bookOf(h.book_code).kind;
      if (!bool(h.posted) || (kind !== "sale" && kind !== "sale_return")) continue;
      const doc = str(h.doc_id);
      const rate = optNum(h.rate, `invoice ${doc} rate`) ?? 1;
      let gross = 0, cost = 0;
      for (const l of byDoc.get(doc) || []) {
        lineCount++;
        const qty = num(l.qty, `invoice ${doc} qty`);
        gross += qty * num(l.price, `invoice ${doc} price`) * rate;
        const uc = optNum(l.unit_cost, `invoice ${doc} unit_cost`);
        if (uc == null) missing++;
        else cost += (qty + (optNum(l.bonus, `invoice ${doc} bonus`) ?? 0)) * uc;
      }
      const disc = (optNum(h.discount, `invoice ${doc} discount`) ?? 0) * rate;
      if (kind === "sale") {
        sales++;
        r.sales_gross += gross; r.sales_cost += cost; r.discounts += disc;
        r.sales_extras += (optNum(h.extra, `invoice ${doc} extra`) ?? 0) * rate;
      } else {
        rets++;
        r.returns += gross - disc; r.returns_cost += cost;
      }
    }
    const { acc, entries } = await allEntries();
    // حسم الفاتورة يولّده الإداري قيداً على حساب حسم ضمن المصاريف (BillKind ≠ 0). هو نفسه حسم الرأس المطروح من
    // صافي المبيعات أعلاه، فعدّه مصروفاً يطرحه من الربح مرة ثانية (مطابقة 2026-12-12). السند اليدوي (BillKind 0)
    // على الحساب نفسه يبقى مصروفاً.
    const invDiscIds = new Set();
    for (const code of map.journalAdjustments.invoiceDiscountExpenseCodes || []) {
      // رمز غير موجود في الدليل لا يُسقط التقرير (كحسابات الحسم والإضافات)، لكنه يظهر في invoice_discount_accounts_found.
      for (const a of [...acc.values()].filter((x) => str(x.code) === code)) {
        if (!inGroup(acc, a.account_id, masters.expenses)) throw new EdariAdapterError("BAD_MAPPING", `journalAdjustments.invoiceDiscountExpenseCodes: account ${code} is not an expense account`);
        invDiscIds.add(a.account_id);
      }
    }
    const invoiceDiscountLine = (e) => e.billKind !== 0 && invDiscIds.has(e.accountId);
    const dayExp = entries.filter((e) => counted(e) && e.date === day && inGroup(acc, e.accountId, masters.expenses));
    const skippedInvDisc = dayExp.filter(invoiceDiscountLine);
    const exp = dayExp.filter((e) => !invoiceDiscountLine(e));
    const expenses = exp.reduce((s, e) => s + (e.debit ? e.amountUsd : -e.amountUsd), 0);
    const expensesByCurrency = sumByCurrency(exp, (e) => (e.debit ? e.amount : -e.amount));
    // الحسم والتدوير اليدويان: رؤوس الإداري لا تحمل حسم الأمين ولا تدويره (DisCnt = 0)، فصُحّحا بسندات قيد على
    // حساب الحسم وحساب إضافات الفاتورة (مطابقة 2026-12-02). يُعدّ من هذه الحسابات سطر السند اليدوي وحده
    // (BillKind 0): السطر الذي تولّده فاتورة (BillKind ≠ 0) هو نفسه حسم الرأس المعدود أعلاه، فعدّه ثانيةً تكرار.
    const byCode = (codes) => new Set([...acc.values()].filter((a) => codes.includes(str(a.code))).map((a) => a.account_id));
    const jAdj = (codes, sign) => {
      if (!codes) return { amount: 0, count: 0 };
      const ids = byCode(codes);
      for (const id of ids) if (inGroup(acc, id, masters.expenses)) throw new EdariAdapterError("BAD_MAPPING", `journal adjustment account ${str(acc.get(id).code)} is also an expense account (would be counted twice)`);
      const rows = entries.filter((e) => counted(e) && e.date === day && e.billKind === 0 && ids.has(e.accountId));
      return { amount: rows.reduce((t, e) => t + sign * (e.debit ? e.amountUsd : -e.amountUsd), 0), count: rows.length };
    };
    const jDisc = jAdj(map.journalAdjustments.discountAccountCodes, 1);
    const jExtra = jAdj(map.journalAdjustments.extraAccountCodes, -1);
    const headDiscounts = r.discounts, headExtras = r.sales_extras;
    r.discounts += jDisc.amount; r.sales_extras += jExtra.amount;
    const net_sales = r.sales_gross - r.discounts + r.sales_extras - r.returns;
    const net_cost = r.sales_cost - r.returns_cost;
    const gross_profit = net_sales - net_cost;
    const r4 = (x) => round(x, 4);
    return {
      report_date: day, currency: "USD", source: "edari",
      sales_gross: r4(r.sales_gross), sales_cost: r4(r.sales_cost),
      product_margin_before_adjustments: r4(r.sales_gross - r.sales_cost),
      discounts: r4(r.discounts), sales_extras: r4(r.sales_extras),
      returns: r4(r.returns), returns_cost: r4(r.returns_cost),
      net_sales: r4(net_sales), net_cost: r4(net_cost), gross_profit: r4(gross_profit),
      expenses: r4(expenses), net_profit: r4(gross_profit - expenses),
      sales_bill_count: sales, return_bill_count: rets, line_count: lineCount,
      missing_cost_lines: missing, undated_sale_bills: undated, expense_entry_count: exp.length,
      expenses_by_currency: expensesByCurrency,
      discounts_from_heads: r4(headDiscounts), discounts_from_journal: r4(jDisc.amount), discount_journal_lines: jDisc.count,
      extras_from_heads: r4(headExtras), extras_from_journal: r4(jExtra.amount), extra_journal_lines: jExtra.count,
      expenses_skipped_invoice_discount: r4(skippedInvDisc.reduce((t, e) => t + (e.debit ? e.amountUsd : -e.amountUsd), 0)),
      expenses_skipped_invoice_discount_lines: skippedInvDisc.length,
      invoice_discount_accounts_found: invDiscIds.size,
      journal_adjustments_mapped: map.journalAdjustments.discountAccountCodes != null && map.journalAdjustments.extraAccountCodes != null,
    };
  }

  // لا writePrices هنا: الكتابة على الإداري لم تُثبت بعد (اختبار النسخة المعزولة أولاً).
  return { id: "edari", getItems, getPrices, readPrices, getStock, getBalances, getInvoicesChangedSince, getInvoice,
    getParties, getLedger, getReceiptsChangedSince, getCashMovement, getDailyProfit };
}

module.exports = { QUERY_COLUMNS, DEFAULT_MASTERS, EdariAdapterError, createEdariOdbcAdapter, isoDate };
