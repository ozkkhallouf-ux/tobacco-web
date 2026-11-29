// ============================================================================
// مزوّد الإداري — هيكل فارغ عن قصد.
//
// لا أسماء جداول ولا حقول مفترضة. كل عملية ترمي ProviderNotConfiguredError مع
// قائمة الحقول الناقصة من src/accounting/config/edari.json، حتى تُملأ من جواب
// الشركة المطورة ووسيلة اتصال رسمية مرخّصة ومُختبرة على نسخة معزولة.
// ============================================================================

import { readFileSync } from 'node:fs';
import { ProviderNotConfiguredError, WriteForbiddenError } from '../contract.mjs';

const CONFIG_URL = new URL('../config/edari.json', import.meta.url);

export function loadEdariConfig() {
  return JSON.parse(readFileSync(CONFIG_URL, 'utf8'));
}

// يسرد كل مسار قيمته null في connection/mapping/idFormats وكل شرط تحقق غير مستوفى.
export function missingEdariSettings(config) {
  const missing = [];
  const walk = (obj, path) => {
    for (const [k, v] of Object.entries(obj)) {
      const p = `${path}.${k}`;
      if (v === null) missing.push(p);
      else if (v && typeof v === 'object' && !Array.isArray(v)) walk(v, p);
    }
  };
  walk({ kind: config.connection?.kind ?? null, driver: config.connection?.driver ?? null }, 'connection');
  walk(config.mapping ?? {}, 'mapping');
  walk(config.idFormats ?? {}, 'idFormats');
  for (const [k, v] of Object.entries(config.verification ?? {})) if (v !== true) missing.push(`verification.${k}`);
  if (config.verified !== true) missing.push('verified');
  return missing;
}

export function createEdariProvider(config = loadEdariConfig()) {
  const missing = missingEdariSettings(config);
  const configured = missing.length === 0;
  const notConfigured = () => () => { throw new ProviderNotConfiguredError('edari', missing); };
  const write = (capability) => () => {
    if (config.writePolicy !== 'allowed') throw new WriteForbiddenError('edari', capability, config.writePolicy);
    throw new ProviderNotConfiguredError('edari', missing);
  };

  return Object.freeze({
    id: 'edari',
    describe() {
      return {
        id: 'edari',
        displayName: config.displayName,
        capabilities: config.capabilities,
        writePolicy: config.writePolicy,
        missing,
      };
    },
    isConfigured: () => configured,
    validateExternalId() {
      // صيغة معرّفات الإداري غير معروفة بعد — لا نقبل أي معرّف بالتخمين.
      return false;
    },
    listItems: notConfigured(),
    getPrices: notConfigured(),
    writePrices: write('prices.write'),
    listInvoices: notConfigured(),
    getInvoice: notConfigured(),
    writeInvoice: write('invoices.write'),
    getPrintableInvoice: notConfigured(),
    pullChanges: notConfigured(),
    pushChanges: write('sync.push'),
  });
}
