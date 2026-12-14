// ============================================================================
// الملخص اليومي (للمالك وحده): نقل حركة اليوم من صفحة التقارير + قسم السيولة.
//
// ما يحرسه هذا الفحص:
//  1) المطابقة قبل النقل وبعده: إجماليات الكراتين والطرود والشرائح وجدول التفصيل
//     وإجمالي الصندوق تُحسب بنفس معادلات العرض القديم (منسوخة هنا حرفياً مرجعاً).
//  2) الصلاحية: المسار في OWNER_ONLY_ROUTES، وزر القائمة والبطاقة للمالك وحده، والصفحة
//     نفسها ترفض غير المالك، وصفحة التقارير لم تعد تعرض الحركة اليومية.
//  3) السيولة: لا صندوق يُحسب مرتين، والمستبعد (فروقات الصناديق) خارج الإجمالي، ولا جمع
//     بين عملتي مبالغ مختلفتين، والرصيد غير المقروء لا يصير صفراً، وحمولة بلا تقسيم
//     معتمد لا تُعرض أرقاماً مخمّنة.
//  4) صيغة المبالغ: أرقام إنجليزية، الدولار قبل الرقم، والسالب قبل الدولار.
// ============================================================================
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const app = readFileSync("src/app.js", "utf8");

function between(start, end) {
  const a = app.indexOf(start);
  const b = app.indexOf(end, a + start.length);
  assert.ok(a >= 0 && b > a, `تعذّر إيجاد المقطع ${start} … ${end}`);
  return app.slice(a, b);
}

// ── 1) دوال الحساب كما هي في التطبيق ─────────────────────────────────────────
const calcSource = between("const DAILY_MOVEMENT_UNITS", "function dailyMovementControls(");
const liqSource = between("const LIQUIDITY_STALE_MINUTES", "function liquidityAgeMinutes(");
const lib = new Function(`${calcSource}\n${liqSource}\nreturn { dailyMovementTotals, dailyMovementFmt, dailySummaryUsd, dailySummaryMoney, liquidityModel };`)();

// المرجع: معادلات dailyMovementSection قبل النقل (main 89c2ed4)، حرفياً.
function legacy(p) {
  const sales = Array.isArray(p.sales) ? p.sales : [];
  const UNITS = ["كرتونة", "طرد", "شرحة"];
  const net = (unit) => sales.reduce((a, r) => a + (r.unit === unit ? (Number(r.billClass) === 3 ? -1 : 1) * Number(r.units || 0) : 0), 0);
  const types = [...new Set(sales.map((r) => r.billType))];
  const breakdown = types.map((t) => UNITS.map((u) => sales.filter((r) => r.billType === t && r.unit === u).reduce((a, r) => a + Number(r.units || 0), 0)));
  const pays = Array.isArray(p.usdPayments) ? p.usdPayments : [];
  const cash = p.usdCash || { total: 0, bills: 0 };
  const boxTotal = pays.reduce((a, x) => a + Number(x.paid || 0), 0) + Number(cash.total || 0);
  return { cards: UNITS.map(net), types, breakdown, boxTotal };
}

const fixtures = [
  {
    sales: [
      { billType: "مبيعات", billClass: 1, unit: "كرتونة", units: 12.5, bills: 3 },
      { billType: "مبيعات مركز", billClass: 1, unit: "كرتونة", units: 3, bills: 2 },
      { billType: "مبيعات مركز", billClass: 1, unit: "طرد", units: 7, bills: 2 },
      { billType: "مرتجع مبيعات", billClass: 3, unit: "كرتونة", units: 1.25, bills: 1 },
      { billType: "مبيعات", billClass: 1, unit: "شرحة", units: "4", bills: 1 },
      { billType: "مبيعات", billClass: 1, unit: "كف", units: 2, bills: 1 }
    ],
    usdPayments: [{ customer: "أ", paid: 100.25 }, { customer: "ب", paid: "50" }],
    usdCash: { total: 30.5, bills: 2 },
    paymentSummary: { count: 3, totalUsd: 150.25 }
  },
  { sales: [], usdPayments: [], usdCash: { total: 0, bills: 0 } },
  { usdPayments: [{ customer: "ج", paid: 9 }] }
];

for (const p of fixtures) {
  const now = lib.dailyMovementTotals(p);
  const old = legacy(p);
  assert.deepEqual(["كرتونة", "طرد", "شرحة"].map((u) => now.units[u]), old.cards, "بطاقات الكميات تطابق العرض القديم");
  assert.equal(now.boxTotal, old.boxTotal, "إجمالي جدول الصندوق يطابق العرض القديم");
  const types = [...new Set(now.sales.map((r) => r.billType))];
  assert.deepEqual(types, old.types, "أنواع الفواتير في التفصيل كما هي");
}
const f0 = lib.dailyMovementTotals(fixtures[0]);
assert.equal(f0.units["كرتونة"], 14.25, "المرتجع يُطرح من البطاقات");
assert.equal(f0.customerPayments, 150.25, "دفعات الزبائن من paymentSummary بلا مبيعات الكاش");
assert.deepEqual(f0.otherUnits, [{ unit: "كف", units: 2 }], "الوحدات الأخرى لا تسقط بصمت");
assert.equal(lib.dailyMovementTotals(fixtures[2]).customerPayments, 9, "تقرير قديم بلا paymentSummary يُقرأ من usdPayments");

// ── 4) صيغة المبالغ ─────────────────────────────────────────────────────────
assert.equal(lib.dailySummaryUsd(1234.5), "$1,234.50");
assert.equal(lib.dailySummaryUsd(-1234.5), "-$1,234.50");
assert.equal(lib.dailySummaryUsd(0), "$0.00");
assert.equal(lib.dailySummaryMoney(-1500000.4, "SYP"), "-1,500,000 ل.س");
assert.equal(lib.dailySummaryMoney(12, "$"), "$12.00");

// ── 3) السيولة ──────────────────────────────────────────────────────────────
const box = (code, closing, currency = "USD", amountCurrency = "USD") => ({ code, name: `صندوق ${code}`, currency, amountCurrency, closing });
const edariPayload = {
  cashboxes: [box("132", 100), box("136", 50.5), box("135", 20, "SYP"), box("134", -5, "SYP"), box("137", 10), box("138", 3, "SYP"), box("4113", -1, "SYP")],
  cashboxGroups: [
    { key: "usd", label: "صناديق الدولار", codes: ["132", "136"] },
    { key: "syp", label: "صناديق السوري", codes: ["135", "134"] },
    // تكرار مقصود: 136 في مجموعتين و4113 المستبعد داخل مجموعة — لا يُحسبان.
    { key: "shamcash", label: "صناديق الشام كاش", codes: ["137", "138", "136", "4113"] }
  ],
  liquidity: { amountCurrency: "USD", excludedCodes: ["4113"] }
};
const m = lib.liquidityModel(edariPayload);
assert.ok(m, "حمولة بالتقسيم المعتمد تُعرض");
assert.deepEqual(m.groups.map((g) => g.boxes.map((b) => b.code)), [["132", "136"], ["135", "134"], ["137", "138"]], "كل صندوق مرة واحدة، والمستبعد خارجها");
assert.deepEqual(m.totals, [{ currency: "USD", closing: 178.5, incomplete: false }], "إجمالي السيولة بلا تكرار وبلا 4113");

const mixed = lib.liquidityModel({
  cashboxes: [box("1", 10), box("2", 5000, "SYP", "SYP"), { code: "3", name: "x", currency: "USD", amountCurrency: "USD", closing: null }],
  cashboxGroups: [{ key: "a", label: "a", codes: ["1", "2", "3"] }],
  liquidity: { excludedCodes: [] }
});
assert.deepEqual(mixed.totals, [{ currency: "USD", closing: 10, incomplete: true }, { currency: "SYP", closing: 5000, incomplete: false }],
  "لا جمع بين الدولار والليرة، والرصيد غير المقروء لا يُحسب صفراً");

// حمولة الإداري المصحّحة (2026-12-13): السوري بمعادل رصيده بالليرة على السعر المعتمد (liquidityClosingUsd)، وكل
// صندوق مرة واحدة، والقيمة الدفترية والرصيد بالليرة محفوظان للعرض؛ والسعر وعدم المطابقة يصلان للواجهة.
const fixed = lib.liquidityModel({
  cashboxes: [
    { ...box("136", 400), liquidityClosingUsd: 400 },
    { ...box("134", 1749.4, "SYP"), native: { currency: "SYP", closing: 15481000.42 }, valuation: { basis: "syp_at_rate" }, liquidityClosingUsd: 986.05 },
    { ...box("135", 4086.62, "SYP"), native: { currency: "SYP", closing: 63911000 }, valuation: { basis: "syp_at_rate" }, liquidityClosingUsd: 4070.76 },
  ],
  cashboxGroups: [{ key: "usd", label: "$", codes: ["136"] }, { key: "syp", label: "ل.س", codes: ["134", "135", "134"] }],
  liquidity: { excludedCodes: ["4113"], sypRate: { sypPerUsd: 15700, from: "2026-12-13" } },
  bookMismatches: [{ code: "136", field: "usd", diff: 1 }],
});
assert.deepEqual(fixed.totals, [{ currency: "USD", closing: 400 + 986.05 + 4070.76, incomplete: false }], "إجمالي واحد بالدولار، كل صندوق مرة واحدة");
const b134 = fixed.groups[1].boxes[0];
assert.deepEqual([b134.native, b134.bookClosing, b134.closing], [{ currency: "SYP", closing: 15481000.42 }, 1749.4, 986.05]);
assert.deepEqual(fixed.sypRate, { sypPerUsd: 15700, from: "2026-12-13" });
assert.equal(fixed.mismatches.length, 1);
const liqUi = between("function liquidityBoxAmountMarkup(", "async function loadLiquidity(");
assert.match(liqUi, /سعر الصرف المعتمد في الإداري/, "السعر ووقت التحديث ظاهران");
assert.match(liqUi, /لا يطابق بطاقة الحساب في الإداري/, "عدم المطابقة لا يمرّ صامتاً");

// أسماء أنواع الفواتير بالعربية، لا المفاتيح البرمجية، وفواتير اليوم لكل زبون.
const details = between("function dailyMovementDetailsSection(", "// ── السيولة الحالية");
assert.match(details, /"sale:retail": "مبيعات المفرق \(مبيعات المركز\)"/);
assert.match(details, /"sale:wholesale": "مبيعات الجملة"/);
assert.match(details, /\$\{dailyInvoicesByCustomerMarkup\(p\)\}/);
assert.doesNotMatch(details, /<td>\$\{escapeHtml\(ty\)\}<\/td>/, "لا يُعرض مفتاح النوع البرمجي");

// حمولة الأمين الحالية (بلا cashboxGroups ولا صندوقي عمر) لا تُصنَّف بالتخمين.
assert.equal(lib.liquidityModel({ cashboxes: [box("133", 1)], cashTotals: [] }), null);
assert.equal(lib.liquidityModel(null), null);

// ── 2) الصلاحية والنقل ───────────────────────────────────────────────────────
assert.match(app, /const OWNER_ONLY_ROUTES = new Set\(\[[^\]]*"dailySummary"[^\]]*\]\)/, "المسار محصور بالمالك");
assert.match(app, /\$\{isOwner\(\) \? navButton\("dailySummary", "🗓️ الملخص اليومي"\) : ""\}/, "زر القائمة للمالك وحده");
assert.match(app, /\.\.\.\(isOwner\(\) \? \[\{ route: "dailySummary"/, "بطاقة الرئيسية للمالك وحده");
assert.match(app, /dailySummary: dailySummaryPage,/, "الصفحة مسجلة");

const page = between("function dailySummaryPage()", "function reportsPage()");
assert.match(page, /if \(!state\.session \|\| !isOwner\(\)\)/, "الصفحة ترفض غير المالك");
const iSales = page.indexOf("${dailySalesSummarySection(date)}");
const iLiq = page.indexOf("${liquiditySection()}");
const iDetails = page.indexOf("${dailyMovementDetailsSection()}");
assert.ok(iSales > 0 && iSales < iLiq && iLiq < iDetails, "الترتيب: المبيعات ثم السيولة ثم التفاصيل");

const reports = between("function reportsPage()", "function exportMonthlyReport()");
assert.doesNotMatch(reports, /dailyMovement|dailySalesChartSection|data-daily-date/, "صفحة التقارير لم تعد تعرض الحركة اليومية");
assert.doesNotMatch(app, /function dailyMovementSection\(/, "نقل لا نسخ: لا عرض قديم باقٍ");

// السيولة تُقرأ من أحدث تقرير لا من التاريخ المختار، والفشل يُبقي آخر تقرير.
const loader = between("async function loadLiquidity(", "function dailySummaryPage()");
assert.match(loader, /getDailyMovementReport\(null\)/);
assert.match(loader, /if \(rep\) state\.liquidityReport = rep;/);
assert.doesNotMatch(loader, /state\.liquidityReport = null/, "الفشل لا يمحو آخر أرصدة مؤكدة");

// الأحمال التلقائية للمالك وحده.
assert.match(app, /state\.route === "dailySummary" && state\.session && isOwner\(\) && !state\.dailyMovementLoading/);
assert.doesNotMatch(app, /state\.route === "dashboard" && state\.session && !state\.dailyMovementLoading/, "صفحة التقارير لا تجلب الحركة اليومية");


// ── 5) المصدر المجمّد: «غير متاح» بدل الصفر الخاطئ ─────────────────────────────
const frozenSource = between("const AMEEN_FROZEN_SINCE_ISO", "function frozenSourceMarkup(");
const fz = new Function("state", `${frozenSource}\nreturn { frozenAmeenDay, liveSalesRows, lastAmeenActivityDate, frozenSourceText };`);
const fakeState = { salesChartCache: { "2026-12": { rows: [
  { report_date: "2026-12-08", net_sales: 387.86, sales_bill_count: 4 },
  { report_date: "2026-12-09", net_sales: 39149.15, sales_bill_count: 30 },
  { report_date: "2026-12-10", net_sales: 0, sales_bill_count: 0 },
  { report_date: "2026-12-12", net_sales: 0, sales_bill_count: 0, complete: true },
  { report_date: "2026-12-13", net_sales: 900.47, sales_bill_count: 13, source: "edari" }
] } } };
const f = fz(fakeState);
assert.equal(f.frozenAmeenDay("2026-12-09", {}), false, "ما قبل التجميد من الأمين حيّ");
assert.equal(f.frozenAmeenDay("2026-12-10", {}), true, "تقرير أمين يوم التجميد غير متاح");
assert.equal(f.frozenAmeenDay("2026-12-12", { provider: "edari" }), false, "تقرير الإداري (provider) يُعرض");
assert.equal(f.frozenAmeenDay("2026-12-12", { source: "edari" }), false, "تقرير ربح الإداري (source) يُعرض");
assert.equal(f.frozenAmeenDay("2026-12-12", { source: "ameen_daily_profit" }), true);
assert.deepEqual(f.liveSalesRows(fakeState.salesChartCache["2026-12"].rows).map((r) => r.report_date),
  ["2026-12-08", "2026-12-09", "2026-12-13"], "صفوف الأمين الصفرية بعد التجميد خارج الرسم والمجاميع");
assert.equal(f.lastAmeenActivityDate(), "2026-12-09", "آخر حركة فعلية = آخر يوم بفواتير قبل التجميد");
assert.match(f.frozenSourceText(), /مجمّد منذ 10\/12\/2026.*آخر حركة فعلية في الأمين: 9\/12\/2026/);

// الاستعمال: بطاقة المبيعات، تقرير الحركة، والرسم.
assert.match(between("function dailySalesValueFor(", "function dailySummaryCard("), /if \(frozenAmeenDay\(date, row \|\| \{\}\)\) return \{ state: "frozen"/);
assert.match(between("function dailySalesSummarySection(", "function dailyMovementDetailsSection("), /sales\.state === "frozen"[\s\S]*"غير متاح"/);
assert.match(between("function dailyMovementStatusMarkup(", "function dailySummaryCard("), /frozenAmeenDay\([^)]*rep\.payload\)\) return frozenSourceMarkup\(\)/);
assert.match(between("function dailySalesChartSection(", "const OWNER_EMAILS"), /chart\.buildMonth\(liveRows,/);
// الرسم التفاعلي المركَّب يأخذ الصفوف المصفّاة نفسها، فلا تظهر أيام الأمين المجمّد صفراً مؤكداً في الأعمدة والتلميحات
// بينما يقول الملخص إنها غير متاحة (Codex على 7ac9a9e). وكل buildMonth في الملف يمرّ بالتصفية.
assert.match(app, /ozkDailySalesChart\.buildMonth\(liveSalesRows\(cached\.rows\), shownKey,/);
for (const m of app.matchAll(/buildMonth\(([^,]+),/g)) {
  assert.ok(/^(liveRows|liveSalesRows\()/.test(m[1].trim()), `buildMonth بلا تصفية التجميد: ${m[0]}`);
}

console.log("daily summary: OK");
