"use strict";
// تخطيط دفعة كتابة الأسعار المعتمدة — مستقل عن النظام الهدف ولا يكتب شيئاً.
//
// يحافظ على قواعد الكاتب الحالي (tools/apply-approved-prices-to-ameen.ps1):
//   - الجملة تُكتب فقط إذا كان سعر الكرتونة unit2_price > 0، ومعها sale_price للوحدة الأولى.
//   - المفرق يُكتب فقط إذا كان retail_carton_usd > 0، ومعه سعر الوحدة = الكرتونة ÷ unit2_factor (3 خانات)،
//     أو retail_unit1_usd إن لم يُعرف العامل.
//   - تعارض الهوية: حقل مُدار واحد بأكثر من قيمة موجبة مميّزة داخل صفوف نفس البطاقة
//     ⇒ صفر كتابة لتلك البطاقة في المستويين. 0 = غير مسعّر ولا يعارض قيمة موجبة.
// ويضيف ما ينقص الكاتب الحالي:
//   - الربط بالمعرّف (item_guid ← identity map) لا بالاسم. بلا ربط معتمد = لا كتابة.
//   - مفتاح دفعة حتمي (batchId) فلا تُعاد الدفعة نفسها مرتين.
//   - الفرق فقط: ما يطابق السعر الحالي في الهدف لا يُكتب (تشغيل ثانٍ = صفر تغيير).
//   - التحقق بإعادة القراءة ومقارنة القيمة لا عدد الأسطر.

const crypto = require("crypto");
const { resolveForWrite } = require("./identity-map");

const MANAGED_FIELDS = Object.freeze(["unit2_price", "sale_price", "retail_carton_usd"]);
const TOLERANCE = 0.0001;

const num = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const round4 = (n) => Math.round(n * 10000) / 10000;
const keyOf = (e) => `${String(e.itemId).trim().toLowerCase()}|${e.level}`;
const guidOf = (row) => String(row.item_guid || "").trim().toLowerCase();

function findConflicts(rows) {
  const byGuid = new Map();
  for (const r of rows) {
    const g = guidOf(r);
    if (!g) continue;
    if (!byGuid.has(g)) byGuid.set(g, []);
    byGuid.get(g).push(r);
  }
  const conflicts = new Set();
  for (const [g, group] of byGuid) {
    if (group.length < 2) continue;
    for (const f of MANAGED_FIELDS) {
      const positives = new Set(group.map((r) => round4(num(r[f]))).filter((v) => v > 0));
      if (positives.size > 1) { conflicts.add(g); break; }
    }
  }
  return conflicts;
}

// rows: صفوف الأسعار المعتمدة (نفس أعمدة approved_price_sync_feed + item_guid).
// mapResult: ناتج validateMap. يرجع { entries, skipped, conflicts, batchId }.
function planPriceBatch(rows, mapResult) {
  const list = Array.isArray(rows) ? rows : [];
  const conflicts = findConflicts(list);
  const entries = new Map();
  const skipped = [];
  for (const r of list) {
    const g = guidOf(r);
    if (!g) { skipped.push({ item: r.item_name || null, reason: "NO_ITEM_GUID" }); continue; }
    if (conflicts.has(g)) { skipped.push({ item: g, reason: "CONFLICT" }); continue; }
    const jumlaCarton = num(r.unit2_price);
    const retailCarton = num(r.retail_carton_usd);
    if (jumlaCarton <= 0 && retailCarton <= 0) { skipped.push({ item: g, reason: "UNPRICED" }); continue; }
    let edariId;
    try {
      edariId = resolveForWrite(mapResult, "item", g);
    } catch (e) {
      skipped.push({ item: g, reason: e.code || "UNMAPPED" });
      continue;
    }
    if (jumlaCarton > 0) {
      entries.set(`${edariId.toLowerCase()}|wholesale`, { itemId: edariId, sourceItemGuid: g, level: "wholesale", unit1: round4(num(r.sale_price)), unit2: round4(jumlaCarton) });
    }
    if (retailCarton > 0) {
      // retail_unit1_usd في الموقع مقرّب لخانتين (125 ÷ 12 = 10.42)، فيُرفض عند فحص الكرتونة (10.42 × 12 =
      // 125.04). سعر الوحدة يُشتق من كرتونة المفرق بثلاث خانات كما سعر الجملة (12.083) إن عُرف العامل.
      const siteFactor = num(r.unit2_factor);
      const retailUnit1 = siteFactor > 0 ? Math.round((retailCarton / siteFactor) * 1000) / 1000 : num(r.retail_unit1_usd);
      entries.set(`${edariId.toLowerCase()}|retail`, { itemId: edariId, sourceItemGuid: g, level: "retail", unit1: round4(retailUnit1), unit2: round4(retailCarton) });
    }
  }
  const sorted = [...entries.values()].sort((a, b) => (a.itemId + a.level).localeCompare(b.itemId + b.level));
  const canonical = JSON.stringify(sorted.map((e) => [e.itemId, e.level, e.unit1, e.unit2]));
  const batchId = crypto.createHash("sha256").update(canonical).digest("hex");
  return { entries: sorted, skipped, conflicts: [...conflicts].sort(), batchId };
}

const same = (a, b) => Math.abs(num(a) - num(b)) <= TOLERANCE;

// unit2 = null في القراءة يعني أن الهدف لا يحفظ سعر كرتونة لهذه البطاقة (مادة الإداري بلا وحدة ثانية):
// المقارنة حينها بسعر الوحدة الأولى وحده، وإلا لكُتبت البطاقة في كل دورة.
const sameUnits = (c, e) => same(c.unit1, e.unit1) && (c.unit2 === null || same(c.unit2, e.unit2));

// current: [{itemId, level, unit1, unit2}] كما قُرئت من الهدف. يرجع ما يحتاج كتابة فقط.
function diffAgainstCurrent(entries, current) {
  const cur = new Map((current || []).map((c) => [keyOf(c), c]));
  return entries.filter((e) => {
    const c = cur.get(keyOf(e));
    return !c || !sameUnits(c, e);
  });
}

// readBack: القيم بعد الكتابة. أي فرق أو غياب = mismatch، ولا إعادة محاولة آلية.
function verifyReadBack(written, readBack) {
  const rb = new Map((readBack || []).map((c) => [keyOf(c), c]));
  const mismatches = [];
  for (const e of written) {
    const c = rb.get(keyOf(e));
    if (!c) mismatches.push({ ...e, reason: "MISSING_AFTER_WRITE" });
    else if (!sameUnits(c, e)) mismatches.push({ ...e, actual: { unit1: c.unit1, unit2: c.unit2 }, reason: "VALUE_MISMATCH" });
  }
  return { ok: mismatches.length === 0, mismatches };
}

module.exports = { MANAGED_FIELDS, TOLERANCE, findConflicts, planPriceBatch, diffAgainstCurrent, verifyReadBack };
