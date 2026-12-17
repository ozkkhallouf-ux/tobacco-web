// ============================================================================
// فحص المشروع 2 — امتثال المبيعات وسلامة الأسعار (src/control-sales-compliance.js).
// كل الأسطر والأسماء والمبالغ وهمية؛ لا شبكة ولا بيانات إنتاج.
// ============================================================================
import assert from "node:assert/strict";
import "../src/control-core.js";
import "../src/control-sales-compliance.js";

const sc = globalThis.ozkControlSalesCompliance;
const results = [];
let failed = 0;
function test(name, fn) {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.stack || e}`); }
}

// سعر جملة المادة 100 تغيّر من 10 إلى 11 يوم 2026-12-10؛ المفرق 12 ثابت. المادة 200 بلا سعر معتمد.
const CONFIG = {
  approvedPrices: {
    100: { wholesale: [{ from: "2026-12-01", price: 10 }, { from: "2026-12-10", price: 11 }], retail: [{ from: "2026-12-01", price: 12 }] }
  },
  priceObservedSince: "2026-12-01",
  fxRates: [{ from: "", sypPerUsd: 15500 }, { from: "2026-12-12", sypPerUsd: 15700 }]
};
let seq = 0;
const line = (extra = {}) => ({
  docKey: `invoice:${extra.doc || 1}`, lineId: String(++seq), number: String(extra.doc || 1), date: "2026-12-14", kind: "sale", channel: "wholesale",
  partyId: "P1", partyName: "زبون وهمي", itemId: "100", itemName: "مادة وهمية", groupId: "G1", groupName: "مجموعة وهمية",
  unit2Factor: 10, qty: 5, bonus: 0, price: 11, currency: "USD", rate: 1, lineGross: 55, headDiscountShare: 0, unitCostUsd: 8, posted: true,
  ...extra
});
const run = (lines, config = CONFIG) => sc.evaluateLines(lines, config);
const types = (r) => r.findings.filter((f) => f.type !== "missing_cost").map((f) => `${f.type}:${f.classification}`).sort();

test("سعر مطابق للمعتمد الساري ⇒ لا مخالفة", () => {
  assert.deepEqual(types(run([line()])), []);
});

test("التقريب ضمن السماحية ⇒ لا مخالفة (11.0049 مقابل 11)", () => {
  assert.deepEqual(types(run([line({ price: 11.0049 })])), []);
});

test("أقل من المعتمد: مؤكد، الأثر = (الفعلي − المعتمد) × الكمية", () => {
  const r = run([line({ price: 10.5 })]);
  assert.deepEqual(types(r), ["below_approved:confirmed"]);
  const f = r.findings.find((x) => x.type === "below_approved");
  assert.equal(f.impactUsd, -2.5);
  assert.equal(f.expectedUnitUsd, 11);
  assert.equal(f.deviationPct, -4.55);
});

test("أعلى من المعتمد ⇒ مخالفة بأثر موجب", () => {
  const f = run([line({ price: 12.5 })]).findings.find((x) => x.type === "above_approved");
  assert.equal(f.classification, "confirmed");
  assert.equal(f.impactUsd, 7.5);
});

test("السعر التاريخي: بيع يوم 12-05 بسعر 10 مطابق للمعتمد يومها (لا مخالفة رغم تغيّره لاحقاً)", () => {
  assert.deepEqual(types(run([line({ date: "2026-12-05", price: 10 })])), []);
});

test("يوم تغيير السعر نفسه: كلا السعرين مقبول (لا وقت في السجل)", () => {
  assert.deepEqual(types(run([line({ date: "2026-12-10", price: 10 })])), []);
  assert.deepEqual(types(run([line({ date: "2026-12-10", price: 11 })])), []);
});

test("سعر قديم بعد تغيير المعتمد ⇒ stale_price مؤكد", () => {
  const r = run([line({ date: "2026-12-14", price: 10 })]);
  assert.deepEqual(types(r), ["stale_price:confirmed"]);
  assert.equal(r.findings[0].impactUsd, -5);
});

test("بيع قبل بداية سجل الأسعار ⇒ الحكم «محتمل» لا «مؤكد»", () => {
  const r = run([line({ date: "2026-11-20", price: 9 })]);
  assert.deepEqual(types(r), ["below_approved:possible"]);
});

test("سعر صفري بكمية موجبة ⇒ مؤكد بأثر −المعتمد×الكمية؛ البونص في حقله لا يُحسب مخالفة", () => {
  const r = run([line({ price: 0 })]);
  assert.deepEqual(types(r), ["zero_price:confirmed"]);
  assert.equal(r.findings.find((f) => f.type === "zero_price").impactUsd, -55);
  assert.deepEqual(types(run([line({ bonus: 3 })])), []);
});

test("تحت الكلفة وقت البيع (صافي بعد الحسم) ⇒ مؤكد، ولو كان السعر مطابقاً للمعتمد", () => {
  const r = run([line({ unitCostUsd: 11.5 })]);
  assert.deepEqual(types(r), ["below_cost:confirmed"]);
  assert.equal(r.findings[0].impactUsd, -2.5);
});

test("كلفة غائبة ⇒ لا حكم بالكلفة (missing_cost معلومة فقط) ولا مخالفة مختلقة", () => {
  const r = run([line({ unitCostUsd: null })]);
  assert.deepEqual(types(r), []);
  assert.equal(r.findings.filter((f) => f.type === "missing_cost").length, 1);
  assert.equal(r.summary.total, 0);
  assert.equal(r.summary.missingCostLines, 1);
});

test("حسم غير معتاد (10% > 5%) ⇒ تحتاج مراجعة", () => {
  const r = run([line({ headDiscountShare: 5.5 })]);
  assert.ok(types(r).includes("unusual_discount:needs_review"));
});

test("خطأ معامل الكرتونة: سعر الكرتونة على الوحدة ⇒ unit_factor_error لا «أعلى من المعتمد»", () => {
  const r = run([line({ price: 110, qty: 1 })]);
  assert.deepEqual(types(r), ["unit_factor_error:confirmed"]);
  assert.equal(r.findings[0].impactUsd, 99);
});

test("جملة بسعر المفرق ⇒ channel_misuse محتمل", () => {
  const r = run([line({ price: 12 })]);
  assert.deepEqual(types(r), ["channel_misuse:possible"]);
});

test("مادة بلا سعر معتمد ⇒ بيانات غير كافية، لا مخالفة", () => {
  const r = run([line({ itemId: "200" })]);
  assert.deepEqual(types(r), ["missing_approved_price:insufficient_data"]);
  assert.equal(r.summary.confirmedImpactUsd, 0);
});

test("فاتورة بالليرة: السعر يُحوَّل بسعر الفاتورة؛ سعر صرف مطابق ⇒ لا مخالفة", () => {
  const r = run([line({ currency: "SYP", rate: 1 / 15700, price: 11 * 15700, channel: "wholesale" })]);
  assert.deepEqual(types(r), []);
});

test("فاتورة بالليرة بسعر صرف مخالف ⇒ fx_mismatch مؤكد مرة واحدة للفاتورة، بأثر بالدولار", () => {
  const lines = [1, 2].map(() => line({ doc: 7, currency: "SYP", rate: 1 / 15000, price: 11 * 15000 }));
  const r = run(lines);
  const fx = r.findings.filter((f) => f.type === "fx_mismatch");
  assert.equal(fx.length, 1);
  assert.equal(fx[0].classification, "confirmed");
  assert.equal(fx[0].expectedUnitUsd, 15700);
  // 2 × 5 × 165,000 = 1,650,000 ل.س؛ بسعر الفاتورة 110$ وبالمعتمد 105.10$
  assert.equal(fx[0].impactUsd, 4.9);
});

test("يوم تغيّر سعر الصرف: السعران مقبولان", () => {
  const r = run([line({ date: "2026-12-12", currency: "SYP", rate: 1 / 15500, price: 11 * 15500 })]);
  assert.deepEqual(types(r).filter((t) => t.startsWith("fx_")), []);
});

test("المرتجعات خارج فحص السعر (لا مخالفة على سطر مرتجع)", () => {
  assert.deepEqual(types(run([line({ kind: "sale_return", price: 1 })])), []);
});

test("مفتاح المخالفة ثابت عبر التشغيلات ومستقل عن الترتيب (لا تكرار عند إعادة التشغيل)", () => {
  const a = line({ price: 10.5, lineId: "X1" });
  const b = line({ price: 0, lineId: "X2", doc: 2 });
  const k1 = run([a, b]).findings.map((f) => f.findingKey).sort();
  const k2 = run([b, a]).findings.map((f) => f.findingKey).sort();
  assert.deepEqual(k1, k2);
  assert.ok(k1.every((k) => /^[0-9a-f]{64}$/.test(k)));
  // سطر مكرر في المدخلات لا يولّد مخالفتين
  assert.equal(run([a, a]).findings.filter((f) => f.type === "below_approved").length, 1);
});

test("التكرار: نفس المخالفة على نفس المادة والزبون 3 مرات خلال 30 يوماً ⇒ recurring", () => {
  const r = run(["2026-12-11", "2026-12-12", "2026-12-14"].map((d, i) => line({ date: d, price: 10.5, doc: 30 + i })));
  const below = r.findings.filter((f) => f.type === "below_approved");
  assert.equal(below.length, 3);
  assert.equal(below.filter((f) => f.recurring).length, 1);
  assert.equal(r.summary.recurring, 1);
});

test("التجميع: باليوم والأسبوع والشهر والزبون والمادة والمجموعة؛ الأثر يجمع المؤكد والمحتمل فقط", () => {
  const r = run([line({ price: 10.5 }), line({ price: 9, doc: 2, date: "2026-11-20", partyId: "P2" }), line({ itemId: "200", doc: 3 })]);
  const s = r.summary;
  assert.equal(s.byParty.find((x) => x.key === "P1").lossUsd, -2.5);
  assert.equal(s.byItem.find((x) => x.key === "100").count, 2);
  assert.ok(s.byWeek.length >= 1 && s.byMonth.length === 2);
  assert.equal(s.confirmedImpactUsd, -2.5);
  assert.equal(s.possibleImpactUsd, -5);
  assert.deepEqual(s.byActor, []);
  assert.equal(s.actorAvailable, false);
});

test("أثر بلا عدّ مزدوج: سطر تحت الكلفة وتحت المعتمد معاً ⇒ المخالفتان للمراجعة، والأثر = الأسوأ لا المجموع", () => {
  const cfg = { ...CONFIG, approvedPrices: { ...CONFIG.approvedPrices, 300: { wholesale: [{ from: "2026-11-01", price: 10 }], retail: [{ from: "2026-11-01", price: 12 }] } } };
  // 10 وحدات بسعر 5، كلفة 8، معتمد 10: تحت الكلفة −30، تحت المعتمد −50 ⇒ البيع بالمعتمد يحسّن الربح 50 لا 80.
  const r = run([line({ itemId: "300", qty: 10, price: 5, unitCostUsd: 8, lineGross: 50 })], cfg);
  assert.deepEqual(types(r), ["below_approved:confirmed", "below_cost:confirmed"]);
  assert.equal(r.summary.confirmedImpactUsd, -50);
  assert.equal(r.summary.byParty.find((x) => x.key === "P1").lossUsd, -50);
  assert.equal(r.summary.byItem.find((x) => x.key === "300").impactUsd, -50);
  // مؤكد ومحتمل على السطر نفسه (بيع قبل بداية سجل الأسعار): المحتمل = الزيادة فوق المؤكد فقط.
  const m = run([line({ itemId: "300", qty: 10, price: 5, unitCostUsd: 8, lineGross: 50, date: "2026-11-20" })], cfg);
  assert.deepEqual(types(m), ["below_approved:possible", "below_cost:confirmed"]);
  assert.equal(m.summary.confirmedImpactUsd, -30);
  assert.equal(m.summary.possibleImpactUsd, -20);
  // سطران مختلفان يُجمعان كما هما.
  const two = run([line({ price: 10.5 }), line({ price: 10.5 })]);
  assert.equal(two.summary.confirmedImpactUsd, -5);
});

test("لا ادعاء موظف: كل مخالفة actor = null بدليل not_available_in_source", () => {
  const r = run([line({ price: 10.5 })]);
  assert.ok(r.findings.every((f) => f.actor === null && f.actorEvidence === "not_available_in_source"));
});

test("سجل الأسعار من الأرصاد: يسجّل التغيّر فقط", () => {
  let h = sc.updatePriceHistory({}, [{ itemId: "100", wholesale: 10, retail: 12 }], "2026-12-01T08:00:00Z");
  h = sc.updatePriceHistory(h, [{ itemId: "100", wholesale: 10, retail: 12 }], "2026-12-02T08:00:00Z");
  h = sc.updatePriceHistory(h, [{ itemId: "100", wholesale: 11, retail: 12 }], "2026-12-10T08:00:00Z");
  assert.deepEqual(h["100"].wholesale, [{ from: "2026-12-01", price: 10 }, { from: "2026-12-10", price: 11 }]);
  assert.equal(h["100"].retail.length, 1);
});

test("فاتورة غير مرحّلة: المخالفة تبقى للمراجعة لكن خارج الأثر المحقَّق (Codex P1)", () => {
  // 1,000 وحدة بسعر صفر مقابل معتمد 11 في مسودة، وسطر مرحّل تحت المعتمد بـ2.5$.
  const r = run([line({ doc: 77, qty: 1000, price: 0, posted: false }), line({ doc: 78, price: 10.5 })]);
  const draft = r.findings.find((f) => f.type === "zero_price");
  assert.equal(draft.classification, "confirmed");
  assert.equal(draft.posted, false);
  assert.equal(draft.impactUsd, -11000);
  assert.equal(r.summary.confirmedImpactUsd, -2.5);
  assert.equal(r.summary.unpostedFindings, 1);
  assert.equal(r.summary.unpostedImpactUsd, -11000);
  assert.equal(r.summary.byParty[0].impactUsd, -2.5);
  assert.equal(sc.countedImpacts(r.findings).get(draft), 0);
});

test("الأداء: 100,000 سطر أقل من 5 ثوانٍ", () => {
  const many = [];
  for (let i = 0; i < 100000; i += 1) many.push(line({ doc: i % 9000, price: i % 7 === 0 ? 10.5 : 11, partyId: `P${i % 300}` }));
  const t = Date.now();
  const r = run(many);
  assert.ok(r.ok);
  assert.ok(Date.now() - t < 5000, `استغرق ${Date.now() - t}ms`);
});

test("حد المدخلات: أكثر من maxLines ⇒ رفض صريح لا نتيجة ناقصة", () => {
  const r = sc.evaluateLines([line(), line()], { ...CONFIG, tolerances: { maxLines: 1 } });
  assert.equal(r.ok, false);
  assert.equal(r.error, "too_many_lines");
});

test("مخالفة عالية بأثر صغير ⇒ «متوسطة» فلا تدخل طابور التنبيهات؛ الأثر الكبير يبقى «عالياً» والحد قابل للضبط", () => {
  const small = run([line({ unitCostUsd: 11.5 })]).findings.find((f) => f.type === "below_cost");
  assert.equal(small.impactUsd, -2.5);
  assert.equal(small.severity, "medium");
  assert.equal(small.classification, "confirmed");
  const big = run([line({ qty: 50, lineGross: 550, unitCostUsd: 11.5 })]).findings.find((f) => f.type === "below_cost");
  assert.equal(big.impactUsd, -25);
  assert.equal(big.severity, "high");
  const zero = run([line({ price: 0, lineGross: 0 })]).findings.find((f) => f.type === "zero_price");
  assert.equal(zero.severity, "high", "سعر صفري بأثر 55$ يبقى عالياً");
  const strict = run([line({ unitCostUsd: 11.5 })], { ...CONFIG, tolerances: { highMinImpactUsd: 0 } }).findings.find((f) => f.type === "below_cost");
  assert.equal(strict.severity, "high", "الحد 0 يعيد السلوك السابق");
});

console.log("فحص امتثال المبيعات وسلامة الأسعار:");
console.log(results.join("\n"));
if (failed) { console.error(`\n${failed} فحص فشل.`); process.exit(1); }
console.log("✅ كل فحوص امتثال المبيعات نجحت");
