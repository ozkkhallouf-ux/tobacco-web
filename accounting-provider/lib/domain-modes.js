"use strict";
// أوضاع المجالات التشغيلية لمنظومة OZK (Dual Provider) — المرحلة 2.
//
// provider-state.js يحدد «مزوّد» كل مجال من مجالات العقد التقنية (read.items ...).
// هذه الوحدة فوقه: 13 مجالاً كما يراها المالك في لوحة التحكم، ولكل مجال:
//   primary : ameen | edari | off   — المصدر الإنتاجي الوحيد لهذا المجال
//   shadow  : null | ameen | edari  — مصدر ثانٍ يُقرأ للمقارنة فقط، بلا أي أثر إنتاجي
//
// قواعد لا استثناء لها:
//  1. لا مجال بلا قيمة؛ غياب مجال = خطأ، لا افتراض.
//  2. shadow ≠ primary، وshadow لا يجوز لمجال مُصدِر (طباعة/أرشفة/إشعار)، لأن
//     المُصدِر في الظل يعني طباعة أو إشعاراً مكرراً.
//  3. كل مجال مُصدِر يتبع مزوّد الفواتير: primary = primary(invoices) أو off.
//     فلا تُطبع فاتورة الأمين وفاتورة الإداري لنفس الفترة معاً.
//  4. primary=edari يحتاج cutoverAt + approvedBy + approvedAt، وقراءة إداري
//     رسمية متحقق منها؛ ومجال الكتابة يحتاج فوق ذلك كتابة رسمية متحقق منها.
//  5. shadow=edari يحتاج قراءة رسمية متحقق منها: لا اتصال غير رسمي ولو للمقارنة.
//  6. الحالة الافتراضية = سلوك الإنتاج اليوم: الأمين لكل شيء، بلا ظل.

const { ProviderError } = require("./contract");

const MODES = Object.freeze({ primary: ["ameen", "edari", "off"], shadow: [null, "ameen", "edari"] });

// kind: read = قراءة إلى Supabase/الموقع، write = كتابة على البرنامج المحاسبي،
//       emitter = يُنتج أثراً خارجياً (ورقة، ملف، رسالة) فلا يقبل الظل.
const BUSINESS_DOMAINS = Object.freeze({
  items_prices_read: { kind: "read", label: "المواد والأسعار (قراءة)", contract: ["read.items", "read.prices"] },
  prices_write: { kind: "write", label: "كتابة سعر الجملة والمفرق", contract: ["write.prices"] },
  invoices: { kind: "read", label: "الفواتير", contract: ["read.invoices"] },
  print_auto: { kind: "emitter", label: "الطباعة التلقائية", contract: ["read.invoices"] },
  print_manual: { kind: "emitter", label: "الطباعة اليدوية A4", contract: ["read.invoices"] },
  reprint: { kind: "emitter", label: "إعادة الطباعة", contract: ["read.invoices"] },
  archive: { kind: "emitter", label: "الأرشفة (Drive + Telegram)", contract: ["read.invoices", "read.receipts"] },
  stock: { kind: "read", label: "المخزون والمستودعات", contract: ["read.stock"] },
  receivables: { kind: "read", label: "الذمم والحسابات", contract: ["read.parties", "read.balances", "read.ledger", "read.receipts"] },
  supabase_sync: { kind: "read", label: "مزامنة Supabase", contract: ["read.cash"] },
  reports_profit: { kind: "read", label: "التقارير والأرباح", contract: ["read.profit"] },
  telegram: { kind: "emitter", label: "تيليغرام", contract: [] },
  site: { kind: "read", label: "بقية وظائف الموقع", contract: [] },
});

const DOMAIN_KEYS = Object.freeze(Object.keys(BUSINESS_DOMAINS));

function defaultModes() {
  const domains = {};
  for (const d of DOMAIN_KEYS) domains[d] = { primary: "ameen", shadow: null };
  return { version: 2, domains };
}

function isIsoInstant(v) {
  return typeof v === "string" && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/.test(v) && !Number.isNaN(Date.parse(v));
}

// access = { read: { verified, method, evidence }, write: { ... } } من edari.constants.json
// الكتابة مجزّأة بالمجال: إثبات كتابة متحقق لا يفتح إلا المجالات المذكورة صراحة في write.domains
// (اليوم prices_write وحده). مجال كتابة جديد يحتاج دليله وإضافته بموافقة المالك.
function accessVerified(access, op, domain) {
  const a = access && access[op];
  if (!(a && a.verified === true && typeof a.method === "string" && a.method && a.evidence)) return false;
  if (op === "write") return Array.isArray(a.domains) && a.domains.includes(domain);
  return true;
}

function validateModes(modes, edariAccess) {
  if (!modes || modes.version !== 2 || typeof modes.domains !== "object" || modes.domains === null) {
    throw new ProviderError("BAD_MODES", "modes must be {version:2, domains:{...}}");
  }
  for (const d of Object.keys(modes.domains)) {
    if (!BUSINESS_DOMAINS[d]) throw new ProviderError("BAD_MODES", `unknown domain: ${d}`);
  }
  for (const d of DOMAIN_KEYS) {
    const e = modes.domains[d];
    const def = BUSINESS_DOMAINS[d];
    if (!e) throw new ProviderError("MISSING_DOMAIN", `domain not configured: ${d}`);
    if (!MODES.primary.includes(e.primary)) throw new ProviderError("BAD_PRIMARY", `${d}: primary must be ameen|edari|off`);
    const shadow = e.shadow === undefined ? null : e.shadow;
    if (!MODES.shadow.includes(shadow)) throw new ProviderError("BAD_SHADOW", `${d}: shadow must be null|ameen|edari`);
    if (shadow !== null && shadow === e.primary) throw new ProviderError("BAD_SHADOW", `${d}: shadow equals primary`);
    if (shadow !== null && def.kind === "emitter") throw new ProviderError("EMITTER_SHADOW", `${d}: an emitter cannot run in shadow (duplicate output)`);
    if (e.primary === "edari") {
      if (!isIsoInstant(e.cutoverAt)) throw new ProviderError("NO_CUTOVER", `${d}: edari needs cutoverAt (UTC ISO)`);
      if (!e.approvedBy || !isIsoInstant(e.approvedAt)) throw new ProviderError("NOT_APPROVED", `${d}: edari needs approvedBy and approvedAt`);
      if (!accessVerified(edariAccess, "read")) throw new ProviderError("EDARI_READ_UNVERIFIED", `${d}: no verified official Edari read method`);
      if (def.kind === "write" && !accessVerified(edariAccess, "write", d)) {
        throw new ProviderError("EDARI_WRITE_UNVERIFIED", `${d}: no verified official Edari write method`);
      }
    }
    if (shadow === "edari" && !accessVerified(edariAccess, "read")) {
      throw new ProviderError("EDARI_READ_UNVERIFIED", `${d}: shadow edari needs a verified official read method`);
    }
  }
  const invoicesPrimary = modes.domains.invoices.primary;
  for (const d of DOMAIN_KEYS) {
    if (BUSINESS_DOMAINS[d].kind !== "emitter" || d === "telegram") continue;
    const p = modes.domains[d].primary;
    if (p !== "off" && p !== invoicesPrimary) {
      throw new ProviderError("EMITTER_MISMATCH", `${d}: emitter primary ${p} must follow invoices (${invoicesPrimary}) or be off`);
    }
  }
  return Object.freeze(JSON.parse(JSON.stringify(modes)));
}

// ماذا يفعل عامل مزوّد معيّن في مجال معيّن؟
//   produce   : يكتب إلى جداول الإنتاج (الموقع يقرؤها) / يطبع / يرسل
//   shadow    : يقرأ ويكتب إلى جداول الظل فقط
//   idle      : لا يفعل شيئاً، ويسجّل «غير نشط» (المهمة تبقى مسجّلة ولا تُعطّل)
function workerRole(modes, domain, providerId) {
  const e = modes.domains[domain];
  if (!e) throw new ProviderError("BAD_DOMAIN", `unknown domain: ${domain}`);
  if (e.primary === providerId) return "produce";
  if (e.shadow === providerId) return "shadow";
  return "idle";
}

// مقارنة حالتين: ما الذي سيتغير؟ تُعرض للمالك قبل أي تبديل.
function diffModes(before, after) {
  const changes = [];
  for (const d of DOMAIN_KEYS) {
    const a = before.domains[d];
    const b = after.domains[d];
    if (a.primary !== b.primary || (a.shadow || null) !== (b.shadow || null)) {
      changes.push({ domain: d, label: BUSINESS_DOMAINS[d].label, from: { primary: a.primary, shadow: a.shadow || null }, to: { primary: b.primary, shadow: b.shadow || null } });
    }
  }
  return changes;
}

module.exports = { MODES, BUSINESS_DOMAINS, DOMAIN_KEYS, defaultModes, validateModes, accessVerified, workerRole, diffModes };
