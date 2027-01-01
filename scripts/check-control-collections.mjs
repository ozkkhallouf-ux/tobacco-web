// ============================================================================
// فحص المشروع 3 — تعهدات السداد والتحصيل (src/control-collections.js).
// كل الزبائن والمبالغ وهمية؛ لا شبكة ولا بيانات إنتاج.
// ============================================================================
import assert from "node:assert/strict";
import "../src/control-core.js";
import "../src/control-collections.js";

const cc = globalThis.ozkControlCollections;
const results = [];
let failed = 0;
function test(name, fn) {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.stack || e}`); }
}

const inst = (id, extra = {}) => ({ id, promiseId: `p${id}`, partyId: "501", partyName: "زبون وهمي", currency: "USD", amount: 100, dueDate: "2026-12-10", createdAt: "2026-12-01T09:00:00Z", state: "active", ...extra });
const rec = (key, extra = {}) => ({ receiptKey: key, partyId: "501", date: "2026-12-09", currency: "USD", amount: 100, posted: true, ...extra });
const ev = (installments, receipts, today = "2026-12-12", options) => cc.evaluate({ installments, receipts, today, options });
const st = (r, id) => r.installments.find((i) => i.id === id);

test("سداد كامل قبل الموعد ⇒ fully_paid ملتزم، تأخير 0", () => {
  const r = ev([inst("1")], [rec("r1")]);
  assert.equal(st(r, "1").status, "fully_paid");
  assert.equal(st(r, "1").kept, true);
  assert.equal(st(r, "1").delayDays, 0);
});

test("سداد كامل بعد الموعد ⇒ مدفوع بالكامل لكنه غير ملتزم، وأيام التأخير صحيحة", () => {
  const r = ev([inst("1")], [rec("r1", { date: "2026-12-13" })], "2026-12-14");
  assert.equal(st(r, "1").status, "fully_paid");
  assert.equal(st(r, "1").kept, false);
  assert.equal(st(r, "1").delayDays, 3);
});

test("الحالات الزمنية: قيد الانتظار، يستحق اليوم، متأخر، غير ملتزم به بعد مهلة الكسر", () => {
  assert.equal(st(ev([inst("1")], [], "2026-12-05"), "1").status, "pending");
  assert.equal(st(ev([inst("1")], [], "2026-12-10"), "1").status, "due_today");
  assert.equal(st(ev([inst("1")], [], "2026-12-12"), "1").status, "overdue");
  const broken = st(ev([inst("1")], [], "2026-12-18"), "1");
  assert.equal(broken.status, "not_kept");
  assert.equal(broken.kept, false);
  assert.equal(broken.delayDays, 8);
});

test("سداد جزئي: partially_paid قبل الموعد، والمتبقي صحيح", () => {
  const i = st(ev([inst("1")], [rec("r1", { amount: 40 })], "2026-12-05"), "1");
  assert.equal(i.status, "partially_paid");
  assert.equal(i.paid, 40);
  assert.equal(i.remaining, 60);
});

test("أقساط متعددة: FIFO بالاستحقاق، والسند الواحد لا يُحتسب مرتين", () => {
  const r = ev([inst("1", { amount: 60 }), inst("2", { amount: 60, dueDate: "2026-12-20" })], [rec("r1", { amount: 100 })], "2026-12-12");
  assert.equal(st(r, "1").status, "fully_paid");
  assert.equal(st(r, "2").paid, 40);
  const total = r.installments.reduce((a, i) => a + i.paid, 0);
  assert.equal(total, 100, "مجموع المخصص = قيمة السند لا أكثر");
  // تكرار السند نفسه في المدخلات لا يضاعفه
  const dup = ev([inst("1", { amount: 60 }), inst("2", { amount: 60, dueDate: "2026-12-20" })], [rec("r1", { amount: 100 }), rec("r1", { amount: 100 })], "2026-12-12");
  assert.equal(dup.installments.reduce((a, i) => a + i.paid, 0), 100);
});

test("سند قبل إنشاء التعهد لا يسدّده؛ ما يفيض من السند «غير مرتبط»", () => {
  const r = ev([inst("1", { createdAt: "2026-12-08T09:00:00Z" })], [rec("r0", { date: "2026-12-05" }), rec("r1", { amount: 150, date: "2026-12-09" })]);
  assert.equal(st(r, "1").status, "fully_paid");
  assert.deepEqual(st(r, "1").allocations.map((a) => a.receiptKey), ["r1"]);
  const unlinked = Object.fromEntries(r.unlinkedReceipts.map((u) => [u.receiptKey, u.unallocated]));
  assert.equal(unlinked.r0, 100);
  assert.equal(unlinked.r1, 50);
});

test("لا مطابقة بين عملتين: سند دولار لا يسدد تعهداً بالليرة", () => {
  const r = ev([inst("1", { currency: "SYP", amount: 1500000 })], [rec("r1", { amount: 100 })], "2026-12-05");
  assert.equal(st(r, "1").paid, 0);
  assert.equal(st(r, "1").status, "pending");
});

test("فرق التقريب المقبول يتبع الليرة: 5000 قديمة = 50 جديدة، فلا يُعد نقص 4,000 ليرة جديدة سداداً", () => {
  const paid = (amount, got, y) => st(ev([inst("1", { currency: "SYP", amount, createdAt: `${y}-01-02T09:00:00Z`, dueDate: `${y}-01-10` })],
    [rec("r1", { currency: "SYP", amount: got, date: `${y}-01-05` })], `${y}-01-06`), "1").status;
  assert.equal(paid(1500000, 1496000, 2026), "fully_paid");
  assert.equal(paid(15000, 14960, 2027), "fully_paid");
  assert.equal(paid(15000, 11000, 2027), "partially_paid");
});

test("تعهد بعملة تخالف عملة حساب الزبون ⇒ تحتاج مراجعة بلا مطابقة آلية", () => {
  const r = ev([inst("1", { currency: "SYP", amount: 1500000, accountCurrency: "USD" })], [rec("r1", { currency: "SYP", amount: 1500000 })], "2026-12-05");
  assert.equal(st(r, "1").reviewNeeded, true);
  assert.equal(st(r, "1").paid, 0);
  assert.equal(r.priorities.needsReview.length, 1);
});

test("سند غير مرحّل لا يُحتسب، ويظهر «بانتظار الترحيل»", () => {
  const i = st(ev([inst("1")], [rec("r1", { posted: false })], "2026-12-05"), "1");
  assert.equal(i.paid, 0);
  assert.equal(i.pendingPostingAmount, 100);
});

test("إعادة الجدولة والإلغاء: القديم يبقى بحالته ولا يأخذ تخصيصاً، والجديد يأخذه", () => {
  const r = ev([inst("1", { state: "rescheduled", rescheduledTo: "2" }), inst("2", { dueDate: "2026-12-20", createdAt: "2026-12-09T09:00:00Z" }), inst("3", { state: "cancelled" })], [rec("r1", { date: "2026-12-11" })], "2026-12-12");
  assert.equal(st(r, "1").status, "rescheduled");
  assert.equal(st(r, "1").dueDate, "2026-12-10", "الموعد السابق محفوظ");
  assert.equal(st(r, "1").paid, 0);
  assert.equal(st(r, "2").status, "fully_paid");
  assert.equal(st(r, "3").status, "cancelled");
  assert.equal(st(r, "3").remaining, 0);
});

test("إعادة جدولة قسط مدفوع جزئياً: المدفوع قبل الجدولة يبقى للبديل (المتبقي 60 لا 100) ولا يأخذه قسط آخر", () => {
  const A = inst("1", { dueDate: "2026-12-01", createdAt: "2026-11-20T09:00:00Z", state: "rescheduled", rescheduledTo: "3" });
  const B = inst("2", { dueDate: "2026-12-05", createdAt: "2026-11-20T09:00:00Z" });
  const A2 = inst("3", { dueDate: "2026-12-20", createdAt: "2026-12-02T09:00:00Z", rescheduledFrom: "1" });
  const r = ev([A, B, A2], [rec("r40", { date: "2026-11-28", amount: 40 })], "2026-12-10");
  assert.equal(st(r, "3").paid, 40);
  assert.equal(st(r, "3").remaining, 60);
  assert.equal(st(r, "3").status, "partially_paid");
  assert.equal(st(r, "2").paid, 0, "السند المدفوع للأصل لا يُعاد توزيعه على قسط آخر");
  assert.equal(st(r, "1").paid, 0);
  // سلسلة من جدولتين: البديل الثاني يرث الأصل نفسه.
  const A3 = inst("4", { dueDate: "2026-12-30", createdAt: "2026-12-09T09:00:00Z", rescheduledFrom: "3" });
  const r2 = ev([A, B, { ...A2, state: "rescheduled", rescheduledTo: "4" }, A3], [rec("r40", { date: "2026-11-28", amount: 40 })], "2026-12-10");
  assert.equal(st(r2, "4").remaining, 60);
  assert.equal(st(r2, "2").paid, 0);
});

test("التعهد ليس قبضاً: لا يولّد أي رقم رصيد أو قبض (المخرجات بلا balance)", () => {
  const r = ev([inst("1")], []);
  const text = JSON.stringify(r);
  assert.ok(!/balance/i.test(text));
  assert.equal(r.unlinkedReceipts.length, 0);
});

test("نسبة الالتزام التاريخية وترتيب الأسوأ (تقدير بيزي يمنع حكماً على قسط واحد)", () => {
  const items = [
    inst("a1", { partyId: "A", dueDate: "2026-11-01", createdAt: "2026-10-25" }), inst("a2", { partyId: "A", dueDate: "2026-11-10", createdAt: "2026-10-25" }),
    inst("b1", { partyId: "B", dueDate: "2026-11-01", createdAt: "2026-10-25" }), inst("b2", { partyId: "B", dueDate: "2026-11-10", createdAt: "2026-10-25" }),
    inst("c1", { partyId: "C", dueDate: "2026-11-01", createdAt: "2026-10-25" })
  ];
  const receipts = [rec("ra1", { partyId: "A", date: "2026-10-30" }), rec("ra2", { partyId: "A", date: "2026-11-09" }), rec("rb1", { partyId: "B", date: "2026-11-01" })];
  const r = ev(items, receipts, "2026-12-12");
  const c = Object.fromEntries(r.customers.map((x) => [x.partyId, x]));
  assert.equal(c.A.keepRate, 1);
  assert.equal(c.B.keepRate, 0.5);
  assert.equal(c.B.broken, 1);
  assert.equal(c.C.keepRate, 0);
  assert.equal(c.C.reliable, false);
  assert.equal(r.customers[0].partyId, "B", "الأسوأ الموثوق أولاً");
});

test("أولويات اليوم: المتأخر أولاً، ثم المستحق اليوم، ثم القادم خلال 7 أيام", () => {
  const r = ev([inst("1", { dueDate: "2026-12-08" }), inst("2", { dueDate: "2026-12-12" }), inst("3", { dueDate: "2026-12-15" }), inst("4", { dueDate: "2026-12-30" })], [], "2026-12-12");
  assert.deepEqual(r.priorities.overdue.map((i) => i.id), ["1"]);
  assert.deepEqual(r.priorities.dueToday.map((i) => i.id), ["2"]);
  assert.deepEqual(r.priorities.upcoming.map((i) => i.id), ["3"]);
});

test("التذكيرات: مفتاح ثابت لكل قسط وحالة (لا تكرار)، ولا تذكير للمدفوع أو الملغى", () => {
  const r = ev([inst("1", { dueDate: "2026-12-08" }), inst("2", { dueDate: "2026-12-12" }), inst("3", { state: "cancelled" }), inst("4", { dueDate: "2026-12-01", createdAt: "2026-11-20" })], [rec("r4", { date: "2026-11-30" })], "2026-12-12");
  const alerts = cc.reminderAlerts(r);
  assert.deepEqual(alerts.map((a) => a.dedupeKey).sort(), ["promise:1:overdue", "promise:2:due_today"]);
  assert.deepEqual(cc.reminderAlerts(r).map((a) => a.dedupeKey).sort(), alerts.map((a) => a.dedupeKey).sort());
});

test("مدخلات تالفة (مبلغ صفر، عملة مجهولة، معرّف مكرر) ⇒ رفض صريح لا نتيجة ناقصة", () => {
  assert.equal(ev([inst("1", { amount: 0 })], []).ok, false);
  assert.equal(ev([inst("1", { currency: "EUR" })], []).ok, false);
  assert.equal(ev([inst("1"), inst("1")], []).ok, false);
});

test("إشارات الحد الذكي استرشادية فقط", () => {
  const s = cc.customerSignals(ev([inst("1")], [rec("r1")]));
  assert.equal(s["501"].advisoryOnly, true);
  assert.equal(s["501"].keepRate, 1);
});

test("الأداء: 20,000 قسط و50,000 سند أقل من 3 ثوانٍ", () => {
  const items = [];
  const receipts = [];
  for (let i = 0; i < 20000; i += 1) items.push(inst(`i${i}`, { partyId: `P${i % 500}`, dueDate: `2026-12-${String(1 + (i % 28)).padStart(2, "0")}`, createdAt: "2026-11-01" }));
  for (let j = 0; j < 50000; j += 1) receipts.push(rec(`r${j}`, { partyId: `P${j % 500}`, amount: 37, date: `2026-12-${String(1 + (j % 28)).padStart(2, "0")}` }));
  const t = Date.now();
  const r = ev(items, receipts, "2026-12-29");
  assert.ok(r.ok);
  assert.ok(Date.now() - t < 3000, `استغرق ${Date.now() - t}ms`);
  // لا احتساب مزدوج على نطاق واسع: مجموع المخصص لكل سند ≤ قيمته
  const perReceipt = new Map();
  for (const i of r.installments) for (const a of i.allocations) perReceipt.set(a.receiptKey, (perReceipt.get(a.receiptKey) || 0) + a.amount);
  for (const v of perReceipt.values()) assert.ok(v <= 37 + 1e-6);
});

console.log("فحص تعهدات السداد والتحصيل:");
console.log(results.join("\n"));
if (failed) { console.error(`\n${failed} فحص فشل.`); process.exit(1); }
console.log("✅ كل فحوص تعهدات السداد نجحت");
