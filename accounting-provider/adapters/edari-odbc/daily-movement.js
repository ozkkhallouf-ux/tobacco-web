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
//
// تصحيح 2026-12-13 (طلب المالك):
//   * الرصيد = رصيد الإداري الرسمي (بطاقة الحساب + كل الأسطر)، وbookMismatches يذكر أي صندوق يخالف بطاقته.
//   * صناديق الليرة: native (الرصيد بالليرة كما في الإداري) وvaluation (معادله بالدولار على سعر الليرة المعتمد في
//     File17n لليوم، مع تاريخ السعر). السيولة بالسعر المعتمد closingAtRate تجمع كل صندوق مرة واحدة: الدولاري
//     برصيده، والسوري بمعادل رصيده بالليرة. closing القديم (القيمة الدفترية بالدولار) باقٍ كما هو لمن يقرؤه.
//   * أنواع الفواتير بأسمائها في الإداري (label)، والكمية بالوحدة الأساسية أيضاً، وقائمة فواتير اليوم لكل زبون.
//   * الدفعات بعملتها الأصلية وصندوقها.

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
// أسماء الدفاتر كما في الإداري (FileBlBk/FileCrMst، الدليل في mapping.books): Type 4 Book 0 «مبيعات مركز» = المفرق،
// Book 1 «مبيعات» = الجملة، ومرتجعاهما. مفتاح غير معروف يبقى ظاهراً بمفتاحه بدل اسم مخترع.
const BOOK_LABELS = Object.freeze({
  "sale:retail": "مبيعات المفرق (مبيعات المركز)",
  "sale:wholesale": "مبيعات الجملة",
  "sale_return:retail": "مرتجع مبيعات المفرق",
  "sale_return:wholesale": "مرتجع مبيعات الجملة",
});
const bookLabel = (billType) => BOOK_LABELS[billType] || billType;

// سعر الليرة المعتمد ليوم التقرير: أحدث صف ليرة في File17n تاريخه ≤ اليوم (الصف بلا تاريخ = الأساسي، أقدمها).
// صفّان بنفس أحدث تاريخ أو سعر خارج الحدود ⇒ null: لا تقييم بسعر مخمَّن.
function approvedSypRate(rows, day, bounds) {
  const list = (rows || []).filter((r) => Number(r.equal) > 0 && (r.from == null || r.from <= day));
  if (!list.length) return null;
  const key = (r) => r.from || "";
  const latest = list.reduce((m, r) => (key(r) > m ? key(r) : m), key(list[0]));
  const same = list.filter((r) => key(r) === latest);
  if (same.length !== 1) return null;
  const rate = Math.round((1 / same[0].equal) * 1000) / 1000;
  const min = Number(bounds && bounds.min) || 5000, max = Number(bounds && bounds.max) || 50000; // القسم print يحمل حدود كل سنة
  return rate >= min && rate <= max ? { sypPerUsd: rate, from: latest || null } : null;
}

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
  const rate = approvedSypRate(mov.sypRates, day, mapping && mapping.print && mapping.print.retailSypRate);
  const cashboxes = allCodes.map((c) => {
    const b = byCode.get(c);
    const n = b.native || null;
    // قيمة الصندوق في السيولة: الدولاري برصيده، والسوري بمعادل رصيده بالليرة على السعر المعتمد. بلا رصيد بالليرة أو
    // بلا سعر معتمد يبقى بقيمته الدفترية بالدولار، ويُذكر ذلك (valuation.basis) كي لا يُقرأ تقييماً بالسعر.
    const syp = b.currency === "SYP" && n && rate;
    const valuation = b.currency === "SYP"
      ? (syp
        ? { basis: "syp_at_rate", sypPerUsd: rate.sypPerUsd, rateFrom: rate.from, closingUsd: r2(n.closing / rate.sypPerUsd), openingUsd: r2(n.opening / rate.sypPerUsd) }
        : { basis: "book_usd", sypPerUsd: null, rateFrom: null, closingUsd: r2(b.closing), openingUsd: r2(b.opening) })
      : null;
    return {
      code: b.code, name: b.name, currency: b.currency, amountCurrency: b.amountCurrency || null, rateToUsd: b.rateToUsd, group: groupOf.get(c),
      opening: r2(b.opening), incoming: r2(b.incoming), outgoing: r2(b.outgoing), closing: r2(b.closing),
      externalIncoming: r2(b.externalIncoming), externalOutgoing: r2(b.externalOutgoing),
      transferIn: r2(b.transferIn), transferOut: r2(b.transferOut), entries: b.entries.length,
      ...(n ? { native: { currency: n.currency, opening: r2(n.opening), incoming: r2(n.incoming), outgoing: r2(n.outgoing), closing: r2(n.closing) } } : {}),
      ...(valuation ? { valuation } : {}),
      liquidityOpeningUsd: valuation ? valuation.openingUsd : r2(b.opening),
      liquidityClosingUsd: valuation ? valuation.closingUsd : r2(b.closing),
      ...(b.bookCheck ? { bookBalance: b.bookCheck.bookBalance } : {}),
      ...(n && n.bookCheck ? { bookBalanceNative: n.bookCheck.bookBalance } : {}),
    };
  });
  // صندوق لا يطابق بطاقته في الإداري (بعد استبعاد قيود مؤرَّخة بعد يوم التقرير) يُذكر صراحة؛ الموقع يحذّر به.
  const bookMismatches = [];
  for (const c of allCodes) {
    const b = byCode.get(c);
    const chk = b.bookCheck;
    if (chk && Math.abs(chk.diff) >= 0.01) bookMismatches.push({ code: s(b.code), field: "usd", diff: chk.diff, bookBalance: chk.bookBalance });
    const nchk = b.native && b.native.bookCheck;
    if (nchk && Math.abs(nchk.diff) >= 1) bookMismatches.push({ code: s(b.code), field: "syp", diff: nchk.diff, bookBalance: nchk.bookBalance });
  }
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
    return {
      key: s(g.key), label: s(g.label), codes: list.map((b) => b.code), opening: sumOf(list, "opening"), externalIncoming: sumOf(list, "externalIncoming"), externalOutgoing: sumOf(list, "externalOutgoing"), closing: sumOf(list, "closing"),
      openingAtRate: sumOf(list, "liquidityOpeningUsd"), closingAtRate: sumOf(list, "liquidityClosingUsd"),
    };
  });
  const liquidity = {
    amountCurrency: "USD", opening: sumOf(cashboxGroups, "opening"), closing: sumOf(cashboxGroups, "closing"), excludedCodes: [...excluded],
    // السيولة الفعلية: كل صندوق مرة واحدة، والسوري بمعادل رصيده بالليرة على السعر المعتمد (closing = القيمة الدفترية).
    openingAtRate: sumOf(cashboxGroups, "openingAtRate"), closingAtRate: sumOf(cashboxGroups, "closingAtRate"),
    sypRate: rate ? { sypPerUsd: rate.sypPerUsd, from: rate.from, source: "Edari File17n" } : null,
  };

  // دفعات الزبائن: ما دخل أحد الصناديق المختارة فقط، كما في قاعدة الأمين (القبض = ما وصل صندوقاً).
  const boxIds = new Set(allCodes.map((c) => s(byCode.get(s(c)).accountId)));
  const chosen = mov.payments.filter((p) => p.cashboxId && boxIds.has(s(p.cashboxId)));
  const curName = (code) => ((mapping && mapping.print && mapping.print.currencyByCurr) || { 0: "USD", 2: "SYP" })[s(code)] || null;
  const boxCode = new Map(allCodes.map((c) => [s(byCode.get(c).accountId), s(c)]));
  const payments = chosen.map((p) => ({
    customer: p.partyName || p.partyId, amount: r2(p.amountUsd), number: p.voucherNo, notes: s(p.remarks).slice(0, 120),
    currency: curName(p.currency), amountOriginal: r2(p.amount), box: boxCode.get(s(p.cashboxId)) || null,
  }))
    .sort((a, b) => b.amount - a.amount || a.customer.localeCompare(b.customer));
  const perCustomer = new Map();
  for (const p of payments) perCustomer.set(p.customer, r2((perCustomer.get(p.customer) || 0) + p.amount));
  const usdPayments = [...perCustomer].map(([customer, paid]) => ({ customer, paid })).sort((a, b) => b.paid - a.paid);

  // الكميات المبيعة بالكرتونة لكل دفتر (بيع=1، مرتجع=3 كما يقرأ الموقع billClass). File14n.Quant بالوحدة الأساسية
  // (الأولى) دائماً، وOUnt وحدة العرض فقط: مثبت 2026-12-13 بأن Quant × Price = Total في كل فواتير اليوم (28/28)، فالكرتونة
  // = Quant ÷ معامل الوحدة الثانية للمادة. الفاتورة غير المرحّلة أو بلا تاريخ أو بدفتر غير بيع/مرتجع لا تُعدّ.
  const items = new Map((await adapter.getItems()).map((it) => [s(it.itemId), it]));
  const page = await adapter.getInvoicesChangedSince(null);
  const partyNames = new Map((typeof adapter.getParties === "function" ? await adapter.getParties() : []).map((p) => [s(p.partyId), s(p.name)]));
  const salesGroups = new Map();
  const baseGroups = new Map();
  const invoices = [];
  for (const inv of page.items) {
    if (inv.date !== day || !inv.posted || (inv.kind !== "sale" && inv.kind !== "sale_return")) continue;
    const billType = `${inv.kind}:${inv.channel}`;
    const billClass = inv.kind === "sale" ? 1 : 3;
    const invUnits = new Map();
    const invBase = new Map();
    for (const l of inv.lines) {
      const it = items.get(s(l.itemId));
      const base = l.qty * (l.unitFactor || 1);
      const baseUnit = (it && it.units[0] && it.units[0].unit) || "وحدة";
      const bk = `${billType}|${baseUnit}`;
      const bg = baseGroups.get(bk) || { billType, billClass, unit: baseUnit, qty: 0, docs: new Set() };
      bg.qty += base; bg.docs.add(inv.docId); baseGroups.set(bk, bg);
      invBase.set(baseUnit, (invBase.get(baseUnit) || 0) + base);
      const u2 = it && it.units[1];
      if (!u2 || !(u2.factor > 0)) continue;
      const key = `${billType}|${u2.unit}`;
      const g = salesGroups.get(key) || { billType, billClass, unit: u2.unit, units: 0, docs: new Set() };
      g.units += base / u2.factor;
      g.docs.add(inv.docId);
      salesGroups.set(key, g);
      invUnits.set(u2.unit, (invUnits.get(u2.unit) || 0) + base / u2.factor);
    }
    // قيمة الفاتورة كما في الإداري: Total (مجموع الأسطر بعملة الفاتورة) − الحسم (السالب = إضافة/تدوير)، وبالدولار × Equa.
    const net = (Number(inv.total) || 0) - (Number(inv.discount) || 0);
    invoices.push({
      number: s(inv.number), billType, billClass, label: bookLabel(billType), channel: inv.channel,
      customer: partyNames.get(s(inv.partyId)) || s(inv.partyName) || s(inv.partyId) || "",
      currency: curName(inv.currency), total: r2(net), discount: r2(inv.discount), totalUsd: r2(net * (Number(inv.rate) || 1)),
      lines: inv.lines.length,
      units: [...invUnits].map(([unit, units]) => ({ unit, units: r3(units) })).filter((x) => x.units !== 0),
      baseUnits: [...invBase].map(([unit, qty]) => ({ unit, qty: r3(qty) })).filter((x) => x.qty !== 0),
    });
  }
  const sales = [...salesGroups.values()].filter((g) => r3(g.units) !== 0)
    .map((g) => ({ billType: g.billType, billClass: g.billClass, label: bookLabel(g.billType), unit: g.unit, units: r3(g.units), bills: g.docs.size }));
  const salesBaseUnits = [...baseGroups.values()].filter((g) => r3(g.qty) !== 0)
    .map((g) => ({ billType: g.billType, billClass: g.billClass, label: bookLabel(g.billType), unit: g.unit, qty: r3(g.qty), bills: g.docs.size }));
  invoices.sort((a, b) => a.billType.localeCompare(b.billType) || Number(a.number) - Number(b.number));

  return {
    date: day,
    generatedAt: generatedAt.toISOString(),
    accountingBasis: "Edari File12n + account-card opening (File11n.Bal) read-only via the live server, unposted and undated lines counted as in the official trial balance (Tot1 - Tot2); Debit=incoming, Credit=outgoing; amounts are USD equivalents; SYP boxes also in SYP (CTot1 - CTot2) valued at the Edari File17n rate of the day",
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
    salesBaseUnits,
    invoices,
    bookMismatches,
  };
}

module.exports = { buildEdariDailyMovement };
