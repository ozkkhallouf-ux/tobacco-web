"use strict";
// متوسط تكلفة المواد من الإداري إلى جدول item_costs على الموقع (قرار المالك 2026-12-14: الإداري المصدر الوحيد للتكلفة).
//
// كان tools/push-item-costs.ps1 يكتب AvgPrice من الأمين المجمّد فوق item_costs كل 15 دقيقة، فتعرض بطاقة التسعير
// وستارة «تحت التكلفة» وربح سطر شاشة البيع وقيمة تسوية الجرد كلفة الأمين القديمة بدل كلفة الإداري (ومنها تصحيح
// كلفة المواد السبع في 2026-12-08). هذا الباني يأخذ CurAvrg من بطاقة المادة في الإداري (items_raw، اللقطة نفسها التي
// يُبنى منها تقرير المخزون) ويضعه بالشكل الذي يقرؤه الموقع اليوم: avg_cost بالدولار لكل وحدة أولى (كروز/علبة)،
// مقرّباً لثلاث منازل كما كان سكربت الأمين.
//
// الهوية: مفتاح المادة هو item_guid نفسه في تقرير المخزون المنشور معه (keyByItemId من buildEdariNativeStockRows):
//   * مربوطة بالأمين ⇒ معرّف الأمين بأحرف كبيرة، وهو match_key الصف القائم في item_costs، فيُحدَّث الصف نفسه ولا يتكرر.
//   * غير مربوطة ⇒ edari-item:<Seq>، صف جديد. الموقع يطابق item_guid بلا حساسية لحالة الأحرف.
// لا ربط بالاسم ولا تخمين.
//
// الوحدة: CurAvrg في الإداري لكل وحدة أولى. المادة المربوطة يعرضها الموقع بوحدات الأمين، فإن اختلف عامل الوحدة الثانية
// بين الإداري وتقرير المخزون المنشور لا تُكتب تكلفتها (UNIT_FACTOR_MISMATCH)، كي لا تظهر كلفة بوحدة غير وحدة البطاقة.
// تكلفة غائبة ⇒ 0 (كما كان الأمين يرفع 0 للمادة بلا كلفة؛ الموقع يعامل 0 «بلا تكلفة»). تكلفة سالبة أو غير رقمية ⇒ 0
// مع تحذير. قراءة فقط: لا كتابة على الإداري ولا على الأمين.

const s = (v) => (v == null ? "" : String(v).trim());
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NATIVE = /^edari-item:[0-9]+$/;

// يعيد مفتاح item_costs: معرّف الأمين بأحرف كبيرة (صيغة push-item-costs.ps1) أو edari-item:<Seq> كما هو، أو "" إن لم يكن أياً منهما.
function costKey(stockKey) {
  const k = s(stockKey);
  if (GUID.test(k)) return k.toUpperCase();
  if (NATIVE.test(k)) return k;
  return "";
}

function num(v) {
  if (v == null || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : NaN;
}

// itemsRaw: صفوف items_raw من اللقطة (Seq، Name1، CurAvrg، UFactor2). stock: ناتج buildEdariNativeStockRows من اللقطة نفسها.
function buildEdariItemCosts({ itemsRaw, stock, now = Date.now() } = {}) {
  if (!stock || !stock.ok || !stock.keyByItemId || !Array.isArray(stock.rows)) {
    const e = new Error("native stock rows with keyByItemId are required (same snapshot)");
    e.code = "NO_STOCK_KEYS";
    throw e;
  }
  if (!Array.isArray(itemsRaw)) throw new Error("items_raw is required");
  const rowByKey = new Map(stock.rows.map((r) => [s(r.item_guid), r]));
  const items = [];
  const warnings = [];
  const problems = [];
  const seen = new Set();
  for (const raw of itemsRaw) {
    const id = s(raw.Seq).toLowerCase();
    const stockKey = stock.keyByItemId[id];
    if (!stockKey) continue; // مادة بلا صف في تقرير المخزون: لا يعرضها الموقع
    const key = costKey(stockKey);
    if (!key) { problems.push({ kind: "BAD_KEY", edariItemId: id }); continue; }
    if (seen.has(key)) { problems.push({ kind: "DUPLICATE_KEY", edariItemId: id }); continue; }
    seen.add(key);
    const row = rowByKey.get(stockKey) || {};
    let cost = num(raw.CurAvrg);
    if (Number.isNaN(cost) || (cost != null && cost < 0)) {
      warnings.push({ kind: "BAD_COST", edariItemId: id });
      cost = 0;
    }
    if (cost == null) cost = 0;
    if (cost > 0 && !NATIVE.test(key)) {
      const edariFactor = num(raw.UFactor2);
      const siteFactor = Number(row.unit2_factor);
      if (edariFactor > 0 && siteFactor > 0 && Math.abs(edariFactor - siteFactor) > 1e-9) {
        warnings.push({ kind: "UNIT_FACTOR_MISMATCH", edariItemId: id, edariFactor, siteFactor });
        cost = 0;
      }
    }
    items.push({ itemGuid: key, name: s(row.item_name) || s(raw.Name1) || `مادة الإداري ${id}`, avgCost: r3(cost) });
  }
  if (problems.length) return { ok: false, problems, warnings, items: [] };
  if (!items.length) return { ok: false, problems: [{ kind: "NO_ITEMS" }], warnings, items: [] };
  return {
    ok: true,
    problems: [],
    warnings,
    items,
    summary: {
      source: "edari_item_costs",
      provider: "edari",
      payloadVersion: 1,
      currency: "$",
      basis: "CurAvrg_per_unit1",
      item_count: items.length,
      with_cost: items.filter((x) => x.avgCost > 0).length,
      generated_at: new Date(now).toISOString(),
    },
  };
}

module.exports = { buildEdariItemCosts, costKey };
