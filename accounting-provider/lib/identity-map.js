"use strict";
// ربط معرّفات الأمين بمعرّفات الإداري — تحقق صارم، لا تخمين.
//
// لماذا: تطابق الاسم أو الرمز ليس دليلاً. ملفات النقل نفسها أثبتت أن الرمز 114
// «سيارة» في الأمين و«مصاريف التأسيس» في الإداري، وأن 135 يختلف معناه، وأن
// صناديق دُمجت (132 و133 ← 136). فالربط هنا جدول صريح بحالات ودلائل.
//
// صف الربط:
//   { entity, ameenId, edariId, status, cardinality, evidence:[{kind, ref}], approvedBy, approvedAt }
// القواعد:
//   1. status ∈ proposed | verified | approved | rejected | retired. الاستعمال للـapproved وحده.
//   2. approved يحتاج دليلين من نوعين مختلفين، ولا يكفي «name» مع أي شيء ليصير
//      دليلاً ثانياً: name لا يُحسب في العدد إطلاقاً.
//   3. approved يحتاج approvedBy وapprovedAt.
//   4. لا تكرار بين المعتمَد: (entity, ameenId) فريد، و(entity, edariId) فريد،
//      إلا دمج many_to_one صريح بدليل owner_decision على كل صفوفه.
//   5. المادة (item) لا تقبل many_to_one أبداً — سعر صنفين على بطاقة واحدة خطأ.
//   6. الهدف المدموج لا تُكتب إليه بيانات (resolveForWrite يرفضه)، والترجمة العكسية
//      منه ملتبسة فتُرفض (reverse).

const ENTITIES = Object.freeze(["item", "unit", "store", "party", "account", "cash_box", "currency", "bill_type", "user"]);
const STATUSES = Object.freeze(["proposed", "verified", "approved", "rejected", "retired"]);
const EVIDENCE_KINDS = Object.freeze(["code", "migration_file", "fingerprint", "balance_match", "owner_decision", "name"]);
const COUNTED_EVIDENCE = new Set(["code", "migration_file", "fingerprint", "balance_match", "owner_decision"]);

const norm = (v) => String(v == null ? "" : v).trim().toLowerCase();

function rowErrors(row, i) {
  const at = `row ${i}`;
  const errs = [];
  if (!ENTITIES.includes(row.entity)) errs.push(`${at}: unknown entity ${row.entity}`);
  if (!STATUSES.includes(row.status)) errs.push(`${at}: unknown status ${row.status}`);
  if (!norm(row.ameenId)) errs.push(`${at}: ameenId required`);
  if (!norm(row.edariId)) errs.push(`${at}: edariId required`);
  const card = row.cardinality || "one_to_one";
  if (card !== "one_to_one" && card !== "many_to_one") errs.push(`${at}: bad cardinality ${card}`);
  if (card === "many_to_one" && row.entity === "item") errs.push(`${at}: item cannot be many_to_one`);
  const ev = Array.isArray(row.evidence) ? row.evidence : [];
  for (const e of ev) if (!EVIDENCE_KINDS.includes(e && e.kind)) errs.push(`${at}: unknown evidence kind ${e && e.kind}`);
  if (row.status === "approved") {
    const kinds = new Set(ev.map((e) => e && e.kind).filter((k) => COUNTED_EVIDENCE.has(k)));
    if (kinds.size < 2) errs.push(`${at}: approved needs two independent evidence kinds (name does not count)`);
    if (!row.approvedBy || !row.approvedAt) errs.push(`${at}: approved needs approvedBy and approvedAt`);
    if (card === "many_to_one" && !ev.some((e) => e && e.kind === "owner_decision")) {
      errs.push(`${at}: many_to_one needs owner_decision evidence`);
    }
  }
  return errs;
}

// يرجع { ok, errors, index }. index يحمل المعتمَد فقط.
function validateMap(rows) {
  const errors = [];
  const byAmeen = new Map();
  const byEdari = new Map();
  (rows || []).forEach((row, i) => {
    const errs = rowErrors(row, i);
    errors.push(...errs);
    if (errs.length || row.status !== "approved") return;
    const ka = `${row.entity}|${norm(row.ameenId)}`;
    const ke = `${row.entity}|${norm(row.edariId)}`;
    if (byAmeen.has(ka)) errors.push(`row ${i}: duplicate approved mapping for ${ka}`);
    else byAmeen.set(ka, row);
    if (!byEdari.has(ke)) byEdari.set(ke, []);
    byEdari.get(ke).push(row);
  });
  for (const [ke, list] of byEdari) {
    if (list.length > 1 && !list.every((r) => (r.cardinality || "one_to_one") === "many_to_one")) {
      errors.push(`target ${ke} mapped from ${list.length} sources without an explicit many_to_one decision`);
    }
  }
  return { ok: errors.length === 0, errors, index: { byAmeen, byEdari } };
}

function ensureOk(result) {
  if (!result.ok) {
    const err = new Error(`identity map invalid: ${result.errors.length} error(s)`);
    err.code = "MAP_INVALID";
    err.details = result.errors;
    throw err;
  }
  return result.index;
}

function resolve(result, entity, ameenId) {
  const index = ensureOk(result);
  const row = index.byAmeen.get(`${entity}|${norm(ameenId)}`);
  if (!row) {
    const err = new Error(`no approved ${entity} mapping for ${ameenId}`);
    err.code = "UNMAPPED";
    throw err;
  }
  return String(row.edariId).trim();
}

// للكتابة: يرفض أي هدف مدموج.
function resolveForWrite(result, entity, ameenId) {
  const edariId = resolve(result, entity, ameenId);
  const list = result.index.byEdari.get(`${entity}|${norm(edariId)}`) || [];
  if (list.length !== 1 || (list[0].cardinality || "one_to_one") !== "one_to_one") {
    const err = new Error(`${entity} ${edariId} is a merged target; writes refused`);
    err.code = "MERGED_TARGET";
    throw err;
  }
  return edariId;
}

// من الإداري إلى معرّف الأمين (لإبقاء Supabase والموقع على المفاتيح الحالية).
function reverse(result, entity, edariId) {
  const index = ensureOk(result);
  const list = index.byEdari.get(`${entity}|${norm(edariId)}`) || [];
  if (list.length === 0) {
    const err = new Error(`no approved ${entity} mapping to ${edariId}`);
    err.code = "UNMAPPED";
    throw err;
  }
  if (list.length > 1) {
    const err = new Error(`${entity} ${edariId} is a merge of ${list.length} Ameen ids; reverse is ambiguous`);
    err.code = "AMBIGUOUS_REVERSE";
    throw err;
  }
  return norm(list[0].ameenId);
}

module.exports = { ENTITIES, STATUSES, EVIDENCE_KINDS, validateMap, resolve, resolveForWrite, reverse };
