"use strict";
// فواتير مبيعات الزبائن من الإداري بشكل تقرير الأمين نفسه (inventory_reports، المصدر
// ameen_customer_invoices، حمولة v2 من tools/push-customer-invoices.ps1)، ليقرأها الموقع وطبقة ذكاء
// الزبائن كما هي اليوم.
//
// مسار فك واحد: الفواتير تأتي من buildCanonicalInvoices (print-source.js) نفسها التي تبني الطباعة،
// فالوحدة والعملة والمدفوع والإضافة تُقرأ من قسم print في edari-odbc.mapping.json، وما دام أي حقل فيه
// غير مثبت يُرفض البناء كله (PRINT_UNMAPPED) بدل تخمين. الفرق الوحيد: المبالغ تبقى بعملة الفاتورة كما
// يحفظها الإداري (retailSypRate=false هنا)، لأن الموقع يعرض الفاتورة بعملتها، ولا تحويل لليرة إلا للإيصال.
//
// الهوية: customerGuid والـitemGuid هما معرّفا الأمين عبر identity map (المعتمَد وحده)، فيبقى ربط حدود
// الائتمان والأرصدة والأصناف على الموقع كما هو. أي فاتورة بطرف أو مادة بلا ربط معتمد توقف التقرير كله
// (ok=false): تقرير ناقص يُخفي فواتير عن كشف الحساب بصمت.
//
// guid الفاتورة هنا "edari:<Seq>" (مفتاح المستند الموحّد)، لا GUID أمين: ربطها بقيود دفتر الحساب يتطلب أن
// يأتي الدفتر من الإداري أيضاً — يُبدَّل المجالان معاً.

const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source");
const { reverse } = require("./identity-map");

const s = (v) => String(v == null ? "" : v).trim();
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

// snap/ref: لقطتا الإداري (الفواتير، والمرجع الكامل). mapping: edari-odbc.mapping.json.
// mapResult: identity-map.validateMap. itemNames: Map(ameenGuid → اسم المادة في الأمين)، اختياري.
// يرجع { ok, items, summary, problems }.
function buildEdariCustomerInvoices({ snap, ref, mapping, mapResult, fromDate, maxPerCustomer = 200, itemNames = new Map(), now = new Date() } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s(fromDate))) throw new Error("fromDate must be YYYY-MM-DD");
  if (!mapResult || !mapResult.ok) return { ok: false, items: [], summary: null, problems: [{ kind: "MAP_INVALID" }] };
  const m = { ...mapping, print: { ...(mapping && mapping.print), retailSypRate: false } };
  const { printable, refused } = buildCanonicalInvoices(snap, ref, m);
  const problems = refused.map((r) => ({ kind: "REFUSED", docId: r.docId, number: r.number, reason: r.reason }));
  const itemsBySeq = new Map((ref.items_raw || []).map((r) => [s(r.Seq).toLowerCase(), r]));

  const bills = [];
  for (const { canonical: inv, partyAccount } of printable) {
    if (inv.date < fromDate) continue;
    let customerGuid, lines;
    try {
      customerGuid = reverse(mapResult, "party", partyAccount.seq);
      lines = inv.lines.map((l) => {
        const itemGuid = reverse(mapResult, "item", l.itemId);
        const card = itemsBySeq.get(l.itemId) || {};
        const unit2Fact = num(card.UFactor2);
        const baseQty = l.qty * l.unitFactor;
        return {
          itemGuid,
          material: s(itemNames.get(itemGuid)) || s(card.Name1),
          qty: r3(baseQty),
          qtyUnits: unit2Fact > 0 ? r3(baseQty / unit2Fact) : r3(baseQty),
          price: l.price,
          lineTotal: r3(l.qty * l.price),
          lineTotalSource: "derived",
          unit1: s(card.Unt1),
          unit2: s(card.Unt2),
          unit2Fact,
          unit3: "",
          unit3Fact: 0,
          inputUnit: l.unitFactor > 1 ? 2 : 1,
        };
      });
    } catch (err) {
      problems.push({ kind: err.code || "UNMAPPED", docId: inv.docId, number: inv.number, reason: err.message });
      continue;
    }
    bills.push({
      customerGuid, name: partyAccount.name,
      bill: {
        number: inv.number, date: inv.date, customerGuid, currency: inv.currency.toUpperCase(),
        currencyVal: inv.rate > 0 && inv.rate !== 1 ? inv.rate : null, guid: inv.key,
        total: r3(inv.total), discount: r3(inv.discount), payment: r3(inv.paid), isReturn: inv.kind === "sale_return", lines,
      },
    });
  }
  if (problems.length) return { ok: false, items: [], summary: null, problems };

  // الأحدث أولاً، كما يرتّب استعلام الأمين (u.Date DESC).
  bills.sort((a, b) => (a.bill.date < b.bill.date ? 1 : a.bill.date > b.bill.date ? -1 : 0));
  const groups = new Map();
  for (const b of bills) {
    if (!groups.has(b.customerGuid)) groups.set(b.customerGuid, { name: b.name, customerGuid: b.customerGuid, customerAccountGuid: "", invoices: [] });
    groups.get(b.customerGuid).invoices.push(b.bill);
  }
  const items = [...groups.values()].map((g) => {
    const truncated = g.invoices.length > maxPerCustomer;
    return { ...g, invoices: truncated ? g.invoices.slice(0, maxPerCustomer) : g.invoices, truncated };
  });
  const summary = { payloadVersion: 2, provider: "edari", fromDate, customers: items.length, bills: bills.length, syncedAt: now.toISOString() };
  return { ok: true, items, summary, problems: [] };
}

module.exports = { buildEdariCustomerInvoices };
