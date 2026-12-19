"use strict";
// تحليل المبيعات للمالك: لقطة الإداري الخام ← حقائق كميات يومية (قراءة فقط؛ لا يكتب شيئاً في أي مكان).
//
// المصدر: لقطة edari-snapshot.ps1 نفسها التي تقرؤها منظومة الرقابة وناشر التقارير (الملف الشخصي full بلا حدّ زمني)،
// وتطبيع المواد نفسه (normalize.items: الوحدات والمعامل والمجموعة من بطاقة الإداري). لا أسماء زبائن ولا أرصدة ولا
// كلفة ولا أسعار تخرج من هنا: الحقيقة كمية فقط.
//
// الحقيقة اليومية (مفتاحها sha256 من [يوم، مفتاح المادة، القناة، النوع، مرحّل]):
//   qty           مجموع Quant (الوحدة الأولى دائماً: sum(Quant×Price) = Total على 9,922/9,922 رأس بيع، وQuant 50 = كرتونة
//                 واحدة حين OUnt = 2 — mapping.print.evidence). لا ضرب بمعامل الوحدة إطلاقاً هنا.
//   bonusQty      مجموع OBonus (بالوحدة الأولى كذلك)، منفصل عن الكمية.
//   zeroPriceQty  كمية الأسطر بسعر صفري (تبقى ضمن qty بنوعها كما سُجّلت؛ لا افتراض أنها بونص أو مرتجع).
//   lines / docs  عدد الأسطر والفواتير المميزة.
// النوع والقناة من دفتر الفاتورة (mapping.books): sale/sale_return × wholesale/retail. ما عداها (مشتريات، إدخال/إخراج،
// مناقلات، افتتاح) خارج التحليل. كل العملات مشمولة (الكمية لا عملة لها).
//
// الهوية: مفتاح المادة = item_guid في تقرير المخزون المنشور (keyByItemId من buildEdariNativeStockRows بخريطة الهوية
// المعتمدة: مربوطة ⇒ معرّف الأمين، وإلا edari-item:<Seq>). لا اسم ولا رقم مادة في المفتاح، فإعادة ترقيم المواد لا
// تقطع التاريخ ما دام الربط قائماً. المجموعة بمعرّفها الثابت (Group1 = G_seq) واسمها للعرض فقط.
//
// الاكتمال: complete = true فقط للقطة full بلا since (كل رأس وكل سطر مقروء). أي لقطة أخرى ⇒ لا نشر إطلاقاً.
// الأيام: كل يوم من fromDay إلى toDay (يوم اللقطة بتوقيت دمشق) له بصمة، حتى اليوم بلا حركة (بصمة القائمة الفارغة):
// وجود اليوم في القاعدة = «مغطّى»؛ غيابه = «غير متاح». بهذا تُميَّز «لا حركة» عن «لا بيانات».

const crypto = require("crypto");
const normalize = require("../adapters/edari-odbc/normalize");
const { snapshotIsComplete } = require("./control-canonical");

const SCHEMA = "ozk.sales-analytics.v1";
const s = (v) => (v == null ? "" : String(v).trim());
const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const r6 = (x) => Math.round(Number(x) * 1e6) / 1e6;
const sha256 = (text) => crypto.createHash("sha256").update(text).digest("hex");

function num(v, label) {
  if (v === null || v === undefined || v === "") return 0;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`sales-analytics: bad number in ${label}`);
  return n;
}

// يوم المحاسبة من حقل التاريخ كما هو (الإداري يحفظ التاريخ بلا وقت). 1899-12-30 = تاريخ فارغ.
function dayOf(v) {
  const t = s(v).slice(0, 10);
  return DAY_RE.test(t) && t !== "1899-12-30" ? t : null;
}

const DAMASCUS = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Damascus", year: "numeric", month: "2-digit", day: "2-digit" });
function damascusDay(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) throw new Error("sales-analytics: bad timestamp");
  return DAMASCUS.format(d);
}

function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

function eachDay(from, to) {
  const out = [];
  for (let d = from; d <= to; d = addDays(d, 1)) out.push(d);
  return out;
}

// حالة الوحدة الثانية: «ok» معامل > 1 بوحدتين مسمّاتين مختلفتين؛ «single» وحدة واحدة أو وحدتان بالاسم نفسه ومعامل 1
// (إيكوس، معسل...: ليس خطأ)؛ «factor_missing» وحدة ثانية مسمّاة باسم مختلف ومعاملها ≤ 1 (كحالة #553): التحويل ممنوع.
function unitStatus(it) {
  const u1 = s(it.unit1_name);
  const u2 = s(it.unit2_name);
  const f = Number(it.unit2_factor);
  if (!u2) return "single";
  if (Number.isFinite(f) && f > 1) return u1 && u1 === u2 ? "factor_missing" : "ok";
  return u1 === u2 ? "single" : "factor_missing";
}

// keyByItemId: مفتاح كل مادة إداري (Seq بأحرف صغيرة) كما في تقرير المخزون المنشور.
function buildSalesAnalytics({ raw, manifest, mapping = {}, keyByItemId, fromDay, nowIso, snapshotAt } = {}) {
  if (!raw || typeof raw !== "object") throw new Error("sales-analytics: raw snapshot required");
  if (!DAY_RE.test(s(fromDay))) throw new Error("sales-analytics: fromDay YYYY-MM-DD required");
  if (!keyByItemId || typeof keyByItemId !== "object") throw new Error("sales-analytics: keyByItemId required (approved identity, same as the stock report)");
  const observedAt = new Date(nowIso || Date.now()).toISOString();
  const takenAt = snapshotAt || (manifest && manifest.finishedAt) || observedAt;
  const toDay = damascusDay(takenAt);
  if (toDay < fromDay) throw new Error("sales-analytics: snapshot day is before fromDay");
  const books = mapping.books || {};
  const problems = [];
  const warnings = [];

  const complete = snapshotIsComplete(manifest, fromDay) && Array.isArray(raw.invoice_heads_raw) && Array.isArray(raw.invoice_lines_changed) && Array.isArray(raw.items_raw);
  if (!complete) problems.push({ code: "SNAPSHOT_NOT_COMPLETE", detail: "full profile with unbounded since and invoice heads, lines and items required" });

  // المواد: كل بطاقات الإداري (حتى بلا حركة) كي تظهر في التحليل وفي تقرير المخزون بالمفتاح نفسه.
  const itemRows = Array.isArray(raw.items_raw) ? normalize.items(raw) : [];
  const hasGroups = Array.isArray(raw.item_groups_raw);
  if (!hasGroups) warnings.push({ code: "GROUPS_MISSING", detail: "snapshot without item groups: every item is unclassified" });
  const items = new Map();
  const keyOf = (edariId) => {
    const id = s(edariId).toLowerCase();
    const k = keyByItemId[id];
    if (k) return s(k);
    return `edari-item:${id}`;
  };
  const missingKeys = new Set();
  for (const it of itemRows) {
    const id = s(it.item_id);
    if (!id) continue;
    if (!keyByItemId[id.toLowerCase()]) missingKeys.add(id);
    const f = Number(it.unit2_factor);
    items.set(id, {
      itemKey: keyOf(id), edariItemId: id, itemCode: s(it.code) || null, itemName: s(it.name) || null,
      groupId: s(it.group_id) || null, groupName: s(it.group_name) || null,
      unit1Name: s(it.unit1_name) || null, unit2Name: s(it.unit2_name) || null,
      unit2Factor: Number.isFinite(f) && f > 0 ? r6(f) : null, unitStatus: unitStatus(it)
    });
  }
  // مفتاح واحد لمادتين = خلل هوية: لا نشر (التاريخ سيُخلط بين مادتين).
  const byKey = new Map();
  for (const it of items.values()) {
    if (byKey.has(it.itemKey)) problems.push({ code: "ITEM_KEY_SHARED", itemKey: it.itemKey, edariItemIds: [byKey.get(it.itemKey).edariItemId, it.edariItemId] });
    else byKey.set(it.itemKey, it);
  }

  const heads = Array.isArray(raw.invoice_heads_raw) ? raw.invoice_heads_raw : [];
  const lines = Array.isArray(raw.invoice_lines_changed) ? raw.invoice_lines_changed : [];
  const linesByBill = new Map();
  for (const l of lines) {
    const k = s(l.BillSeq);
    if (!linesByBill.has(k)) linesByBill.set(k, []);
    linesByBill.get(k).push(l);
  }

  const facts = new Map(); // factKey -> fact
  const coverage = { earliestSaleDay: null, latestSaleDay: null, undatedSaleHeads: 0, beforeFromDayHeads: 0, afterToDayHeads: 0, unpostedHeads: 0, saleHeads: 0, headsWithoutLines: 0, unknownBooks: {} };
  const months = new Map();
  for (const h of heads) {
    const book = `${num(h.Kind, "Kind")}:${num(h.Book, "Book")}`;
    const info = books[book];
    if (!info) { coverage.unknownBooks[book] = (coverage.unknownBooks[book] || 0) + 1; continue; }
    if (info.kind !== "sale" && info.kind !== "sale_return") continue;
    const channel = info.channel === "wholesale" || info.channel === "retail" ? info.channel : null;
    if (!channel) { problems.push({ code: "SALE_BOOK_WITHOUT_CHANNEL", book }); continue; }
    const day = dayOf(h.Date);
    if (!day) { coverage.undatedSaleHeads += 1; continue; }
    if (day < fromDay) { coverage.beforeFromDayHeads += 1; continue; }
    if (day > toDay) { coverage.afterToDayHeads += 1; continue; }
    coverage.saleHeads += 1;
    if (!coverage.earliestSaleDay || day < coverage.earliestSaleDay) coverage.earliestSaleDay = day;
    if (!coverage.latestSaleDay || day > coverage.latestSaleDay) coverage.latestSaleDay = day;
    const posted = !/^(true|1|-1)$/i.test(s(h.UnPosted));
    if (!posted) coverage.unpostedHeads += 1;
    const mk = day.slice(0, 7);
    const m = months.get(mk) || { month: mk, saleHeads: 0, returnHeads: 0, unpostedHeads: 0 };
    if (info.kind === "sale") m.saleHeads += 1; else m.returnHeads += 1;
    if (!posted) m.unpostedHeads += 1;
    months.set(mk, m);
    const ls = linesByBill.get(s(h.Seq)) || [];
    if (!ls.length) coverage.headsWithoutLines += 1;
    const seenDocs = new Map();
    for (const l of ls) {
      const edariId = s(l.Mat);
      if (!edariId) { problems.push({ code: "LINE_WITHOUT_ITEM", bill: s(h.Seq) }); continue; }
      if (!items.has(edariId)) {
        warnings.push({ code: "LINE_ITEM_NOT_IN_CARDS", edariItemId: edariId });
        items.set(edariId, { itemKey: keyOf(edariId), edariItemId: edariId, itemCode: null, itemName: null, groupId: null, groupName: null, unit1Name: null, unit2Name: null, unit2Factor: null, unitStatus: "single" });
      }
      const itemKey = items.get(edariId).itemKey;
      const parts = [day, itemKey, channel, info.kind, posted];
      const factKey = sha256(JSON.stringify(parts));
      const f = facts.get(factKey) || { factKey, day, itemKey, channel, kind: info.kind, posted, lines: 0, docs: 0, qty: 0, bonusQty: 0, zeroPriceQty: 0, zeroPriceLines: 0, unit2InputLines: 0, negativeLines: 0 };
      const qty = num(l.Quant, "Quant");
      const bonus = num(l.OBonus, "OBonus");
      const price = num(l.Price, "Price");
      f.lines += 1;
      f.qty += qty;
      f.bonusQty += bonus;
      if (price === 0) { f.zeroPriceQty += qty; f.zeroPriceLines += 1; }
      if (s(l.OUnt) === "2") f.unit2InputLines += 1;
      if (qty < 0 || bonus < 0) f.negativeLines += 1;
      if (!seenDocs.has(factKey)) { seenDocs.set(factKey, true); f.docs += 1; }
      facts.set(factKey, f);
    }
  }
  if (missingKeys.size) warnings.push({ code: "ITEM_WITHOUT_APPROVED_KEY", count: missingKeys.size, sample: [...missingKeys].slice(0, 10) });

  // التجميع حسب اليوم + بصمة كل يوم (حتى اليوم الفارغ).
  const days = new Map(eachDay(fromDay, toDay).map((d) => [d, []]));
  for (const f of facts.values()) {
    for (const k of ["qty", "bonusQty", "zeroPriceQty"]) f[k] = r6(f[k]);
    days.get(f.day).push(f);
  }
  const dayList = [];
  for (const [day, list] of days) {
    list.sort((a, b) => (a.factKey < b.factKey ? -1 : a.factKey > b.factKey ? 1 : 0));
    const digest = sha256(JSON.stringify(list.map((f) => [f.factKey, f.lines, f.docs, f.qty, f.bonusQty, f.zeroPriceQty, f.zeroPriceLines, f.unit2InputLines, f.negativeLines])));
    dayList.push({ day, digest, facts: list });
  }

  const monthList = [];
  for (const mk of [...new Set(dayList.map((d) => d.day.slice(0, 7)))].sort()) {
    const ds = dayList.filter((d) => d.day.startsWith(mk)).map((d) => d.day);
    const m = months.get(mk) || { month: mk, saleHeads: 0, returnHeads: 0, unpostedHeads: 0 };
    monthList.push({ ...m, fromDay: ds[0], toDay: ds[ds.length - 1], coveredDays: ds.length });
  }
  const itemList = [...items.values()].sort((a, b) => (a.itemKey < b.itemKey ? -1 : a.itemKey > b.itemKey ? 1 : 0));
  return {
    schema: SCHEMA,
    ok: complete && !problems.length,
    complete,
    observedAt,
    snapshotAt: new Date(takenAt).toISOString(),
    fromDay,
    toDay,
    provider: "edari",
    problems,
    warnings: dedupeWarnings(warnings),
    coverage: { ...coverage, months: monthList },
    items: itemList,
    days: dayList,
    factCount: facts.size
  };
}

function dedupeWarnings(list) {
  const seen = new Set();
  const out = [];
  for (const w of list) {
    const k = JSON.stringify(w);
    if (seen.has(k)) continue;
    seen.add(k);
    out.push(w);
  }
  return out;
}

module.exports = { SCHEMA, buildSalesAnalytics, damascusDay, unitStatus, addDays, eachDay };
