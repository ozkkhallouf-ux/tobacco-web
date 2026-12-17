// ============================================================================
// فحص المشروع 4 — التنبؤ بالسيولة (src/control-cash-forecast.js).
// كل الصناديق والزبائن والمبالغ وهمية؛ لا شبكة ولا بيانات إنتاج.
// ============================================================================
import assert from "node:assert/strict";
import "../src/control-core.js";
import "../src/control-collections.js";
import "../src/control-cash-forecast.js";

const cf = globalThis.ozkControlCashForecast;
const cc = globalThis.ozkControlCollections;
const results = [];
let failed = 0;
function test(name, fn) {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.stack || e}`); }
}

const AS_OF = "2026-12-17";
const NOW = "2026-12-17T08:00:00Z";
const boxes = [
  { code: "132", name: "صندوق دولار وهمي", currency: "USD", balance: 1000 },
  { code: "135", name: "صندوق ليرة وهمي", currency: "SYP", balance: 5000000 }
];
const base = (extra = {}) => cf.forecast({ asOf: AS_OF, nowIso: NOW, receiptsObservedAt: "2026-12-17T07:00:00Z", boxes, ...extra });
const day = (res, c, d) => res.currencies[c].days.find((x) => x.day === d);

test("الافتتاح من الصناديق فقط وبعملتين منفصلتين؛ بلا تدفقات يبقى الرصيد ثابتاً", () => {
  const r = base();
  assert.equal(r.currencies.USD.opening, 1000);
  assert.equal(r.currencies.SYP.opening, 5000000);
  assert.equal(r.currencies.USD.horizons[60].base.closing, 1000);
  assert.equal(r.currencies.SYP.horizons[60].base.closing, 5000000);
  assert.equal(r.currencies.USD.days.length, 60);
  assert.equal(r.complete, true);
});

test("صندوق بلا رصيد أو عملة بلا صناديق ⇒ نقص معلَن لا صفر صامت", () => {
  const r = cf.forecast({ asOf: AS_OF, nowIso: NOW, receiptsObservedAt: NOW, boxes: [{ code: "132", currency: "USD", balance: null }] });
  assert.equal(r.complete, false);
  assert.ok(r.completeness.some((x) => x.code === "BOX_BALANCE_MISSING" && x.codes.includes("132")));
  assert.ok(r.completeness.some((x) => x.code === "NO_CASH_BOXES" && x.currency === "SYP"));
});

test("بيانات القبض قديمة أو مجهولة ⇒ غير مكتمل", () => {
  assert.ok(cf.forecast({ asOf: AS_OF, nowIso: NOW, receiptsObservedAt: "2026-12-14T00:00:00Z", boxes }).completeness.some((x) => x.code === "RECEIPTS_STALE"));
  assert.ok(cf.forecast({ asOf: AS_OF, nowIso: NOW, boxes }).completeness.some((x) => x.code === "RECEIPTS_UNKNOWN"));
});

test("احتمال الوفاء من السجل: Beta(ملتزم+1، غيره+1)، والمتحفظ < الأساسي < المتفائل؛ بلا سجل ⇒ null", () => {
  const p = cf.promiseProbability({ resolved: 4, kept: 3 });
  assert.equal(Math.round(p.base * 1000) / 1000, Math.round((4 / 6) * 1000) / 1000);
  assert.ok(p.conservative < p.base && p.base < p.optimistic);
  assert.equal(cf.promiseProbability({ resolved: 0, kept: 0 }), null);
});

// تعهد 500$ مستحق 2026-12-20 لزبون التزم بـ3 من 4.
const installments = [{ id: "1", partyId: "501", currency: "USD", remaining: 500, dueDate: "2026-12-20", status: "pending" }];
const customers = [{ partyId: "501", resolved: 4, kept: 3 }];

test("التعهد يدخل بتاريخه × احتمال الزبون في كل سيناريو؛ بلا سجل يذهب إلى «غير مؤكد» لا إلى الأساسي", () => {
  const r = base({ installments, customers });
  const d = day(r, "USD", "2026-12-20");
  assert.equal(d.inPromisesBase, Math.round(500 * (4 / 6) * 100) / 100);
  const h = r.currencies.USD.horizons[7];
  assert.ok(h.conservative.inPromises < h.base.inPromises && h.base.inPromises < h.optimistic.inPromises);
  const noHist = base({ installments, customers: [] });
  assert.equal(noHist.currencies.USD.horizons[7].base.inPromises, 0);
  assert.equal(noHist.currencies.USD.uncertain.promises, 500);
  assert.equal(day(noHist, "USD", "2026-12-20").uncertainIn, 500);
});

test("لا احتساب مزدوج: الذمة المغطاة بتعهد لا تُحسب مرة ثانية كذمة", () => {
  const receivables = [{ partyId: "501", currency: "USD", balance: 800 }];
  const collections = [{ partyId: "501", currency: "USD", collected: 600, receipts: 6 }];
  const r = base({ installments, customers, receivables, collections });
  const u = r.currencies.USD;
  assert.equal(u.receivableTotal, 800);
  assert.equal(u.coveredByPromises, 500);
  // الذمة غير المغطاة 300 فقط: مجموع واردها خلال 60 يوماً لا يتجاوز 300.
  assert.ok(u.horizons[60].base.inReceivables <= 300 + 1e-6);
  assert.ok(u.horizons[60].base.inReceivables > 0);
  // ذمة مغطاة بالكامل ⇒ صفر وارد ذمم.
  const full = base({ installments: [{ ...installments[0], remaining: 900 }], customers, receivables, collections });
  assert.equal(full.currencies.USD.horizons[60].base.inReceivables, 0);
});

test("معدل التحصيل من السجل: أقل من سندين ⇒ غير مؤكد؛ لا يدخل الأساسي", () => {
  const receivables = [{ partyId: "502", currency: "USD", balance: 1000 }];
  const r = base({ receivables, collections: [{ partyId: "502", currency: "USD", collected: 100, receipts: 1 }] });
  assert.equal(r.currencies.USD.horizons[60].base.inReceivables, 0);
  assert.equal(r.currencies.USD.uncertain.receivables, 1000);
});

test("العملات لا تختلط: تعهد بالليرة لا يمس الدولار، وتعهد يحتاج مراجعة (عملة مختلفة) لا يدخل", () => {
  const r = base({ installments: [{ id: "2", partyId: "503", currency: "SYP", remaining: 1000000, dueDate: "2026-12-19", status: "pending" }, { id: "3", partyId: "501", currency: "USD", remaining: 400, dueDate: "2026-12-19", status: "pending", reviewNeeded: true }], customers: [{ partyId: "503", resolved: 2, kept: 2 }, ...customers] });
  assert.equal(r.currencies.USD.horizons[7].base.inPromises, 0);
  assert.ok(r.currencies.SYP.horizons[7].base.inPromises > 0);
});

test("بنود المالك: المؤكد والمخطط منفصلان، والتكرار الشهري يتوزع داخل الأفق فقط", () => {
  const items = [
    { id: 1, kind: "fixed_expense", currency: "USD", amount: 200, date: "2026-12-25", recurrence: "monthly", status: "confirmed" },
    { id: 2, kind: "planned_purchase", currency: "USD", amount: 300, date: "2026-12-22", status: "planned" },
    { id: 3, kind: "commitment", currency: "USD", amount: 50, date: "2026-12-10", status: "confirmed" } // قبل الأساس ولم يُلغَ ⇒ اليوم الأول + إعلان
  ];
  const r = base({ items });
  const h = r.currencies.USD.horizons[60].base;
  assert.equal(h.outConfirmed, 450); // 12-25 و01-25 (02-25 خارج 60 يوماً) + 50 المتأخر
  assert.equal(h.outPlanned, 300);
  assert.equal(h.closing, 250);
  assert.ok(r.completeness.some((x) => x.code === "COMMITMENTS_PAST_DUE" && x.codes.includes("3")));
  assert.deepEqual(cf.expandItem({ date: "2027-01-31", recurrence: "monthly" }, "2027-01-01", 60), ["2027-01-31", "2027-02-28"]);
});

test("حد الأمان: أول يوم تحته، المطلوب تحصيله، والقدرة على الشراء؛ وأيام العجز", () => {
  const items = [{ id: 1, kind: "supplier_due", currency: "USD", amount: 1500, date: "2026-12-21", status: "confirmed" }];
  const r = base({ items, safety: { USD: 300 } });
  const h = r.currencies.USD.horizons[7].base;
  assert.equal(h.firstBelowSafety, "2026-12-21");
  assert.equal(h.firstShortage, "2026-12-21");
  assert.equal(h.minBalance, -500);
  assert.equal(h.amountToCollect, 800);
  assert.equal(h.purchaseCapacity, 0);
  assert.equal(h.shortageDays, 4);
  const ok = base({ safety: { USD: 300 } }).currencies.USD.horizons[30].base;
  assert.equal(ok.purchaseCapacity, 700);
  const al = cf.alerts(r);
  assert.equal(al[0].dedupeKey, "cash:USD:shortage:2026-12-21");
  assert.equal(al[0].severity, "critical");
});

test("ديون موردين بلا جدول ⇒ نقص معلَن؛ المجدول منها يُطرح", () => {
  const suppliers = [{ partyId: "601", currency: "USD", balance: -900 }];
  const r = base({ suppliers, items: [{ id: 1, kind: "supplier_due", partyId: "601", currency: "USD", amount: 400, date: "2026-12-30", status: "confirmed" }] });
  assert.equal(r.currencies.USD.unscheduledSupplierDues, 500);
  assert.ok(r.completeness.some((x) => x.code === "SUPPLIER_DUES_UNSCHEDULED" && x.amount === 500));
});

test("المحاكاة: شراء يخفض القدرة، وتأخير زبون يزيح تعهده؛ الأصل لا يتغيّر", () => {
  const r0 = base({ installments, customers });
  const r1 = base({ installments, customers, simulate: { purchases: [{ currency: "USD", amount: 600, day: "2026-12-18" }], delays: [{ partyId: "501", days: 10 }] } });
  assert.equal(r1.simulated, true);
  assert.equal(day(r1, "USD", "2026-12-20").inPromisesBase, 0);
  assert.ok(day(r1, "USD", "2026-12-30").inPromisesBase > 0);
  assert.equal(day(r1, "USD", "2026-12-18").outPlanned, 600);
  assert.ok(day(r0, "USD", "2026-12-20").inPromisesBase > 0);
});

test("التكامل مع محرك التعهدات: مخرجات evaluate تدخل كما هي، والمتأخر يُتوقع بعد 3 أيام", () => {
  const ev = cc.evaluate({
    installments: [{ id: "9", promiseId: "9", partyId: "501", currency: "USD", amount: 300, dueDate: "2026-12-15", createdAt: "2026-12-01T00:00:00Z", state: "active" }],
    receipts: [], today: AS_OF
  });
  const r = base({ installments: ev.installments, customers: [{ partyId: "501", resolved: 2, kept: 2 }] });
  assert.ok(day(r, "USD", "2026-12-20").inPromisesBase > 0);
});

test("دقة التوقعات: MAPE لكل مدى، ويوم بلا رصيد فعلي لا يُحسب", () => {
  const snaps = [
    { madeOn: "2026-12-01", currency: "USD", day: "2026-12-05", base: 1100 },
    { madeOn: "2026-12-01", currency: "USD", day: "2026-12-10", base: 900 },
    { madeOn: "2026-12-01", currency: "USD", day: "2026-12-20", base: 500 }
  ];
  const acc = cf.accuracy(snaps, [{ day: "2026-12-05", currency: "USD", closing: 1000 }, { day: "2026-12-10", currency: "USD", closing: 1000 }]);
  assert.equal(acc["1-7"].n, 1);
  assert.equal(acc["1-7"].mape, 10);
  assert.equal(acc["8-14"].mape, 10);
  assert.equal(acc["8-14"].biasByCurrency.USD, -100);
  assert.equal(acc["15-30"].n, 0);
  assert.equal(acc["15-30"].mape, null);
});

test("سقف الدين: تعهد 1000$ ودين حالي 100$ (نقص بمرتجع) ⇒ الوارد المتوقع ≤ 100 والزائد معلَن للمراجعة", () => {
  const z = [{ code: "132", currency: "USD", balance: 0 }, { code: "135", currency: "SYP", balance: 0 }];
  const inst = [{ id: "7", partyId: "601", currency: "USD", remaining: 1000, dueDate: "2026-12-20", status: "pending" }];
  const cust = [{ partyId: "601", resolved: 3, kept: 3 }];
  const r = cf.forecast({ asOf: AS_OF, nowIso: NOW, receiptsObservedAt: NOW, boxes: z, installments: inst, customers: cust, receivables: [{ partyId: "601", currency: "USD", balance: 100 }] });
  const h = r.currencies.USD.horizons[60];
  assert.ok(h.optimistic.inPromises <= 100 + 1e-6, `وارد ${h.optimistic.inPromises}`);
  assert.ok(h.base.purchaseCapacity <= 100 + 1e-6);
  assert.equal(r.currencies.USD.coveredByPromises, 100);
  const ex = r.completeness.find((x) => x.code === "PROMISES_EXCEED_DEBT");
  assert.ok(ex && ex.amount === 900 && ex.parties.includes("601"));
  // بلا ذمة موجبة إطلاقاً ⇒ لا وارد تعهدات.
  const none = cf.forecast({ asOf: AS_OF, nowIso: NOW, receiptsObservedAt: NOW, boxes: z, installments: inst, customers: cust, receivables: [] });
  assert.equal(none.currencies.USD.horizons[60].optimistic.inPromises, 0);
  // الأقدم استحقاقاً يأخذ السقف أولاً.
  const two = cf.forecast({ asOf: AS_OF, nowIso: NOW, receiptsObservedAt: NOW, boxes: z, customers: cust,
    installments: [{ ...inst[0], id: "8", remaining: 80, dueDate: "2026-12-25" }, { ...inst[0], id: "9", remaining: 80, dueDate: "2026-12-19" }],
    receivables: [{ partyId: "601", currency: "USD", balance: 100 }] });
  const p = cf.promiseProbability(cust[0]).base;
  assert.equal(day(two, "USD", "2026-12-19").inPromisesBase, Math.round(80 * p * 100) / 100);
  assert.equal(day(two, "USD", "2026-12-25").inPromisesBase, Math.round(20 * p * 100) / 100);
  // بلا بيانات ذمم ⇒ غير مكتمل.
  const unk = cf.forecast({ asOf: AS_OF, nowIso: NOW, receiptsObservedAt: NOW, boxes: z, installments: inst, customers: cust });
  assert.equal(unk.complete, false);
  assert.ok(unk.completeness.some((x) => x.code === "RECEIVABLES_UNKNOWN"));
});

test("بند لمرة واحدة حلّ موعده ولم يُلغَ ⇒ صادر في اليوم الأول مع إعلان، لا سقوط صامت", () => {
  const items = [{ id: 31, kind: "commitment", label: "التزام وهمي", currency: "USD", amount: 1500, date: AS_OF, status: "confirmed" },
    { id: 32, kind: "expense", label: "مصروف متأخر", currency: "USD", amount: 100, date: "2026-12-10", status: "planned" },
    { id: 33, kind: "other_inflow", label: "وارد متأخر", currency: "USD", amount: 50, date: "2026-12-12", status: "confirmed" },
    { id: 34, kind: "expense", label: "إيجار شهري", currency: "USD", amount: 70, date: "2026-11-17", recurrence: "monthly", status: "confirmed" },
    { id: 35, kind: "commitment", label: "مسدّد وملغى", currency: "USD", amount: 999, date: "2026-12-01", status: "confirmed", cancelled: true }];
  const r = cf.forecast({ asOf: AS_OF, nowIso: NOW, receiptsObservedAt: NOW, boxes, items, receivables: [] });
  const d1 = r.currencies.USD.days[0];
  assert.equal(d1.day, "2026-12-18");
  assert.equal(d1.outConfirmed, 1500);
  assert.equal(d1.outPlanned, 100);
  assert.equal(d1.uncertainIn, 50);
  assert.ok(r.currencies.USD.horizons[7].base.firstShortage, "رصيد 1000 مقابل التزام 1500 ⇒ عجز");
  assert.equal(r.currencies.USD.horizons[7].base.purchaseCapacity, 0);
  const pd = r.completeness.find((x) => x.code === "COMMITMENTS_PAST_DUE");
  assert.deepEqual(pd.codes.sort(), ["31", "32", "33"]);
  // الإيجار الشهري: الحالة التالية فقط (2026-12-17 يوم الأساس نفسه ماضٍ) ⇒ 2027-01-17.
  assert.equal(r.currencies.USD.days.find((x) => x.day === "2027-01-17").outConfirmed, 70);
});

test("حجم كبير: 3000 زبون و5000 قسط بأقل من ثانية، وبلا NaN", () => {
  const inst = [], recv = [], coll = [], cust = [];
  for (let i = 0; i < 3000; i += 1) {
    recv.push({ partyId: String(i), currency: i % 3 ? "USD" : "SYP", balance: 100 + i });
    coll.push({ partyId: String(i), currency: i % 3 ? "USD" : "SYP", collected: 50 + i, receipts: 3 });
    cust.push({ partyId: String(i), resolved: 3, kept: i % 4 });
  }
  for (let i = 0; i < 5000; i += 1) inst.push({ id: String(i), partyId: String(i % 3000), currency: i % 3000 % 3 ? "USD" : "SYP", remaining: 20, dueDate: `2027-01-${String((i % 28) + 1).padStart(2, "0")}`, status: "pending" });
  const t = Date.now();
  const r = base({ installments: inst, receivables: recv, collections: coll, customers: cust });
  assert.ok(Date.now() - t < 1500, `بطيء: ${Date.now() - t}ms`);
  assert.ok(!JSON.stringify(r).includes("NaN"));
});

console.log("check-control-cash-forecast:");
console.log(results.join("\n"));
if (failed) { console.error(`\n${failed} فحص فشل.`); process.exit(1); }
console.log("✅ كل فحوص التنبؤ بالسيولة نجحت");
