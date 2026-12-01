"use strict";
// حزمة مطابقة المحوّلات (Adapter Conformance Kit).
//
// أي محوّل للإداري (أو أي مزوّد لاحق) يجب أن يجتاز هذه الفحوص نفسها التي يجتازها الهدف
// الوهمي، قبل أن يُشغَّل في الظل. لا تتصل الحزمة بشيء: تستدعي المحوّل الممرَّر فقط.
// تُشغَّل على نسخة معزولة أو هدف وهمي، **لا على الإنتاج**: فحص الكتابة يكتب فعلاً.
//
// كل فحص يرجع { name, ok, detail } ولا يرمي، فيظهر التقرير كاملاً مرة واحدة.

const { toCanonical } = require("../lib/canonical-invoice");

const lower = (v) => String(v ?? "").trim().toLowerCase();
const key = (p) => `${lower(p.itemId)}|${p.level}`;
const sameValue = (a, b) => Number(a.unit1) === Number(b.unit1) && Number(a.unit2) === Number(b.unit2);

async function check(results, name, fn) {
  try {
    const detail = await fn();
    results.push({ name, ok: true, detail: detail || "" });
  } catch (e) {
    results.push({ name, ok: false, detail: String((e && e.message) || e) });
  }
}
function must(cond, msg) { if (!cond) throw new Error(msg); }

// ── كتابة الأسعار: عقد write.prices = writePrices + readPrices ─────────────────────────
// fixture: { items: [itemId, itemId, ...] (≥ 2، موجودة في الهدف), levels: ["wholesale", "retail"],
//            values(itemId, level, round) → {unit1, unit2} (قيم مختلفة لكل جولة) }
async function priceTargetConformance(target, fixture) {
  const results = [];
  if (!target || typeof target !== "object") {
    results.push({ name: "shape: id + readPrices + writePrices", ok: false, detail: "لا محوّل" });
    return summarize("price-target", null, results);
  }
  const { items, levels } = fixture;
  await check(results, "shape: id + readPrices + writePrices", async () => {
    must(typeof target.id === "string" && target.id, "target.id مفقود");
    must(typeof target.readPrices === "function", "readPrices مفقودة");
    must(typeof target.writePrices === "function", "writePrices مفقودة");
  });
  await check(results, "read: يعيد المطلوب وحده، بالمعرّف لا بالاسم، دون حساسية لحالة الأحرف", async () => {
    const got = await target.readPrices([items[0].toUpperCase()]);
    must(Array.isArray(got), "الناتج ليس مصفوفة");
    must(got.every((p) => lower(p.itemId) === lower(items[0])), "أعاد صنفاً غير مطلوب");
    for (const p of got) {
      must(typeof p.level === "string" && p.level, "level مفقود");
      must(Number.isFinite(Number(p.unit1)) && Number.isFinite(Number(p.unit2)), "unit1/unit2 ليست أرقاماً");
    }
    return `${got.length} سطر`;
  });
  await check(results, "read: صنف غير موجود ⇒ مصفوفة فارغة لا خطأ", async () => {
    const got = await target.readPrices(["00000000-0000-4000-8000-00000000c0de"]);
    must(Array.isArray(got) && got.length === 0, "لم يُعِد مصفوفة فارغة");
  });
  await check(results, "write ثم read-back: القيم المكتوبة تُقرأ كما هي", async () => {
    const entries = levels.map((level) => ({ itemId: items[0], level, ...fixture.values(items[0], level, 1) }));
    await target.writePrices(entries, { batchId: "conformance-batch-1", fence: 1 });
    const back = new Map((await target.readPrices([items[0]])).map((p) => [key(p), p]));
    for (const e of entries) must(back.has(key(e)) && sameValue(back.get(key(e)), e), `${key(e)} لم يُقرأ كما كُتب`);
  });
  await check(results, "write جزئي: لا يمسّ صنفاً لم يُطلب", async () => {
    const before = new Map((await target.readPrices([items[1]])).map((p) => [key(p), p]));
    await target.writePrices([{ itemId: items[0], level: levels[0], ...fixture.values(items[0], levels[0], 2) }], { batchId: "conformance-batch-2", fence: 1 });
    const after = await target.readPrices([items[1]]);
    must(after.length === before.size, "تغيّر عدد أسطر الصنف الآخر");
    for (const p of after) must(before.has(key(p)) && sameValue(before.get(key(p)), p), `${key(p)} تغيّر بلا طلب`);
  });
  await check(results, "write مكرر بنفس المفتاح: لا أثر إضافي (القيمة نفسها)", async () => {
    const e = { itemId: items[0], level: levels[0], ...fixture.values(items[0], levels[0], 3) };
    await target.writePrices([e], { batchId: "conformance-batch-3", fence: 1 });
    await target.writePrices([e], { batchId: "conformance-batch-3", fence: 1 });
    const back = (await target.readPrices([items[0]])).filter((p) => key(p) === key(e));
    must(back.length === 1 && sameValue(back[0], e), "تكرار الكتابة غيّر النتيجة أو كرر السطر");
  });
  return summarize("price-target", target.id, results);
}

// ── قراءة الفواتير: عقد read.invoices = getInvoicesChangedSince + getInvoice ────────────
// fixture: { expectedDocIds: [...] (كل ما يجب أن يظهر من بداية المؤشر)، maxPages (حماية من حلقة) }
async function invoiceReaderConformance(adapter, provider, fixture) {
  const results = [];
  if (!adapter || typeof adapter !== "object") {
    results.push({ name: "shape: getInvoicesChangedSince + getInvoice", ok: false, detail: "لا محوّل" });
    return summarize("invoice-reader", provider, results);
  }
  const maxPages = fixture.maxPages || 1000;
  const seen = new Map();
  await check(results, "shape: getInvoicesChangedSince + getInvoice", async () => {
    must(typeof adapter.getInvoicesChangedSince === "function", "getInvoicesChangedSince مفقودة");
    must(typeof adapter.getInvoice === "function", "getInvoice مفقودة");
  });
  await check(results, "paging: من مؤشر فارغ حتى nextCursor=null، بلا تكرار ولا نقص", async () => {
    let cursor = null;
    for (let page = 0; ; page++) {
      must(page < maxPages, "تجاوز حد الصفحات: المؤشر لا يتقدم");
      const res = await adapter.getInvoicesChangedSince(cursor);
      if (!res || !Array.isArray(res.items)) throw new Error("الصفحة بلا items");
      for (const raw of res.items) {
        const id = lower(raw.docId);
        must(!seen.has(id), `docId مكرر عبر الصفحات: ${id}`);
        seen.set(id, raw);
      }
      if (res.nextCursor == null) break;
      must(res.nextCursor !== cursor, "nextCursor لم يتغير");
      cursor = res.nextCursor;
    }
    const missing = fixture.expectedDocIds.map(lower).filter((id) => !seen.has(id));
    must(missing.length === 0, `مفقود: ${missing.join(",")}`);
    return `${seen.size} فاتورة`;
  });
  await check(results, "stable: المؤشر نفسه يعيد الصفحة نفسها", async () => {
    const a = await adapter.getInvoicesChangedSince(null);
    const b = await adapter.getInvoicesChangedSince(null);
    must(JSON.stringify(a.items.map((r) => lower(r.docId))) === JSON.stringify(b.items.map((r) => lower(r.docId))), "الصفحة الأولى تغيّرت بين نداءين");
  });
  await check(results, "canonical: كل فاتورة تجتاز النموذج الموحّد بلا اختلاق", async () => {
    for (const raw of seen.values()) toCanonical(provider, raw);
  });
  await check(results, "getInvoice: نفس محتوى القائمة لكل معرّف", async () => {
    const { fingerprint } = require("../lib/canonical-invoice");
    for (const [id, raw] of seen) {
      const one = await adapter.getInvoice(id);
      must(one, `getInvoice(${id}) فارغ`);
      must(fingerprint(toCanonical(provider, one)) === fingerprint(toCanonical(provider, raw)), `${id}: المحتوى مختلف`);
    }
  });
  return summarize("invoice-reader", provider, results);
}

function summarize(suite, id, results) {
  return { suite, id, ok: results.every((r) => r.ok), passed: results.filter((r) => r.ok).length, total: results.length, results };
}

module.exports = { priceTargetConformance, invoiceReaderConformance };
