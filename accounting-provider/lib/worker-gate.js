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

// إثبات الوصول الرسمي للإداري مصدره الوحيد edari.constants.json (الحارس يمنع تغييره بلا
// دليل). بدونه يُرفض أي ملف أوضاع يذكر الإداري كاملاً، فيعود عامل الأمين إلى produce
// حتى لو كان مجاله مضبوطاً صراحة على off. تعذّر القراءة ⇒ null (غير متحقق) لا انهيار.
function loadEdariAccess() {
  try {
    return require("../config/edari.constants.json").access || null;
  } catch {
    return null;
  }
}

function createWorkerGate({ providerId, domain, modesPath = DEFAULT_PATH, ledgerMode = "off", ledgerMergedClaim = false, rpc = null, log = console.log, fiscalYear = undefined, edariAccess = loadEdariAccess(), load = loadModes }) {
  let effectiveLedgerMode = ledgerMode;
  if (ledgerMode !== "off" && typeof rpc !== "function") {
    log(`[accounting-provider] ${domain}: ledger mode ${ledgerMode} requested without an RPC client; running with ledger off`);
    effectiveLedgerMode = "off";
  }
  const ledger = createEmitterLedger({ mode: effectiveLedgerMode, rpc, mergedClaim: ledgerMergedClaim, fiscalYear, log: (e) => log(`[accounting-provider] ${JSON.stringify(e)}`) });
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

module.exports = { createWorkerGate, loadEdariAccess };
