"use strict";
// ذيل السنة المقفلة: آخر أيام الشركة القديمة كي لا تختفي من الموقع يوم التحويل.
//
// الموقع يقرأ أحدث تقرير وحده، وشركة السنة الجديدة لا تعرف فواتير القديمة. فتُحفظ مرة واحدة، من لقطة الإقفال النهائية، تقارير
// المنتِج نفسه (بمفاتيح الموقع)، ثم تُضم إلى تقارير السنة الجديدة ما دامت داخل نافذتها، وتخرج منها وحدها مع الوقت.
//   * الضم بمفتاح الموقع (customerGuid / itemGuid) وحده: بطاقة غير مرتبطة تبقى وحدها، لا بالاسم.
//   * معرّف مستند السنة الجديدة يُميَّز بالسنة (edari:2027:5)، فلا يساوي مستند 2026 صاحب الرقم نفسه.
//   * كشف الحساب يُضم فقط إن ساوى إقفال القديم افتتاحي الجديد؛ وإلا يبدأ الجديد من افتتاحيه كما في الإداري.
//   * لا تُغيَّر أي قيمة: فاتورة 2026 تبقى بعملتها وأرقامها.

const { BARE_ID_YEAR, scopedId } = require("./fiscal-year");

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
  for (const k of ["invoices", "movements", "purchases"]) if (!reports[k] || !reports[k].ok) throw tailError(`${k} report of ${year} is not complete`);
  if (reports.invoices.summary.complete === false) throw tailError(`${year} has refused invoices`);
  return {
    schema: SCHEMA, year: Number(year), builtAt: new Date(now).toISOString(),
    customerInvoices: reports.invoices.items, customerMovements: reports.movements.items, purchaseInvoices: reports.purchases.items, saleDays,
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

// يضم الذيل إلى تقارير السنة الجديدة في مكانها. يرجع ما ضُمّ (أعداد فقط).
function mergeYearTail({ reports, tail, year, invoicesFrom, maxMovements = 300 }) {
  if (!tail || tail.schema !== SCHEMA) throw tailError(`${SCHEMA} required`);
  if (!(Number(tail.year) < Number(year))) throw tailError(`tail of ${tail.year} cannot precede ${year}`);
  const out = { year: tail.year, invoices: 0, purchases: 0, statements: 0, statementsNotContinued: 0, saleDays: 0 };
  const { invoices, movements, purchases, itemSales } = reports;
  if (invoices.ok) {
    out.invoices = mergeGroups({ report: invoices, tail: tail.customerInvoices, keyOf: (g) => g.customerGuid, from: invoicesFrom });
    Object.assign(invoices.summary, { customers: invoices.items.length, bills: invoices.summary.bills + out.invoices });
  }
  if (purchases.ok) {
    out.purchases = mergeGroups({ report: purchases, tail: tail.purchaseInvoices, keyOf: (g) => g.supplierGuid || g.name, from: purchases.summary.fromDate });
    Object.assign(purchases.summary, { suppliers: purchases.items.length, bills: purchases.items.reduce((a, g) => a + g.invoices.filter((i) => !i.isReturn).length, 0), returns: purchases.items.reduce((a, g) => a + g.invoices.filter((i) => i.isReturn).length, 0) });
  }
  if (movements.ok) {
    const old = new Map(tail.customerMovements.map((g) => [g.customerGuid, g]));
    for (const g of movements.items) {
      const p = old.get(g.customerGuid);
      if (!p) continue;
      if (Math.abs(Number(p.closingBalance) - Number(g.openingBalance)) > TOLERANCE || g.truncated) { out.statementsNotContinued += 1; continue; }
      const list = [...p.movements.filter((m) => s(m.date) >= movements.summary.fromDate), ...g.movements];
      const shown = list.slice(-maxMovements);
      if (!shown.length) continue;
      g.openingBalance = r3(shown[0].balance - (shown[0].debit - shown[0].credit));
      g.truncated = list.length > shown.length;
      g.movements = shown;
      out.statements += 1;
    }
  }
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
