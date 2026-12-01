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
//   7. التحقق من القفل مرة أخرى قبل الكتابة مباشرة.
//   8. الكتابة بمفتاح الدفعة الحتمي، ثم إعادة القراءة والمقارنة بالقيمة.
//   9. سجل تدقيق: القيمة القديمة والجديدة لكل سطر + خطة تراجع (القيم القديمة).
//
// المحوّل target يُحقن: { id, readPrices(itemIds), writePrices(entries, {batchId}) }.
// لا محوّل للإداري في المستودع بعد: يُضاف فقط بعد إثبات الوسيلة الرسمية.

const { ProviderError } = require("./contract");
const { workerRole } = require("./domain-modes");
const { planPriceBatch, diffAgainstCurrent, verifyReadBack } = require("./price-write-plan");

const DEFAULT_MAX_BATCH = 200;

// lease = { acquire(domain, holder, token) → {granted, reason}, assertValid(domain, holder, token), release(domain, token) }
async function runPriceWrite({ modes, target, lease, rows, mapResult, token, apply = false, maxBatch = DEFAULT_MAX_BATCH, now = () => new Date().toISOString() }) {
  if (!target || !target.id) throw new ProviderError("BAD_TARGET", "target adapter required");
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

    await lease.assertValid("prices_write", target.id, token);
    await target.writePrices(toWrite, { batchId: plan.batchId });
    report.written = toWrite.length;
    const after = await target.readPrices([...new Set(toWrite.map((e) => e.itemId))]);
    const v = verifyReadBack(toWrite, after);
    report.mismatches = v.mismatches;
    report.status = v.ok ? "written_verified" : "written_mismatch";
    return report;
  } finally {
    await lease.release("prices_write", token);
    report.finishedAt = now();
  }
}

module.exports = { DEFAULT_MAX_BATCH, runPriceWrite };
