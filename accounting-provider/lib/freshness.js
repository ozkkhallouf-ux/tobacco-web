"use strict";
// حداثة البيانات ومنع العرض القديم.
//
// الحداثة تُقاس بآخر حركة حقيقية في البرنامج المحاسبي (lastSourceTxnAt)، لا
// بوقت آخر مزامنة: أمين مجمّد يُزامَن كل دقيقة سيبدو «حديثاً» لولا ذلك.
// ولا يوجد fallback: إن تأخر المصدر النشط يُعرض هو نفسه مع شريط تأخر، ولا
// تُستبدل بياناته ببيانات المزوّد الآخر أبداً.

const { ProviderError } = require("./contract");

// حدود افتراضية بالدقائق (قابلة للتعديل من الإعداد لاحقاً).
const DEFAULT_LIMITS = Object.freeze({
  syncStaleMinutes: 15, // لم تصل مزامنة ناجحة منذ ...
  sourceQuietMinutes: 24 * 60, // لا حركة حقيقية منذ ... (في يوم عمل)
});

// status = { provider, lastSyncAt, lastSourceTxnAt, lastErrorAt, lastError, frozenSince }
function evaluate(status, now, limits = DEFAULT_LIMITS) {
  const nowMs = Date.parse(now);
  if (!Number.isFinite(nowMs)) throw new ProviderError("BAD_TIME", "now must be ISO");
  if (!status) return { level: "unknown", reasons: ["no_status"] };
  const reasons = [];
  if (status.frozenSince) reasons.push("source_frozen");
  const sync = Date.parse(status.lastSyncAt || "");
  if (!Number.isFinite(sync)) reasons.push("never_synced");
  else if (nowMs - sync > limits.syncStaleMinutes * 60000) reasons.push("sync_stale");
  const err = Date.parse(status.lastErrorAt || "");
  if (Number.isFinite(err) && (!Number.isFinite(sync) || err > sync)) reasons.push("last_run_failed");
  const src = Date.parse(status.lastSourceTxnAt || "");
  if (!Number.isFinite(src)) reasons.push("no_source_activity");
  else if (nowMs - src > limits.sourceQuietMinutes * 60000) reasons.push("source_quiet");
  let level = "fresh";
  if (reasons.includes("source_frozen") || reasons.includes("never_synced")) level = "stale";
  else if (reasons.includes("sync_stale") || reasons.includes("last_run_failed")) level = "stale";
  else if (reasons.length) level = "warn";
  return { level, reasons, asOf: status.lastSourceTxnAt || null };
}

// المصدر المعروض للموقع/التقارير = primary دائماً. لا fallback.
function displaySource(modes, domain, statuses, now) {
  const e = modes.domains[domain];
  if (!e) throw new ProviderError("BAD_DOMAIN", `unknown domain: ${domain}`);
  if (e.primary === "off") return { provider: null, banner: "domain_off" };
  const f = evaluate(statuses[e.primary], now);
  return { provider: e.primary, freshness: f, banner: f.level === "fresh" ? null : "stale_source" };
}

// تقارير cron الموجهة للمالك: ترسل الأرقام فقط من مصدر حديث، وإلا رسالة تأخر.
function reportDecision(modes, domain, statuses, now) {
  const d = displaySource(modes, domain, statuses, now);
  if (!d.provider) return { action: "skip", reason: "domain_off" };
  if (d.freshness.level === "stale") return { action: "send_stale_notice", provider: d.provider, asOf: d.freshness.asOf, reasons: d.freshness.reasons };
  return { action: "send", provider: d.provider };
}

module.exports = { DEFAULT_LIMITS, evaluate, displaySource, reportDecision };
