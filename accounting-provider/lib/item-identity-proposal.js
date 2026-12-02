"use strict";
// اقتراح ربط هوية المواد: معرّف الأمين (item_guid) ↔ بطاقة الإداري (File13n.Seq) — اقتراح فقط، لا اعتماد.
//
// المفتاح: رمز المادة. الإداري ورث رموز الأمين (mt000.Code = File13n.Num = approved_price_items.item_code،
// مثبت على المادة 0005). الأمين يرفع الرمز في تقرير المخزون (itemCode). الاسم لا يربط أبداً.
//
// الدليل الثاني «fingerprint»: عامل الكرتونة نفسه + الرصيد الصافي نفسه (بعد استبعاد مستودع الأمانة
// من الطرفين). إن كان الرصيد صفراً عند الطرفين فالبصمة ضعيفة (كل المواد النافدة تتشابه)، فيبقى الصف
// proposed.
//
// الحالات لكل مادة أمين:
//   verified  ← رمز مطابق وحيد + بصمة قوية: دليلان (code + fingerprint). لا يصير approved إلا بتوقيع المالك.
//   proposed  ← رمز مطابق والبصمة مختلفة أو ضعيفة.
//   unmatched ← لا رمز عند الأمين، أو لا بطاقة إداري بالرمز.
//   conflict  ← الرمز مكرر عند أحد الطرفين: لا ربط.

const { QTY_TOLERANCE } = require("./comparator");

const s = (v) => String(v == null ? "" : v).trim();
const num = (v) => { if (v === null || v === undefined || v === "") return null; const n = Number(v); return Number.isFinite(n) ? n : null; };

function groupBy(list, keyFn) {
  const m = new Map();
  for (const x of list) {
    const k = keyFn(x);
    if (!k) continue;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
}

// ameenItems: عناصر تقرير المخزون { itemGuid, itemCode, name, unit2Factor, stockQty }
// edariItems: { itemId, code, name, unit2Factor, qty } — qty صافٍ بعد استبعاد المستودعات المستثناة
function proposeItemIdentity(ameenItems, edariItems, { tolerance = QTY_TOLERANCE } = {}) {
  const ameen = (ameenItems || []).filter((r) => s(r.itemGuid));
  const edari = edariItems || [];
  const ameenByCode = groupBy(ameen, (r) => s(r.itemCode));
  const edariByCode = groupBy(edari, (r) => s(r.code));
  const rows = [];
  const report = { verified: 0, proposed: 0, unmatched: 0, conflict: 0, edariUnclaimed: [], details: [] };
  const claimed = new Set();

  for (const a of ameen) {
    const code = s(a.itemCode);
    const base = { itemGuid: s(a.itemGuid).toLowerCase(), itemCode: code, ameenName: s(a.name) };
    if (!code) { report.unmatched++; report.details.push({ ...base, status: "unmatched", reason: "NO_AMEEN_CODE" }); continue; }
    const sameAmeen = ameenByCode.get(code) || [];
    const hits = edariByCode.get(code) || [];
    if (sameAmeen.length > 1 || hits.length > 1) {
      report.conflict++;
      report.details.push({ ...base, status: "conflict", reason: sameAmeen.length > 1 ? "DUPLICATE_AMEEN_CODE" : "DUPLICATE_EDARI_CODE" });
      continue;
    }
    if (hits.length === 0) { report.unmatched++; report.details.push({ ...base, status: "unmatched", reason: "NO_EDARI_ITEM" }); continue; }
    const e = hits[0];
    claimed.add(s(e.itemId));
    const af = num(a.unit2Factor), ef = num(e.unit2Factor);
    const aq = num(a.stockQty), eq = num(e.qty);
    const factorMatch = af !== null && ef !== null && Math.abs(af - ef) <= tolerance;
    const qtyMatch = aq !== null && eq !== null && Math.abs(aq - eq) <= tolerance;
    const bothZero = qtyMatch && Math.abs(aq) <= tolerance;
    const strong = factorMatch && qtyMatch && !bothZero;
    const evidence = [{ kind: "code", ref: `ameen item code ${code} = edari item code ${code}` }];
    if (strong) evidence.push({ kind: "fingerprint", ref: `unit2Factor ${af} = ${ef}; stock ${aq} = ${eq}` });
    evidence.push({ kind: "name", ref: `${s(a.name)} | ${s(e.name)}` });
    const status = strong ? "verified" : "proposed";
    report[status]++;
    rows.push({ entity: "item", ameenId: base.itemGuid, edariId: s(e.itemId), status, cardinality: "one_to_one", evidence });
    report.details.push({
      ...base, status, edariItemId: s(e.itemId), edariName: s(e.name), ameenFactor: af, edariFactor: ef, ameenQty: aq, edariQty: eq,
      reason: strong ? null : !factorMatch ? "FACTOR_DIFFERS" : !qtyMatch ? "STOCK_DIFFERS" : "ZERO_STOCK_WEAK",
      nameDiffers: s(a.name) !== s(e.name),
    });
  }
  // بطاقات إداري برصيد غير صفري لم تطالب بها أي مادة أمين: للمراجعة فقط.
  report.edariUnclaimed = edari
    .filter((e) => !claimed.has(s(e.itemId)) && Math.abs(num(e.qty) || 0) > tolerance)
    .map((e) => ({ itemId: s(e.itemId), code: s(e.code), name: s(e.name), qty: num(e.qty) }));
  return { rows, report };
}

module.exports = { proposeItemIdentity };
