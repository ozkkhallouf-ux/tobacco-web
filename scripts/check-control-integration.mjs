// ============================================================================
// فحص التكامل بين مشاريع منظومة الرقابة (src/control-integration.js) فوق المحركات الخمسة.
// كل الزبائن والمبالغ وهمية؛ لا شبكة ولا بيانات إنتاج.
// ============================================================================
import assert from "node:assert/strict";
import "../src/control-core.js";
import "../src/control-collections.js";
import "../src/control-cash-forecast.js";
import "../src/control-profitability.js";
import "../src/control-integration.js";

const ig = globalThis.ozkControlIntegration;
const cc = globalThis.ozkControlCollections;
const cf = globalThis.ozkControlCashForecast;
const pf = globalThis.ozkControlProfitability;
const results = [];
let failed = 0;
function test(name, fn) {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.stack || e}`); }
}

const TODAY = "2026-12-17";
const NOW = "2026-12-17T08:00:00Z";
const inst = (id, extra = {}) => ({ id, promiseId: `p${id}`, partyId: "501", partyName: "زبون وهمي أ", currency: "USD", amount: 400, dueDate: "2026-12-12", createdAt: "2026-12-01T09:00:00Z", state: "active", ...extra });
const outboxRow = (key, extra = {}) => ({ dedupe_key: key, domain: "audit", severity: "high", title: `تنبيه ${key}`, body: "", ref: null, status: "pending", created_at: NOW, ...extra });

// سيناريو واحد يمرّ بالمحركات كلها: تعهد متأخر يمنع السيولة → عجز → تنبيه في الطابور والحساب معاً.
const promises = cc.evaluate({ installments: [inst("1", { dueDate: "2026-12-12" }), inst("2", { partyId: "502", partyName: "زبون وهمي ب", dueDate: TODAY, amount: 100 })], receipts: [], today: TODAY });
const cash = cf.forecast({
  asOf: TODAY, nowIso: NOW, receiptsObservedAt: NOW,
  boxes: [{ code: "132", currency: "USD", balance: 200 }, { code: "135", currency: "SYP", balance: 3000000 }],
  installments: promises.installments, customers: promises.customers,
  items: [{ id: 1, kind: "supplier_due", currency: "USD", amount: 900, date: "2026-12-20", status: "confirmed" }]
});
const promiseAlerts = cc.reminderAlerts(promises);
const cashAlerts = cf.alerts(cash);

test("السيناريو المشترك يولّد تنبيهات تعهدات وسيولة بمفاتيح الطابور نفسها", () => {
  assert.ok(promiseAlerts.some((a) => a.dedupeKey === "promise:1:overdue"));
  assert.ok(promiseAlerts.some((a) => a.dedupeKey === "promise:2:due_today"));
  assert.ok(cashAlerts.some((a) => /^cash:USD:shortage:2026-12-20$/.test(a.dedupeKey)), JSON.stringify(cashAlerts));
});

test("الأولويات الموحّدة: البند في الطابور والمحسوب الآن بند واحد بمصدرين وأعلى خطورة", () => {
  const outbox = [outboxRow("promise:1:overdue", { domain: "promises", severity: "low" }), outboxRow("ev:1", { severity: "critical" })];
  const list = ig.priorities({ outbox, computed: { promises: promiseAlerts, cash: cashAlerts } });
  const keys = list.map((x) => x.key);
  assert.equal(new Set(keys).size, keys.length, "لا تكرار");
  const p1 = list.find((x) => x.key === "promise:1:overdue");
  assert.deepEqual(p1.sources.sort(), ["live", "queue"]);
  assert.equal(p1.severity, "medium", "الأعلى بين الطابور (low) والحساب (medium)");
  assert.equal(p1.queueStatus, "pending");
  assert.equal(list[0].severity, "critical");
  for (let i = 1; i < list.length; i += 1) assert.ok(ig.SEVERITY_RANK[list[i - 1].severity] >= ig.SEVERITY_RANK[list[i].severity]);
});

test("ما أُرسل أو أُخمد ليس أولوية مفتوحة؛ مجال أو خطورة غريبة يُتجاهلان", () => {
  const list = ig.priorities({ outbox: [outboxRow("a", { status: "sent" }), outboxRow("b", { status: "suppressed" }), outboxRow("c", { domain: "hr" }), outboxRow("d", { severity: "urgent" })] });
  assert.equal(list.length, 0);
});

test("الترتيب حتمي: الخطورة ثم المجال ثم المفتاح، ولا يتأثر بترتيب المدخلات", () => {
  const a = [outboxRow("z", { domain: "cash", severity: "high" }), outboxRow("y", { domain: "audit", severity: "high" }), outboxRow("x", { domain: "audit", severity: "high" })];
  const k1 = ig.priorities({ outbox: a }).map((x) => x.key);
  const k2 = ig.priorities({ outbox: [...a].reverse() }).map((x) => x.key);
  assert.deepEqual(k1, ["x", "y", "z"]);
  assert.deepEqual(k1, k2);
});

// الربحية: زبونان، أحدهما مطابق للتقرير والآخر ناقص الكلفة.
let seq = 0;
const line = (extra = {}) => ({ docKey: `invoice:${++seq}`, lineId: String(seq), date: "2026-12-15", kind: "sale", channel: "wholesale",
  partyId: "501", partyName: "زبون وهمي أ", itemId: "11", itemName: "مادة وهمية", groupId: "1", groupName: "مجموعة وهمية",
  qty: 10, bonus: 0, price: 5, currency: "USD", rate: 1, lineGross: 50, headDiscountShare: 0, unitCostUsd: 4, posted: true, ...extra });

test("الربحية ناقصة أو لا تطابق التقرير ⇒ أولوية profit، والمخالفات المؤكدة ⇒ أولوية sales بالأثر", () => {
  const { facts } = pf.buildFacts([line(), line({ partyId: "502", unitCostUsd: null })]);
  const incomplete = pf.analyze(facts, { from: "2026-12-01", to: TODAY });
  const period = { from: "2026-12-01", to: TODAY };
  const l1 = ig.priorities({ profit: incomplete, period, sales: { confirmedImpactUsd: -250, total: 4, recurring: 1 } });
  assert.ok(l1.some((x) => x.key === "profit:incomplete:2026-12-01:2026-12-17" && x.severity === "low"));
  assert.ok(l1.some((x) => x.key === "sales:impact:2026-12-01:2026-12-17" && x.severity === "high"));
  const { facts: f2 } = pf.buildFacts([line()]);
  const mism = pf.analyze(f2, { reports: [{ report_date: "2026-12-15", source: "edari", sales_gross: 60, sales_cost: 40, discounts_from_heads: 0, returns: 0, returns_cost: 0, gross_profit: 20, expenses: 0, net_profit: 20 }] });
  assert.equal(mism.status, "mismatch");
  const l2 = ig.priorities({ profit: mism, period });
  assert.ok(l2.some((x) => x.key === "profit:mismatch:2026-12-15" && x.domain === "profit"));
  assert.equal(ig.priorities({ sales: { confirmedImpactUsd: 0 }, period }).length, 0, "لا أثر ⇒ لا بند");
  assert.equal(ig.priorities({ sales: { confirmedImpactUsd: -20 }, period })[0].severity, "medium");
});

test("الزبون من كل الزوايا: ربح × التزام × ذمة × مخالفات بإشارات صحيحة وبلا خلط عملات", () => {
  const parties = [
    { key: "A", label: "أ", netSalesUsd: 1000, grossProfitUsd: 300, marginPct: 30 },
    { key: "B", label: "ب", netSalesUsd: 1000, grossProfitUsd: 50, marginPct: 5 },
    { key: "C", label: "ج", netSalesUsd: 500, grossProfitUsd: 100, marginPct: 20 },
    { key: "D", label: "د", netSalesUsd: 200, grossProfitUsd: null, marginPct: null }
  ];
  const customers = [
    { partyId: "A", reliable: true, keepRateEstimate: 0.9, overdue: 0, broken: 0 },
    { partyId: "B", reliable: true, keepRateEstimate: 0.3, overdue: 1, broken: 2 }
  ];
  const violations = [{ key: "C", label: "ج", confirmedImpactUsd: -40, confirmed: 3 }, { key: "A", confirmedImpactUsd: -5, confirmed: 1 }];
  const receivables = [{ partyId: "A", balanceUsd: 100 }, { partyId: "B", balanceUsd: 5000 }, { partyId: "Z", balanceUsd: 9999 }];
  const rows = ig.customer360({ profitParties: parties, customers, violations, receivables });
  const by = Object.fromEntries(rows.map((r) => [r.partyId, r]));
  assert.ok(!by.Z, "الذمة وحدها لا تنشئ صفاً");
  assert.ok(by.A.flags.includes("good_payer_high_profit"));
  assert.ok(!by.A.flags.includes("violations_erode_profit"), "5$ من 300$ أقل من 10%");
  assert.ok(by.B.flags.includes("low_profit_high_receivable"));
  assert.ok(by.B.flags.includes("broken_promises_with_debt"));
  assert.ok(by.B.flags.includes("overdue_promises"));
  assert.ok(by.C.flags.includes("violations_erode_profit"), "40$ من 100$");
  assert.ok(by.D.flags.includes("incomplete_profit"));
  assert.equal(rows[0].partyId, "B", "الأعلى خطراً أولاً");
  assert.equal(by.A.keepRate, 0.9);
  assert.equal(by.C.keepRate, null, "بلا سجل تعهدات ⇒ لا نسبة");
});

test("ربط الوثيقة: تعديل + مخالفة مؤكدة على الوثيقة نفسها ⇒ editedAndViolated مع الربح الضائع", () => {
  const d = ig.docLinks({ docKey: "invoice:7", salesAvailable: true,
    audit: [{ id: 1, event_type: "created", impact_usd: null }, { id: 2, event_type: "price_change", impact_usd: -30 }],
    sales: [{ finding_key: "f1", effective_class: "confirmed", impact_usd: -30 }, { finding_key: "f2", effective_class: "approved_exception", impact_usd: -10 }, { finding_key: "f3", effective_class: "possible", impact_usd: -5 }] });
  assert.equal(d.editedAndViolated, true);
  assert.equal(d.confirmedCount, 1);
  assert.equal(d.lostProfitUsd, 30, "المستثنى والمحتمل خارج الربح الضائع");
  assert.equal(d.editImpactUsd, -30);
  const created = ig.docLinks({ docKey: "invoice:8", audit: [{ id: 3, event_type: "created" }], sales: [{ effective_class: "confirmed", impact_usd: -1 }] });
  assert.equal(created.editedAndViolated, false, "الإنشاء وحده ليس تعديلاً");
  assert.equal(ig.docLinks(null), null);
  // السطر نفسه تحت الكلفة (−30) وتحت المعتمد (−50) ⇒ ربح ضائع 50 لا 80؛ وسطر آخر يُجمع.
  const overlap = ig.docLinks({ docKey: "invoice:9", audit: [], sales: [
    { finding_key: "a", line_id: "1", effective_class: "confirmed", impact_usd: -30 },
    { finding_key: "b", line_id: "1", effective_class: "confirmed", impact_usd: -50 },
    { finding_key: "c", line_id: "2", effective_class: "confirmed", impact_usd: -4 }] });
  assert.equal(overlap.confirmedCount, 3);
  assert.equal(overlap.lostProfitUsd, 54);
});

test("حالة المشاريع: غير المطبّق أو الناقص لا يظهر مكتملاً", () => {
  const s = ig.domainStatus({ audit: { ok: true }, sales: { ok: false, error: "الهجرة 53 غير مطبّقة" }, promises: { ok: true, needsReview: 2 },
    cash: { ok: true, complete: false }, profit: { ok: true, final: false, statusLabel: "غير مؤكد" } });
  assert.deepEqual([s.audit.complete, s.sales.available, s.promises.complete, s.cash.complete, s.profit.complete], [true, false, false, false, false]);
  assert.match(s.sales.note, /53/);
  assert.match(s.promises.note, /2/);
});

test("ملخص الطابور لكل مجال: معلّق/مرسل/مخمد والعالي المعلّق", () => {
  const f = ig.feedSummary([{ domain: "cash", severity: "critical", status: "pending", count: 2 }, { domain: "cash", severity: "low", status: "pending", count: 3 },
    { domain: "audit", severity: "high", status: "sent", count: 4 }, { domain: "x", severity: "high", status: "pending", count: 9 }]);
  assert.deepEqual(f.cash, { pending: 5, sent: 0, suppressed: 0, highPending: 2 });
  assert.equal(f.audit.sent, 4);
  assert.ok(!f.x);
});

test("بيانات كبيرة: 20,000 تنبيه و5,000 زبون في أقل من ثانيتين بلا NaN", () => {
  const outbox = [];
  for (let i = 0; i < 20000; i += 1) outbox.push(outboxRow(`k${i % 15000}`, { domain: ig.DOMAINS[i % 5], severity: ["info", "low", "medium", "high", "critical"][i % 5] }));
  const parties = [];
  const customers = [];
  for (let i = 0; i < 5000; i += 1) {
    parties.push({ key: String(i), label: `زبون ${i}`, netSalesUsd: i * 3, grossProfitUsd: i % 7 ? i : null, marginPct: 10 });
    customers.push({ partyId: String(i), reliable: i % 2 === 0, keepRateEstimate: (i % 10) / 10, overdue: i % 3, broken: i % 5 === 0 ? 1 : 0 });
  }
  const t = Date.now();
  const list = ig.priorities({ outbox });
  const rows = ig.customer360({ profitParties: parties, customers, receivables: parties.map((p) => ({ partyId: p.key, balanceUsd: Number(p.key) })) });
  assert.ok(Date.now() - t < 2000, `بطيء: ${Date.now() - t}ms`);
  assert.equal(list.length, 15000);
  assert.ok(!JSON.stringify(rows.slice(0, 50)).includes("NaN"));
});

console.log("check-control-integration:");
console.log(results.join("\n"));
if (failed) { console.error(`\n${failed} فحص فشل.`); process.exit(1); }
console.log("✅ كل فحوص التكامل نجحت");
