// فحص وحدة لمحرّك توزيع تقرير المخزون على صفحات A4 ولترتيبه حسب حركة المبيعات
// (inventoryFlowPages / inventoryBalanceLastPage / inventoryTwoColumnPages / inventoryReportPages
//  / inventoryNetSalesIndex / inventoryItemNetSales / inventorySalesOrder في src/app.js).
//
// العقد منذ 2026-12-14 (طلب المالك):
//   • المجموعات تنازلياً بصافي مبيع 30 يوماً (بيع − مرتجع)، والأصناف داخلها كذلك؛ المجموعات بلا
//     مبيع في النهاية، و«مواد بدون مجموعة» آخراً. لا ترتيب ثابت ولا تثبيت يدوي.
//   • تدفّق بالصفوف: العمود الأول ثم الثاني ثم صفحة جديدة، بلا تخطٍّ للترتيب أبداً. المجموعة التي
//     لا تسعها بقية العمود تُقسَم عند حد صف ويكرر الجزء التالي عنوانها بشارة «متابعة».
//   • لا يبدأ جزء بأقل من صفّين ولا يُترك صف واحد وحده؛ لا فقدان ولا تكرار؛ كل عمود ضمن حدّه.
//
// اختبار Node صِرف بلا DOM: الدوال نقية وتأخذ ارتفاعات مُقاسة (وهمية هنا).

import { readFileSync } from "node:fs";
import vm from "node:vm";

const appJs = readFileSync(new URL("../src/app.js", import.meta.url), "utf8");
let failed = false;
function check(label, condition) {
  if (!condition) {
    console.error(`FAIL: ${label}`);
    failed = true;
  } else {
    console.log(`ok: ${label}`);
  }
}

const fn = (name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}\\n`);
const PATTERNS = {
  INVENTORY_PACK_SAFETY_PX: /const INVENTORY_PACK_SAFETY_PX = \d+;/,
  INVENTORY_MIN_FRAGMENT_ROWS: /const INVENTORY_MIN_FRAGMENT_ROWS = \d+;/,
  INVENTORY_NO_GROUP_LABEL: /const INVENTORY_NO_GROUP_LABEL = "[^"]+";/,
  normalizeItemName: fn("normalizeItemName"),
  inventoryPageGeometry: fn("inventoryPageGeometry"),
  inventoryFlowPages: fn("inventoryFlowPages"),
  inventoryPageSegments: fn("inventoryPageSegments"),
  inventoryBalanceLastPage: fn("inventoryBalanceLastPage"),
  inventoryTwoColumnPages: fn("inventoryTwoColumnPages"),
  inventoryReportPages: fn("inventoryReportPages"),
  inventoryNetSalesIndex: fn("inventoryNetSalesIndex"),
  inventoryItemNetSales: fn("inventoryItemNetSales"),
  inventorySalesOrder: fn("inventorySalesOrder")
};
const chunks = [];
for (const [name, pattern] of Object.entries(PATTERNS)) {
  const match = appJs.match(pattern);
  if (!match) {
    console.error(`FAIL: could not extract ${name} from src/app.js — contract changed?`);
    failed = true;
    continue;
  }
  chunks.push(match[0]);
}
if (failed) process.exit(1);

const context = vm.createContext({ console });
vm.runInContext(
  `let __measureStub = null;
   function measureInventoryReportBlocks() { return __measureStub; }
   ${chunks.join("\n")}
   ;globalThis.__api = { INVENTORY_PACK_SAFETY_PX, INVENTORY_NO_GROUP_LABEL, inventoryFlowPages, inventoryBalanceLastPage,
     inventoryTwoColumnPages, inventoryNetSalesIndex, inventoryItemNetSales, inventorySalesOrder,
     runReportPages(groups, measured, geometry) {
       __measureStub = measured;
       const realGeom = inventoryPageGeometry;
       inventoryPageGeometry = () => geometry;
       try {
         return inventoryReportPages({ groups, renderFragment: (g, s, e, c) => g.label + ":" + s + "-" + e + (c ? "+" : "") }, "print");
       } finally { inventoryPageGeometry = realGeom; __measureStub = null; }
     } };`,
  context
);
const api = context.__api;

// --- أدوات ---
const ROW = 20;
const HEAD = 24;
const OVER = 6;
const seg = (label, rows) => ({
  group: { label, items: Array.from({ length: rows }, (_, i) => ({ id: `${label}-${i}` })) },
  headerPx: HEAD,
  overheadPx: OVER,
  rowPx: Array.from({ length: rows }, () => ROW)
});
const fragments = (pages) => pages.flatMap((page) => [...page.columns[0], ...page.columns[1]]);
const rowOrder = (pages) => fragments(pages).flatMap((f) => f.group.items.slice(f.start, f.end).map((it) => it.id));
const expected = (segments) => segments.flatMap((s) => s.group.items.map((it) => it.id));
function invariants(label, segments, pages, limitFor) {
  check(`${label}: كل الصفوف بالترتيب نفسه بلا فقدان ولا تكرار`,
    JSON.stringify(rowOrder(pages)) === JSON.stringify(expected(segments)));
  const frags = fragments(pages);
  check(`${label}: «متابعة» على كل جزء لاحق وحده`, frags.every((f) => f.continued === (f.start > 0)));
  check(`${label}: لا جزء بصف يتيم`, frags.every((f) => f.end - f.start >= Math.min(2, f.group.items.length)));
  const over = pages.flatMap((page, i) => page.sizes.filter((size) => size > limitFor(i) + 1e-6));
  check(`${label}: كل عمود ضمن حدّه`, over.length === 0);
  check(`${label}: لا صفحة فارغة`, pages.every((p) => p.columns[0].length + p.columns[1].length > 0));
  const sizesOk = pages.every((p) => p.columns.every((col, c) =>
    Math.abs(col.reduce((t, f) => t + f.height, 0) - p.sizes[c]) < 1e-6));
  check(`${label}: ارتفاع العمود = مجموع أجزائه`, sizesOk);
}

// === 1) تدفّق بسيط: تملأ المجموعات العمود الأول ثم الثاني بالترتيب حرفياً ===
{
  const segments = [seg("أ", 10), seg("ب", 10), seg("ج", 10)];
  const pages = api.inventoryFlowPages(segments, { fullBudget: 300, safetyPx: 0 });
  invariants("تدفّق بسيط", segments, pages, () => 300);
  check("تدفّق بسيط: صفحتان (لا تسع الصفحة الأولى إلا 4 أجزاء)", pages.length === 2);
  check("تدفّق بسيط: أ كاملة في العمود الأول وتبدأ ب أسفله مقسومة",
    pages[0].columns[0][0].group.label === "أ" && pages[0].columns[0][0].end === 10
      && pages[0].columns[0][1].group.label === "ب" && pages[0].columns[0][1].end < 10);
}

// === 2) استغلال المساحة: لا يبقى أسفل عمود فراغ يسع عنواناً + صفّين ===
{
  const segments = [seg("أ", 37), seg("ب", 3), seg("ج", 22), seg("د", 7), seg("هـ", 60), seg("و", 12), seg("ز", 9)];
  const limit = 600;
  const pages = api.inventoryFlowPages(segments, { fullBudget: limit, safetyPx: 0 });
  invariants("مزيج", segments, pages, () => limit);
  const minNext = OVER + HEAD + 2 * ROW;
  const columns = pages.flatMap((p) => p.sizes);
  const wasted = columns.slice(0, -2).filter((size) => limit - size >= minNext);
  check(`مزيج: لا عمود (قبل الصفحة الأخيرة) يترك ≥ ${minNext}px (${wasted.join(",") || "لا شيء"})`, wasted.length === 0);
}

// === 3) قواعد التقسيم: صفّان على الأقل في كل طرف، والمجموعة الصغيرة تنتقل كاملة ===
{
  // العمود يسع 8 صفوف بعد العنوان؛ المجموعة الأولى 7 صفوف، فيبقى مكان صف واحد للثانية.
  const limit = OVER + HEAD + 8 * ROW;
  const segments = [seg("أ", 7), seg("ب", 3)];
  const pages = api.inventoryFlowPages(segments, { fullBudget: limit + OVER + HEAD, safetyPx: 0 });
  invariants("صف يتيم", segments, pages, () => limit + OVER + HEAD);
  const b = fragments(pages).filter((f) => f.group.label === "ب");
  check("صف يتيم: ب (3 صفوف) لا تُقسم 1+2 ولا 2+1، بل تنتقل كاملة", b.length === 1 && b[0].end - b[0].start === 3);

  // مجموعة طويلة تُقسم بحيث لا يُترك صف وحده في الجزء التالي.
  const long = [seg("ج", 11)];
  const lim = OVER + HEAD + 10 * ROW;
  const p2 = api.inventoryFlowPages(long, { fullBudget: lim, safetyPx: 0 });
  invariants("ذيل يتيم", long, p2, () => lim);
  const parts = fragments(p2).map((f) => f.end - f.start);
  check(`ذيل يتيم: 11 صفاً في عمود يسع 10 ⇒ 9+2 لا 10+1 (${parts.join("+")})`, parts.join("+") === "9+2");
}

// === 4) مجموعة أطول من صفحات عدة: أجزاء متتالية كلها «متابعة» بعد الأول ===
{
  const segments = [seg("هائلة", 300), seg("بعدها", 5)];
  const pages = api.inventoryFlowPages(segments, { fullBudget: 900, firstPageBudget: 800, safetyPx: 10 });
  invariants("مجموعة هائلة", segments, pages, (i) => (i === 0 ? 790 : 890));
  check("مجموعة هائلة: أكثر من صفحتين", pages.length >= 3);
}

// === 5) ميزانية الصفحة الأولى (بطاقات الملخص) وحجز التذييل ===
{
  const segments = [seg("أ", 40), seg("ب", 40)];
  const pages = api.inventoryFlowPages(segments, { fullBudget: 600, firstPageBudget: 400, safetyPx: 0, reserveIndex: 1, reservePx: 50 });
  invariants("بطاقات وتذييل", segments, pages, (i) => (i === 0 ? 400 : i === 1 ? 550 : 600));
}

// === 6) توازن الصفحة الأخيرة يحفظ الترتيب ولا يزيد أطول عمود ===
{
  const segments = [seg("أ", 30), seg("ب", 20), seg("ج", 4)];
  const metrics = new Map(segments.map((s) => [s.group, s]));
  const pages = api.inventoryFlowPages(segments, { fullBudget: 1000, safetyPx: 0 });
  const before = Math.max(...pages[pages.length - 1].sizes);
  api.inventoryBalanceLastPage(pages, 1000, (g) => metrics.get(g));
  const after = pages[pages.length - 1].sizes;
  invariants("توازن", segments, pages, () => 1000);
  check(`توازن: أطول عمود نقص (${before} ⇒ ${Math.max(...after)}) والفرق صغير`,
    Math.max(...after) < before && Math.abs(after[0] - after[1]) <= HEAD + OVER + 2 * ROW);
  const tiny = [seg("صغيرة", 3)];
  const tm = new Map(tiny.map((s) => [s.group, s]));
  const tp = api.inventoryFlowPages(tiny, { fullBudget: 1000, safetyPx: 0 });
  api.inventoryBalanceLastPage(tp, 1000, (g) => tm.get(g));
  check("توازن: محتوى قليل لا تُقسم مجموعته", fragments(tp).length === 1);
}

// === 7) المسار الاحتياطي بلا DOM ===
{
  const groups = [seg("أ", 60).group, seg("ب", 5).group];
  const pages = api.inventoryTwoColumnPages(groups, 48);
  check("بلا DOM: كل الصفوف بالترتيب",
    JSON.stringify(rowOrder(pages)) === JSON.stringify(groups.flatMap((g) => g.items.map((it) => it.id))));
}

// === 8) inventoryReportPages كاملة بقياسات ممرّرة + التذييل ===
{
  const groups = [seg("أ", 45).group, seg("ب", 45).group, seg("ج", 3).group];
  const metrics = groups.map((g) => ({ headerPx: HEAD, overheadPx: OVER, rowPx: g.items.map(() => ROW) }));
  const pages = api.runReportPages(groups, { metrics, headPx: 60, cardsPx: 80, footPx: 40 }, { contentWidthPx: 700, pageHeightPx: 1000 });
  check("الصفحات الكاملة: كل جزء يحمل html من renderFragment",
    fragments(pages).every((f) => typeof f.html === "string" && f.html.startsWith(f.group.label)));
  check("الصفحات الكاملة: كل الصفوف بالترتيب",
    JSON.stringify(rowOrder(pages)) === JSON.stringify(groups.flatMap((g) => g.items.map((it) => it.id))));
  const last = pages[pages.length - 1];
  const lastLimit = (pages.length === 1 ? 1000 - 60 - 80 : 1000 - 60) - api.INVENTORY_PACK_SAFETY_PX;
  check("الصفحات الكاملة: التذييل يسع الصفحة الأخيرة", Math.max(...last.sizes) + 40 <= lastLimit + 1e-6);
}

// === 9) الترتيب حسب المبيعات ===
{
  const report = {
    summary: { fromDate: "2026-11-15", toDate: "2026-12-14" },
    items: [
      { itemGuid: "G1", name: "غلواز احمر", saleQty: 500, returnQty: 20 },   // 480
      { itemGuid: "g2", name: "غلواز ازرق", saleQty: 100, returnQty: 0 },    // 100
      { itemGuid: "m1", name: "ماستر", saleQty: 900, returnQty: 0 },          // 900
      { itemGuid: "f1", name: "فحم", saleQty: 30, returnQty: 40 },            // -10
      { itemGuid: "x9", name: "بلا معرّف", saleQty: 7, returnQty: 0 }
    ]
  };
  const index = api.inventoryNetSalesIndex(report);
  const items = [
    { itemGuid: "g2", name: "غلواز ازرق", groupName: "غلواز" },
    { itemGuid: "g1", name: "غلواز احمر", groupName: "غلواز" },
    { itemGuid: "g3", name: "غلواز اصفر", groupName: "غلواز" },          // بلا مبيع
    { itemGuid: "m1", name: "ماستر", groupName: "ماستر" },
    { itemGuid: "f1", name: "فحم", groupName: "فحم" },
    { itemGuid: "z1", name: "زيت", groupName: "اكسسوار" },               // بلا مبيع
    { itemGuid: "", name: "بلا معرّف", groupName: "" },                  // بلا مجموعة — بالاسم
    { itemGuid: "q1", name: "بلا معرّف", groupName: "قداحات" }           // معرّف بلا مبيع: لا يأخذ مبيع اسم آخر
  ];
  const net = (it) => api.inventoryItemNetSales(it, index);
  check("صافي = بيع − مرتجع، والمطابقة بالمعرّف بلا حساسية لحالة الأحرف", net(items[1]) === 480 && net(items[4]) === -10);
  check("الاسم احتياط لصنف بلا معرّف فقط", net(items[6]) === 7 && net(items[7]) === 0);
  const groups = api.inventorySalesOrder(items, net);
  const labels = groups.map((g) => g.label);
  check(`ترتيب المجموعات: ماستر (900) ثم غلواز (580) ثم بلا مبيع أبجدياً ثم بلا مجموعة (${labels.join("،")})`,
    JSON.stringify(labels) === JSON.stringify(["ماستر", "غلواز", "اكسسوار", "فحم", "قداحات", api.INVENTORY_NO_GROUP_LABEL]));
  check("ترتيب الأصناف داخل المجموعة: الأكثر مبيعاً أولاً",
    JSON.stringify(groups[1].items.map((it) => it.name)) === JSON.stringify(["غلواز احمر", "غلواز ازرق", "غلواز اصفر"]));
  check("لا فقدان ولا تكرار في الترتيب", groups.reduce((t, g) => t + g.items.length, 0) === items.length);
  const none = api.inventorySalesOrder(items, () => 0).map((g) => g.label);
  check("بلا تقرير مبيعات: أبجدي و«بلا مجموعة» آخراً",
    none[none.length - 1] === api.INVENTORY_NO_GROUP_LABEL && api.inventoryNetSalesIndex(null) === null);
}

// === 10) حرّاس نصية: لا تثبيت يدوي ولا ترتيب ثابت في التقرير الرئيسي ===
{
  const markup = appJs.match(fn("inventoryReportPdfMarkup"))?.[0] || "";
  check("التقرير الرئيسي يرتب بـinventorySalesOrder لا بـinventoryGroupInfo",
    markup.includes("inventorySalesOrder(") && !markup.includes("inventoryGroupInfo") && !markup.includes("PRIORITY_INVENTORY_GROUPS"));
  check("المحرّك القديم (النظرة الأمامية/التثبيت) أزيل",
    !/function inventoryPackPages\(/.test(appJs) && !/function isPriorityInventoryGroup\(/.test(appJs));
  check("التصدير يجلب تقرير المبيعات قبل البناء",
    /getLatestItemSalesReport\(\)/.test(appJs.match(/async function exportInventoryReportPdf\(\) \{[\s\S]*?\n\}\n/)?.[0] || ""));
}

if (failed) {
  console.error("\ninventory report page packing check FAILED");
  process.exit(1);
}
console.log("\ninventory report page packing check passed");
