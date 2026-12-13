"use strict";
// حمولة تقرير الحركة اليومية (daily_movement_reports.payload) من الإداري، بشكل tools/push-daily-movement.ps1
// نفسه، فيقرؤها الموقع والبوت والتقرير المسائي كما هي.
//
// المصادر: getCashMovement(date) وgetInvoicesChangedSince(null) من المحوّل، وبطاقات المواد (getItems).
// الصناديق (قرار المالك 2026-12-02): كل الصناديق الفعلية، بما فيها صندوقا عمر، مقسّمة ثلاث مجموعات (الدولار،
// السوري، الشام كاش) في mapping.dailyMovement.cashboxGroups. حسابات فروقات الصناديق (liquidityExcludedCodes)
// خارج إجمالي السيولة دائماً. بلا مجموعات يُرفض البناء (CASHBOXES_UNMAPPED) بدل عرض صناديق مخمَّنة، وصندوق في
// الإداري خارج كل المجموعات يدخل مجموعة «صناديق أخرى» (قرار المالك 2026-12-13) إلا إن كان في ignoredCashCodes
// ورصيده وحركته صفر، كي لا يختفي صندوق جديد من السيولة بصمت ولا يوقف التقرير كله.
// المبالغ بمكافئ الدولار (amountCurrency = USD من المحوّل)، وcurrency عملة بطاقة الصندوق.
// usdCash (مبيع نقدي بلا اسم زبون) لا يُحسب هنا: لا مقابل مثبت في الإداري بعد، والموقع يعرض غيابه صفراً.

const s = (v) => (v == null ? "" : String(v).trim());
const r2 = (x) => Math.round(Number(x) * 100) / 100;
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;

function fail(code, msg) {
  const e = new Error(`edari daily movement: ${msg}`);
  e.code = code;
  return e;
}
const unmapped = (msg) => fail("CASHBOXES_UNMAPPED", msg);
const OTHER_GROUP = Object.freeze({ key: "other", label: "صناديق أخرى" });

function readGroups(dm) {
  const groups = dm && dm.cashboxGroups;
  if (!Array.isArray(groups) || !groups.length) throw unmapped("dailyMovement.cashboxGroups not decided by the owner");
  const excluded = new Set(((dm && dm.liquidityExcludedCodes) || []).map(s));
  const ignored = new Set(((dm && dm.ignoredCashCodes) || []).map(s));
  const seen = new Set();
  for (const g of groups) {
    if (!g || !s(g.key) || !s(g.label) || !Array.isArray(g.codes) || !g.codes.length) throw fail("BAD_MAPPING", "each cashbox group needs key, label and codes");
    for (const c of g.codes.map(s)) {
      if (seen.has(c)) throw fail("BAD_MAPPING", `cashbox ${c} listed twice`);
      if (excluded.has(c) || ignored.has(c)) throw fail("BAD_MAPPING", `cashbox ${c} is both listed and excluded`);
      seen.add(c);
    }
  }
  return { groups, codes: [...seen], excluded, ignored };
}

// mapping: edari-odbc.mapping.json (books + dailyMovement). adapter: محوّل الإداري.
async function buildEdariDailyMovement({ adapter, mapping, date, generatedAt = new Date() } = {}) {
  const { groups, codes, excluded, ignored } = readGroups(mapping && mapping.dailyMovement);
  const mov = await adapter.getCashMovement(date);
  const day = mov.date;

  const byCode = new Map(mov.cashboxes.map((b) => [s(b.code), b]));
  const missing = codes.filter((c) => !byCode.has(c));
  if (missing.length) throw unmapped(`cashbox codes not found in Edari: ${missing.join(", ")}`);
  // قرار المالك 2026-12-13: الإداري المصدر الوحيد، والبيانات تُنقل كما هي. صندوق في الإداري خارج كل المجموعات لا يرفض
  // البناء بعد اليوم ولا يختفي: يدخل مجموعة «صناديق أخرى» بعملته، ويُذكر في unlistedCodes كي يراه المالك ويقرر مكانه.
  // الصندوق الصامت (ignoredCashCodes، رصيد وحركة صفر) يبقى خارجها كما كان.
  const unlisted = [];
  for (const b of mov.cashboxes) {
    const c = s(b.code);
    if (codes.includes(c) || excluded.has(c)) continue;
    const idle = ignored.has(c) && Math.abs(Number(b.closing) || 0) < 0.005 && !(b.entries || []).length;
    if (!idle) unlisted.push(c);
  }
  const allGroups = unlisted.length ? [...groups, { key: OTHER_GROUP.key, label: OTHER_GROUP.label, codes: unlisted }] : groups;
  const allCodes = [...codes, ...unlisted];
  const groupOf = new Map();
  for (const g of allGroups) for (const c of g.codes) groupOf.set(s(c), s(g.key));
  const cashboxes = allCodes.map((c) => {
    const b = byCode.get(c);
    return {
      code: b.code, name: b.name, currency: b.currency, amountCurrency: b.amountCurrency || null, rateToUsd: b.rateToUsd, group: groupOf.get(c),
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
  // المجموعات والسيولة: المناقلات بين صناديق المجموعة لا تُعدّ وارداً ولا صادراً (external فقط)، وحسابات الفروقات خارجها.
  const sumOf = (list, f) => r2(list.reduce((a, b) => a + b[f], 0));
  const cashboxGroups = allGroups.map((g) => {
    const list = cashboxes.filter((b) => b.group === s(g.key));
    return { key: s(g.key), label: s(g.label), codes: list.map((b) => b.code), opening: sumOf(list, "opening"), externalIncoming: sumOf(list, "externalIncoming"), externalOutgoing: sumOf(list, "externalOutgoing"), closing: sumOf(list, "closing") };
  });
  const liquidity = { amountCurrency: "USD", opening: sumOf(cashboxGroups, "opening"), closing: sumOf(cashboxGroups, "closing"), excludedCodes: [...excluded] };

  // دفعات الزبائن: ما دخل أحد الصناديق المختارة فقط، كما في قاعدة الأمين (القبض = ما وصل صندوقاً).
  const boxIds = new Set(allCodes.map((c) => s(byCode.get(s(c)).accountId)));
  const chosen = mov.payments.filter((p) => p.cashboxId && boxIds.has(s(p.cashboxId)));
  const payments = chosen.map((p) => ({ customer: p.partyName || p.partyId, amount: r2(p.amountUsd), number: p.voucherNo, notes: s(p.remarks).slice(0, 120) }))
    .sort((a, b) => b.amount - a.amount || a.customer.localeCompare(b.customer));
  const perCustomer = new Map();
  for (const p of payments) perCustomer.set(p.customer, r2((perCustomer.get(p.customer) || 0) + p.amount));
  const usdPayments = [...perCustomer].map(([customer, paid]) => ({ customer, paid })).sort((a, b) => b.paid - a.paid);

  // الكميات المبيعة بالكرتونة لكل دفتر (بيع=1، مرتجع=3 كما يقرأ الموقع billClass).
  const items = new Map((await adapter.getItems()).map((it) => [s(it.itemId), it]));
  const page = await adapter.getInvoicesChangedSince(null);
  const salesGroups = new Map();
  for (const inv of page.items) {
    if (inv.date !== day || !inv.posted || (inv.kind !== "sale" && inv.kind !== "sale_return")) continue;
    const billType = `${inv.kind}:${inv.channel}`;
    const billClass = inv.kind === "sale" ? 1 : 3;
    for (const l of inv.lines) {
      const it = items.get(s(l.itemId));
      const u2 = it && it.units[1];
      if (!u2 || !(u2.factor > 0)) continue;
      const key = `${billType}|${u2.unit}`;
      const g = salesGroups.get(key) || { billType, billClass, unit: u2.unit, units: 0, docs: new Set() };
      g.units += (l.qty * (l.unitFactor || 1)) / u2.factor;
      g.docs.add(inv.docId);
      salesGroups.set(key, g);
    }
  }
  const sales = [...salesGroups.values()].filter((g) => r3(g.units) !== 0)
    .map((g) => ({ billType: g.billType, billClass: g.billClass, unit: g.unit, units: r3(g.units), bills: g.docs.size }));

  return {
    date: day,
    generatedAt: generatedAt.toISOString(),
    accountingBasis: "Edari File12n read-only via the live server, unposted lines counted as in the official trial balance; Debit=incoming, Credit=outgoing; amounts are USD equivalents",
    provider: "edari",
    sales,
    payments,
    paymentSummary: { count: payments.length, totalUsd: r2(payments.reduce((a, p) => a + p.amount, 0)) },
    usdPayments,
    cashboxes,
    cashTotals: [...totals.values()],
    cashboxGroups,
    liquidity,
    ...(unlisted.length ? { unlistedCodes: unlisted } : {}),
  };
}

module.exports = { buildEdariDailyMovement };
