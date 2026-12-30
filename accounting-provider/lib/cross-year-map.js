"use strict";
// الربط بين بطاقات سنتين (مواد، زبائن وحسابات، صناديق، مستودعات). نقي: لا يقرأ ولا يكتب.
//
// الهوية (السنة + المعرّف الداخلي)، لا الاسم ولا الرقم: الإداري يعيد استعمال Seq ورموز الصناديق لكيانات أخرى كل سنة.
// الصف المقترح لا أثر له في أي حساب: يُستعمل المعتمد من المالك وحده. ما لا ربط له يُبلَّغ، ولا يُخمَّن.
//
// row = { id, entity, relation, from: [{ year, seq, ... }], to: [{ year, seq, ... }], status, approvedBy, approvedAt, shares? }
//   الصندوق: كل طرف يحمل currency. المادة: كل طرف يحمل factor (عدد الوحدة الأولى في الوحدة الثانية) وunit (اسم الوحدة الأولى).
//   shares (split فقط): مبلغ كل طرف جديد، بترتيب to، مجموعها رصيد القديم؛ يحددها المالك.

const ENTITIES = Object.freeze(["item", "party", "cashbox", "store"]);
const RELATIONS = Object.freeze({
  one_to_one: { from: [1, 1], to: [1, 1] }, merge: { from: [2, Infinity], to: [1, 1] }, split: { from: [1, 1], to: [2, Infinity] },
  new: { from: [0, 0], to: [1, 1] }, retired: { from: [1, 1], to: [0, 0] },
});
const STATUSES = Object.freeze(["proposed", "approved", "rejected"]);
// دمج أو تقسيم المواد والزبائن يخلط تاريخين مختلفين؛ مسموح للصناديق والمستودعات فقط.
const MANY_ALLOWED = new Set(["cashbox", "store"]);

const sideKey = (entity, s) => `${entity}|${s.year}|${String(s.seq).trim()}`;
const within = (n, [lo, hi]) => n >= lo && n <= hi;

function rowErrors(r) {
  const e = [];
  const rel = RELATIONS[r && r.relation];
  if (!r || !ENTITIES.includes(r.entity)) return ["entity_unknown"];
  if (!rel) return ["relation_unknown"];
  if (!STATUSES.includes(r.status)) e.push("status_unknown");
  const from = r.from || [], to = r.to || [];
  if (!within(from.length, rel.from) || !within(to.length, rel.to)) e.push("sides_do_not_match_relation");
  if (["merge", "split"].includes(r.relation) && !MANY_ALLOWED.has(r.entity)) e.push("merge_split_not_allowed_for_entity");
  for (const s of [...from, ...to]) if (!Number.isInteger(s.year) || s.seq === undefined || s.seq === null || String(s.seq).trim() === "") e.push("side_needs_year_and_seq");
  if (new Set(from.map((s) => s.year)).size > 1 || new Set(to.map((s) => s.year)).size > 1) e.push("mixed_years_on_one_side");
  if (from.length && to.length && !(from[0].year < to[0].year)) e.push("from_must_be_older");
  if (r.entity === "cashbox") {
    const cur = [...from, ...to].map((s) => String(s.currency || "").toUpperCase());
    if (cur.some((c) => !c)) e.push("currency_required");
    else if (new Set(cur).size > 1) e.push("currency_mismatch");
  }
  if (r.entity === "item") {
    for (const s of [...from, ...to]) if (!String(s.unit || "").trim() || !(Number(s.factor) > 0)) e.push("unit_and_factor_required");
    if (from.length && to.length && String(from[0].unit).trim() !== String(to[0].unit).trim()) e.push("base_unit_differs");
  }
  if (r.status === "approved" && (!String(r.approvedBy || "").trim() || !Number.isFinite(Date.parse(r.approvedAt || "")))) e.push("approval_evidence_required");
  return [...new Set(e)];
}

// يرجع { rows (المعتمد السليم وحده), errors: [{ id, errors }], conflicts: [{ key, ids }] }. أي تعارض يُسقط صفوفه كلها.
function validateLinks(rows) {
  const errors = [], used = new Map(), ok = [];
  for (const r of rows || []) {
    const e = rowErrors(r);
    if (e.length) { errors.push({ id: r && r.id, errors: e }); continue; }
    if (r.status !== "approved") continue;
    ok.push(r);
    // للطرف الواحد دور واحد في كل اتجاه: «قديم» مرة و«جديد» مرة (سنة وسطى تكون الاثنين).
    for (const [dir, side] of [["from", r.from || []], ["to", r.to || []]]) for (const s of side) {
      const k = `${dir}|${sideKey(r.entity, s)}`;
      used.set(k, [...(used.get(k) || []), r.id]);
    }
  }
  const conflicts = [...used].filter(([, ids]) => ids.length > 1).map(([key, ids]) => ({ key, ids }));
  const bad = new Set(conflicts.flatMap((c) => c.ids));
  return { rows: ok.filter((r) => !bad.has(r.id)), errors, conflicts };
}

function coverage(entity, oldCards, newCards, rows) {
  const { rows: ok, errors, conflicts } = validateLinks(rows);
  const seen = new Set(ok.filter((r) => r.entity === entity).flatMap((r) => [...(r.from || []).map((s) => `o${sideKey(entity, s)}`), ...(r.to || []).map((s) => `n${sideKey(entity, s)}`)]));
  const unlinkedOld = oldCards.filter((c) => !seen.has(`o${sideKey(entity, c)}`)), unlinkedNew = newCards.filter((c) => !seen.has(`n${sideKey(entity, c)}`));
  const total = oldCards.length + newCards.length;
  return { complete: !unlinkedOld.length && !unlinkedNew.length && !errors.length && !conflicts.length,
    percent: total ? Math.floor(((total - unlinkedOld.length - unlinkedNew.length) / total) * 100) : 0, unlinkedOld, unlinkedNew, errors, conflicts };
}

// تاريخ المادة أو الزبون: البطاقة المعتمدة المقابلة في سنة أقدم، عبر أي عدد من السنوات. بلا ربط ⇒ null (لا تاريخ منسوب).
function historyOf(entity, card, rows) {
  const { rows: ok } = validateLinks(rows);
  const out = [];
  let cur = card;
  for (;;) {
    const r = ok.find((x) => x.entity === entity && x.relation === "one_to_one" && sideKey(entity, x.to[0]) === sideKey(entity, cur));
    if (!r) return out;
    cur = r.from[0]; // from أقدم من to دائماً (rowErrors) ⇒ الحلقة تنتهي
    out.push(cur);
  }
}

// تحويل كمية بين عاملين للوحدة الأولى نفسها: الوحدة الأولى ثابتة، والعدد بالوحدة الثانية وحده يتغيّر.
function secondUnitQty(baseQty, side) { return Number(baseQty) / Number(side.factor); }

const cents = (x) => Math.round((Number(x) + Number.EPSILON) * 100);
// مطابقة إقفال القديم بافتتاحي الجديد لكل ربط وعملته وحدها. sypDivisor: حذف الأصفار (100 بين 2026 و2027).
// closing/opening: Map("<year>|<seq>" → رصيد). غياب الرصيد فرق صريح لا صفر.
function reconcileBoxes(rows, { closing, opening, sypDivisor = 1 }) {
  const { rows: ok, errors, conflicts } = validateLinks(rows);
  const bal = (m, s) => (m.has(`${s.year}|${s.seq}`) ? Number(m.get(`${s.year}|${s.seq}`)) : NaN);
  const results = ok.filter((r) => r.entity === "cashbox").map((r) => {
    const side = (r.from[0] || r.to[0]);
    const div = String(side.currency).toUpperCase() === "SYP" ? sypDivisor : 1;
    const closed = r.from.reduce((a, s) => a + bal(closing, s), 0) / div;
    const opened = r.to.reduce((a, s) => a + bal(opening, s), 0);
    // صندوق متقاعد: رصيده يجب أن يكون صفراً؛ مال بلا وجهة لا يُعتمد. وصندوق جديد بلا تاريخ يبدأ صفراً.
    let match = Number.isFinite(closed) && Number.isFinite(opened) && cents(closed) === cents(opened);
    if (match && r.relation === "split") {
      match = Array.isArray(r.shares) && r.shares.length === r.to.length && r.to.every((s, i) => cents(bal(opening, s)) === cents(r.shares[i]));
    }
    return { id: r.id, relation: r.relation, currency: String(side.currency).toUpperCase(), closing: closed, opening: opened, difference: (cents(opened) - cents(closed)) / 100, match };
  });
  return { ok: !errors.length && !conflicts.length && results.every((x) => x.match), results, errors, conflicts };
}

module.exports = { ENTITIES, RELATIONS, STATUSES, rowErrors, validateLinks, coverage, historyOf, secondUnitQty, reconcileBoxes };
