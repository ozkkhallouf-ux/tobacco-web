"use strict";
// شروط تبديل مزوّد مجال، والتراجع الآمن إلى الأمين.
//
// المالك يطلب التبديل من اللوحة (طلب، لا تبديل مباشر). الحكم النهائي في القاعدة:
// public.accounting_provider_resolve_switch تحسب القرار من أدلتها المخزّنة (نتائج المقارن،
// فحوص التراجع، الأقفال والدفاتر) ولا تقبل «مسموح» من المستدعي. هذه الدالة نسخة مطابقة
// للقواعد نفسها، للعرض المسبق على المالك وللاختبار؛ لا يُعتمد عليها وحدها في أي تبديل.

const { ProviderError } = require("./contract");
const { BUSINESS_DOMAINS, validateModes } = require("./domain-modes");

// الهجرة 38 (قرار المالك 2026-12-07): لا أيام انتظار ثابتة؛ يوم واحد بنتائج، صفر فرق في كامل الفترة، ونتيجة
// نظيفة خلال آخر ساعة (shadowReport.freshCleanRun). قبل تطبيق 38 تبقى القاعدة على 7 أيام، والحكم لها دائماً.
const MIN_CLEAN_SHADOW_DAYS = 1;
const EMITTERS_FOLLOWING_INVOICES = Object.freeze(["print_auto", "print_manual", "reprint", "archive"]);

// request = { domain, toPrimary, toShadow, requestedBy, requestedAt, approvedBy, approvedAt, cutoverAt }
// evidence = {
//   edariAccess,                         // من edari.constants.json
//   shadowReport: { cleanDays, unexplainedDiffs },   // للانتقال إلى الإداري (لا تجاوز يدوي للفروقات)
//   pendingWrites,                       // دفعات أسعار معلّقة لم تُطبّق
//   inFlight: { leases: [domain], unresolvedBatches: [domain], unconfirmedEmissions: [domain] },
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
  // البقاء على الإداري (تعديل الظل وحده) لا يغيّر موعد التحويل الأصلي، كما في القاعدة.
  const stayingOnEdari = request.toPrimary === "edari" && current.primary === "edari";
  if (stayingOnEdari) {
    Object.assign(entry, { cutoverAt: current.cutoverAt, approvedBy: current.approvedBy, approvedAt: current.approvedAt });
    if (request.cutoverAt) reasons.push("cutover_immutable");
  } else if (request.toPrimary === "edari") Object.assign(entry, { cutoverAt: request.cutoverAt, approvedBy: request.approvedBy, approvedAt: request.approvedAt });
  if (request.toPrimary === "off") entry.offFrom = current.primary === "off" ? current.offFrom : current.primary;
  next.domains[request.domain] = entry;
  // تبديل الفواتير يجرّ كل مُصدِر يتبعها (غير المطفأ) في الخطوة نفسها، كما في القاعدة.
  const targets = [request.domain];
  if (request.domain === "invoices" && request.toPrimary !== current.primary) {
    for (const d of EMITTERS_FOLLOWING_INVOICES) {
      if (modes.domains[d].primary === "off") continue;
      const e = { primary: request.toPrimary, shadow: null };
      if (request.toPrimary === "edari") Object.assign(e, { cutoverAt: request.cutoverAt, approvedBy: request.approvedBy, approvedAt: request.approvedAt });
      next.domains[d] = e;
      targets.push(d);
    }
  }

  if (request.toPrimary === "edari" && current.primary !== "edari") {
    const r = evidence.shadowReport;
    if (def.kind === "emitter") {
      // المُصدِر لا ظل له أصلاً (EMITTER_SHADOW). دليل الظل هو فترة الفواتير التي
      // يتبعها، وقد اجتازت شروطها حين انتقلت؛ فالمطلوب أن تكون الفواتير على الإداري فعلاً.
      if (modes.domains.invoices.primary !== "edari") reasons.push("emitter_source_not_on_edari");
    } else if (!r || current.shadow !== "edari") reasons.push("no_shadow_period");
    else {
      if ((r.cleanDays || 0) < MIN_CLEAN_SHADOW_DAYS) reasons.push("shadow_not_clean_enough");
      if ((r.unexplainedDiffs || 0) > 0) reasons.push("unexplained_diffs");
      if (r.freshCleanRun === false) reasons.push("shadow_not_fresh");
    }
    if (def.kind === "write" && evidence.pendingWrites > 0) reasons.push("pending_writes_on_old_target");
  }

  let missing = [];
  // العودة المحاسبية إلى الأمين، من الإداري أو من إطفاء طارئ له، تحتاج دليل التراجع.
  const fromEdari = current.primary === "edari" || (current.primary === "off" && current.offFrom === "edari");
  if (request.toPrimary === "ameen" && fromEdari && def.kind !== "emitter") {
    const rb = evidence.rollback;
    if (!rb) reasons.push("rollback_evidence_missing");
    else {
      missing = rb.edariOpsSince.filter((op) => !rb.foundInAmeen.has(`${op.type}:${op.id}`));
      if (missing.length) reasons.push("edari_ops_missing_in_ameen");
      const a = Date.parse(rb.ameenLastTxnAt || "");
      const e = Date.parse(rb.edariLastTxnAt || "");
      if (Number.isFinite(e) && !(Number.isFinite(a) && a >= e)) reasons.push("ameen_older_than_edari");
      // دليل المزامنة بعد الفحص (كما في القاعدة): اتصال سليم بلا خطأ بعده، مزامنة لاحقة وحديثة،
      // وآخر حركة معروفة لا تتراجع زمنياً. rb.sync = { checkedAt, now, edari: status, ameen: status }.
      if (rb.sync) reasons.push(...syncEvidenceReasons(rb.sync, rb));
    }
  }

  // لا تبديل أثناء كتابة أو إصدار جارٍ أو غير محسوم في أي مجال سيتغير، عدا إيقاف الإداري
  // الطارئ (off): لا يُفعّل مزوّداً، فلا يُنتظر الجاري ولا يُشترط دليل عودة للأمين.
  const emergencyOff = current.primary === "edari" && request.toPrimary === "off";
  const f = emergencyOff ? {} : evidence.inFlight || {};
  const touches = (list) => (list || []).some((d) => targets.includes(d));
  if (touches(f.leases)) reasons.push("write_lease_active");
  if (touches(f.unresolvedBatches)) reasons.push("write_batch_unresolved");
  if (touches(f.unconfirmedEmissions)) reasons.push("emissions_in_flight");

  // الحالة الناتجة يجب أن تكون صالحة بكاملها (تبعية المُصدِرات، الوصول الرسمي...).
  try {
    validateModes(next, evidence.edariAccess);
  } catch (err) {
    reasons.push(`invalid_result:${err.code}`);
  }
  // الشروط مستوفاة لكن موعد التحويل لم يحن: الطلب يبقى معلّقاً بلا تغيير.
  const nowMs = Date.parse(evidence.now || new Date().toISOString());
  if (reasons.length === 0 && request.toPrimary === "edari" && current.primary !== "edari" && Date.parse(request.cutoverAt || "") > nowMs) {
    return { allowed: false, deferred: true, reasons: ["cutover_not_reached"], missing, targets, next: null };
  }
  return { allowed: reasons.length === 0, reasons, missing, targets, next: reasons.length === 0 ? next : null };
}

// status = { connection, lastSyncAt, lastErrorAt, lastSourceTxnAt } (accounting_provider_status).
function syncEvidenceReasons(sync, rb) {
  const out = [];
  const t = (x) => Date.parse(x || "");
  const checked = t(sync.checkedAt);
  const now = t(sync.now || new Date().toISOString());
  const one = (who, st, lastAtCheck, movedIsBad) => {
    if (!st || !(t(st.lastSyncAt) >= checked)) return out.push(`${who}_not_synced_after_check`);
    if (st.connection !== "ok") return out.push(`${who}_connection_not_ok`);
    if (Number.isFinite(t(st.lastErrorAt)) && t(st.lastErrorAt) >= checked) return out.push(`${who}_error_after_check`);
    if (t(st.lastSyncAt) > now + 60000 || t(st.lastSyncAt) < now - 15 * 60000) return out.push(who === "edari" ? "edari_sync_stale" : "ameen_sync_not_fresh");
    const last = t(st.lastSourceTxnAt);
    if (!Number.isFinite(last) || last > now + 60000) return out.push(`${who}_last_txn_${Number.isFinite(last) ? "in_future" : "unknown"}`);
    if (Number.isFinite(t(lastAtCheck)) && last < t(lastAtCheck)) return out.push(`${who}_txn_regressed`);
    if (movedIsBad && Number.isFinite(t(lastAtCheck)) && last > t(lastAtCheck)) out.push("edari_moved_after_check");
    return null;
  };
  one("edari", sync.edari, rb.edariLastTxnAt, true);
  one("ameen", sync.ameen, rb.ameenLastTxnAt, false);
  return out;
}

module.exports = { MIN_CLEAN_SHADOW_DAYS, evaluateSwitch, syncEvidenceReasons };
