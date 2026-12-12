"use strict";
// مزوّد الإداري — الواجهة فقط، بلا أي افتراض لأسماء جداول أو حقول.
//
// لا يعرف هذا الملف NexusDB ولا ODBC ولا أسماء ملفات File15n/file14n. كل وصول فعلي
// يأتي من «محوّل» (adapter) يُحقن من الخارج بعد أن يُثبت مساره رسمياً (جواب المطوّر
// أو قراءة على نسخة معزولة) وبموافقة المالك. بلا محوّل، أو بثوابت غير متحقق منها،
// كل دالة ترمي EDARI_NOT_CONFIGURED — فلا يمكن تشغيله على الإنتاج «بالخطأ».
//
// ما يضيفه فوق المحوّل: التحقق من الناتج (النموذج الموحّد) وترجمة المعرّفات إلى
// معرّفات الأمين عبر identity map، فيبقى Supabase والموقع على المفاتيح الحالية.

const { ALL_DOMAINS, ProviderError } = require("../contract");
const { toCanonical } = require("../canonical-invoice");
const { reverse } = require("../identity-map");

function notConfigured(reason) {
  return new ProviderError("EDARI_NOT_CONFIGURED", `edari provider not configured: ${reason}`);
}

// opts: { constants (edari.constants.json), adapter, identityMap (ناتج validateMap) }
function createEdariProvider(opts = {}) {
  const { constants, adapter, identityMap } = opts;
  let reason = null;
  if (!constants || constants.verified !== true) reason = "constants not verified";
  else if (!adapter || typeof adapter !== "object") reason = "no adapter (no supported read path yet)";
  else if (!identityMap || !identityMap.ok) reason = "identity map missing or invalid";

  const guard = (domain, method) => {
    if (reason) throw notConfigured(reason);
    if (typeof adapter[method] !== "function") throw notConfigured(`adapter lacks ${method} for ${domain}`);
  };

  const provider = { id: "edari", domains: Object.keys(ALL_DOMAINS), configured: reason === null, reason };
  for (const [domain, methods] of Object.entries(ALL_DOMAINS)) {
    for (const m of methods) {
      provider[m] = async (...args) => {
        guard(domain, m);
        return adapter[m](...args);
      };
    }
  }

  // الفواتير: تحقق صارم ثم ترجمة المعرّفات إلى الأمين.
  provider.getInvoice = async (docId) => {
    guard("read.invoices", "getInvoice");
    return toAmeenKeys(toCanonical("edari", await adapter.getInvoice(docId)));
  };
  provider.getInvoicesChangedSince = async (cursor) => {
    guard("read.invoices", "getInvoicesChangedSince");
    const page = await adapter.getInvoicesChangedSince(cursor);
    const items = (page && Array.isArray(page.items) ? page.items : []).map((r) => toAmeenKeys(toCanonical("edari", r)));
    // undated: رؤوس بلا تاريخ، مرفوضة من الطباعة والأرشفة والإرسال، تُمرَّر كما هي ليراها المراجع.
    return { items, undated: page && Array.isArray(page.undated) ? page.undated : [], nextCursor: page ? page.nextCursor ?? null : null };
  };

  // لا يغيّر docId/provider (هوية المستند في الإداري)؛ يترجم الطرف والمستودع والأصناف.
  function toAmeenKeys(inv) {
    const tr = (entity, id) => (id ? reverse(identityMap, entity, id) : null);
    return {
      ...inv,
      partyId: tr("party", inv.partyId),
      storeId: tr("store", inv.storeId),
      lines: inv.lines.map((l) => ({ ...l, itemId: tr("item", l.itemId), storeId: tr("store", l.storeId) })),
    };
  }

  return provider;
}

module.exports = { createEdariProvider };
