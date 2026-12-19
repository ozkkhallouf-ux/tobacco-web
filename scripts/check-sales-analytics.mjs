// ============================================================================
// حارس محرك «تحليل المبيعات» (src/sales-analytics.js). بيانات اصطناعية فقط — لا بيانات إنتاج.
//   • الفترات: الشهر الجاري أيامه المكتملة مقابل المدة نفسها، أطوال الأشهر، الكبيسة، انتقال 2026→2027، YoY.
//   • النمو: نسبة/مبيعات جديدة/لا حركة/أساس سالب/مقارنة غير متاحة.
//   • الوحدات: لا جمع لوحدات مختلفة، معامل مفقود يبقى بالوحدة الأولى، تغيّر المعامل التاريخي.
//   • المجموعات = مجموع أصنافها، «غير مصنّف» منفصل، الحصص، المرتجع والبونص منفصلان، القنوات.
//   • المخزون: أيام التغطية بلا رقم وهمي، النفاد، الحركة الضعيفة، ملاحظة «قد يرتبط التراجع».
//   • شهر بلا تغطية = null لا صفر؛ الخريطة الحرارية رمادية.
// ============================================================================
import fs from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const read = (p) => fs.readFileSync(new URL(`../${p}`, import.meta.url), "utf8");
const context = { console, Date, Math, Number, String, Array, Object, Map, Set, Intl, RegExp, JSON, Error, Infinity };
context.globalThis = context;
vm.createContext(context);
vm.runInContext(read("src/sales-analytics.js"), context, { filename: "sales-analytics.js" });
const S = context.ozkSalesAnalytics;
assert.ok(S, "ozkSalesAnalytics must be installed");
const plain = (v) => JSON.parse(JSON.stringify(v));

// 1) تواريخ وتوقيت دمشق
assert.equal(S.damascusToday(new Date("2026-12-31T21:30:00Z")), "2027-01-01");
assert.equal(S.damascusToday(new Date("2026-12-31T20:30:00Z")), "2026-12-31");
assert.equal(S.daysInMonth(2026, 2), 28);
assert.equal(S.daysInMonth(2028, 2), 29);
assert.equal(S.shiftMonth("2027-01", -1), "2026-12");
assert.equal(S.shiftYear("2028-02-29", -1), "2027-02-28");
assert.equal(S.daysBetween("2026-12-01", "2026-12-31"), 31);

// 2) الفترات
let p = S.periods({ mode: "month", year: 2026, month: 12, compare: "previous", today: "2026-12-19" });
assert.deepEqual(plain(p.current).from, "2026-12-01");
assert.equal(p.current.to, "2026-12-18", "الشهر الجاري حتى أمس فقط");
assert.equal(p.current.partial, true);
assert.equal(p.current.days, 18);
assert.equal(p.compare.from, "2026-11-01");
assert.equal(p.compare.to, "2026-11-18", "المدة نفسها من الشهر السابق");
p = S.periods({ mode: "month", year: 2026, month: 3, compare: "previous", today: "2026-03-31" });
assert.equal(p.current.days, 30);
assert.equal(p.compare.to, "2026-02-28", "شباط أقصر: لا تجاوز لنهايته");
p = S.periods({ mode: "month", year: 2026, month: 11, compare: "previous", today: "2026-12-19" });
assert.equal(p.current.partial, false);
assert.equal(p.current.to, "2026-11-30");
assert.equal(p.compare.from, "2026-10-01"); assert.equal(p.compare.to, "2026-10-31", "شهر مكتمل مقابل الشهر السابق كاملاً");
p = S.periods({ mode: "month", year: 2027, month: 1, compare: "previous", today: "2027-01-10" });
assert.equal(p.compare.from, "2026-12-01"); assert.equal(p.compare.to, "2026-12-09", "انتقال 2026→2027");
p = S.periods({ mode: "month", year: 2027, month: 1, compare: "yoy", today: "2027-02-05" });
assert.equal(p.compare.from, "2026-01-01"); assert.equal(p.compare.to, "2026-01-31");
p = S.periods({ mode: "month", year: 2028, month: 2, compare: "yoy", today: "2028-03-02" });
assert.equal(p.current.to, "2028-02-29"); assert.equal(p.compare.to, "2027-02-28", "29 شباط ← 28");
p = S.periods({ mode: "year", year: 2026, compare: "previous", today: "2026-12-19" });
assert.equal(p.current.to, "2026-12-18"); assert.equal(p.compare.to, "2025-12-18");
p = S.periods({ mode: "range", from: "2026-11-01", to: "2026-11-10", compare: "previous", today: "2026-12-19" });
assert.equal(p.compare.from, "2026-10-22"); assert.equal(p.compare.to, "2026-10-31");
p = S.periods({ mode: "month", year: 2026, month: 12, compare: "previous", today: "2026-12-01" });
assert.equal(p.current.empty, true, "أول يوم في الشهر: لا أيام مكتملة");
assert.throws(() => S.periods({ mode: "range", from: "2026-11-10", to: "2026-11-01", today: "2026-12-19" }));

// 3) النمو
assert.equal(S.growth(120, 100).pct, 20);
assert.equal(S.growth(80, 100).pct, -20);
assert.equal(S.growth(5, 0).kind, "new");
assert.equal(S.growth(5, 0).label, "مبيعات جديدة");
assert.equal(S.growth(0, 0).kind, "no_movement");
assert.equal(S.growth(10, -4).kind, "negative_base"); assert.equal(S.growth(10, -4).pct, null); assert.equal(S.growth(10, -4).diff, 14);
assert.equal(S.growth(10, 5, { prevOk: false }).kind, "unavailable");
assert.equal(S.growth(10, 5, { curOk: false }).label, "المقارنة غير متاحة");
assert.equal(S.growth(-3, 0).kind, "negative_new");

// 4) بيانات اصطناعية: مجموعتان + غير مصنّف + مادة بعامل مفقود + مادة تغيّر معاملها
const items = [
  { itemKey: "A", code: "1", name: "ماستر أحمر", groupId: "10", groupName: "ماستر", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50, unitStatus: "ok" },
  { itemKey: "B", code: "2", name: "ماستر أزرق", groupId: "10", groupName: "ماستر", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50, unitStatus: "ok" },
  { itemKey: "C", code: "3", name: "أوسكار", groupId: "20", groupName: "أوسكار", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 50, unitStatus: "ok" },
  { itemKey: "D", code: "4", name: "دفيدوف جديد", groupId: "20", groupName: "أوسكار", unit1Name: "كروز", unit2Name: "كرتونة", unit2Factor: 0, unitStatus: "factor_missing" },
  { itemKey: "E", code: "5", name: "قداحة", groupId: null, groupName: null, unit1Name: "قطعة", unit2Name: "قطعة", unit2Factor: 1, unitStatus: "single" }
];
const r = (period, k, ch, kind, qty, bonus = 0, zero = 0) => [period, k, ch, kind, qty, bonus, zero, 1, 1];
const cur = { from: "2026-11-01", to: "2026-11-30", missingDays: [], truncated: false, unposted: { lines: 2, qty: 50 }, rows: [
  r("total", "A", "wholesale", "sale", 1000, 50), r("total", "A", "retail", "sale", 100),
  r("total", "A", "wholesale", "sale_return", 100, 10),
  r("total", "B", "wholesale", "sale", 500),
  r("total", "C", "wholesale", "sale", 250, 0, 25),
  r("total", "D", "retail", "sale", 30),
  r("total", "E", "retail", "sale", 7)
] };
const prev = { from: "2026-10-01", to: "2026-10-31", missingDays: [], truncated: false, rows: [
  r("total", "A", "wholesale", "sale", 800), r("total", "B", "wholesale", "sale", 0),
  r("total", "C", "wholesale", "sale", 500), r("total", "E", "retail", "sale", 7)
] };
const last30 = { from: "2026-11-19", to: "2026-12-18", missingDays: [], truncated: false, rows: [
  r("total", "A", "wholesale", "sale", 1500, 0), r("total", "C", "wholesale", "sale", 300), r("total", "E", "retail", "sale", 0)
] };
const stock = { items: [{ k: "A", q: 500 }, { k: "B", q: 0 }, { k: "C", q: 0 }, { k: "E", q: 40 }] };
p = S.periods({ mode: "month", year: 2026, month: 11, compare: "previous", today: "2026-12-19" });
let res = S.analyze({ items, stock, unitMode: "unit2", cur, prev, last30, p });
const g = (k) => res.groups.find((x) => x.groupKey === k);
const it = (k) => res.items.find((x) => x.itemKey === k);
// A: بيع 1100، مرتجع 100 ⇒ صافي 1000 كروز = 20 كرتونة
assert.equal(it("A").cur, 20); assert.equal(it("A").curSale, 22); assert.equal(it("A").curReturn, 2);
assert.equal(it("A").curBonus, 0.8, "بونص صافٍ (50−10)/50 منفصل عن الصافي");
assert.equal(it("A").prev, 16); assert.equal(it("A").growth.pct, 25);
assert.equal(it("B").growth.kind, "new");
assert.equal(it("D").unit, "كروز", "عامل مفقود ⇒ الوحدة الأولى");
assert.ok(it("D").flags.includes("factor_missing"));
// المجموعة = مجموع أصنافها بالوحدة الرئيسية؛ الوحدة الأخرى منفصلة لا تُجمع
assert.equal(g("10").cur, 30); assert.equal(g("10").unit, "كرتونة");
assert.equal(g("20").cur, 5); assert.equal(g("20").unit, "كرتونة");
assert.deepEqual(plain(g("20").otherUnits), [{ unit: "كروز", cur: 30, prev: 0, items: 1 }]);
assert.equal(g("20").growth.pct, -50);
assert.equal(g(S.NONE_GROUP).groupName, "غير مصنّف");
assert.equal(g(S.NONE_GROUP).growth.kind, "pct"); assert.equal(g(S.NONE_GROUP).growth.pct, 0);
// المجاميع لكل وحدة منفصلة
const tUnits = res.totals.map((t) => t.unit).sort();
assert.deepEqual(plain(tUnits), ["قطعة", "كرتونة", "كروز"].sort());
const tCarton = res.totals.find((t) => t.unit === "كرتونة");
assert.equal(tCarton.cur, 35); assert.equal(g("10").share, 85.7); assert.equal(g("20").share, 14.3);
assert.equal(it("A").shareInGroup, 66.7);
// KPIs
assert.equal(res.kpis.topGroup.groupKey, "10");
assert.equal(res.kpis.topGrowth.groupKey, "10");
assert.equal(res.kpis.topDecline.groupKey, "20");
assert.deepEqual(plain(res.kpis.unposted.cur), { lines: 2, qty: 50 });
// المخزون: A 500 كروز = 10 كرتونة، خروج 30 يوماً 1500 كروز = 30 كرتونة ⇒ 1/يوم ⇒ 10 أيام
assert.equal(it("A").stock, 10); assert.equal(it("A").avgDaily, 1); assert.equal(it("A").coverDays, 10);
assert.ok(it("C").flags.includes("out_of_stock"));
assert.ok(it("C").flags.includes("decline_maybe_stockout"), "مخزون صفر وتراجع ⇒ ملاحظة بلا جزم");
assert.ok(!it("B").flags.includes("decline_maybe_stockout"), "B نمو لا تراجع");
assert.equal(it("E").coverDays, null, "بلا معدل خروج موجب ⇒ لا رقم وهمي");
assert.ok(it("E").flags.includes("weak_movement"));
// فلتر القناة
res = S.analyze({ items, stock, unitMode: "unit2", channel: "retail", cur, prev, last30, p });
assert.equal(res.items.find((x) => x.itemKey === "A").cur, 2, "المفرق وحده 100 كروز");
assert.equal(res.items.find((x) => x.itemKey === "A").coverDays, 10, "التغطية من كل القنوات");
// الوحدة الأولى
res = S.analyze({ items, stock, unitMode: "unit1", cur, prev, last30, p });
assert.equal(res.groups.find((x) => x.groupKey === "10").cur, 1500);
assert.equal(res.groups.find((x) => x.groupKey === "20").cur, 280, "كلها كروز ⇒ تُجمع");
// تغطية ناقصة ⇒ المقارنة غير متاحة
res = S.analyze({ items, stock, unitMode: "unit2", cur, prev: { ...prev, missingDays: ["2026-10-05"] }, last30, p });
assert.equal(res.groups.find((x) => x.groupKey === "10").growth.kind, "unavailable");
assert.equal(res.kpis.topGrowth, null);
// نتيجة مقتطعة لا تُعتبر تغطية
assert.equal(S.coverage({ ...cur, truncated: true }).ok, false);
// تغطية ناقصة لآخر 30 يوماً ⇒ لا أيام تغطية
res = S.analyze({ items, stock, unitMode: "unit2", cur, prev, last30: { ...last30, missingDays: ["2026-12-01"] }, p });
assert.equal(res.items.find((x) => x.itemKey === "A").coverDays, null);
// فلتر المجموعات
res = S.analyze({ items, stock, unitMode: "unit2", groups: new Set(["20"]), cur, prev, last30, p });
assert.deepEqual(plain(res.groups.map((x) => x.groupKey)), ["20"]);

// 5) تغيّر المعامل التاريخي: معامل 50 حتى 15/11 ثم 20 ⇒ لا تحويل في فترة يقع فيها التغيّر
const hist = [
  { itemKey: "A", unit2Factor: 50, unit2Name: "كرتونة", unitStatus: "ok", observedAt: "2026-06-01T00:00:00Z" },
  { itemKey: "A", unit2Factor: 20, unit2Name: "كرتونة", unitStatus: "ok", observedAt: "2026-11-15T00:00:00Z" }
];
const fi = S.factorFor(items[0], S.historyIndex(hist), { from: "2026-11-01", to: "2026-11-30" });
assert.equal(fi.factor, 20); assert.equal(fi.warning, "factor_changed_in_period");
const fo = S.factorFor(items[0], S.historyIndex(hist), { from: "2026-10-01", to: "2026-10-31" });
assert.equal(fo.factor, 50); assert.equal(fo.warning, null);
res = S.analyze({ items, unitHistory: hist, stock, unitMode: "unit2", cur, prev, last30, p });
const aH = res.items.find((x) => x.itemKey === "A");
assert.equal(aH.unit, "كروز", "معاملان مختلفان بين الفترتين ⇒ المقارنة بالوحدة الأولى");
assert.equal(aH.cur, 1000); assert.equal(aH.prev, 800);
assert.ok(aH.flags.includes("factor_history"));
// بلا مقارنة: تغيّر المعامل داخل الفترة نفسها يرجع إلى الوحدة الأولى فعلاً (لا قسمة كل الفترة على آخر معامل)
const pNone = S.periods({ mode: "month", year: 2026, month: 11, compare: "none", today: "2026-12-19" });
const aN = S.analyze({ items, unitHistory: hist, stock, unitMode: "unit2", cur, prev: null, last30, p: pNone }).items.find((x) => x.itemKey === "A");
assert.equal(aN.unit, "كروز"); assert.equal(aN.cur, 1000); assert.ok(aN.flags.includes("factor_history"));
// فترتان تنتهيان بالمعامل نفسه لكن التغيّر داخل إحداهما: وحدة أولى كذلك
const hist2 = [hist[0], { ...hist[1], observedAt: "2026-10-15T00:00:00Z" }];
const aS = S.analyze({ items, unitHistory: hist2, stock, unitMode: "unit2", cur, prev, last30, p }).items.find((x) => x.itemKey === "A");
assert.equal(aS.unit, "كروز"); assert.equal(aS.prev, 800);
// الاتجاه الشهري: شهر التغيّر بالوحدة الأولى، والأشهر الأخرى بمعاملها
assert.equal(S.displayUnit(items[0], "unit2", S.factorFor(items[0], S.historyIndex(hist), { from: "2026-11-01", to: "2026-11-30" })).converted, false);

// 6) الاتجاه الشهري: شهر بلا تغطية = null، المستقبل = null، الخريطة رمادية
const yearResp = { from: "2026-01-01", to: "2026-12-18", grain: "month", truncated: false,
  missingDays: [...Array(31)].map((_, i) => `2026-01-${String(i + 1).padStart(2, "0")}`),
  rows: [r("2026-02", "A", "wholesale", "sale", 500), r("2026-03", "A", "wholesale", "sale", 1000), r("2026-03", "C", "wholesale", "sale", 50), r("2026-12", "A", "wholesale", "sale", 100)] };
const trend = S.monthlyTrend({ resp: yearResp, items, year: 2026, today: "2026-12-19", unitMode: "unit2" });
const sA = trend.series.find((s) => s.groupKey === "10");
assert.equal(sA.values[0], null, "كانون الثاني بلا تغطية ⇒ غير متاح لا صفر");
assert.equal(sA.values[1], 10); assert.equal(sA.values[2], 20); assert.equal(sA.values[3], 0, "شهر مغطّى بلا حركة = صفر");
assert.equal(sA.values[11], 2); assert.equal(trend.months[11].partial, true);
const t27 = S.monthlyTrend({ resp: yearResp, items, year: 2027, today: "2026-12-19" });
assert.equal(t27.months.every((m) => !m.available), true, "2027 المستقبلية غير متاحة");
const hm = S.heatmap(trend);
const hA = hm.find((h) => h.groupKey === "10");
assert.equal(hA.cells[0].growth.kind, "unavailable");
assert.equal(hA.cells[1].growth.kind, "unavailable", "شباط مقابل كانون الثاني غير المغطّى");
assert.equal(hA.cells[2].growth.pct, 100);
assert.equal(hA.cells[3].growth.pct, -100);

// 7) الجدول: بحث بالعربية، ترتيب، تصدير بلا أسماء زبائن
res = S.analyze({ items, stock, unitMode: "unit2", cur, prev, last30, p });
assert.equal(S.search(res.items, "اوسكار").length, 2, "همزات مُطبّعة + اسم المجموعة");
assert.deepEqual(S.sortRows(res.groups, "cur").map((x) => x.groupKey)[0], "10");
assert.equal(S.sortRows(res.items, "growth")[0].itemKey, "B", "مبيعات جديدة أعلى الترتيب");
const xl = S.exportTable(res.groups, { level: "group" });
assert.equal(xl[0].length, 10); assert.equal(xl.length, res.groups.length + 1);
assert.ok(!JSON.stringify(xl).match(/customer|زبون/i));

console.log("✅ محرك تحليل المبيعات: الفترات والنمو والوحدات والمجموعات والمخزون والاتجاه سليمة");
