"use strict";
// عقد مزوّد البيانات المحاسبية (Accounting Provider) — المرحلة 1.
//
// الفكرة: كل مستهلك في منظومة OZK (المزامنة، الطباعة، الأرشفة، الأسعار) يطلب
// بيانات «مجال» محدد من مزوّد، لا من جداول نظام بعينه. للأمين مزوّد قائم (الكود
// الحالي)، وللإداري مزوّد لاحق. هذا الملف يحدد المجالات والدوال وحدها؛ لا يتصل
// بأي قاعدة بيانات ولا يعرف أسماء جداول.

const READ_DOMAINS = Object.freeze({
  "read.items": ["getItems"],
  "read.stock": ["getStock"],
  "read.parties": ["getParties"],
  "read.balances": ["getBalances"],
  "read.ledger": ["getLedger"],
  "read.invoices": ["getInvoicesChangedSince", "getInvoice"],
  "read.receipts": ["getReceiptsChangedSince"],
  "read.cash": ["getCashMovement"],
  "read.profit": ["getDailyProfit"],
  "read.prices": ["getPrices"],
});

// الكتابة مجال منفصل بدوال منفصلة، ولا يُحمَّل مع القراءة.
const WRITE_DOMAINS = Object.freeze({
  "write.prices": ["writePrices", "readBackPrices"],
});

const ALL_DOMAINS = Object.freeze({ ...READ_DOMAINS, ...WRITE_DOMAINS });
const PROVIDER_IDS = Object.freeze(["ameen", "edari"]);

class ProviderError extends Error {
  constructor(code, message) {
    super(message);
    this.name = "ProviderError";
    this.code = code;
  }
}

// يتحقق أن المزوّد يصرّح بالمجالات التي يدّعيها وأن دوالها موجودة.
// مجال غير مُعلن = غير مدعوم، ويُرفض طلبه صراحة بدل أن يفشل صامتاً.
function assertProviderShape(provider) {
  if (!provider || typeof provider !== "object") throw new ProviderError("BAD_PROVIDER", "provider must be an object");
  if (!PROVIDER_IDS.includes(provider.id)) throw new ProviderError("BAD_PROVIDER", `unknown provider id: ${provider.id}`);
  if (!Array.isArray(provider.domains)) throw new ProviderError("BAD_PROVIDER", "provider.domains must be an array");
  for (const domain of provider.domains) {
    const methods = ALL_DOMAINS[domain];
    if (!methods) throw new ProviderError("BAD_PROVIDER", `unknown domain: ${domain}`);
    for (const m of methods) {
      if (typeof provider[m] !== "function") {
        throw new ProviderError("BAD_PROVIDER", `${provider.id} declares ${domain} but has no ${m}()`);
      }
    }
  }
  return true;
}

module.exports = { READ_DOMAINS, WRITE_DOMAINS, ALL_DOMAINS, PROVIDER_IDS, ProviderError, assertProviderShape };
