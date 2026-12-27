// ============================================================================
// ظهور الأصناف في نشرة الأسعار الموجهة للزبائن — منطق نقي واحد يستعمله الموقع
// (src/app.js) ومولّد النشرات (scripts/generate-price-lists.mjs) معاً.
//
// الحالة الافتراضية لكل صنف: ظاهر. سطر في item_bulletin_visibility (بمعرّف
// الأمين GUID) هو الاستثناء الوحيد الممكن: الصنف مخفي عن الزبائن. إظهار الصنف
// يحذف السطر فيعود للحالة الافتراضية — بلا قيمتين متقابلتين تحتاجان تمييزاً.
//
// الهوية: معرّف الأمين (GUID) أو معرّف مادة الإداري "edari-item:<Seq>" لبطاقة بلا
// ربط معتمد بالأمين (ITEM_NS في edari-stock-rows.js). المطابقة
// بالهوية أولاً، والمفتاح (item_key) احتياط في حالتين فقط:
//   • صف لا يحمل هوية أصلاً (نافذة المولّد العامة لا تكشف item_guid).
//   • أحد الطرفين بمعرّف إداري: الهويتان من نظامين مختلفين فلا تُقارنان، ولائحة
//     الأسعار نفسها صف واحد لكل مفتاح. معرّفا أمين مختلفان لا يتوارثان أبداً.
// القاعدة نفسها في SQL: price_feed_private.bulletin_rule_matches (Migration 70).
//
// لا شيء هنا يقرأ الأمين أو يكتب فيه، ولا يغيّر سعراً أو كميةً أو مخزوناً.
// التوثيق: docs/ai/topics/price-bulletins.md
// ============================================================================
(function () {
  "use strict";

  const classification =
    (typeof window !== "undefined" && window.ozkBulletinClassification) ||
    (typeof globalThis !== "undefined" && globalThis.ozkBulletinClassification);
  if (!classification) {
    throw new Error("src/bulletin-classification.js لم يُحمَّل قبل src/bulletin-visibility.js");
  }
  const { normalizeGuid, normalizeName } = classification;

  const EDARI_ITEM_ID = /^EDARI-ITEM:[0-9]+$/;

  // معرّف أمين أو معرّف مادة إداري بأحرف كبيرة (صيغة الحفظ في القاعدة)، وإلا "".
  function normalizeIdentity(value) {
    const guid = normalizeGuid(value);
    if (guid) return guid;
    const id = String(value ?? "").trim().toUpperCase();
    return EDARI_ITEM_ID.test(id) ? id : "";
  }

  function itemIdentityOf(item) {
    return normalizeIdentity(item && (item.itemGuid ?? item.item_guid ?? item.guid));
  }

  function itemKeyOf(item) {
    if (!item) return "";
    return normalizeName(item.itemKey ?? item.item_key ?? item.key ?? item.name ?? item.itemName ?? item.item_name ?? "");
  }

  // يبني فهرس الأصناف المخفية. `rows` صفوف Supabase (item_guid/item_key...) أو
  // صفوف نافذة المولّد العامة (item_key فقط بلا GUID).
  function buildHiddenIndex(rows) {
    const byGuid = new Set();
    const byKey = new Set();
    // مفاتيح القواعد المحفوظة بمعرّف إداري: وحدها تُطابق صنفاً يحمل معرّف أمين.
    const byEdariKey = new Set();
    (Array.isArray(rows) ? rows : []).forEach((row) => {
      if (!row) return;
      const guid = normalizeIdentity(row.itemGuid ?? row.item_guid);
      if (guid) byGuid.add(guid);
      const key = normalizeName(row.itemKey ?? row.item_key ?? "");
      if (key) byKey.add(key);
      if (key && EDARI_ITEM_ID.test(guid)) byEdariKey.add(key);
    });
    return { byGuid, byKey, byEdariKey };
  }

  function isHiddenItem(item, index) {
    const idx = index || buildHiddenIndex([]);
    const id = itemIdentityOf(item);
    if (id && idx.byGuid.has(id)) return true;
    const keys = id && !EDARI_ITEM_ID.test(id) ? idx.byEdariKey : idx.byKey;
    return keys.has(itemKeyOf(item));
  }

  const api = Object.freeze({
    VERSION: 2,
    normalizeIdentity,
    buildHiddenIndex,
    isHiddenItem
  });

  if (typeof window !== "undefined") window.ozkBulletinVisibility = api;
  if (typeof globalThis !== "undefined") globalThis.ozkBulletinVisibility = api;
})();
