"use strict";
// مطابقة الحركات الجديدة بين الأمين والإداري قبل التحويل النهائي (طلب عمر 2026-12-07).
//
// ما دام الأمين دفتر القيد، كل مستند فيه يُنقل إلى الإداري موسوماً «أمين <النوع> <الرقم>» (ameen-migration-tag).
// هذه الدالة نقية: لا تقرأ قاعدة ولا ملفاً. تأخذ ما قرأه الطرفان وتصنّف كل شيء، ولا تُسقط أي سجل:
//   * المستندات: مطابق / في الأمين فقط / في الإداري فقط (موسوم بلا مقابل) / مكرر في الإداري (نفس الوسم مرتين) /
//     فرق (إجمالي، عدد أسطر، كمية، تاريخ) / غير موسوم في الإداري / يذكر «أمين» بلا وسم صالح (مراجعة).
//   * الصناديق: رصيد الإغلاق لكل صندوق ويوم.
//   * المخزون: الكمية لكل مادة ومستودع.
// المفاتيح المشتركة (الصندوق، المادة، المستودع) يترجمها المستدعي بملف الهويات الموقّع قبل الاستدعاء؛ لا تخمين هنا.
// clean = لا شيء خارج «مطابق». أي سجل غير مصنَّف مطابقاً يُبقي clean=false، ولا تجاوز يدوي في هذه الدالة.

const { parseAmeenMigrationTag, mentionsAmeenUntagged } = require("./ameen-migration-tag");

const s = (v) => (v == null ? "" : String(v).trim());
// قيمة غائبة أو فارغة = NaN لا صفر: لا تطابق أبداً (Number("") = 0 كان يجعل الناقص «مطابقاً»؛ Codex على 3d826a0d).
const n = (v) => {
  if (typeof v !== "number" && s(v) === "") return NaN;
  const x = typeof v === "number" ? v : Number(s(v));
  return Number.isFinite(x) ? x : NaN;
};
const ref = (type, db, number) => `ameen:${db === "db2" ? "db2" : "main"}:${s(type)}:${s(number)}`;
const close = (a, b, eps) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= eps;

function bad(msg) {
  const e = new Error(`movement reconcile: ${msg}`);
  e.code = "BAD_INPUT";
  return e;
}

// ameenBills: [{ type, db?, number, date, total, lineCount, qty, items?: [{ item, qty }] }]
// edariBills: [{ docId, remarks, date, total, lines?: [{ qty }], lineCount?, qty?, items?: [{ item, qty }] }]
// ownerPairs: [{ docId, ref }] — مستند إداري أُدخل يدوياً بلا وسم، وربطه المالك صراحةً بمستند أمين (قرار مكتوب،
// لا تخمين هنا). يُعامل كأنه موسوم بذلك المرجع ويُقارن بالحقول نفسها؛ ويظهر في pairedByOwner للشفافية.
function reconcileBills(ameenBills, edariBills, eps, ownerPairs = []) {
  if (!Array.isArray(ameenBills) || !Array.isArray(edariBills)) throw bad("bills must be arrays");
  const out = { matched: [], ameenOnly: [], edariOnly: [], duplicateInEdari: [], diff: [], edariUntagged: [], review: [], duplicateInAmeen: [], pairedByOwner: [] };
  if (!Array.isArray(ownerPairs)) throw bad("ownerPairs must be an array");
  const pairs = new Map();
  const pairedRefs = new Set();
  for (const p of ownerPairs) {
    const d = s(p && p.docId), r = s(p && p.ref);
    if (!d || !/^ameen:(main|db2):[^:]+:[^:]+$/.test(r)) throw bad(`owner pair needs docId and ameen ref: ${JSON.stringify(p)}`);
    if (pairs.has(d) || pairedRefs.has(r)) throw bad(`owner pair repeated: ${d} / ${r}`);
    pairs.set(d, r);
    pairedRefs.add(r);
  }
  const ameen = new Map();
  for (const a of ameenBills) {
    if (!s(a.type) || !s(a.number)) throw bad(`ameen bill without type/number: ${JSON.stringify(a)}`);
    const k = ref(a.type, a.db, a.number);
    if (ameen.has(k)) { out.duplicateInAmeen.push({ ref: k }); continue; }
    ameen.set(k, a);
  }
  const edari = new Map();
  for (const e of edariBills) {
    let tag = parseAmeenMigrationTag(e.remarks);
    if (pairs.has(s(e.docId))) {
      // الربط اليدوي للمستند غير الموسوم وحده: مستند موسوم أصلاً لا يُعاد ربطه (تعارض = خطأ إدخال).
      if (tag) throw bad(`owner pair for tagged edari doc ${s(e.docId)}`);
      tag = { ref: pairs.get(s(e.docId)) };
      out.pairedByOwner.push({ docId: s(e.docId), ref: tag.ref });
      pairs.delete(s(e.docId));
    }
    if (!tag) {
      if (mentionsAmeenUntagged(e.remarks)) out.review.push({ docId: s(e.docId), remarks: s(e.remarks) });
      else out.edariUntagged.push({ docId: s(e.docId), date: s(e.date) || null });
      continue;
    }
    if (edari.has(tag.ref)) { out.duplicateInEdari.push({ ref: tag.ref, docIds: [edari.get(tag.ref).docId, s(e.docId)] }); continue; }
    edari.set(tag.ref, { ...e, docId: s(e.docId) });
  }
  const lineCount = (x) => (Array.isArray(x.lines) ? x.lines.length : n(x.lineCount));
  const qty = (x) => (Array.isArray(x.lines) ? x.lines.reduce((t, l) => t + n(l.qty), 0) : n(x.qty));
  // items (اختياري، على الطرفين معاً): [{ item, qty }] برمز المادة. الأمين يسمح بالمادة نفسها في سطرين، والإداري
  // قد يدمجهما في سطر بالكمية نفسها (3522 ↔ 13772: 9025 1+2 و21004 2+1). حين يحمل الطرفان items تُقارن الكمية
  // لكل مادة بدل عدد الأسطر الخام، فلا يُعدّ الدمج فرقاً؛ وأي مادة ناقصة أو كمية مختلفة = فرق «items». طرف بلا items
  // ⇒ تبقى مقارنة عدد الأسطر الحرفية كما هي (لا تخفيف صامت).
  const itemQty = (x) => {
    if (!Array.isArray(x.items)) return null;
    const m = new Map();
    for (const l of x.items) {
      const code = s(l && l.item);
      if (!code) throw bad(`bill item without code: ${JSON.stringify(l)}`);
      // كمية مفقودة أو غير رقمية ⇒ خطأ إدخال صريح، لا صفر صامت (Codex P2: `|| 0` كان يمحو NaN السابق).
      const q = l.qty === null || l.qty === undefined || l.qty === "" ? NaN : Number(l.qty);
      if (!Number.isFinite(q)) throw bad(`bill item without valid qty: ${JSON.stringify(l)}`);
      m.set(code, (m.has(code) ? m.get(code) : 0) + q);
    }
    return m;
  };
  const sameItems = (ma, me) => {
    if (ma.size !== me.size) return false;
    for (const [code, q] of ma) if (!me.has(code) || !close(q, me.get(code), eps)) return false;
    return true;
  };
  for (const [k, a] of ameen) {
    const e = edari.get(k);
    if (!e) { out.ameenOnly.push({ ref: k, date: s(a.date) || null, total: n(a.total) }); continue; }
    edari.delete(k);
    const why = [];
    if (!close(n(a.total), n(e.total), eps)) why.push("total");
    const ia = itemQty(a), ie = itemQty(e);
    let merged = false;
    if (ia && ie) {
      if (!sameItems(ia, ie)) why.push("items");
      else if (lineCount(a) !== lineCount(e)) merged = true;
    } else if (lineCount(a) !== lineCount(e)) why.push("lineCount");
    if (!close(qty(a), qty(e), eps)) why.push("qty");
    if (!s(a.date) || s(a.date).slice(0, 10) !== s(e.date).slice(0, 10)) why.push("date");
    const row = merged ? { ref: k, docId: e.docId, linesMergedByItem: { ameen: lineCount(a), edari: lineCount(e) } } : { ref: k, docId: e.docId };
    if (why.length) out.diff.push({ ...row, fields: why, ameen: { total: n(a.total), lineCount: lineCount(a), qty: qty(a), date: s(a.date).slice(0, 10) }, edari: { total: n(e.total), lineCount: lineCount(e), qty: qty(e), date: s(e.date).slice(0, 10) } });
    else out.matched.push(row);
  }
  for (const [k, e] of edari) out.edariOnly.push({ ref: k, docId: e.docId, date: s(e.date) || null });
  // ربط لمستند غير موجود في قراءة الإداري: قرار لم يُطبَّق ⇒ خطأ إدخال لا صمت.
  if (pairs.size) throw bad(`owner pair docId not in edari bills: ${[...pairs.keys()].join(",")}`);
  return out;
}

// المقارنة عند نقطة التجميد (قرار المالك 2026-12-10): الأمين مجمّد منذ freezeAt والإداري وحده يتحرك بعده،
// فتُقارن المستندات والصناديق المؤرخة قبل freezeAt فقط. المستبعد يُعدّ ويُعاد (لا يختفي بصمت)، والسجل بلا تاريخ
// صالح يبقى داخل المقارنة فيظهر فرقاً. مستند إداري مؤرخ قبل التجميد وأُدخل بعده يبقى داخلها ويظهر فرقاً حقيقياً.
function beforeFreeze(rows, freezeAt, dateOf) {
  if (!freezeAt) return { kept: rows, excluded: 0 };
  const kept = [];
  let excluded = 0;
  for (const r of rows) {
    const d = dateOf(r);
    if (/^\d{4}-\d{2}-\d{2}$/.test(d) && d >= freezeAt) excluded++;
    else kept.push(r);
  }
  return { kept, excluded };
}

// rows: [{ key, value }] على الطرفين؛ مفتاح مكرر في أي طرف خطأ إدخال (لا جمع ضمني).
function reconcileKeyed(name, ameenRows, edariRows, eps) {
  if (!Array.isArray(ameenRows) || !Array.isArray(edariRows)) throw bad(`${name} must be arrays`);
  const index = (rows, side) => {
    const m = new Map();
    for (const r of rows) {
      const k = s(r.key);
      if (!k) throw bad(`${name}: ${side} row without key`);
      if (m.has(k)) throw bad(`${name}: duplicate ${side} key ${k}`);
      m.set(k, n(r.value));
    }
    return m;
  };
  const a = index(ameenRows, "ameen"), e = index(edariRows, "edari");
  const out = { matched: 0, diff: [], ameenOnly: [], edariOnly: [] };
  for (const [k, v] of a) {
    if (!e.has(k)) { out.ameenOnly.push({ key: k, ameen: v }); continue; }
    const w = e.get(k);
    e.delete(k);
    if (close(v, w, eps)) out.matched++;
    else out.diff.push({ key: k, ameen: v, edari: w, delta: Number.isFinite(v) && Number.isFinite(w) ? Math.round((w - v) * 1e6) / 1e6 : null });
  }
  for (const [k, w] of e) out.edariOnly.push({ key: k, edari: w });
  return out;
}

function reconcileMovements(input, { epsilon = 0.01, freezeAt = null } = {}) {
  if (!input || typeof input !== "object") throw bad("input required");
  if (!(epsilon >= 0)) throw bad("epsilon must be >= 0");
  if (freezeAt !== null && !/^\d{4}-\d{2}-\d{2}$/.test(String(freezeAt))) throw bad("freezeAt must be yyyy-mm-dd");
  const billDate = (b) => s(b && b.date).slice(0, 10);
  const cashDate = (r) => s(r && r.key).split("|").pop();
  const aB = beforeFreeze(input.ameenBills || [], freezeAt, billDate), eB = beforeFreeze(input.edariBills || [], freezeAt, billDate);
  const aC = beforeFreeze(input.ameenCash || [], freezeAt, cashDate), eC = beforeFreeze(input.edariCash || [], freezeAt, cashDate);
  const bills = reconcileBills(aB.kept, eB.kept, epsilon, input.ownerPairs || []);
  const cash = reconcileKeyed("cash", aC.kept, eC.kept, epsilon);
  const stock = reconcileKeyed("stock", input.ameenStock || [], input.edariStock || [], epsilon);
  const problems = {
    ameenOnly: bills.ameenOnly.length, edariOnly: bills.edariOnly.length, duplicateInEdari: bills.duplicateInEdari.length,
    duplicateInAmeen: bills.duplicateInAmeen.length, billDiff: bills.diff.length, edariUntagged: bills.edariUntagged.length,
    review: bills.review.length,
    cashDiff: cash.diff.length + cash.ameenOnly.length + cash.edariOnly.length,
    stockDiff: stock.diff.length + stock.ameenOnly.length + stock.edariOnly.length,
  };
  const clean = Object.values(problems).every((v) => v === 0);
  // meta: وقت قراءة كل طرف ونطاق الأيام، يمرّ كما هو (يشترطه مسجّل دليل القطع: edari-cutover-evidence).
  const m = input.meta && typeof input.meta === "object" ? input.meta : {};
  const meta = { ameenReadAt: s(m.ameenReadAt) || null, edariReadAt: s(m.edariReadAt) || null, from: s(m.from) || null, to: s(m.to) || null };
  if (freezeAt) meta.freezeAt = freezeAt;
  return {
    clean, epsilon, problems, meta,
    counts: {
      ameenBills: aB.kept.length, edariBills: eB.kept.length, matchedBills: bills.matched.length, matchedCash: cash.matched, matchedStock: stock.matched,
      pairedByOwner: bills.pairedByOwner.length,
      ...(freezeAt ? { afterFreeze: { ameenBills: aB.excluded, edariBills: eB.excluded, ameenCash: aC.excluded, edariCash: eC.excluded } } : {}),
    },
    bills, cash, stock,
  };
}

module.exports = { reconcileMovements };
