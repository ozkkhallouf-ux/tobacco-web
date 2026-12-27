// فحص وحدة لمحرّك النشرة (src/bulletin-layout.js): ترتيب المبيعات والتوزيع على ثلاثة
// أعمدة. الدوال نقية والقياس مُمرَّر إليها، فالحالات القاسية تُعاد بدقة بلا متصفح.
// القياس من DOM الحقيقي والملف المطبوع في check-price-bulletin-group-placement.mjs.
import "../src/bulletin-layout.js";

const engine = globalThis.ozkBulletinLayout;
let failed = 0;
const check = (label, condition, detail = "") => {
  if (condition) console.log(`  ✅ ${label}`);
  else { failed += 1; console.error(`  ❌ ${label} ${detail}`); }
};

const FIRST = 1020;
const NEXT = 1106;
// قياس خطّي: صف = 1.4×الخط + 1، ورأس المجموعة = 2×الخط + 3.
const measureOf = (sizes) => (fs) => sizes.map((count) => ({
  head: fs * 2 + 3, rows: Array(count).fill(fs * 1.4 + 1), wrapped: 0
}));
const plan = (sizes, extra = {}) => engine.planLayout({
  groupCount: sizes.length, measure: measureOf(sizes), firstCapacityPx: FIRST, capacityPx: NEXT, ...extra
});
const fragmentsOf = (layout) => layout.pages.flatMap((page) => page.columns.flatMap((column) => column.fragments));
const fills = (layout) => engine.layoutMetrics(layout);
const spread = (page) => Math.max(...page) - Math.min(...page);

// كل صف يظهر مرة واحدة بالضبط، وبترتيب القراءة داخل مجموعته.
function everyRowOnce(layout, sizes) {
  const next = sizes.map(() => 0);
  for (const { g, start, end } of fragmentsOf(layout)) {
    if (start !== next[g] || end <= start) return false;
    next[g] = end;
  }
  return next.every((count, g) => count === sizes[g]);
}
const withinCapacity = (layout) => layout.pages.every((page, i) => page.columns.length === 3
  && page.columns.every((column) => column.capacity === (i ? NEXT : FIRST) && column.height <= column.capacity + 0.01));

console.log("\n١) التوزيع");
const seeded = (seed) => () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const random = seeded(7);
const CASES = {
  "أصناف قليلة": [3, 2, 2, 1],
  "صنف واحد": [1],
  "حجم نشرة الدولار (118 صنفاً)": [12, 9, 8, 7, 6, 6, 5, 5, 5, 4, 4, 4, 4, 3, 3, 3, 3, 3, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1],
  "مجموعات كثيرة بصنف واحد": Array(70).fill(1),
  "مجموعة كبيرة مع مجموعات بصنف واحد": [90, ...Array(30).fill(1)],
  "مجموعة واحدة ضخمة": [400],
  "أصناف كثيرة جداً": Array.from({ length: 90 }, () => 1 + Math.floor(random() * 14))
};
for (const [label, sizes] of Object.entries(CASES)) {
  const layout = plan(sizes);
  check(`${label}: كل صف مرة واحدة وبترتيبه`, everyRowOnce(layout, sizes));
  check(`${label}: لا عمود يتجاوز سعته`, withinCapacity(layout), JSON.stringify(fills(layout)));
  check(`${label}: الخط ضمن الحدّين`, layout.fontPx >= engine.DEFAULTS.minFontPx && layout.fontPx <= engine.DEFAULTS.maxFontPx, layout.fontPx);
}
for (const label of ["حجم نشرة الدولار (118 صنفاً)", "مجموعات كثيرة بصنف واحد", "مجموعة كبيرة مع مجموعات بصنف واحد"]) {
  const layout = plan(CASES[label]);
  const page = fills(layout)[0];
  check(`${label}: ورقة واحدة بامتلاء ≥ 98% وفرق أعمدة ≤ 0.5%`,
    layout.pages.length === 1 && Math.min(...page) >= 98 && spread(page) <= 0.5, JSON.stringify(fills(layout)));
}
{
  const sizes = CASES["أصناف كثيرة جداً"];
  const layout = plan(sizes);
  const total = measureOf(sizes)(engine.DEFAULTS.minFontPx)
    .reduce((sum, g) => sum + g.head + g.rows.reduce((a, b) => a + b, 0), 0);
  const floor = 1 + Math.max(0, Math.ceil((total - FIRST * 3) / (NEXT * 3)));
  check(`متعددة الصفحات: لا ورقة زائدة عن الحد الأدنى الحسابي (${floor})`,
    layout.pages.length > 1 && layout.pages.length <= floor, `الصفحات ${layout.pages.length}`);
  check("متعددة الصفحات: كل عمود ≥ 98%", fills(layout).flat().every((fill) => fill >= 98), JSON.stringify(fills(layout)));
}
{
  // كل المجموعات أقصر من عمود وتتوازن كاملةً: لا مبرّر لأي تقسيم.
  const sizes = CASES["حجم نشرة الدولار (118 صنفاً)"];
  check("المجموعات تبقى كاملة حين يتوازن التوزيع بلا تقسيم", fragmentsOf(plan(sizes)).length === sizes.length);
  const parts = fragmentsOf(plan([400]));
  check("المجموعة الأطول من عمود وحدها تُقسم، ولا جزء بأقل من 3 صفوف",
    parts.length > 1 && parts.every((part) => part.end - part.start >= engine.DEFAULTS.minSplitRows));
  const small = plan(CASES["أصناف قليلة"]);
  const cap = small.fontPx * engine.DEFAULTS.maxStretchEm + 1e-6;
  check("النشرة القصيرة: أكبر خط مسموح بلا تمديد صفوف مبالغ فيه",
    small.fontPx === engine.DEFAULTS.maxFontPx && small.pages[0].columns.every((column) => column.stretchPx <= cap));
}
check("التوزيع حتمي: نفس المدخل يعطي نفس الناتج",
  JSON.stringify(plan(CASES["أصناف كثيرة جداً"])) === JSON.stringify(plan(CASES["أصناف كثيرة جداً"])));
check("نشرة بلا مجموعات: لا صفحات ولا خطأ", plan([]).pages.length === 0);
{
  // الأسماء تلتفّ فوق حجم معيّن: التصغير البسيط أولى من سطرين، والتصغير الكبير لا.
  const THREES = Array(48).fill(3);
  const wrapsAbove = (limit) => (fs) => measureOf(THREES)(fs).map((g) => ({ ...g, wrapped: fs > limit ? 1 : 0 }));
  const free = plan(THREES);
  const near = free.fontPx * 0.92;
  const far = free.fontPx * 0.8;
  check("تصغير بسيط يمنع الالتفاف ⇒ يُعتمد", plan(THREES, { measure: wrapsAbove(near) }).wrapped === 0);
  check("تصغير كبير لمنع الالتفاف ⇒ يُرفض ويبقى الخط الأكبر",
    plan(THREES, { measure: wrapsAbove(far) }).fontPx === free.fontPx);
}

console.log("\n٢) ترتيب المبيعات");
{
  const row = (itemGuid, saleQty, returnQty, unit2Factor) => ({ itemGuid, saleQty, returnQty, unit2Factor });
  const index = engine.buildSalesIndex({ items: [
    row("A1", 500, 0, 50),      // 10 كراتين
    row("A2", 1000, 900, 50),   // صافي 2 بعد المرتجع
    row("B1", 240, 0, 12),      // 20 شرحة: كمية أقل بالوحدة الأولى وأكثر بالعبوة
    row("C1", 9000, 0, 1),      // بلا معامل تحويل: لا يُقارن بالعبوات
    row("D1", 50, 80, 50),      // صافٍ سالب = لا مبيع
    row("E1", 100, 0, 50), row("e2", 100, 0, 50)
  ] });
  const groups = [
    { name: "بلا مبيع", items: [{ name: "جديد", id: "N1" }, { name: "مرتجع", id: "D1" }] },
    { name: "تعادل", items: [{ name: "ياء", id: "E1" }, { name: "ألف", id: "E2" }] },
    { name: "بلا معامل", items: [{ name: "سائب", id: "C1" }] },
    { name: "أول", items: [{ name: "ضعيف", id: "A2" }, { name: "قوي", id: "a1" }] },
    { name: "أقوى", items: [{ name: "شرحة", id: "B1" }] }
  ];
  const input = JSON.stringify(groups);
  const sorted = engine.orderGroupsBySales(groups, (item) => engine.salesScoreForGuids(index, [item.id]));
  check("المجموعات تنازلياً بصافي العبوات، ثم ما بلا معامل، ثم عديمة المبيع آخراً",
    sorted.map((g) => g.name).join("|") === "أقوى|أول|تعادل|بلا معامل|بلا مبيع", sorted.map((g) => g.name).join("|"));
  check("الأصناف داخل المجموعة تنازلياً بعد طرح المرتجع", sorted[1].items.map((i) => i.name).join("|") === "قوي|ضعيف");
  check("التعادل بالاسم (ثابت)", sorted[2].items.map((i) => i.name).join("|") === "ألف|ياء");
  check("صنف جديد بلا مبيعات يبقى ولا يُحذف", sorted[4].items.length === 2);
  check("الترتيب لا يمسّ المدخل ولا يضيف أو يحذف", JSON.stringify(groups) === input
    && sorted.flatMap((g) => g.items).length === groups.flatMap((g) => g.items).length);
  check("السطر المدموج يجمع مبيع أصنافه، كلٌّ مرة واحدة",
    engine.salesScoreForGuids(index, ["A1", "a1", "B1"]).packs === 30);
  check("تقرير غائب أو فارغ ⇒ «لا بيانات» لا أصفار",
    engine.buildSalesIndex(null) === null && engine.buildSalesIndex({ items: [] }) === null);

  // الرتب المحفوظة تعيد إنتاج ترتيب الكميات نفسه حين تتعذّر المبيعات.
  const stock = groups.flatMap((g) => g.items.map((item) => ({ itemGuid: item.id, name: item.name, groupName: g.name })));
  const ranks = engine.salesRanks(stock, index);
  const byKey = new Map(ranks.map(([guid, groupRank, itemRank]) => [guid, { groupRank, itemRank }]));
  const cached = engine.orderGroupsByRank(groups, (item) => engine.bestRank(byKey, [item.id.toLowerCase()]));
  check("آخر ترتيب محفوظ = ترتيب المبيعات الحيّ",
    JSON.stringify(cached) === JSON.stringify(sorted), cached.map((g) => g.name).join("|"));
  check("الرتب المحفوظة بلا أي كمية مبيع", ranks.every((r) => r.length === 3 && r[1] <= groups.length && r[2] <= stock.length));
}

if (failed) {
  console.error(`\n✗ فشل ${failed} فحصاً في محرّك توزيع النشرة.`);
  process.exit(1);
}
console.log("\n✓ كل فحوص محرّك توزيع النشرة نجحت.");
