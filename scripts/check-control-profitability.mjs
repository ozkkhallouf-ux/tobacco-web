// ============================================================================
// فحص المشروع 5 — الربحية والهوامش (src/control-profitability.js).
// كل الزبائن والمواد والمبالغ وهمية؛ لا شبكة ولا بيانات إنتاج.
// ============================================================================
import assert from "node:assert/strict";
import "../src/control-core.js";
import "../src/control-profitability.js";

const pf = globalThis.ozkControlProfitability;
const results = [];
let failed = 0;
function test(name, fn) {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.stack || e}`); }
}

let seq = 0;
const line = (extra = {}) => ({
  docKey: `invoice:${++seq}`, lineId: String(seq), date: "2026-12-15", kind: "sale", channel: "wholesale",
  partyId: "501", partyName: "زبون وهمي أ", itemId: "11", itemName: "مادة وهمية أ", groupId: "1", groupName: "مجموعة وهمية",
  qty: 10, bonus: 0, price: 5, currency: "USD", rate: 1, lineGross: 50, headDiscountShare: 0, unitCostUsd: 4, posted: true, ...extra
});
const report = (extra = {}) => ({ report_date: "2026-12-15", source: "edari", sales_gross: 50, sales_cost: 40, discounts_from_heads: 0, returns: 0, returns_cost: 0,
  discounts_from_journal: 0, extras_from_journal: 0, gross_profit: 10, expenses: 3, net_profit: 7, missing_cost_lines: 0, ...extra });

test("الحقائق: تجميع يوم×زبون×مادة×قناة×نوع، ومفتاح ثابت لا يتغيّر بترتيب الأسطر", () => {
  const a = pf.buildFacts([line(), line({ qty: 2, lineGross: 10 })]);
  const b = pf.buildFacts([line({ qty: 2, lineGross: 10 }), line()]);
  assert.equal(a.facts.length, 1);
  assert.equal(a.facts[0].qty, 12);
  assert.equal(a.facts[0].grossUsd, 60);
  assert.equal(a.facts[0].cogsUsd, 48);
  assert.equal(a.facts[0].factKey, b.facts[0].factKey);
  assert.match(a.facts[0].factKey, /^[0-9a-f]{64}$/);
});

test("البونص كلفة بلا إيراد؛ والليرة تُحوَّل بسعر الفاتورة التاريخي لا بسعر اليوم", () => {
  const f = pf.buildFacts([line({ bonus: 2 }), line({ itemId: "12", currency: "SYP", rate: 1 / 15000, price: 75000, lineGross: 750000, qty: 10, unitCostUsd: 4 })]).facts;
  const usd = f.find((x) => x.itemId === "11");
  assert.equal(usd.cogsUsd, 48); // (10 + 2) × 4
  const syp = f.find((x) => x.itemId === "12");
  assert.equal(syp.grossUsd, 50);
});

test("المرتجع بإشارة سالبة ويظهر منفصلاً؛ الحسم موزّع ويُطرح من الصافي", () => {
  const facts = pf.buildFacts([line({ headDiscountShare: 5 }), line({ kind: "sale_return", qty: 2, lineGross: 10 })]).facts;
  const t = pf.analyze(facts, {}).totals;
  assert.equal(t.salesGrossUsd, 50);
  assert.equal(t.discountUsd, 5);
  assert.equal(t.returnsUsd, 10);
  assert.equal(t.netSalesUsd, 35);
  assert.equal(t.cogsUsd, 40 - 8);
  assert.equal(t.grossProfitUsd, 3);
  assert.equal(t.marginPct, Math.round((3 / 35) * 10000) / 100);
});

test("لا مؤشر على بيانات ناقصة: سطر بلا كلفة ⇒ ربح وهامش null للمجموعة والإجمالي، ومجموعة مكتملة تبقى محسوبة", () => {
  const facts = pf.buildFacts([line(), line({ itemId: "12", itemName: "مادة وهمية ب", unitCostUsd: null })]).facts;
  const r = pf.analyze(facts, {});
  assert.equal(r.totals.grossProfitUsd, null);
  assert.equal(r.totals.marginPct, null);
  assert.equal(r.status, "incomplete");
  assert.equal(r.final, false);
  const items = r.dims.item;
  assert.equal(items.find((x) => x.key === "11").grossProfitUsd, 10);
  assert.equal(items.find((x) => x.key === "12").grossProfitUsd, null);
  assert.equal(items.find((x) => x.key === "12").missingCostLines, 1);
});

test("سطر بلا سعر صرف ⇒ لا يُحتسب مبلغه ويُعلن ناقصاً", () => {
  const { facts, problems } = pf.buildFacts([line({ currency: "", rate: 0 })]);
  assert.equal(problems[0].code, "MISSING_FX");
  assert.equal(facts[0].grossUsd, 0);
  assert.equal(pf.analyze(facts, {}).totals.complete, false);
});

test("غير المرحّل يُعدّ ولا يدخل الأرقام (كتقرير الإداري)", () => {
  const facts = pf.buildFacts([line(), line({ posted: false, qty: 100, lineGross: 500 })]).facts;
  const t = pf.analyze(facts, {}).totals;
  assert.equal(t.salesGrossUsd, 50);
  assert.equal(t.unpostedLines, 1);
});

test("المطابقة: يوم مطابق لتقرير الإداري ⇒ مؤكد ونهائي، والصافي من التقرير (مصاريف + تسويات) منفصل عن الإجمالي", () => {
  const facts = pf.buildFacts([line()]).facts;
  const r = pf.analyze(facts, { reports: [report()] });
  assert.equal(r.status, "confirmed");
  assert.equal(r.final, true);
  assert.equal(r.totals.grossProfitUsd, 10);
  assert.deepEqual(r.net, { journalDiscountsUsd: 0, journalExtrasUsd: 0, expensesUsd: 3, grossProfitAfterAdjustmentsUsd: 10, netProfitUsd: 7 });
});

test("المطابقة: فرق مع التقرير ⇒ «يخالف» بلا صافي؛ لا تقرير ⇒ «غير مؤكد»؛ تقرير غير الإداري ⇒ غير مؤكد", () => {
  const facts = pf.buildFacts([line()]).facts;
  const mm = pf.analyze(facts, { reports: [report({ sales_cost: 41 })] });
  assert.equal(mm.status, "mismatch");
  assert.equal(mm.net, null);
  assert.equal(mm.reconciliation[0].diffs[0].field, "salesCogsUsd");
  const none = pf.analyze(facts, { reports: [] });
  assert.equal(none.status, "unreconciled");
  assert.equal(none.final, false);
  assert.equal(pf.analyze(facts, { reports: [report({ source: "ameen" })] }).status, "unreconciled");
});

test("المطابقة على كامل الفترة: يوم مصاريف بلا مبيعات يدخل الصافي، ويوم بلا تقرير يمنع الحكم النهائي", () => {
  const facts = pf.buildFacts([line()]).facts; // مبيعات 15/12 فقط، ربح إجمالي 10
  const expenseDay = report({ report_date: "2026-12-16", sales_gross: 0, sales_cost: 0, gross_profit: 0, expenses: 200, net_profit: -200 });
  const both = pf.analyze(facts, { from: "2026-12-15", to: "2026-12-16", reports: [report(), expenseDay] });
  assert.deepEqual(both.reconciliation.map((r) => [r.day, r.status]), [["2026-12-15", "confirmed"], ["2026-12-16", "confirmed"]]);
  assert.equal(both.final, true);
  assert.equal(both.net.expensesUsd, 203);
  assert.equal(both.net.netProfitUsd, -193, "صافي الفترة يشمل يوم المصاريف");
  // تقرير اليوم الثاني غائب ⇒ لا حكم نهائي ولا صافي، واليوم ظاهر «غير مؤكد».
  const gap = pf.analyze(facts, { from: "2026-12-15", to: "2026-12-16", reports: [report()] });
  assert.equal(gap.status, "unreconciled");
  assert.equal(gap.final, false);
  assert.equal(gap.net, null);
  assert.equal(gap.reconciliation.find((r) => r.day === "2026-12-16").status, "unreconciled");
  // تقرير خارج الفترة لا يدخل.
  const outside = pf.analyze(facts, { from: "2026-12-15", to: "2026-12-15", reports: [report(), expenseDay] });
  assert.deepEqual(outside.reconciliation.map((r) => r.day), ["2026-12-15"]);
  assert.equal(outside.net.netProfitUsd, 7);
});

test("تقرير الإداري المعلَن ناقصاً (complete=false أو فواتير بلا تاريخ) لا يؤكد اليوم ولا يعطي صافياً نهائياً", () => {
  const facts = pf.buildFacts([line()]).facts;
  for (const extra of [{ complete: false }, { undated_sale_bills: 2 }, { complete: false, undated_sale_bills: 1 }]) {
    const r = pf.analyze(facts, { reports: [report(extra)] });
    assert.equal(r.reconciliation[0].status, "incomplete");
    assert.equal(r.final, false);
    assert.equal(r.net, null);
  }
  assert.match(pf.analyze(facts, { reports: [report({ undated_sale_bills: 2 })] }).reconciliation[0].reason, /2 فاتورة بيع بلا تاريخ/);
  assert.equal(pf.analyze(facts, { reports: [report({ complete: true, undated_sale_bills: 0 })] }).final, true);
});

test("الأبعاد: زبون/مادة/مجموعة/قناة/نوع/يوم/أسبوع/شهر، والمجموع عبر أي بعد = الإجمالي", () => {
  const facts = pf.buildFacts([line(), line({ partyId: "502", partyName: "زبون وهمي ب", channel: "retail", date: "2026-12-16", qty: 4, lineGross: 24 })]).facts;
  const r = pf.analyze(facts, {});
  for (const d of pf.DIMS) {
    const sum = r.dims[d].reduce((s, x) => s + x.netSalesUsd, 0);
    assert.equal(Math.round(sum * 100) / 100, r.totals.netSalesUsd, d);
  }
  assert.equal(r.dims.channel.length, 2);
  assert.equal(r.dims.month[0].key, "2026-12");
});

test("الفترة: from/to يقصّان الحقائق", () => {
  const facts = pf.buildFacts([line({ date: "2026-12-01" }), line({ date: "2026-12-15" })]).facts;
  assert.equal(pf.analyze(facts, { from: "2026-12-10" }).totals.salesGrossUsd, 50);
});

test("المصفوفة: مبيعات عالية بهامش منخفض، ونجوم، والناقص خارجها", () => {
  const facts = pf.buildFacts([
    line({ itemId: "A", qty: 100, lineGross: 500, unitCostUsd: 4.9 }),   // مبيعات عالية هامش 2%
    line({ itemId: "B", qty: 100, lineGross: 500, unitCostUsd: 3 }),     // عالية وهامش 40%
    line({ itemId: "C", qty: 2, lineGross: 10, unitCostUsd: 2 }),        // منخفضة هامش 60%
    line({ itemId: "D", qty: 2, lineGross: 10, unitCostUsd: 4.9 }),      // منخفضة هامش 2%
    line({ itemId: "E", qty: 2, lineGross: 10, unitCostUsd: null })      // ناقص
  ]).facts;
  const m = pf.analyze(facts, {}).matrix.items;
  assert.deepEqual(m.highSalesLowMargin.map((x) => x.key), ["A"]);
  assert.ok(m.star.some((x) => x.key === "B"));
  assert.ok(m.highMarginLowSales.some((x) => x.key === "C"));
  assert.ok(m.weak.some((x) => x.key === "D"));
  assert.ok(![...m.star, ...m.weak, ...m.highSalesLowMargin, ...m.highMarginLowSales].some((x) => x.key === "E"));
});

test("الربط: زبائن ربح عالٍ ملتزمون، وربح منخفض بذمم عالية؛ وأثر المخالفات المؤكدة وحدها", () => {
  const facts = pf.buildFacts([
    line({ partyId: "P1", qty: 100, lineGross: 500, unitCostUsd: 3 }),
    line({ partyId: "P2", qty: 10, lineGross: 50, unitCostUsd: 4.8 }),
    line({ partyId: "P3", qty: 50, lineGross: 250, unitCostUsd: 4 })
  ]).facts;
  const r = pf.analyze(facts, {
    customers: [{ partyId: "P1", reliable: true, keepRateEstimate: 0.9 }, { partyId: "P2", reliable: true, keepRateEstimate: 0.2 }],
    receivables: [{ partyId: "P2", balanceUsd: 5000 }, { partyId: "P3", balanceUsd: 100 }],
    violations: [{ partyId: "P1", itemId: "11", impactUsd: -12, classification: "confirmed" }, { partyId: "P2", itemId: "11", impactUsd: -50, classification: "possible" }, { partyId: "P1", itemId: "11", impactUsd: 5, classification: "confirmed" }]
  });
  assert.deepEqual(r.customers.goodPayers.map((x) => x.key), ["P1"]);
  assert.deepEqual(r.customers.lowProfitHighReceivables.map((x) => x.key), ["P2"]);
  assert.equal(r.violationsImpact.count, 2);
  assert.equal(r.violationsImpact.lostProfitUsd, 12);
  assert.equal(r.violationsImpact.grossProfitIfCompliantUsd, r.totals.grossProfitUsd + 12);
});

test("حجم كبير: 100 ألف سطر بأقل من 3 ثوانٍ بلا NaN", () => {
  const ls = [];
  for (let i = 0; i < 100000; i += 1) ls.push(line({ partyId: String(i % 400), itemId: String(i % 300), date: `2026-12-${String((i % 28) + 1).padStart(2, "0")}`, kind: i % 17 ? "sale" : "sale_return" }));
  const t = Date.now();
  const { facts } = pf.buildFacts(ls);
  const r = pf.analyze(facts, {});
  assert.ok(Date.now() - t < 3000, `بطيء: ${Date.now() - t}ms`);
  assert.ok(!JSON.stringify(r.totals).includes("NaN"));
});

console.log("check-control-profitability:");
console.log(results.join("\n"));
if (failed) { console.error(`\n${failed} فحص فشل.`); process.exit(1); }
console.log("✅ كل فحوص الربحية نجحت");
