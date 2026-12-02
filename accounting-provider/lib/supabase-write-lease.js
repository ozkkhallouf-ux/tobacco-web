"use strict";
// قفل الكاتب الواحد على Supabase (الهجرة 32) بواجهة lease التي ينتظرها price-write-runner.
// rpc(name, args) يُحقن (Supabase REST بحساب عامل المحاسبة المسجّل)؛ لا مفاتيح هنا.
//
// القاعدة هي الحكم: لا يُمنح القفل إلا للمزوّد الأساسي لمجال prices_write، ولا تُفتح دفعة بعد
// فقدانه، ودفعة غير محسومة (in_doubt/mismatch) تحجب كل كتابة حتى مصالحة المالك.

const { ProviderError } = require("./contract");

function createSupabaseWriteLease({ rpc, ttlSeconds = 300 } = {}) {
  if (typeof rpc !== "function") throw new ProviderError("BAD_LEASE", "rpc required");
  if (!(ttlSeconds >= 30 && ttlSeconds <= 3600)) throw new ProviderError("BAD_LEASE", "ttlSeconds must be 30..3600");
  const acquireRaw = (domain, holder, token) => rpc("accounting_provider_acquire_write_lease", { p_domain: domain, p_holder: holder, p_token: token, p_ttl_seconds: ttlSeconds });
  return {
    async acquire(domain, holder, token) {
      const r = await acquireRaw(domain, holder, token);
      return { granted: !!(r && r.granted), reason: r && r.reason, fence: r && r.fence };
    },
    // تجديد بالرمز نفسه = تحقق: السياج نفسه وما زال حياً وما زلت الهدف النشط، وإلا توقف قبل الكتابة.
    async assertValid(domain, holder, token, fence) {
      const r = await acquireRaw(domain, holder, token);
      if (!r || !r.granted) throw new ProviderError("LEASE_LOST", `lease not renewed: ${(r && r.reason) || "unknown"}`);
      if (Number(r.fence) !== Number(fence)) throw new ProviderError("LEASE_LOST", "fence changed: another writer took over");
      return true;
    },
    async beginBatch(domain, token, fence, batchId, entries) {
      return rpc("accounting_write_batch_begin", { p_domain: domain, p_token: token, p_fence: fence, p_batch_id: String(batchId).slice(0, 100), p_entries: entries });
    },
    async finishBatch(batchRef, token, status) {
      return rpc("accounting_write_batch_finish", { p_batch: batchRef, p_token: token, p_status: status });
    },
    async release(domain, token, fence) {
      try { return await rpc("accounting_provider_release_write_lease", { p_domain: domain, p_token: token, p_fence: fence }); } catch (_) { return "release_failed"; }
    },
  };
}

module.exports = { createSupabaseWriteLease };
