"use strict";
// قفل الكتابة الواحد (Single Writer Lease) — نموذج منطقي مطابق لدالة SQL
// public.accounting_provider_acquire_write_lease في الهجرة المرافقة. القاعدة هي الحكم؛
// هذا النموذج للاختبار وللقراءة.
//
// الكتابة على البرنامج المحاسبي (الأسعار اليوم) لها هدف واحد فقط في أوضاع المجالات.
// القفل يضمن فوق ذلك ألا يكتب عاملان معاً:
//   * رقم سياج (fence) يتغير مع كل مالك جديد للقفل، ويثبت عند التجديد بنفس الرمز.
//   * انتهاء المهلة لا يمنح القفل لغيره: العامل القديم قد يكون متوقفاً مؤقتاً لا ميتاً.
//     القفل المنتهي يبقى «عالقاً» حتى يُكسر بقرار المالك ودليل (break_write_lease).
//   * صاحب القفل الذي انتهت مهلته لا يجدّد: يتوقف (lease_expired_stop).
//
// lease = { domain, holder, token, fence, acquiredAt, expiresAt } أو null

const { ProviderError } = require("./contract");
const { workerRole } = require("./domain-modes");

const DEFAULT_TTL_SECONDS = 300;

function decideAcquire({ modes, domain, holder, lease, now, ttlSeconds = DEFAULT_TTL_SECONDS, token, nextFence = 1 }) {
  if (!token) throw new ProviderError("BAD_LEASE", "token required");
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new ProviderError("BAD_LEASE", "now must be ISO");
  if (workerRole(modes, domain, holder) !== "produce") {
    return { granted: false, reason: "not_active_target" };
  }
  const expiresAt = new Date(nowMs + ttlSeconds * 1000).toISOString();
  if (!lease) {
    return { granted: true, lease: { domain, holder, token, fence: nextFence, acquiredAt: new Date(nowMs).toISOString(), expiresAt } };
  }
  const live = Date.parse(lease.expiresAt) > nowMs;
  if (lease.token === token) {
    if (!live) return { granted: false, reason: "lease_expired_stop", fence: lease.fence };
    return { granted: true, renewed: true, lease: { ...lease, expiresAt } };
  }
  if (!live) return { granted: false, reason: "stale_lease_needs_break", until: lease.expiresAt, fence: lease.fence };
  // نفس المزوّد لكن دورة أخرى: لا دورتان متزامنتان لنفس الكاتب أيضاً.
  return { granted: false, reason: lease.holder === holder ? "held_by_other_run" : "held_by_other", until: lease.expiresAt };
}

// قبل كل دفعة كتابة: القفل ما زال لي بنفس السياج، وحيّ، وما زلت الهدف النشط؟
function assertLeaseValid({ modes, domain, holder, lease, token, fence, now }) {
  if (workerRole(modes, domain, holder) !== "produce") throw new ProviderError("WRITER_NOT_ACTIVE", `${holder} is not the active target of ${domain}`);
  if (!lease || lease.holder !== holder || lease.token !== token) throw new ProviderError("LEASE_LOST", "lease not held by this run");
  if (fence !== undefined && lease.fence !== fence) throw new ProviderError("LEASE_LOST", "fence changed: another writer took over");
  if (Date.parse(lease.expiresAt) <= Date.parse(now)) throw new ProviderError("LEASE_EXPIRED", "lease expired; stop before writing");
  return true;
}

module.exports = { DEFAULT_TTL_SECONDS, decideAcquire, assertLeaseValid };
