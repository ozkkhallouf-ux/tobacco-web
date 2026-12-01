"use strict";
// منفّذ دورة كتابة الأسعار المعتمدة على الإداري (الأمين له مساره القائم، انظر أدناه).
//
// الدورة الواحدة، بالترتيب، وأي فشل يوقفها قبل الكتابة أو يُعلَن بعدها:
//   1. الهدف النشط لمجال prices_write = هذا الكاتب، وإلا لا شيء (idle).
//   2. قفل الكاتب الواحد (lease) — لا دورتان معاً، ولا كاتبان.
//   3. الخطة: الربط بالمعرّف فقط (identity_map)، التعارضات، غير المسعّر.
//   4. قراءة القيم الحالية من الهدف قبل الكتابة (لقطة «قبل»).
//   5. الفرق فقط: ما يطابق الهدف لا يُكتب. تشغيل ثانٍ = صفر كتابة.
//   6. حد أقصى للدفعة: دفعة أكبر من الحد تُرفض كلها (حماية من خطأ جماعي).
//   7. التحقق من القفل بالسياج (fence) مرة أخرى، ثم فتح «دفعة» في القاعدة تُرفض إن فُقد القفل.
//   8. الكتابة بمفتاح الدفعة الحتمي، ثم إعادة القراءة والمقارنة بالقيمة. مفتاح الدفعة في القاعدة
//      (writeBatchId) = الخطة + القيم «قبل»: إعادة نداء الفتح نفسه تعيد الدفعة نفسها، ولا يُفتح المفتاح
//      ثانية في دورة القفل نفسها. أما عودة الهدف لاحقاً إلى القيم القديمة ثم إعادة تطبيق السعر
//      المعتمد فمقصودة (الموقع هو المرجع)، فلا يُمنع المفتاح عبر الدورات.
//   9. إغلاق الدفعة: إن فُقد القفل أثناء الكتابة تُعلَّق in_doubt للمصالحة، ولا تُعدّ ناجحة.
//      فشل الكتابة نفسها غير محسوم (قد تكون كُتبت جزئياً) ⇒ in_doubt، إلا إن صرّح المحوّل
//      بأن شيئاً لم يُكتب (err.notApplied === true) ⇒ failed.
//  10. سجل تدقيق: القيمة القديمة والجديدة لكل سطر + خطة تراجع (القيم القديمة).
//
// المحوّل target يُحقن: { id, readPrices(itemIds), writePrices(entries, {batchId, fence}) } — عقد write.prices.
// يجب أن يجتاز accounting-provider/conformance (priceTargetConformance) قبل أي تشغيل.
// لا محوّل للإداري في المستودع بعد: يُضاف فقط بعد إثبات الوسيلة الرسمية.

const crypto = require("crypto");
const { ProviderError, WRITE_DOMAINS } = require("./contract");
const { workerRole } = require("./domain-modes");
const { planPriceBatch, diffAgainstCurrent, verifyReadBack } = require("./price-write-plan");

const DEFAULT_MAX_BATCH = 200;

// lease = {
//   acquire(domain, holder, token) → {granted, reason, fence},
//   assertValid(domain, holder, token, fence),
//   beginBatch(domain, token, fence, batchId, entries) → batchRef   (يرمي lease_lost / lease_expired),
//   finishBatch(batchRef, token, status) → "verified" | "verified:lease_lost" | "not_started:in_doubt" ...,
//   release(domain, token, fence),   (التحرير بالرمز والسياج معاً: لا يحرر عامل قديم قفل غيره)
// }  — في الإنتاج: دوال accounting_provider_*_write_lease وaccounting_write_batch_* في الهجرة 32.
async function runPriceWrite({ modes, target, lease, rows, mapResult, token, apply = false, maxBatch = DEFAULT_MAX_BATCH, now = () => new Date().toISOString() }) {
  if (!target || !target.id) throw new ProviderError("BAD_TARGET", "target adapter required");
  // عقد write.prices في contract.js: الدوال نفسها التي ينادي بها المنفّذ، فلا ينجرف الاسم بينهما.
  for (const m of WRITE_DOMAINS["write.prices"]) {
    if (typeof target[m] !== "function") throw new ProviderError("BAD_TARGET", `target lacks ${m}()`);
  }
  // المنفّذ للإداري وحده: الخطة تترجم item_guid إلى معرّف الإداري عبر identity_map. كتابة
  // أسعار الأمين تبقى على مسارها القائم (sync-approved-prices-to-ameen.ps1) ولا تمرّ من هنا.
  if (target.id !== "edari") throw new ProviderError("TARGET_NOT_SUPPORTED", `price write runner targets edari only, got ${target.id}`);
  const report = { target: target.id, apply, startedAt: now(), status: null, batchId: null, planned: 0, toWrite: 0, written: 0, skipped: [], audit: [], rollback: [], mismatches: [] };

  if (workerRole(modes, "prices_write", target.id) !== "produce") {
    report.status = "idle_not_active_target";
    return report;
  }
  const got = await lease.acquire("prices_write", target.id, token);
  if (!got || !got.granted) {
    report.status = `lease_refused:${(got && got.reason) || "unknown"}`;
    return report;
  }
  try {
    const plan = planPriceBatch(rows, mapResult);
    report.batchId = plan.batchId;
    report.planned = plan.entries.length;
    report.skipped = plan.skipped;
    const ids = [...new Set(plan.entries.map((e) => e.itemId))];
    const before = ids.length ? await target.readPrices(ids) : [];
    const toWrite = diffAgainstCurrent(plan.entries, before);
    report.toWrite = toWrite.length;
    const beforeByKey = new Map((before || []).map((c) => [`${String(c.itemId).toLowerCase()}|${c.level}`, c]));
    for (const e of toWrite) {
      const old = beforeByKey.get(`${e.itemId.toLowerCase()}|${e.level}`) || null;
      report.audit.push({ itemId: e.itemId, sourceItemGuid: e.sourceItemGuid, level: e.level, old: old ? { unit1: old.unit1, unit2: old.unit2 } : null, new: { unit1: e.unit1, unit2: e.unit2 } });
      if (old) report.rollback.push({ itemId: e.itemId, level: e.level, unit1: old.unit1, unit2: old.unit2 });
    }
    if (toWrite.length === 0) { report.status = "nothing_to_write"; return report; }
    if (toWrite.length > maxBatch) { report.status = "refused_batch_too_large"; return report; }
    if (!apply) { report.status = "dry_run"; return report; }
    report.writeBatchId = crypto.createHash("sha256").update(`${plan.batchId}|${JSON.stringify(report.audit)}`).digest("hex");

    await lease.assertValid("prices_write", target.id, token, got.fence);
    const batchRef = await lease.beginBatch("prices_write", token, got.fence, report.writeBatchId, toWrite.length);
    try {
      await target.writePrices(toWrite, { batchId: report.writeBatchId, fence: got.fence });
    } catch (err) {
      const status = err && err.notApplied === true ? "failed" : "in_doubt";
      report.batchResult = await lease.finishBatch(batchRef, token, status);
      report.status = status === "failed" ? "write_failed" : "write_in_doubt";
      report.error = String((err && err.message) || err);
      return report;
    }
    report.written = toWrite.length;
    let v;
    try {
      const after = await target.readPrices([...new Set(toWrite.map((e) => e.itemId))]);
      v = verifyReadBack(toWrite, after);
    } catch (err) {
      // كُتبت ولم يُتحقق منها: تُغلق الدفعة in_doubt قبل تحرير القفل، فلا تبقى started
      // فيرفض التحرير ويحجب السبب الأصلي ويعطّل الدورات التالية.
      report.batchResult = await lease.finishBatch(batchRef, token, "in_doubt");
      report.status = "written_unverified";
      report.error = String((err && err.message) || err);
      return report;
    }
    report.mismatches = v.mismatches;
    report.batchResult = await lease.finishBatch(batchRef, token, v.ok ? "verified" : "mismatch");
    if (String(report.batchResult).includes("lease_lost") || String(report.batchResult).startsWith("not_started")) {
      // فقد القفل أثناء الكتابة: قد يكون كاتب آخر بدأ بعد كسر القفل. لا تُعدّ النتيجة ناجحة.
      report.status = "written_lease_lost";
      return report;
    }
    report.status = v.ok ? "written_verified" : "written_mismatch";
    return report;
  } finally {
    await lease.release("prices_write", token, got.fence);
    report.finishedAt = now();
  }
}

module.exports = { DEFAULT_MAX_BATCH, runPriceWrite };
