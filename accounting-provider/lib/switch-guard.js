"use strict";
// شروط تبديل مزوّد مجال، والتراجع الآمن إلى الأمين.
//
// المالك يطلب التبديل من اللوحة (طلب، لا تبديل مباشر). عامل Windows يطبّق هذه
// الدالة على الطلب ويقبل أو يرفض مع الأسباب. لا تبديل صامت، ولا تراجع جزئي.

const { ProviderError } = require("./contract");
const { BUSINESS_DOMAINS, validateModes } = require("./domain-modes");

const MIN_CLEAN_SHADOW_DAYS = 7;

// request = { domain, toPrimary, toShadow, requestedBy, requestedAt, approvedBy, approvedAt, cutoverAt }
// evidence = {
//   edariAccess,                         // من edari.constants.json
//   shadowReport: { cleanDays, unexplainedDiffs, acceptedBy },   // للانتقال إلى الإداري
//   pendingWrites,                       // دفعات أسعار معلّقة لم تُطبّق
//   rollback: { edariOpsSince: [{type, id, total}], foundInAmeen: Set("type:id"), ameenLastTxnAt, edariLastTxnAt },
// }
function evaluateSwitch(modes, request, evidence) {
  const reasons = [];
  const def = BUSINESS_DOMAINS[request.domain];
  if (!def) throw new ProviderError("BAD_DOMAIN", `unknown domain: ${request.domain}`);
  const current = modes.domains[request.domain];
  if (!request.approvedBy || !request.approvedAt) reasons.push("owner_approval_missing");

  const next = JSON.parse(JSON.stringify(modes));
  const entry = { primary: request.toPrimary, shadow: request.toShadow === undefined ? current.shadow : request.toShadow };
  if (request.toPrimary === "edari") Object.assign(entry, { cutoverAt: request.cutoverAt, approvedBy: request.approvedBy, approvedAt: request.approvedAt });
  next.domains[request.domain] = entry;

  if (request.toPrimary === "edari" && current.primary !== "edari") {
    const r = evidence.shadowReport;
    if (def.kind === "emitter") {
      // المُصدِر لا ظل له أصلاً (EMITTER_SHADOW). دليل الظل هو فترة الفواتير التي
      // يتبعها، وقد اجتازت شروطها حين انتقلت؛ فالمطلوب أن تكون الفواتير على الإداري فعلاً.
      if (modes.domains.invoices.primary !== "edari") reasons.push("emitter_source_not_on_edari");
    } else if (!r || current.shadow !== "edari") reasons.push("no_shadow_period");
    else {
      if ((r.cleanDays || 0) < MIN_CLEAN_SHADOW_DAYS && !r.acceptedBy) reasons.push("shadow_not_clean_enough");
      if ((r.unexplainedDiffs || 0) > 0 && !r.acceptedBy) reasons.push("unexplained_diffs");
    }
    if (def.kind === "write" && evidence.pendingWrites > 0) reasons.push("pending_writes_on_old_target");
  }

  let missing = [];
  if (request.toPrimary === "ameen" && current.primary === "edari") {
    const rb = evidence.rollback;
    if (!rb) reasons.push("rollback_evidence_missing");
    else {
      missing = rb.edariOpsSince.filter((op) => !rb.foundInAmeen.has(`${op.type}:${op.id}`));
      if (missing.length) reasons.push("edari_ops_missing_in_ameen");
      const a = Date.parse(rb.ameenLastTxnAt || "");
      const e = Date.parse(rb.edariLastTxnAt || "");
      if (Number.isFinite(e) && !(Number.isFinite(a) && a >= e)) reasons.push("ameen_older_than_edari");
    }
  }

  // الحالة الناتجة يجب أن تكون صالحة بكاملها (تبعية المُصدِرات، الوصول الرسمي...).
  try {
    validateModes(next, evidence.edariAccess);
  } catch (err) {
    reasons.push(`invalid_result:${err.code}`);
  }
  return { allowed: reasons.length === 0, reasons, missing, next: reasons.length === 0 ? next : null };
}

module.exports = { MIN_CLEAN_SHADOW_DAYS, evaluateSwitch };
