"use strict";
// مقارن الظل: يقارن لقطة المزوّد النشط بلقطة مزوّد الظل عبر identity_map.
// المدخلات لقطات موحّدة (canonical) لا تعرف جداول أي برنامج. المخرجات تقرير
// فروقات يُحفظ في جداول الظل ويُعرض في لوحة المالك. لا يكتب شيئاً بنفسه.

const { resolve, reverse } = require("./identity-map");

const MONEY_TOLERANCE = 0.005;
const QTY_TOLERANCE = 0.0001;

function near(a, b, tol) {
  return Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;
}

// primary/shadow = Map(id → record). mapResult = ناتج validateMap.
// primaryIsAmeen: اتجاه الترجمة عبر identity_map (ameenId → edariId).
// fields: [{ name, tol }]
function compareKeyed({ entity, primary, shadow, mapResult, primaryIsAmeen, fields }) {
  const diffs = [];
  const seenShadow = new Set();
  for (const [pid, prec] of primary) {
    let sid;
    try {
      sid = primaryIsAmeen ? resolve(mapResult, entity, pid) : reverseLookup(mapResult, entity, pid);
    } catch (err) {
      diffs.push({ entity, id: pid, kind: "unmapped", detail: err.code || err.message });
      continue;
    }
    const srec = shadow.get(sid);
    if (!srec) {
      diffs.push({ entity, id: pid, shadowId: sid, kind: "missing_in_shadow" });
      continue;
    }
    seenShadow.add(sid);
    for (const f of fields) {
      const a = prec[f.name];
      const b = srec[f.name];
      const same = f.tol === undefined ? a === b : near(Number(a), Number(b), f.tol);
      if (!same) diffs.push({ entity, id: pid, shadowId: sid, kind: "value", field: f.name, primary: a, shadow: b });
    }
  }
  for (const sid of shadow.keys()) {
    if (!seenShadow.has(sid)) diffs.push({ entity, shadowId: sid, kind: "extra_in_shadow" });
  }
  return diffs;
}

function reverseLookup(mapResult, entity, edariId) {
  return reverse(mapResult, entity, edariId);
}

const FIELDS = Object.freeze({
  item: [{ name: "unit2Factor", tol: QTY_TOLERANCE }, { name: "wholesale", tol: MONEY_TOLERANCE }, { name: "retail", tol: MONEY_TOLERANCE }],
  stock: [{ name: "qty", tol: QTY_TOLERANCE }],
  party: [{ name: "balance", tol: MONEY_TOLERANCE }],
});

// ملخص يومي: مجموع فواتير اليوم وعددها، بلا مطابقة سطر بسطر.
function compareDayTotals(primaryDay, shadowDay) {
  const out = [];
  if (primaryDay.count !== shadowDay.count) out.push({ entity: "invoices_day", kind: "value", field: "count", primary: primaryDay.count, shadow: shadowDay.count });
  if (!near(primaryDay.total, shadowDay.total, MONEY_TOLERANCE)) out.push({ entity: "invoices_day", kind: "value", field: "total", primary: primaryDay.total, shadow: shadowDay.total });
  return out;
}

function summarize(diffs) {
  const byKind = {};
  for (const d of diffs) byKind[`${d.entity}:${d.kind}`] = (byKind[`${d.entity}:${d.kind}`] || 0) + 1;
  return { total: diffs.length, clean: diffs.length === 0, byKind };
}

module.exports = { MONEY_TOLERANCE, QTY_TOLERANCE, FIELDS, compareKeyed, compareDayTotals, summarize };
