"use strict";
// حمولة تقرير الحركة اليومية (daily_movement_reports.payload) من الإداري، بشكل tools/push-daily-movement.ps1
// نفسه، فيقرؤها الموقع والبوت والتقرير المسائي كما هي.
//
// المصادر: getCashMovement(date) وgetInvoicesChangedSince(null) من المحوّل، وبطاقات المواد (getItems).
// الصناديق: الأمين يعرض أربعة صناديق تشغيلية بعينها (مركز $ / ل.س، شام كاش $ / ل.س). ربط صناديق الأمين
// بصناديق الإداري قرار المالك (132+133 ← 136 مدموجان ...)، فقائمة الرموز في mapping.dailyMovement.cashboxCodes
// تبقى null حتى قراره، وبلا قائمة يُرفض البناء (CASHBOXES_UNMAPPED) بدل عرض صناديق مخمَّنة.
// usdCash (مبيع نقدي بلا اسم زبون) لا يُحسب هنا: لا مقابل مثبت في الإداري بعد، والموقع يعرض غيابه صفراً.

const s = (v) => (v == null ? "" : String(v).trim());
const r2 = (x) => Math.round(Number(x) * 100) / 100;
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;

function unmapped(msg) {
  const e = new Error(`edari daily movement: ${msg}`);
  e.code = "CASHBOXES_UNMAPPED";
  return e;
}

// mapping: edari-odbc.mapping.json (books + dailyMovement). adapter: محوّل الإداري.
async function buildEdariDailyMovement({ adapter, mapping, date, generatedAt = new Date() } = {}) {
  const codes = mapping && mapping.dailyMovement && mapping.dailyMovement.cashboxCodes;
  if (!Array.isArray(codes) || !codes.length) throw unmapped("dailyMovement.cashboxCodes not decided by the owner");
  const mov = await adapter.getCashMovement(date);
  const day = mov.date;

  const byCode = new Map(mov.cashboxes.map((b) => [s(b.code), b]));
  const missing = codes.filter((c) => !byCode.has(s(c)));
  if (missing.length) throw unmapped(`cashbox codes not found in Edari: ${missing.join(", ")}`);
  const cashboxes = codes.map((c) => {
    const b = byCode.get(s(c));
    return {
      code: b.code, name: b.name, currency: b.currency, rateToUsd: b.rateToUsd,
      opening: r2(b.opening), incoming: r2(b.incoming), outgoing: r2(b.outgoing), closing: r2(b.closing),
      externalIncoming: r2(b.externalIncoming), externalOutgoing: r2(b.externalOutgoing),
      transferIn: r2(b.transferIn), transferOut: r2(b.transferOut), entries: b.entries.length,
    };
  });
  const totals = new Map();
  for (const b of cashboxes) {
    const t = totals.get(b.currency) || { currency: b.currency, opening: 0, externalIncoming: 0, externalOutgoing: 0, closing: 0 };
    for (const f of ["opening", "externalIncoming", "externalOutgoing", "closing"]) t[f] = r2(t[f] + b[f]);
    totals.set(b.currency, t);
  }

  // دفعات الزبائن: ما دخل أحد الصناديق المختارة فقط، كما في قاعدة الأمين (القبض = ما وصل صندوقاً).
  const boxIds = new Set(codes.map((c) => s(byCode.get(s(c)).accountId)));
  const chosen = mov.payments.filter((p) => p.cashboxId && boxIds.has(s(p.cashboxId)));
  const payments = chosen.map((p) => ({ customer: p.partyName || p.partyId, amount: r2(p.amountUsd), number: p.voucherNo, notes: s(p.remarks).slice(0, 120) }))
    .sort((a, b) => b.amount - a.amount || a.customer.localeCompare(b.customer));
  const perCustomer = new Map();
  for (const p of payments) perCustomer.set(p.customer, r2((perCustomer.get(p.customer) || 0) + p.amount));
  const usdPayments = [...perCustomer].map(([customer, paid]) => ({ customer, paid })).sort((a, b) => b.paid - a.paid);

  // الكميات المبيعة بالكرتونة لكل دفتر (بيع=1، مرتجع=3 كما يقرأ الموقع billClass).
  const items = new Map((await adapter.getItems()).map((it) => [s(it.itemId), it]));
  const page = await adapter.getInvoicesChangedSince(null);
  const groups = new Map();
  for (const inv of page.items) {
    if (inv.date !== day || !inv.posted || (inv.kind !== "sale" && inv.kind !== "sale_return")) continue;
    const billType = `${inv.kind}:${inv.channel}`;
    const billClass = inv.kind === "sale" ? 1 : 3;
    for (const l of inv.lines) {
      const it = items.get(s(l.itemId));
      const u2 = it && it.units[1];
      if (!u2 || !(u2.factor > 0)) continue;
      const key = `${billType}|${u2.unit}`;
      const g = groups.get(key) || { billType, billClass, unit: u2.unit, units: 0, docs: new Set() };
      g.units += (l.qty * (l.unitFactor || 1)) / u2.factor;
      g.docs.add(inv.docId);
      groups.set(key, g);
    }
  }
  const sales = [...groups.values()].filter((g) => r3(g.units) !== 0)
    .map((g) => ({ billType: g.billType, billClass: g.billClass, unit: g.unit, units: r3(g.units), bills: g.docs.size }));

  return {
    date: day,
    generatedAt: generatedAt.toISOString(),
    accountingBasis: "Edari File12n read-only via the live server; Debit=incoming, Credit=outgoing; customer payments are USD",
    provider: "edari",
    sales,
    payments,
    paymentSummary: { count: payments.length, totalUsd: r2(payments.reduce((a, p) => a + p.amount, 0)) },
    usdPayments,
    cashboxes,
    cashTotals: [...totals.values()],
  };
}

module.exports = { buildEdariDailyMovement };
