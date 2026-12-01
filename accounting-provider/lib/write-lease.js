"use strict";
// قفل الكتابة الواحد (Single Writer Lease) — نموذج منطقي مطابق لدالة SQL
// public.accounting_provider_acquire_write_lease في الهجرة المرافقة.
//
// الكتابة على البرنامج المحاسبي (الأسعار اليوم) لها هدف واحد فقط في أوضاع
// المجالات. القفل يضمن فوق ذلك ألا يكتب عاملان معاً حتى لو أخطأ الإعداد مؤقتاً
// (مثلاً لحظة تبديل الهدف بينما دورة قديمة ما زالت تعمل).
//
// lease = { domain, holder, token, acquiredAt, expiresAt } أو null

const { ProviderError } = require("./contract");
const { workerRole } = require("./domain-modes");

const DEFAULT_TTL_SECONDS = 300;

function decideAcquire({ modes, domain, holder, lease, now, ttlSeconds = DEFAULT_TTL_SECONDS, token }) {
  if (!token) throw new ProviderError("BAD_LEASE", "token required");
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new ProviderError("BAD_LEASE", "now must be ISO");
  if (workerRole(modes, domain, holder) !== "produce") {
    return { granted: false, reason: "not_active_target" };
  }
  if (lease && Date.parse(lease.expiresAt) > nowMs && lease.holder !== holder) {
    return { granted: false, reason: "held_by_other", heldBy: lease.holder, until: lease.expiresAt };
  }
  if (lease && Date.parse(lease.expiresAt) > nowMs && lease.holder === holder && lease.token !== token) {
    // نفس المزوّد لكن دورة أخرى: لا دورتان متزامنتان لنفس الكاتب أيضاً.
    return { granted: false, reason: "held_by_other_run", until: lease.expiresAt };
  }
  const next = {
    domain, holder, token,
    acquiredAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(nowMs + ttlSeconds * 1000).toISOString(),
  };
  return { granted: true, lease: next };
}

// قبل كل دفعة كتابة: القفل ما زال لي وما زلت الهدف النشط؟
function assertLeaseValid({ modes, domain, holder, lease, token, now }) {
  if (workerRole(modes, domain, holder) !== "produce") throw new ProviderError("WRITER_NOT_ACTIVE", `${holder} is not the active target of ${domain}`);
  if (!lease || lease.holder !== holder || lease.token !== token) throw new ProviderError("LEASE_LOST", "lease not held by this run");
  if (Date.parse(lease.expiresAt) <= Date.parse(now)) throw new ProviderError("LEASE_EXPIRED", "lease expired; stop before writing");
  return true;
}

module.exports = { DEFAULT_TTL_SECONDS, decideAcquire, assertLeaseValid };
