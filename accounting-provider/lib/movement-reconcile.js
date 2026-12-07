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

// ameenBills: [{ type, db?, number, date, total, lineCount, qty }]
// edariBills: [{ docId, remarks, date, total, lines?: [{ qty }], lineCount?, qty? }]
function reconcileBills(ameenBills, edariBills, eps) {
  if (!Array.isArray(ameenBills) || !Array.isArray(edariBills)) throw bad("bills must be arrays");
  const out = { matched: [], ameenOnly: [], edariOnly: [], duplicateInEdari: [], diff: [], edariUntagged: [], review: [], duplicateInAmeen: [] };
  const ameen = new Map();
  for (const a of ameenBills) {
    if (!s(a.type) || !s(a.number)) throw bad(`ameen bill without type/number: ${JSON.stringify(a)}`);
    const k = ref(a.type, a.db, a.number);
    if (ameen.has(k)) { out.duplicateInAmeen.push({ ref: k }); continue; }
    ameen.set(k, a);
  }
  const edari = new Map();
  for (const e of edariBills) {
    const tag = parseAmeenMigrationTag(e.remarks);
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
  for (const [k, a] of ameen) {
    const e = edari.get(k);
    if (!e) { out.ameenOnly.push({ ref: k, date: s(a.date) || null, total: n(a.total) }); continue; }
    edari.delete(k);
    const why = [];
    if (!close(n(a.total), n(e.total), eps)) why.push("total");
    if (lineCount(a) !== lineCount(e)) why.push("lineCount");
    if (!close(qty(a), qty(e), eps)) why.push("qty");
    if (!s(a.date) || s(a.date).slice(0, 10) !== s(e.date).slice(0, 10)) why.push("date");
    const row = { ref: k, docId: e.docId };
    if (why.length) out.diff.push({ ...row, fields: why, ameen: { total: n(a.total), lineCount: lineCount(a), qty: qty(a), date: s(a.date).slice(0, 10) }, edari: { total: n(e.total), lineCount: lineCount(e), qty: qty(e), date: s(e.date).slice(0, 10) } });
    else out.matched.push(row);
  }
  for (const [k, e] of edari) out.edariOnly.push({ ref: k, docId: e.docId, date: s(e.date) || null });
  return out;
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

function reconcileMovements(input, { epsilon = 0.01 } = {}) {
  if (!input || typeof input !== "object") throw bad("input required");
  if (!(epsilon >= 0)) throw bad("epsilon must be >= 0");
  const bills = reconcileBills(input.ameenBills || [], input.edariBills || [], epsilon);
  const cash = reconcileKeyed("cash", input.ameenCash || [], input.edariCash || [], epsilon);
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
  return {
    clean, epsilon, problems, meta,
    counts: { ameenBills: (input.ameenBills || []).length, edariBills: (input.edariBills || []).length, matchedBills: bills.matched.length, matchedCash: cash.matched, matchedStock: stock.matched },
    bills, cash, stock,
  };
}

module.exports = { reconcileMovements };
