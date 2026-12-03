"use strict";
// توقيع ربط الهوية المرشّح: من صفوف الاقتراح (proposed / verified) إلى صفوف approved في ملف مرشّح — بلا أي
// تحميل في الإنتاج. الموافقة المبدئية للمالك (2026-12-02 20:31Z) مشروطة بإعادة التحقق من الأدلة المستقلة وبعدم
// وجود ربط مكرر أو متعارض، ولا يُعتمد شيء في الإنتاج قبل تقرير التحقق النهائي.
//
// القواعد (لا تخمين):
//   1. الصف يُوقَّع فقط إن حمل دليلين مستقلين من نوعين محسوبين (الاسم لا يُحسب) بعد ضمّ الأدلة الإضافية.
//   2. extraEvidence: أدلة مستقلة أُعيد التحقق منها على الجهاز { entity, ameenId, edariId, kind, ref }. لا تُضمّ
//      إلا لصف يطابقها في entity وameenId وedariId معاً، فلا يمنح دليلٌ صفاً آخر.
//   3. excluded: { entity, ameenId } أو رمز الأمين (ameenCode) بقرار المالك (مثل المادة 13006): لا يُوقَّع أبداً.
//   4. تكرار أو تعارض (مصدر واحد إلى هدفين، أو هدف واحد من مصدرين) يُسقط كل الصفوف المعنية من التوقيع.
//   5. الناتج كله يمرّ على validateMap، وأي خطأ يرفض الملف كله.
// فصل الهوية عن القيمة (قرار المالك): فرق المخزون أو الرصيد ليس اختلاف هوية ولا يمنع التوقيع ما دام دليلان مستقلان
// قائمين (مثلاً الرمز + الوحدة والسعر)؛ الفرق نفسه يُحقَّق فيه في تقرير المطابقة، لا هنا.

const { validateMap, EVIDENCE_KINDS } = require("./identity-map");

const COUNTED = new Set(EVIDENCE_KINDS.filter((k) => k !== "name"));
const norm = (v) => String(v == null ? "" : v).trim().toLowerCase();
const key = (r) => `${r.entity}|${norm(r.ameenId)}|${norm(r.edariId)}`;

function signIdentityRows({ rows, extraEvidence = [], excluded = [], approvedBy, approvedAt, codeOf = () => "" } = {}) {
  if (!approvedBy || !approvedAt) throw new Error("approvedBy and approvedAt are required");
  const extra = new Map();
  for (const e of extraEvidence) {
    if (!COUNTED.has(e.kind)) throw new Error(`extra evidence kind ${e.kind} does not count`);
    const k = key(e);
    if (!extra.has(k)) extra.set(k, []);
    extra.get(k).push({ kind: e.kind, ref: String(e.ref || "") });
  }
  const isExcluded = (r) => excluded.some((x) => x.entity === r.entity && ((x.ameenId && norm(x.ameenId) === norm(r.ameenId)) || (x.ameenCode && norm(x.ameenCode) === norm(codeOf(r)))));

  const candidates = (rows || []).filter((r) => r.status === "proposed" || r.status === "verified");
  const bySource = new Map(), byTarget = new Map();
  for (const r of candidates) {
    const a = `${r.entity}|${norm(r.ameenId)}`, t = `${r.entity}|${norm(r.edariId)}`;
    bySource.set(a, (bySource.get(a) || 0) + 1);
    byTarget.set(t, (byTarget.get(t) || 0) + 1);
  }
  const signed = [], held = [];
  for (const r of candidates) {
    const evidence = [...(r.evidence || []), ...(extra.get(key(r)) || [])];
    const kinds = new Set(evidence.map((e) => e.kind).filter((k) => COUNTED.has(k)));
    let reason = null;
    if (isExcluded(r)) reason = "EXCLUDED_BY_OWNER";
    else if (bySource.get(`${r.entity}|${norm(r.ameenId)}`) > 1) reason = "SOURCE_MAPPED_TWICE";
    else if (byTarget.get(`${r.entity}|${norm(r.edariId)}`) > 1) reason = "TARGET_MAPPED_TWICE";
    else if (kinds.size < 2) reason = "ONE_INDEPENDENT_EVIDENCE";
    if (reason) { held.push({ entity: r.entity, ameenId: r.ameenId, edariId: r.edariId, reason, kinds: [...kinds] }); continue; }
    signed.push({ entity: r.entity, ameenId: r.ameenId, edariId: r.edariId, status: "approved", cardinality: "one_to_one", evidence, approvedBy, approvedAt });
  }
  const check = validateMap(signed);
  if (!check.ok) return { ok: false, rows: [], held, errors: check.errors };
  return { ok: true, rows: signed, held, errors: [] };
}

module.exports = { signIdentityRows };
