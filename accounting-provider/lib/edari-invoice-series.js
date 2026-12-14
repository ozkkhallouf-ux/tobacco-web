"use strict";
// آخر رقم فاتورة لكل دفتر بيع ومرتجع في الإداري، بشكل تقرير ameen_invoice_series نفسه (tools/push-invoice-series.ps1)،
// كي تقترح شاشة البيع في الموقع الرقم التالي من الإداري بعد تحويل مجال الفواتير، لا من سلاسل الأمين المجمّدة.
//
// الإداري يرقّم كل دفتر (نوع الفاتورة + الدفتر: book_code = "<Kind>:<Book>") بسلسلة مستقلة: الجملة والمفرق في اليوم
// نفسه برقمين مختلفين (2026-12-13: جملة 7211، مفرق 7266). ويعيد استعمال رقم فاتورة محذوفة، فالتالي = أكبر رقم قائم + 1
// هو ما سيعطيه الإداري نفسه. الدفاتر من mapping.books (المثبتة بالدليل) وحدها؛ لا تخمين لدفتر غير معروف.
//
// العنصر: { typeGuid: "edari-book:<Kind>:<Book>", typeName, billType (1 مبيعات، 3 مرتجع مبيعات، كالأمين), channel,
//           lastNo, nextNo, bills, lastDate }.
// fail closed: لا رؤوس فواتير إطلاقاً، أو رقم غير صحيح في دفتر بيع ⇒ الحمولة كلها مرفوضة (رقم مقترح خاطئ يصطدم بفاتورة
// قائمة، فغيابه أسلم: الموقع يقول «بانتظار المزامنة» ولا يخمّن).

const s = (v) => String(v == null ? "" : v).trim();
const SERIES_KINDS = Object.freeze({ sale: 1, sale_return: 3 });
const NAMES = Object.freeze({
  "sale/wholesale": "مبيعات", "sale/retail": "مبيعات مركز",
  "sale_return/wholesale": "مرتجع مبيعات", "sale_return/retail": "مرتجع مبيعات مركز",
});
const SERIES_NS = "edari-book:";

function buildEdariInvoiceSeries({ heads = [], books = {}, now = Date.now() } = {}) {
  const problems = [];
  const wanted = Object.entries(books).filter(([, b]) => b && SERIES_KINDS[b.kind]);
  if (!wanted.length) return { ok: false, items: [], problems: [{ kind: "NO_SALE_BOOKS" }] };
  if (!heads.length) return { ok: false, items: [], problems: [{ kind: "NO_INVOICE_HEADS" }] };
  const byBook = new Map(wanted.map(([code]) => [code, { last: 0, bills: 0, lastDate: "" }]));
  for (const h of heads) {
    const acc = byBook.get(s(h.book_code));
    if (!acc) continue;
    const n = s(h.number);
    if (!/^\d{1,9}$/.test(n)) { problems.push({ kind: "BAD_NUMBER", book: s(h.book_code), docId: s(h.doc_id) }); continue; }
    acc.bills++;
    if (Number(n) > acc.last) acc.last = Number(n);
    const d = s(h.date).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d > acc.lastDate) acc.lastDate = d;
  }
  if (problems.length) return { ok: false, items: [], problems };
  const items = wanted.map(([code, b]) => {
    const acc = byBook.get(code);
    const key = `${b.kind}/${b.channel}`;
    return {
      typeGuid: SERIES_NS + code, typeName: NAMES[key] || key, billType: SERIES_KINDS[b.kind], channel: s(b.channel),
      lastNo: acc.last, nextNo: acc.last + 1, bills: acc.bills, lastDate: acc.lastDate,
    };
  }).sort((a, b) => a.billType - b.billType || (a.typeGuid < b.typeGuid ? -1 : 1));
  return { ok: true, problems: [], summary: { seriesCount: items.length, provider: "edari", syncedAt: new Date(now).toISOString() }, items };
}

module.exports = { buildEdariInvoiceSeries, SERIES_NS };
