"use strict";
// ذيل السنة المقفلة: آخر أيام الشركة القديمة كي لا تختفي من الموقع يوم التحويل.
//
// الموقع يقرأ أحدث تقرير وحده، وشركة السنة الجديدة لا تعرف فواتير القديمة. فتُحفظ مرة واحدة، من لقطة الإقفال النهائية، تقارير
// المنتِج نفسه (بمفاتيح الموقع)، ثم تُضم إلى تقارير السنة الجديدة ما دامت داخل نافذتها، وتخرج منها وحدها مع الوقت.
//   * الضم بمفتاح الموقع (customerGuid / itemGuid) وحده: بطاقة غير مرتبطة تبقى وحدها، لا بالاسم.
//   * معرّف مستند السنة الجديدة يُميَّز بالسنة (edari:2027:5)، فلا يساوي مستند 2026 صاحب الرقم نفسه.
//   * كشف الحساب يُضم دائماً (الحد الذكي يحتاج نافذة متصلة، طلب عمر 2027-01-02). إن لم يساوِ إقفال القديم افتتاحي الجديد
//     (كسور أسقطها المالك، شطب، تحويل بين الحسابات) يظهر الفرق سطراً صريحاً بتاريخ أول السنة ونوعه adjustment: لا بيع ولا دفعة.
//   * آخر فاتورة وآخر دفعة والدفعات الأخيرة في تقرير الذمم تُكمَّل من الذيل حين لا مستند أحدث في السنة الجديدة.
//   * لا تُغيَّر أي قيمة: فاتورة 2026 تبقى بعملتها وأرقامها.

const { BARE_ID_YEAR, scopedId } = require("./fiscal-year");
const { RECENT_PAYMENTS } = require("./edari-balance-rows");

const SCHEMA = "ozk.previous-year-tail.v1";
const TOLERANCE = 0.01;
const s = (v) => String(v == null ? "" : v).trim();
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
const byDateDesc = (a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0);

function tailError(msg) {
  const e = new Error(`previous year tail: ${msg}`);
  e.code = "YEAR_TAIL_INVALID";
  return e;
}

// reports: ناتج produceReports للقطة الإقفال. saleDays: [{ date, itemGuid, saleQty, returnQty, sales, returns }].
function buildYearTail({ year, reports, saleDays, now = Date.now() }) {
  for (const k of ["invoices", "movements", "purchases", "balances"]) if (!reports[k] || !reports[k].ok) throw tailError(`${k} report of ${year} is not complete`);
  if (reports.invoices.summary.complete === false) throw tailError(`${year} has refused invoices`);
  return {
    schema: SCHEMA, year: Number(year), builtAt: new Date(now).toISOString(),
    customerInvoices: reports.invoices.items, customerMovements: reports.movements.items, purchaseInvoices: reports.purchases.items, saleDays,
    lastActivity: reports.balances.rows.filter((r) => r.last_payment_date || r.last_sale_invoice_date || r.last_purchase_invoice_date || r.last_receipt_date || r.last_disbursement_date).map(activityOf),
  };
}

// مبيعات كل مادة في كل يوم، بمفاتيح تقرير المخزون. أعداد الفواتير لليوم؛ الفاتورة لا تقع في يومين.
function saleDaysOf({ invoices, keyByItemId }) {
  const m = new Map();
  for (const inv of invoices || []) {
    if (!["sale", "sale_return"].includes(inv.kind) || !/^\d{4}-\d{2}-\d{2}$/.test(s(inv.date))) continue;
    const seen = new Set();
    for (const l of inv.lines || []) {
      const itemGuid = keyByItemId[s(l.itemId).toLowerCase()];
      if (!itemGuid) continue;
      const k = `${inv.date}|${itemGuid}`;
      const d = m.get(k) || { date: inv.date, itemGuid, saleQty: 0, returnQty: 0, sales: 0, returns: 0 };
      const sale = inv.kind === "sale";
      d[sale ? "saleQty" : "returnQty"] = r3(d[sale ? "saleQty" : "returnQty"] + Number(l.qty));
      if (!seen.has(k)) d[sale ? "sales" : "returns"] += 1;
      seen.add(k);
      m.set(k, d);
    }
  }
  return [...m.values()];
}

const scopeGuid = (year, g) => (/^edari:/.test(s(g)) ? `edari:${scopedId(year, s(g).slice(6))}` : g);

// يميّز معرّفات مستندات السنة الجديدة في الحمولات التي تجتمع فيها سنتان. 2026 كما هي.
function scopeDocuments(reports, year) {
  if (year === null || year === BARE_ID_YEAR) return;
  for (const [report, list, field] of [["invoices", "invoices", "guid"], ["movements", "movements", "billGuid"], ["purchases", "invoices", "guid"]]) {
    for (const g of (reports[report] && reports[report].items) || []) for (const d of g[list] || []) if (d[field]) d[field] = scopeGuid(year, d[field]);
  }
  for (const t of (reports.transfers && reports.transfers.items) || []) if (t.transferKey) t.transferKey = scopeGuid(year, t.transferKey);
}

function mergeGroups({ report, tail, keyOf, from }) {
  const byKey = new Map(report.items.map((g) => [keyOf(g), g]));
  let added = 0;
  for (const old of tail) {
    const invoices = (old.invoices || []).filter((i) => s(i.date) >= from);
    if (!invoices.length) continue;
    added += invoices.length;
    const g = byKey.get(keyOf(old));
    if (g) g.invoices = [...g.invoices, ...invoices].sort(byDateDesc);
    else { const n = { ...old, invoices }; report.items.push(n); byKey.set(keyOf(n), n); }
  }
  return added;
}

// فرق إقفال السنة القديمة عن افتتاحي الجديدة، سطراً يصل الرصيدين.
function openingAdjustment(year, oldYear, gap, opening) {
  return {
    date: `${year}-01-01`, debit: gap > 0 ? gap : 0, credit: gap < 0 ? r3(-gap) : 0, notes: `فرق الرصيد الافتتاحي ${year} عن إقفال ${oldYear}`,
    billGuid: "", balance: r3(opening), balanceChrono: r3(opening), docNew: r3(opening), docPrev: r3(opening - gap), lineKind: "adjustment",
  };
}

// آخر فاتورة ودفعة لكل حساب من كل السنة المقفلة، بأعمدة تقرير الأرصدة نفسها.
const ACTIVITY_GROUPS = [["last_sale_invoice_date", "last_sale_invoice_amount"], ["last_purchase_invoice_date", "last_purchase_invoice_amount"],
  ["last_receipt_date"], ["last_disbursement_date"], ["last_payment_date", "last_payment_amount", "last_payment_notes"]];
function activityOf(row) {
  return Object.fromEntries(["customer_guid", ...ACTIVITY_GROUPS.flat(), "recent_payments_json"].map((k) => [k, row[k]]));
}

// يكمل صف الأرصدة بما ينقصه فقط؛ مستند السنة الجديدة يسبق دائماً. التاريخ وقيمته من المستند نفسه.
function fillLastActivity(row, old) {
  let filled = false;
  for (const group of ACTIVITY_GROUPS) {
    if (!(group[0] in row) || row[group[0]] || !old[group[0]]) continue;
    for (const k of group) row[k] = old[k];
    filled = true;
  }
  const pays = JSON.parse(old.recent_payments_json || "[]");
  if (!pays.length) return filled;
  row.recent_payments_json = JSON.stringify([...JSON.parse(row.recent_payments_json), ...pays].slice(0, RECENT_PAYMENTS));
  row.payments_in_window += pays.filter((p) => s(p.date) >= row.payments_window_start).length;
  return true;
}

// يضم الذيل إلى تقارير السنة الجديدة في مكانها. يرجع ما ضُمّ (أعداد فقط).
function mergeYearTail({ reports, tail, year, invoicesFrom, maxMovements = 300 }) {
  if (!tail || tail.schema !== SCHEMA) throw tailError(`${SCHEMA} required`);
  if (!(Number(tail.year) < Number(year))) throw tailError(`tail of ${tail.year} cannot precede ${year}`);
  const out = { year: tail.year, invoices: 0, purchases: 0, statements: 0, openingAdjustments: 0, lastActivity: 0, saleDays: 0 };
  const { invoices, movements, purchases, itemSales, balances } = reports;
  if (invoices.ok) {
    out.invoices = mergeGroups({ report: invoices, tail: tail.customerInvoices, keyOf: (g) => g.customerGuid, from: invoicesFrom });
    Object.assign(invoices.summary, { customers: invoices.items.length, bills: invoices.summary.bills + out.invoices });
  }
  if (purchases.ok) {
    out.purchases = mergeGroups({ report: purchases, tail: tail.purchaseInvoices, keyOf: (g) => g.supplierGuid || g.name, from: purchases.summary.fromDate });
    Object.assign(purchases.summary, { suppliers: purchases.items.length, bills: purchases.items.reduce((a, g) => a + g.invoices.filter((i) => !i.isReturn).length, 0), returns: purchases.items.reduce((a, g) => a + g.invoices.filter((i) => i.isReturn).length, 0) });
  }
  const from = movements.ok ? movements.summary.fromDate : null;
  const old = new Map(tail.customerMovements.map((g) => [g.customerGuid, g]));
  const parties = balances && balances.ok ? balances.rows : [];
  if (movements.ok) {
    // حساب بلا رصيد ولا حركة هذه السنة لا كشف له بعد، وتاريخه القريب يبقى.
    const present = new Set(movements.items.map((g) => g.customerGuid));
    for (const r of parties) {
      const p = old.get(r.customer_guid);
      if (!p || present.has(r.customer_guid) || !p.movements.some((m) => s(m.date) >= from)) continue;
      movements.items.push({ name: s(r.customer_name), customerGuid: r.customer_guid, openingBalance: r3(r.balance), closingBalance: r3(r.balance), movements: [], truncated: false });
    }
    for (const g of movements.items) {
      const p = old.get(g.customerGuid);
      if (!p || g.truncated) continue;
      const before = p.movements.filter((m) => s(m.date) >= from);
      if (!before.length) continue;
      const gap = r3(Number(g.openingBalance) - Number(p.closingBalance));
      if (Math.abs(gap) > TOLERANCE) out.openingAdjustments += 1;
      const list = [...before, ...(Math.abs(gap) > TOLERANCE ? [openingAdjustment(year, tail.year, gap, Number(g.openingBalance))] : []), ...g.movements];
      const shown = list.slice(-maxMovements);
      g.openingBalance = r3(shown[0].balance - (shown[0].debit - shown[0].credit));
      g.truncated = list.length > shown.length || (p.truncated === true && before.length === p.movements.length);
      g.movements = shown;
      out.statements += 1;
    }
    movements.summary.customers = movements.items.length;
    // العلامة وعد بأن كل سطر يحمل نوعه: ذيل بلا أنواع يُسقطها، فيبقى الحد الذكي مطفأً.
    if (movements.summary.lineKinds && movements.items.some((g) => g.movements.some((m) => !s(m.lineKind)))) movements.summary.lineKinds = null;
  }
  const activity = new Map((tail.lastActivity || []).map((a) => [a.customer_guid, a]));
  for (const r of parties) if (activity.has(r.customer_guid) && fillLastActivity(r, activity.get(r.customer_guid))) out.lastActivity += 1;
  if (itemSales.ok) {
    const rows = new Map(itemSales.items.map((i) => [i.itemGuid, i]));
    const cards = new Map((reports.stock.rows || []).map((r) => [r.item_guid, r]));
    for (const d of tail.saleDays) {
      if (d.date < itemSales.summary.fromDate || d.date > itemSales.summary.toDate) continue;
      let i = rows.get(d.itemGuid);
      if (!i) {
        const c = cards.get(d.itemGuid);
        if (!c) continue; // مادة لا بطاقة لها هذه السنة
        i = { itemGuid: d.itemGuid, name: s(c.item_name), unit1Name: s(c.unit1_name), unit2Name: s(c.unit2_name), unit2Factor: Number(c.unit2_factor) > 0 ? r3(c.unit2_factor) : 1, saleQty: 0, returnQty: 0, saleInvoiceCount: 0, returnInvoiceCount: 0 };
        rows.set(d.itemGuid, i); itemSales.items.push(i);
      }
      i.saleQty = r3(i.saleQty + d.saleQty); i.returnQty = r3(i.returnQty + d.returnQty);
      i.saleInvoiceCount += d.sales; i.returnInvoiceCount += d.returns;
      out.saleDays += 1;
    }
    itemSales.items.sort((x, y) => y.saleQty - x.saleQty || (x.itemGuid < y.itemGuid ? -1 : x.itemGuid > y.itemGuid ? 1 : 0));
    itemSales.summary.itemCount = itemSales.items.length;
  }
  return out;
}

module.exports = { SCHEMA, buildYearTail, saleDaysOf, scopeDocuments, mergeYearTail };
