// ============================================================================
// عقد المزوّد المحاسبي (Accounting Provider Contract)
//
// طبقة تجريد إضافية فقط: لا يستوردها أي مسار إنتاجي حالياً (يفرض ذلك
// scripts/check-accounting-provider.mjs). هدفها أن يصبح الانتقال من الأمين إلى
// الإداري تبديلَ مزوّد خلف واجهة واحدة بدل إعادة كتابة كل سكربت.
// ============================================================================

export const CAPABILITIES = Object.freeze([
  'items.read',
  'prices.read',
  'prices.write',
  'invoices.read',
  'invoices.write',
  'print.source',
  'sync.pull',
  'sync.push',
  'ids.validate',
]);

export const WRITE_CAPABILITIES = Object.freeze(['prices.write', 'invoices.write', 'sync.push']);

// الدوال التي يجب أن يملكها كل مزوّد. كل عملية كتابة تقبل { apply } وتكون
// dry-run افتراضياً.
export const REQUIRED_METHODS = Object.freeze([
  'describe',
  'isConfigured',
  'validateExternalId',
  'listItems',
  'getPrices',
  'writePrices',
  'listInvoices',
  'getInvoice',
  'writeInvoice',
  'getPrintableInvoice',
  'pullChanges',
  'pushChanges',
]);

export class ProviderNotConfiguredError extends Error {
  constructor(providerId, missing = []) {
    super(`المزوّد "${providerId}" غير مُهيّأ: ${missing.length ? missing.join(', ') : 'إعدادات ناقصة'}`);
    this.name = 'ProviderNotConfiguredError';
    this.providerId = providerId;
    this.missing = missing;
  }
}

export class DelegatedImplementationError extends Error {
  constructor(providerId, capability, implementation) {
    super(`"${capability}" لدى "${providerId}" منفَّذة حالياً في ${implementation} — هذه الطبقة لا تشغّلها.`);
    this.name = 'DelegatedImplementationError';
    this.providerId = providerId;
    this.capability = capability;
    this.implementation = implementation;
  }
}

export class WriteForbiddenError extends Error {
  constructor(providerId, capability, policy) {
    super(`الكتابة "${capability}" ممنوعة لدى "${providerId}" (السياسة: ${policy}).`);
    this.name = 'WriteForbiddenError';
    this.providerId = providerId;
    this.capability = capability;
    this.policy = policy;
  }
}

export function assertProvider(provider) {
  if (!provider || typeof provider !== 'object') throw new TypeError('المزوّد يجب أن يكون كائناً');
  if (typeof provider.id !== 'string' || !provider.id) throw new TypeError('المزوّد بلا id');
  const missing = REQUIRED_METHODS.filter((m) => typeof provider[m] !== 'function');
  if (missing.length) throw new TypeError(`المزوّد "${provider.id}" ينقصه: ${missing.join(', ')}`);
  const described = provider.describe();
  const caps = Object.keys(described?.capabilities ?? {});
  const absent = CAPABILITIES.filter((c) => !caps.includes(c));
  if (absent.length) throw new TypeError(`المزوّد "${provider.id}" لا يصرّح بالقدرات: ${absent.join(', ')}`);
  return provider;
}

function isFiniteNumber(v) {
  return typeof v === 'number' && Number.isFinite(v);
}

// الشكل الموحّد للفاتورة القابلة للطباعة — مستقل عن الأمين أو الإداري.
// { number, date, customer:{id,name}, currency, lines:[{itemId,name,qty,unit,price,total}], totals:{subtotal,discount,net} }
export function validatePrintableInvoice(inv) {
  const errors = [];
  if (!inv || typeof inv !== 'object') return ['الفاتورة ليست كائناً'];
  if (typeof inv.number !== 'string' || !inv.number) errors.push('number مفقود');
  if (typeof inv.date !== 'string' || Number.isNaN(Date.parse(inv.date))) errors.push('date غير صالح');
  if (!inv.customer || typeof inv.customer.name !== 'string' || !inv.customer.name) errors.push('customer.name مفقود');
  if (typeof inv.currency !== 'string' || !inv.currency) errors.push('currency مفقود');
  if (!Array.isArray(inv.lines) || inv.lines.length === 0) {
    errors.push('lines فارغة');
  } else {
    inv.lines.forEach((l, i) => {
      if (typeof l.itemId !== 'string' || !l.itemId) errors.push(`lines[${i}].itemId مفقود`);
      if (typeof l.name !== 'string' || !l.name) errors.push(`lines[${i}].name مفقود`);
      if (!isFiniteNumber(l.qty) || l.qty <= 0) errors.push(`lines[${i}].qty غير صالح`);
      if (typeof l.unit !== 'string' || !l.unit) errors.push(`lines[${i}].unit مفقود`);
      if (!isFiniteNumber(l.price) || l.price < 0) errors.push(`lines[${i}].price غير صالح`);
      if (!isFiniteNumber(l.total)) errors.push(`lines[${i}].total غير صالح`);
      else if (isFiniteNumber(l.qty) && isFiniteNumber(l.price) && Math.abs(l.qty * l.price - l.total) > 0.005) {
        errors.push(`lines[${i}].total لا يساوي qty × price`);
      }
    });
  }
  const t = inv.totals;
  if (!t || !isFiniteNumber(t.subtotal) || !isFiniteNumber(t.discount) || !isFiniteNumber(t.net)) {
    errors.push('totals ناقصة');
  } else if (Array.isArray(inv.lines)) {
    const sum = inv.lines.reduce((s, l) => s + (isFiniteNumber(l.total) ? l.total : 0), 0);
    if (Math.abs(sum - t.subtotal) > 0.005) errors.push('totals.subtotal لا يساوي مجموع الأسطر');
    if (Math.abs(t.subtotal - t.discount - t.net) > 0.005) errors.push('totals.net لا يساوي subtotal − discount');
  }
  return errors;
}

export function assertPrintableInvoice(inv) {
  const errors = validatePrintableInvoice(inv);
  if (errors.length) throw new TypeError(`فاتورة غير قابلة للطباعة: ${errors.join('؛ ')}`);
  return inv;
}
