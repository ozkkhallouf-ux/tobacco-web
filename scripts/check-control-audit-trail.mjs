// ============================================================================
// فحص المشروع 1 — محرك سجل الرقابة (src/control-audit-trail.js) ونواة المنظومة.
// كل الوثائق والأسماء والمبالغ وهمية؛ لا شبكة ولا بيانات إنتاج.
// ============================================================================
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import "../src/control-core.js";
import "../src/control-audit-trail.js";

const core = globalThis.ozkControlCore;
const audit = globalThis.ozkControlAuditTrail;
const results = [];
let failed = 0;
function test(name, fn) {
  try { fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.stack || e}`); }
}

const T0 = "2026-12-17T08:00:00.000Z";
const T1 = "2026-12-17T08:05:00.000Z";
const T2 = "2026-12-17T08:10:00.000Z";
const T3 = "2026-12-17T08:15:00.000Z";

function inv(seq, { date = "2026-12-17", party = "P1", lines, discount = 0, currency = "USD", rate = 1, changedAt = "2026-12-17T07:00:00Z", book = "4:1" } = {}) {
  const ls = lines || [{ id: `${seq}-1`, itemId: "I1", label: "مادة تجريبية 1", qty: 50, price: 5.5, bonus: 0, unit: "unit1", storeId: "3" }];
  const total = ls.reduce((s, l) => s + l.qty * l.price, 0) - discount;
  return {
    docKey: `invoice:${seq}`, kind: "invoice", number: String(seq), date, partyId: party, partyName: `زبون وهمي ${party}`,
    header: { book, currency, rate, discount, total, posted: true, remarks: "" },
    lines: ls, meta: { amountUsd: total * rate, changedAt, changedAtEvidence: "edari_line_timestamp" }
  };
}
const pass = (observedAt, documents, extra = {}) => ({ observedAt, complete: true, scope: { fromDay: "2026-11-01", kinds: ["invoice", "voucher"] }, documents, ...extra });

test("SHA-256 النقي مطابق لـ node:crypto (ASCII وعربي وفارغ)", () => {
  for (const s of ["", "abc", "فاتورة 123 — زبون", "x".repeat(1000)]) {
    assert.equal(core.sha256Hex(s), createHash("sha256").update(s, "utf8").digest("hex"));
  }
});

test("canonicalJson حتمي: ترتيب المفاتيح والتقريب و-0", () => {
  assert.equal(core.canonicalJson({ b: 1, a: [2, { d: -0, c: 0.1 + 0.2 }] }), '{"a":[2,{"c":0.3,"d":0}],"b":1}');
});

test("أيام دمشق: UTC+3 وحدود اليوم والأسبوع يبدأ السبت", () => {
  assert.equal(core.damascusDay("2026-12-16T21:30:00Z"), "2026-12-17");
  assert.equal(core.damascusDay("2026-12-16T20:59:00Z"), "2026-12-16");
  assert.equal(core.weekKey("2026-12-17"), "2026-12-12"); // الخميس ← السبت السابق
  assert.equal(core.daysBetween("2026-12-01", "2026-12-17"), 16);
});

test("أول مرور = خط أساس صامت: نسخ بلا أحداث", () => {
  const r = audit.runAuditPass(null, pass(T0, [inv(1), inv(2)]));
  assert.ok(r.ok);
  assert.equal(r.events.length, 0);
  assert.equal(r.versions.length, 2);
  assert.ok(r.stats.baseline);
});

test("إنشاء فاتورة بعد الأساس ⇒ حدث created بخطورة info وموظف غير معروف", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1)]));
  const b = audit.runAuditPass(a.state, pass(T1, [inv(1), inv(2)]));
  assert.equal(b.events.length, 1);
  const e = b.events[0];
  assert.equal(e.eventType, "created");
  assert.equal(e.severity, "info");
  assert.equal(e.actor, null);
  assert.equal(e.actorEvidence, "not_available_in_source");
  assert.equal(e.occurredAt, "2026-12-17T07:00:00Z");
  assert.equal(e.detectedAt, T1);
});

test("تعديل السعر ⇒ price_change بقيمة قديمة/جديدة وأثر مالي، وخطورة عالية", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1)]));
  const changed = inv(1, { lines: [{ id: "1-1", itemId: "I1", label: "مادة تجريبية 1", qty: 50, price: 5.0, bonus: 0, unit: "unit1", storeId: "3" }], changedAt: "2026-12-17T08:03:00Z" });
  const b = audit.runAuditPass(a.state, pass(T1, [changed]));
  assert.equal(b.events.length, 1);
  const e = b.events[0];
  assert.equal(e.eventType, "price_change");
  assert.equal(e.severity, "high");
  assert.deepEqual(e.changes.rowChanged[0].changes.find((c) => c.field === "price"), { field: "price", old: 5.5, new: 5.0 });
  assert.equal(e.impactUsd, -25);
  assert.equal(e.occurredAt, "2026-12-17T08:03:00Z", "الطابع تغيّر ⇒ دليل وقت");
  assert.equal(e.fromVersion, 1);
  assert.equal(e.toVersion, 2);
});

test("طابع المصدر الذي لم يتغيّر لا يُعدّ وقت حدوث (لا ادعاء)", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1)]));
  const b = audit.runAuditPass(a.state, pass(T1, [inv(1, { discount: 10 })])); // نفس changedAt
  assert.equal(b.events[0].eventType, "discount_change");
  assert.equal(b.events[0].occurredAt, null);
  assert.equal(b.events[0].windowFrom, T0);
  assert.equal(b.events[0].windowTo, T1);
});

test("إضافة وحذف مادة وتغيير الزبون والعملة والمستودع والنوع تُكتشف كلها", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1)]));
  const next = inv(1, {
    party: "P2", currency: "SYP", rate: 1 / 15500, book: "4:0",
    lines: [{ id: "1-2", itemId: "I2", label: "مادة تجريبية 2", qty: 10, price: 3, bonus: 0, unit: "unit1", storeId: "1" }]
  });
  const e = audit.runAuditPass(a.state, pass(T1, [next])).events[0];
  for (const t of ["party_change", "currency_change", "rate_change", "type_change", "line_added", "line_removed"]) assert.ok(e.tags.includes(t), `مفقود ${t}`);
  assert.equal(e.changes.added.length, 1);
  assert.equal(e.changes.removed.length, 1);
  const store = audit.runAuditPass(a.state, pass(T1, [inv(1, { lines: [{ id: "1-1", itemId: "I1", label: "x", qty: 50, price: 5.5, bonus: 0, unit: "unit1", storeId: "2" }] })])).events[0];
  assert.ok(store.tags.includes("store_change"));
});

test("تعديل فاتورة مؤرخة بأيام سابقة يرفع الخطورة ويوسم backdated", () => {
  const old = inv(5, { date: "2026-12-10" });
  const a = audit.runAuditPass(null, pass(T0, [old]));
  const e = audit.runAuditPass(a.state, pass(T1, [inv(5, { date: "2026-12-10", lines: [{ id: "5-1", itemId: "I1", label: "x", qty: 40, price: 5.5, bonus: 0, unit: "unit1", storeId: "3" }] })])).events[0];
  assert.equal(e.eventType, "qty_change");
  assert.ok(e.tags.includes("backdated"));
  assert.equal(e.severity, "high"); // medium + backdated
});

test("أثر مالي كبير يرفع الخطورة درجة", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1)]));
  const e = audit.runAuditPass(a.state, pass(T1, [inv(1, { lines: [{ id: "1-1", itemId: "I1", label: "x", qty: 200, price: 5.5, bonus: 0, unit: "unit1", storeId: "3" }] })])).events[0];
  assert.ok(e.tags.includes("large_amount"));
  assert.equal(e.severity, "high");
});

test("إعادة التشغيل من الحالة نفسها لا تولّد مفاتيح جديدة (منع التكرار)", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1)]));
  const saved = JSON.parse(JSON.stringify(a.state)); // كحفظ ملف ثم إعادة تشغيل
  const p = pass(T1, [inv(1, { discount: 5 })]);
  const k1 = audit.runAuditPass(a.state, p).events.map((e) => e.eventKey);
  const k2 = audit.runAuditPass(saved, { ...p, observedAt: T2 }).events.map((e) => e.eventKey);
  assert.deepEqual(k1, k2);
  // ومرور ثانٍ بلا تغيير بعد التطبيق لا يولّد شيئاً
  const applied = audit.runAuditPass(a.state, p);
  assert.equal(audit.runAuditPass(applied.state, pass(T2, [inv(1, { discount: 5 })])).events.length, 0);
});

test("تعديل متكرر A→B→A→B: كل تعديل حدث مستقل بمفتاح مختلف (لا يبتلعه ON CONFLICT)", () => {
  const A = () => inv(1), B = () => inv(1, { discount: 5 });
  let st = audit.runAuditPass(null, pass(T0, [A()])).state;
  const keys = [];
  for (const [t, d] of [[T1, B()], [T2, A()], [T3, B()]]) {
    const r = audit.runAuditPass(st, pass(t, [d]));
    assert.equal(r.events.length, 1);
    keys.push(r.events[0].eventKey);
    st = r.state;
  }
  assert.equal(new Set(keys).size, 3, "الأول والثالث بنفس البصمتين لكن بنسختين مختلفتين");
});

test("المرور الناقص لا يعلن حذفاً أبداً (انقطاع/مزامنة ناقصة)", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1), inv(2)]));
  let s = a.state;
  for (const t of [T1, T2, T3]) {
    const r = audit.runAuditPass(s, { ...pass(t, [inv(1)]), complete: false });
    assert.equal(r.events.length, 0);
    s = r.state;
  }
  assert.equal(s.docs["invoice:2"].missing, null);
});

test("الحذف يحتاج مرورين كاملين متتاليين، وعودة الوثيقة تلغي الاشتباه", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1), inv(2)]));
  const b = audit.runAuditPass(a.state, pass(T1, [inv(1)]));
  assert.equal(b.events.length, 0);
  assert.equal(b.stats.missingPending, 1);
  const back = audit.runAuditPass(b.state, pass(T2, [inv(1), inv(2)]));
  assert.equal(back.events.length, 0);
  assert.equal(back.state.docs["invoice:2"].missing, null);
  const c = audit.runAuditPass(b.state, pass(T2, [inv(1)]));
  assert.equal(c.events.length, 1);
  const e = c.events[0];
  assert.equal(e.eventType, "deleted");
  assert.equal(e.severity, "critical");
  assert.equal(e.occurredAt, null);
  assert.equal(e.evidence.absentFromCompletePasses, 2);
  assert.equal(e.impactUsd, -275);
  // لا يتكرر الحذف في المرور التالي
  assert.equal(audit.runAuditPass(c.state, pass(T3, [inv(1)])).events.length, 0);
});

test("وثيقة خرجت من النافذة الزمنية لا تُعدّ محذوفة", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1, { date: "2026-10-20" })]));
  let s = a.state;
  for (const t of [T1, T2]) s = audit.runAuditPass(s, pass(t, [])).state;
  assert.equal(s.docs["invoice:1"].deleted, false);
});

test("مرور فيه وثيقة مكررة أو تالفة يُرفض كله بلا أي حكم", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1)]));
  assert.equal(audit.runAuditPass(a.state, pass(T1, [inv(1), inv(1)])).ok, false);
  const bad = inv(2); bad.lines = [{ id: "x" }, { id: "x" }];
  assert.equal(audit.runAuditPass(a.state, pass(T1, [bad])).ok, false);
  assert.equal(audit.runAuditPass(a.state, { observedAt: "", documents: [] }).ok, false);
});

test("سعر الصرف/الإعداد: تنبيه المصدر يرفع الخطورة إلى حرجة", () => {
  const fx = (equal, alert) => ({ docKey: "fx:2:base", kind: "fx_rate", number: "", date: null, header: { value: equal }, lines: [], meta: alert ? { alert } : {} });
  const a = audit.runAuditPass(null, { observedAt: T0, complete: true, documents: [fx(1 / 15500)] });
  const e = audit.runAuditPass(a.state, { observedAt: T1, complete: true, documents: [fx(1, { severity: "critical", reason: "base rate" })] }).events[0];
  assert.equal(e.eventType, "value_change");
  assert.equal(e.severity, "critical");
  assert.ok(e.tags.includes("source_alert"));
});

test("حماية: مرور يولّد أحداثاً أكثر من الحد يُرفض (خطأ مصدر مشتبه)", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1), inv(2), inv(3)]));
  const r = audit.runAuditPass(a.state, pass(T1, [inv(1, { discount: 1 }), inv(2, { discount: 1 }), inv(3, { discount: 1 })]), { maxEventsPerPass: 2 });
  assert.equal(r.ok, false);
  assert.equal(r.events.length, 0);
});

test("البحث والتصفية والملخص ووصف التغيير بالعربية", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1), inv(2)]));
  const r = audit.runAuditPass(a.state, pass(T1, [inv(1, { discount: 3 }), inv(2, { party: "P9" })]));
  assert.equal(audit.filterEvents(r.events, { types: ["party_change"] }).length, 1);
  assert.equal(audit.filterEvents(r.events, { docNumber: "1" }).length, 1);
  assert.equal(audit.filterEvents(r.events, { party: "P9" }).length, 1);
  assert.equal(audit.summarize(r.events).total, 2);
  assert.ok(audit.describeEvent(r.events[0]).some((t) => t.includes("الحسم")));
});

test("إعادة تسمية مادة أو إعادة حساب الكلفة الوسطية ليست تعديلاً على الفاتورة", () => {
  const a = audit.runAuditPass(null, pass(T0, [inv(1, { lines: [{ id: "1-1", itemId: "I1", label: "اسم قديم", _unitCost: 4, qty: 50, price: 5.5, bonus: 0, unit: "unit1", storeId: "3" }] })]));
  const r = audit.runAuditPass(a.state, pass(T1, [inv(1, { lines: [{ id: "1-1", itemId: "I1", label: "اسم جديد", _unitCost: 4.2, qty: 50, price: 5.5, bonus: 0, unit: "unit1", storeId: "3" }] })]));
  assert.equal(r.events.length, 0);
});

test("الأداء: 20,000 فاتورة × 8 أسطر، مروران، أقل من 20 ثانية", () => {
  const docs = [];
  for (let i = 0; i < 20000; i++) {
    const lines = [];
    for (let j = 0; j < 8; j++) lines.push({ id: `${i}-${j}`, itemId: `I${j}`, label: `م${j}`, qty: 10 + j, price: 2 + j / 10, bonus: 0, unit: "unit1", storeId: "3" });
    docs.push(inv(i, { lines }));
  }
  const t = Date.now();
  const a = audit.runAuditPass(null, pass(T0, docs), { maxEventsPerPass: 100000 });
  docs[100] = inv(100, { discount: 2, lines: docs[100].lines });
  const b = audit.runAuditPass(a.state, pass(T1, docs), { maxEventsPerPass: 100000 });
  const ms = Date.now() - t;
  assert.equal(b.events.length, 1);
  assert.ok(ms < 20000, `استغرق ${ms}ms`);
  results.push(`     (الزمن ${ms}ms)`);
});

console.log("check-control-audit-trail:");
console.log(results.join("\n"));
if (failed) { console.error(`❌ ${failed} فحص فشل`); process.exit(1); }
console.log("✅ كل فحوص سجل الرقابة نجحت");
