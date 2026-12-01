"use strict";
// بوابة عامل واحد (طباعة، أرشفة، ...) على Windows: هل يعمل هذا العامل الآن، وهل
// يُصدر هذا المستند؟ تجمع local-modes (المصدر النشط للمجال) وemitter-ledger-client
// (منع التكرار عبر الأجهزة).
//
// الافتراضي لعامل الأمين اليوم: لا ملف أوضاع + ledgerMode=off ⇒ shouldRun()=true
// وclaim() ⇒ emit بلا أي اتصال. أي أن إضافة البوابة لا تغيّر سلوك الأمين إطلاقاً
// حتى يُنشأ ملف الأوضاع ويُفعَّل الدفتر، كلٌّ بموافقة منفصلة.

const { loadModes, roleFor, DEFAULT_PATH } = require("./local-modes");
const { createEmitterLedger } = require("./emitter-ledger-client");

function createWorkerGate({ providerId, domain, modesPath = DEFAULT_PATH, ledgerMode = "off", rpc = null, log = console.log, edariAccess = null, load = loadModes }) {
  let effectiveLedgerMode = ledgerMode;
  if (ledgerMode !== "off" && typeof rpc !== "function") {
    log(`[accounting-provider] ${domain}: ledger mode ${ledgerMode} requested without an RPC client; running with ledger off`);
    effectiveLedgerMode = "off";
  }
  const ledger = createEmitterLedger({ mode: effectiveLedgerMode, rpc, log: (e) => log(`[accounting-provider] ${JSON.stringify(e)}`) });
  let lastRole = null;
  let lastWarning = null;

  function currentRole() {
    const r = roleFor(domain, providerId, load(modesPath, edariAccess));
    if (r.role !== lastRole) {
      if (lastRole !== null || r.role !== "produce") log(`[accounting-provider] ${domain}/${providerId}: role ${lastRole || "-"} → ${r.role} (${r.source})`);
      lastRole = r.role;
    }
    if (r.warning && r.warning !== lastWarning) log(`[accounting-provider] ${domain}: ${r.warning}`);
    lastWarning = r.warning || null;
    return r.role;
  }

  return {
    ledgerMode: effectiveLedgerMode,
    shouldRun: () => currentRole() === "produce",
    claim: (doc) => ledger.claim(domain, { provider: providerId, ...doc }),
    finish: (doc, claim, success) => ledger.finish(domain, { provider: providerId, ...doc }, claim, success),
  };
}

module.exports = { createWorkerGate };
