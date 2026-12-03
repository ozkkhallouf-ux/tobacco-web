"use strict";
// حالة المزوّد النشط لكل مجال، وحارس «كاتب واحد فقط».
//
// المكان المقصود للملف على Windows (لاحقاً، بموافقة):
//   C:\ProgramData\OZK-TOBACCO\AccountingProvider\provider.json  (كتابة: Administrators/SYSTEM فقط)
// هذه الوحدة لا تقرأ القرص؛ تتحقق من كائن يُعطى لها، فتُختبر ببيانات وهمية.
//
// القواعد:
//  - كل مجال في العقد له مزوّد واحد صريح. غياب مجال = خطأ، لا افتراض.
//  - write.prices له «هدف» واحد: ameen | edari | none. لا قيمة «كلاهما» أصلاً.
//  - مزوّد الإداري لا يُقبل لمجال إلا مع cutoverAt (لحظة التبديل) وموافقة مسجّلة
//    (approvedBy + approvedAt)، ومع ثوابت إداري متحقق منها (verified=true).
//  - الحالة الافتراضية الآمنة: كل المجالات ameen، وهي سلوك الإنتاج اليوم.

const { ALL_DOMAINS, READ_DOMAINS, ProviderError } = require("./contract");

const WRITE_TARGETS = Object.freeze(["ameen", "edari", "none"]);

function defaultState() {
  const domains = {};
  for (const d of Object.keys(READ_DOMAINS)) domains[d] = { provider: "ameen" };
  domains["write.prices"] = { target: "ameen" };
  return { version: 1, domains };
}

function isIsoInstant(v) {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) && !Number.isNaN(Date.parse(v));
}

function requireApproval(domain, entry) {
  if (!isIsoInstant(entry.cutoverAt)) throw new ProviderError("NO_CUTOVER", `${domain}: edari needs cutoverAt (UTC ISO)`);
  if (!entry.approvedBy || !isIsoInstant(entry.approvedAt)) {
    throw new ProviderError("NOT_APPROVED", `${domain}: edari needs approvedBy and approvedAt`);
  }
}

// يرجع نسخة مجمّدة صالحة أو يرمي ProviderError. edariConstants = محتوى edari.constants.json.
function validateState(state, edariConstants) {
  if (!state || state.version !== 1 || typeof state.domains !== "object") {
    throw new ProviderError("BAD_STATE", "provider state must be {version:1, domains:{...}}");
  }
  const known = new Set(Object.keys(ALL_DOMAINS));
  for (const d of Object.keys(state.domains)) {
    if (!known.has(d)) throw new ProviderError("BAD_STATE", `unknown domain in state: ${d}`);
  }
  for (const d of known) {
    const entry = state.domains[d];
    if (!entry) throw new ProviderError("MISSING_DOMAIN", `domain not configured: ${d}`);
    if (d === "write.prices") {
      if (!WRITE_TARGETS.includes(entry.target)) throw new ProviderError("BAD_TARGET", `write.prices target must be one of ${WRITE_TARGETS}`);
      if (entry.target === "edari") requireApproval(d, entry);
    } else {
      if (entry.provider !== "ameen" && entry.provider !== "edari") throw new ProviderError("BAD_PROVIDER", `${d}: provider must be ameen or edari`);
      if (entry.provider === "edari") requireApproval(d, entry);
    }
  }
  const usesEdari = [...known].some((d) => (state.domains[d].provider || state.domains[d].target) === "edari");
  if (usesEdari && !(edariConstants && edariConstants.verified === true)) {
    throw new ProviderError("EDARI_UNVERIFIED", "edari constants are not verified; edari cannot be active for any domain");
  }
  return Object.freeze(JSON.parse(JSON.stringify(state)));
}

// يُستدعى من كل كاتب قبل كل دفعة. writerId = النظام الذي يكتب إليه هذا الكاتب.
function assertWriterMayRun(state, writerId) {
  const target = state.domains["write.prices"].target;
  if (target !== writerId) {
    throw new ProviderError("WRITER_NOT_ACTIVE", `price writer for ${writerId} refused: active target is ${target}`);
  }
  return true;
}

function providerFor(state, domain) {
  if (!READ_DOMAINS[domain]) throw new ProviderError("BAD_DOMAIN", `not a read domain: ${domain}`);
  return state.domains[domain].provider;
}

module.exports = { WRITE_TARGETS, defaultState, validateState, assertWriterMayRun, providerFor };
