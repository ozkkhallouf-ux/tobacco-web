"use strict";
// بوابة المُصدِرات: الطباعة التلقائية واليدوية وإعادة الطباعة والأرشفة وتيليغرام.
//
// تجمع ثلاثة شروط قبل أي أثر خارجي:
//   1. المجال المُصدِر ليس off، والمستند من مزوّده النشط (emissionDecision).
//   2. المستند ليس منقولاً تاريخياً، وليس قبل cutoverAt للإداري.
//   3. لم يُصدَر من قبل: مفتاح الدفتر (emitter, provider, docType, docId) فريد.
//      الدفتر الفعلي جدول Supabase بقيد UNIQUE (الهجرة المرافقة)، فلا تعتمد
//      البوابة على ذاكرة عملية واحدة.
// إعادة الطباعة اليدوية (reprint) استثناء مقصود من الشرط 3 فقط: المالك يطلبها
// عمداً، لكنها تبقى مقيّدة بالشرطين 1 و2 وتُسجَّل بمفتاح منفصل لكل طلب.

const { ProviderError } = require("./contract");
const { BUSINESS_DOMAINS } = require("./domain-modes");
const { emissionDecision } = require("./canonical-invoice");
const { BARE_ID_YEAR, scopedId } = require("./fiscal-year");

function ledgerKey(emitter, doc) {
  if (!doc || !doc.provider || !doc.docType || doc.docId === undefined || doc.docId === null || doc.docId === "") {
    throw new ProviderError("BAD_DOC", "doc needs provider, docType, docId");
  }
  return `${emitter}|${doc.provider}|${doc.docType}|${scopedId(doc.fiscalYear === undefined ? BARE_ID_YEAR : doc.fiscalYear, doc.docId).trim().toLowerCase()}`;
}

// doc = { provider, docType, docId, createdAt, migratedFromAmeen }
// ledger = Set(ledgerKey) — في الإنتاج: استعلام على الجدول قبل الإدراج، والقيد UNIQUE هو الحكم النهائي.
function decide(modes, emitter, doc, ledger) {
  const def = BUSINESS_DOMAINS[emitter];
  if (!def || def.kind !== "emitter") throw new ProviderError("BAD_DOMAIN", `not an emitter: ${emitter}`);
  const entry = modes.domains[emitter];
  if (entry.primary === "off") return { emit: false, reason: "emitter_off" };
  const source = emitter === "telegram" ? entry.primary : modes.domains.invoices.primary;
  const cutoverAt = source === "edari" ? modes.domains.invoices.cutoverAt || entry.cutoverAt || null : null;
  const d = emissionDecision({ provider: doc.provider, migratedFromAmeen: !!doc.migratedFromAmeen, createdAt: doc.createdAt }, { activeProvider: source, cutoverAt });
  if (d !== "emit") return { emit: false, reason: d };
  if (emitter === "reprint") return { emit: true, reason: "owner_reprint", key: null };
  const key = ledgerKey(emitter, doc);
  if (ledger && ledger.has(key)) return { emit: false, reason: "already_emitted", key };
  return { emit: true, reason: "emit", key };
}

module.exports = { ledgerKey, decide };
