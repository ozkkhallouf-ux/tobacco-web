"use strict";
// هدف كتابة الأسعار في الإداري — عقد write.prices (readPrices / writePrices) لـprice-write-runner.
//
// ما ثبت من بطاقة المادة (صورة من المالك 2026-12-02، المادة 0005 «ماستر سليم أزرق»):
//   * «أسعار المبيع» خمس خانات بالترتيب: الجملة، نصف الجملة، المفرق، المستهلك، خاص = SellPr1..5.
//   * السعر للوحدة الأولى (كروز)، والكرتونة = الوحدة الثانية بعامل تحويل (UFactor2 = 50)،
//     والوحدة الافتراضية «الوحدة 1»، وعملة المبيع «دولار».
// فالمستوى يُكتب سعراً واحداً للوحدة الأولى بالدولار (sale_price في الموقع). إن كان للبطاقة كرتونة
// (UFactor2 > 0) فسعر الكرتونة في الموقع يجب أن يساوي سعر الوحدة × عامل الإداري، وإلا يُرفض الصنف.
// بطاقة بلا كرتونة (UFactor2 = 0، 358 من 447 مادة، phase N) يُكتب لها سعر الوحدة الأولى وحده، ولا
// يُقارن سعر كرتونة غير موجود في الإداري (unit2 = null في القراءة).
//
// الهوية: edariId = رقم المادة في الإداري (File13n.Num) — لا الاسم ولا Seq الداخلي.
// io يُحقن: { readCards(nums) → [{Num, UFactor2, SellCurr, SellPr1..5}], writeCards(plan) → report }.

const { ProviderError } = require("../../lib/contract");

const FACTOR_TOLERANCE = 0.01;
// سعر الوحدة في الموقع مقرّب لثلاث خانات (20 ÷ 120 = 0.167)، فخطأ التقريب في الكرتونة يصل 0.0005 × العامل
// (0.167 × 120 = 20.04). السماح = الأكبر من 0.01 وخطأ التقريب هذا، لا أكثر.
const cartonTolerance = (factor) => Math.max(FACTOR_TOLERANCE, 0.0005 * factor + 1e-9);

function levelsOf(mapping) {
  const lv = (mapping && mapping.priceLevels) || {};
  const out = {};
  for (const name of ["wholesale", "retail"]) {
    const n = lv[name];
    if (n === null || n === undefined) continue;
    if (!Number.isInteger(n) || n < 1 || n > 5) throw new ProviderError("LEVEL_INVALID", `priceLevels.${name} must be 1..5`);
    out[name] = n;
  }
  if (!Object.keys(out).length) throw new ProviderError("LEVEL_UNMAPPED", "no Edari price level mapped");
  return out;
}

const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

function createEdariPriceTarget({ io, mapping }) {
  if (!io || typeof io.readCards !== "function" || typeof io.writeCards !== "function") throw new ProviderError("BAD_IO", "io.readCards/writeCards required");
  const levels = levelsOf(mapping);
  const currency = mapping.priceCurrency || null; // قيمة SellCurr المتوقعة (الدولار)، تُثبت بالقراءة
  const cardsBy = async (nums) => {
    const cards = await io.readCards(nums);
    const m = new Map();
    for (const c of cards || []) {
      const k = String(c.Num).trim();
      if (m.has(k)) throw new ProviderError("DUPLICATE_ITEM_NUMBER", `item number ${k} matches more than one card`);
      m.set(k, c);
    }
    return m;
  };

  async function readPrices(itemIds) {
    const m = await cardsBy(itemIds);
    const out = [];
    for (const [numKey, c] of m) {
      // الإداري لا يحفظ سعر كرتونة: هو سعر الوحدة × UFactor2 مشتقاً، ومقارنته بكرتونة الموقع بدقة 0.0001
      // تُفشل كل صنف سعر وحدته مقرّب (12.083 × 12 = 144.996 ≠ 145؛ phase O: 5 بطاقات كانت تُكتب في كل
      // دورة وتُعلَّم mismatch). فالمقارنة بسعر الوحدة وحده، واتساق الكرتونة يُفحص قبل الكتابة (screenEntry).
      for (const [level, n] of Object.entries(levels)) {
        out.push({ itemId: numKey, level, unit1: num(c[`SellPr${n}`]), unit2: null });
      }
    }
    return out;
  }

  async function writePrices(entries) {
    const m = await cardsBy([...new Set(entries.map((e) => e.itemId))]);
    const plan = [];
    for (const e of entries) {
      const c = m.get(String(e.itemId).trim());
      const refuse = (code, msg) => { const err = new ProviderError(code, `${e.itemId}: ${msg}`); err.notApplied = true; throw err; };
      if (!c) refuse("ITEM_NOT_FOUND", "no card with this item number");
      if (currency !== null && String(c.SellCurr).trim() !== String(currency)) refuse("CURRENCY_MISMATCH", `sale currency ${c.SellCurr}, expected ${currency}`);
      const factor = num(c.UFactor2);
      if (factor < 0) refuse("FACTOR_INVALID", "negative unit2 factor on the card");
      if (!(e.unit1 > 0)) refuse("BAD_PRICE", "unit1 price must be > 0");
      if (factor > 0 && e.unit2 != null && Math.abs(e.unit1 * factor - e.unit2) > cartonTolerance(factor)) {
        refuse("FACTOR_MISMATCH", `site carton ${e.unit2} != unit ${e.unit1} × Edari factor ${factor}`);
      }
      const n = levels[e.level];
      if (!n) refuse("LEVEL_UNMAPPED", `level ${e.level} not mapped`);
      plan.push({ num: String(c.Num).trim(), level: n, expectedOld: num(c[`SellPr${n}`]), new: e.unit1 });
    }
    const report = await io.writeCards(plan);
    if (!report || report.status !== "committed" || report.allVerified !== true) {
      const err = new ProviderError("WRITE_FAILED", `edari write ${report && report.status}: ${report && report.error}`);
      err.notApplied = !!report && /rolled_back$/.test(String(report.status));
      throw err;
    }
    return report;
  }

  return { id: "edari", readPrices, writePrices };
}

// فحص مسبق لسطر واحد (نفس قواعد writePrices) كي يُستبعد الصنف المرفوض من الدفعة قبلها بسبب واضح،
// بدل أن يُسقط صنفٌ واحد الدفعة كلها داخل المعاملة.
function screenEntry(card, entry, { currency = null } = {}) {
  if (!card) return "ITEM_NOT_FOUND";
  if (currency !== null && String(card.SellCurr).trim() !== String(currency)) return "CURRENCY_MISMATCH";
  const factor = num(card.UFactor2);
  if (factor < 0) return "FACTOR_INVALID";
  if (!(entry.unit1 > 0)) return "BAD_PRICE";
  if (factor > 0 && entry.unit2 != null && Math.abs(entry.unit1 * factor - entry.unit2) > cartonTolerance(factor)) return "FACTOR_MISMATCH";
  return null;
}

module.exports = { FACTOR_TOLERANCE, cartonTolerance, createEdariPriceTarget, screenEntry };
