"use strict";
// ثلاثة تقارير تشغيلية كانت من الأمين وتوقفت معه في 2026-12-10، تُبنى من لقطة الإداري نفسها وبالشكل الذي يقرؤه
// الموقع والمساعد (إضافة إلى ما ذُكر في كل نوع):
//   purchase_invoices   ← ameen_purchase_invoice_reports    فواتير الشراء ومرتجعاتها لكل مورد بأسطرها
//   warehouse_transfers ← ameen_warehouse_transfer_reports  مناقلات المستودعات (المصدر ← الوجهة)
//   account_balances    ← ameen_account_balance_reports     أرصدة الحسابات الفرعية في دليل الحسابات
//
// أدلة الشكل (قراءة على سجل الرقابة 2026-12-28، فواتير الإداري منذ 10/12):
//   الشراء: كل فاتورة إجمالي رأسها = مجموع الكمية × السعر، والكمية والسعر بالوحدة الأولى، ومستودع واحد لكل فاتورة.
//   المناقلة: مستند واحد (دفتر 7:0) بأسطر متتالية مزدوجة: سطر المستودع المصدر ثم سطر الوجهة، المادة والكمية نفسهما
//   (كل الأزواج المقروءة). جهة السطر من نوعه (Kind 8 خروج، 7 دخول) لا من ترتيبه. مستند واحد قد يحمل أكثر من اتجاه
//   (مادة من الأول إلى الثاني، وأخرى من الثاني إلى الثالث)، فيخرج صف لكل اتجاه.
//
// لا تخمين: زوج لا يتطابق ⇒ يُستبعد المستند كله ويُذكر في summary.skipped. قراءة فقط: لا كتابة على الإداري ولا الأمين.

const s = (v) => (v == null ? "" : String(v).trim());
const round = (x, d) => { const f = 10 ** d; return Math.round((Number(x) + Number.EPSILON) * f) / f; };
const r2 = (x) => round(x, 2);
const r3 = (x) => round(x, 3);
const DAY = /^\d{4}-\d{2}-\d{2}$/;
const PURCHASE = new Set(["purchase", "purchase_return"]);
const TRANSFER_BOOKS = new Set(["7:0", "8:0"]);
const WINDOW_DAYS = 60;
const TOTAL_TOLERANCE = 0.05;
const QTY_TOLERANCE = 1e-6;

function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

// تاريخ الرأس، أو null للفارغ (1899-12-30 هو «بلا تاريخ» في الإداري).
function dayOf(v) {
  const d = s(v).slice(0, 10);
  return DAY.test(d) && d !== "1899-12-30" ? d : null;
}

function needStock(stock) {
  if (!stock || !stock.ok || !stock.keyByItemId || !Array.isArray(stock.rows)) {
    const e = new Error("native stock rows with keyByItemId are required (same snapshot)");
    e.code = "NO_STOCK_KEYS";
    throw e;
  }
  const byKey = new Map(stock.rows.map((r) => [s(r.item_guid), r]));
  return (itemId) => {
    const key = stock.keyByItemId[s(itemId).toLowerCase()];
    const row = (key && byKey.get(key)) || {};
    return { itemGuid: key || `edari-item:${s(itemId)}`, itemNumber: s(row.item_code), itemName: s(row.item_name) || `مادة الإداري ${s(itemId)}`, unit: s(row.unit1_name) };
  };
}

function finite(v, what) {
  const n = Number(v);
  if (v == null || v === "" || !Number.isFinite(n)) throw new Error(`${what}: bad number`);
  return n;
}

function linesByDoc(lines) {
  const out = new Map();
  for (const l of lines || []) {
    const k = s(l.doc_id);
    if (!out.has(k)) out.set(k, []);
    out.get(k).push(l);
  }
  for (const list of out.values()) list.sort((a, b) => Number(a.line_no) - Number(b.line_no));
  return out;
}

function windowOf(date, windowDays) {
  if (!DAY.test(s(date))) throw new Error("date must be YYYY-MM-DD");
  if (!Number.isInteger(windowDays) || windowDays < 1) throw new Error("windowDays must be a positive integer");
  return addDays(date, -(windowDays - 1));
}

const storeRef = (id, names) => ({ guid: s(id) ? `edari-store:${s(id)}` : "", name: s(names[s(id)]) || (s(id) ? `مستودع الإداري ${s(id)}` : "") });

// heads/lines: صفوف invoices_changed وinvoice_lines المحايدة (normalize.js). accounts: صفوف accounts (أسماء الأطراف).
function buildEdariPurchaseInvoices({ heads, lines, accounts, books = {}, storeNames = {}, currencyByCurr = {}, stock, date, windowDays = WINDOW_DAYS, now = Date.now(), supplierKey = (id) => `edari-party:${id}` } = {}) {
  const itemOf = needStock(stock);
  const fromDate = windowOf(date, windowDays);
  const names = new Map((accounts || []).map((a) => [s(a.account_id), s(a.name)]));
  const byDoc = linesByDoc(lines);
  const warnings = [];
  const problems = [];
  const docs = [];
  let undated = 0;
  for (const h of heads || []) {
    const kind = (books[s(h.book_code)] || {}).kind;
    if (!PURCHASE.has(kind)) continue;
    const id = s(h.doc_id);
    const day = dayOf(h.date);
    if (!day) { undated += 1; warnings.push({ kind: "PURCHASE_UNDATED", docId: id }); continue; }
    if (day < fromDate || day > date) continue;
    const currency = currencyByCurr[s(h.currency)];
    if (!currency) { problems.push({ kind: "PURCHASE_CURRENCY_UNMAPPED", docId: id, currency: s(h.currency) }); continue; }
    const items = (byDoc.get(id) || []).map((l) => {
      const qty = finite(l.qty, `purchase ${id} qty`);
      const price = finite(l.price, `purchase ${id} price`);
      const bonus = finite(l.bonus == null ? 0 : l.bonus, `purchase ${id} bonus`);
      return { ...itemOf(l.item_id), qty: r3(qty), ...(bonus ? { bonus: r3(bonus) } : {}), price: round(price, 6), gross: qty * price, storeId: s(l.store_id) };
    });
    const gross = finite(h.total, `purchase ${id} total`);
    const discount = finite(h.discount == null ? 0 : h.discount, `purchase ${id} discount`);
    if (Math.abs(items.reduce((a, x) => a + x.gross, 0) - gross) > TOTAL_TOLERANCE) warnings.push({ kind: "PURCHASE_TOTAL_MISMATCH", docId: id });
    docs.push({ id, day, number: s(h.number), partyId: s(h.party_id), currency, isReturn: kind === "purchase_return", total: gross - discount, discount, items });
  }
  if (problems.length) return { ok: false, problems, warnings, items: [] };

  // آخر سعر ومتوسط السعر المرجَّح لكل مادة وعملة ضمن النافذة، من فواتير الشراء وحدها (المرتجع خارجهما).
  docs.sort((a, b) => (a.day < b.day ? 1 : a.day > b.day ? -1 : Number(b.id) - Number(a.id)));
  const stats = new Map();
  for (const d of docs) {
    if (d.isReturn) continue;
    for (const x of d.items) {
      if (!(x.qty > 0) || !(x.price > 0)) continue; // بضاعة مجانية لا تصير «آخر سعر شراء»
      const k = `${x.itemGuid}|${d.currency}`;
      const st = stats.get(k) || { last: x.price, qty: 0, value: 0 };
      st.qty += x.qty; st.value += x.gross;
      stats.set(k, st);
    }
  }
  const suppliers = new Map();
  for (const d of docs) {
    const key = d.partyId || "none";
    if (!suppliers.has(key)) suppliers.set(key, { name: names.get(d.partyId) || (d.partyId ? `حساب الإداري ${d.partyId}` : "بلا مورد"), supplierGuid: d.partyId ? supplierKey(d.partyId) : "", truncated: false, invoices: [] });
    const stores = [...new Set(d.items.map((x) => x.storeId).filter(Boolean))];
    const store = stores.length === 1 ? storeRef(stores[0], storeNames) : { guid: "", name: "" };
    suppliers.get(key).invoices.push({
      guid: `edari:${d.id}`, number: d.number, date: d.day, currency: d.currency, isReturn: d.isReturn,
      total: r2(d.total), discount: r2(d.discount), payMethod: "unknown", paidAmount: null,
      warehouseGuid: store.guid, warehouseName: store.name, warehouseCount: stores.length,
      items: d.items.map(({ gross, storeId, ...x }) => {
        const st = stats.get(`${x.itemGuid}|${d.currency}`);
        return { ...x, lineTotal: r3(gross), lastPrice: st ? r3(st.last) : null, avgPrice: st && st.qty > 0 ? r3(st.value / st.qty) : null, priceBasis: "unit1_price" };
      }),
    });
  }
  // حسابان باسم واحد يُميَّزان برقم الحساب: الموقع يختار المورد باسمه.
  const seen = new Map();
  for (const x of suppliers.values()) seen.set(x.name, (seen.get(x.name) || 0) + 1);
  const items = [...suppliers.values()].map((x) => (seen.get(x.name) > 1 ? { ...x, name: `${x.name} (${x.supplierGuid.split(":")[1] || "بلا حساب"})` } : x))
    .sort((a, b) => a.name.localeCompare(b.name, "ar"));
  const mismatched = warnings.filter((w) => w.kind === "PURCHASE_TOTAL_MISMATCH").length;
  return {
    ok: true, problems: [], warnings, items,
    summary: {
      source: "edari_purchase_invoices", provider: "edari", payloadVersion: 1, periodDays: windowDays, fromDate, toDate: date,
      bills: docs.filter((d) => !d.isReturn).length, returns: docs.filter((d) => d.isReturn).length, suppliers: items.length,
      undated, totalMismatches: mismatched, priceBasis: "unit1_price", syncedAt: new Date(now).toISOString(),
    },
  };
}

function pairTransferLines(list) {
  if (!list.length || list.length % 2) return null;
  const pairs = [];
  for (let i = 0; i < list.length; i += 2) {
    const [a, b] = [list[i], list[i + 1]];
    const out = a.sign === -1 ? a : b.sign === -1 ? b : null;
    const into = a.sign === 1 ? a : b.sign === 1 ? b : null;
    if (!out || !into || s(out.item_id) !== s(into.item_id) || !s(out.store_id) || !s(into.store_id)) return null;
    const qty = (l) => finite(l.qty, `transfer ${s(l.doc_id)} qty`) + finite(l.bonus == null ? 0 : l.bonus, `transfer ${s(l.doc_id)} bonus`);
    if (Math.abs(qty(out) - qty(into)) > QTY_TOLERANCE) return null;
    pairs.push({ itemId: s(out.item_id), from: s(out.store_id), to: s(into.store_id), qty: qty(out) });
  }
  return pairs;
}

function buildEdariWarehouseTransfers({ heads, lines, storeNames = {}, stock, date, windowDays = WINDOW_DAYS, now = Date.now() } = {}) {
  const itemOf = needStock(stock);
  const fromDate = windowOf(date, windowDays);
  const byDoc = linesByDoc(lines);
  const warnings = [];
  const skipped = [];
  const items = [];
  for (const h of heads || []) {
    const book = s(h.book_code);
    if (!TRANSFER_BOOKS.has(book)) continue;
    const id = s(h.doc_id);
    const day = dayOf(h.date);
    if (!day) { warnings.push({ kind: "TRANSFER_UNDATED", docId: id }); skipped.push({ number: s(h.number), date: null, reason: "undated" }); continue; }
    if (day < fromDate || day > date) continue;
    const pairs = pairTransferLines(byDoc.get(id) || []);
    if (!pairs) { warnings.push({ kind: "TRANSFER_UNPAIRED", docId: id }); skipped.push({ number: s(h.number), date: day, reason: "unpaired" }); continue; }
    const routes = new Map();
    for (const p of pairs) {
      if (p.from === p.to) { warnings.push({ kind: "TRANSFER_SAME_STORE", docId: id, edariItemId: p.itemId }); continue; } // لا أثر له على المخزون
      const k = `${p.from}>${p.to}`;
      if (!routes.has(k)) routes.set(k, new Map());
      routes.get(k).set(p.itemId, (routes.get(k).get(p.itemId) || 0) + p.qty);
    }
    for (const [route, qtyByItem] of routes) {
      const [from, to] = route.split(">").map((x) => storeRef(x, storeNames));
      const rows = [...qtyByItem].map(([itemId, qty]) => {
        const { unit, ...it } = itemOf(itemId);
        return { ...it, unitName: unit, qty: r3(qty) };
      });
      items.push({
        transferKey: `edari:${id}:${route}`, number: s(h.number), date: day,
        sourceWarehouseGuid: from.guid, sourceWarehouseName: from.name, destinationWarehouseGuid: to.guid, destinationWarehouseName: to.name,
        itemCount: rows.length, totalQty: r3(rows.reduce((a, x) => a + x.qty, 0)), items: rows, docId: Number(id),
      });
    }
  }
  items.sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : b.docId - a.docId));
  return {
    ok: true, problems: [], warnings, items: items.map(({ docId, ...x }) => x),
    summary: {
      source: "edari_warehouse_transfers", provider: "edari", payloadVersion: 1, periodDays: windowDays, fromDate, toDate: date,
      transferCount: items.length, skipped: skipped.slice(0, 50), skippedCount: skipped.length, generated_at: new Date(now).toISOString(),
    },
  };
}

// balances: صفوف balances المحايدة (الرصيد الرسمي Tot1 − Tot2 بالدولار، موجب = مدين). accountsRaw: accounts_raw (الأب والمجاميع).
function buildEdariAccountBalances({ balances, accountsRaw, now = Date.now() } = {}) {
  const raw = new Map((accountsRaw || []).map((r) => [s(r.Seq), r]));
  const items = (balances || []).map((b) => {
    const id = s(b.account_id);
    const r = raw.get(id) || {};
    const parentId = s(r.Master);
    const parent = raw.get(parentId);
    const native = b.account_currency && b.account_currency !== "USD" && b.balance_native != null ? { balanceNative: r2(b.balance_native) } : {};
    return {
      accountGuid: `edari-account:${id}`, accountCode: s(b.code), accountName: s(b.name),
      parentGuid: parent ? `edari-account:${parentId}` : "", parentName: parent ? s(parent.Name1) : "",
      currency: b.account_currency || null, debit: r2(r.Tot1 || 0), credit: r2(r.Tot2 || 0), balance: r2(finite(b.balance, `account ${id} balance`)), ...native,
    };
  });
  if (!items.length) return { ok: false, problems: [{ kind: "NO_ACCOUNTS" }], items: [] };
  const sum = (pick) => r2(items.reduce((a, x) => a + pick(x), 0));
  return {
    ok: true, problems: [], warnings: [], items,
    summary: {
      source: "edari_account_balances", provider: "edari", payloadVersion: 1, accountCount: items.length,
      nonZeroAccountCount: items.filter((x) => x.balance !== 0).length,
      totalDebitBalances: sum((x) => Math.max(0, x.balance)), totalCreditBalances: sum((x) => Math.max(0, -x.balance)),
      accountingBasis: "ميزان المراجعة في الإداري: المدين − الدائن بالدولار، شاملاً القيود غير المرحّلة، للحسابات الفرعية وحدها",
      generatedAt: new Date(now).toISOString(),
    },
  };
}

module.exports = { buildEdariPurchaseInvoices, buildEdariWarehouseTransfers, buildEdariAccountBalances, WINDOW_DAYS };
