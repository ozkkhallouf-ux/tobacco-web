// ============================================================================
// مزوّد الأمين — واجهة وصفية (façade) فقط.
//
// لا يتصل بـ SQL ولا يشغّل أي سكربت. كل قدرة تشير إلى السكربت/المهمة الإنتاجية
// التي تنفّذها اليوم، فيبقى سلوك الأمين الحالي كما هو حرفياً. استدعاء أي عملية
// بيانات يرمي DelegatedImplementationError.
// ============================================================================

import { readFileSync } from 'node:fs';
import { DelegatedImplementationError } from '../contract.mjs';

const CONFIG_URL = new URL('../config/ameen.json', import.meta.url);
const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ZERO_GUID = '00000000-0000-0000-0000-000000000000';

export function loadAmeenConfig() {
  return JSON.parse(readFileSync(CONFIG_URL, 'utf8'));
}

export function createAmeenProvider(config = loadAmeenConfig()) {
  const delegated = (capability) => () => {
    throw new DelegatedImplementationError('ameen', capability, config.capabilities[capability].implementation);
  };

  return Object.freeze({
    id: 'ameen',
    describe() {
      return {
        id: 'ameen',
        displayName: config.displayName,
        capabilities: config.capabilities,
        constants: Object.fromEntries(Object.entries(config.constants).map(([k, v]) => [k, v.value])),
      };
    },
    isConfigured: () => true,
    validateExternalId(kind, id) {
      if (config.idFormats[kind] !== 'guid') return false;
      return typeof id === 'string' && GUID_RE.test(id) && id !== ZERO_GUID;
    },
    listItems: delegated('items.read'),
    getPrices: delegated('prices.read'),
    writePrices: delegated('prices.write'),
    listInvoices: delegated('invoices.read'),
    getInvoice: delegated('invoices.read'),
    writeInvoice: delegated('invoices.write'),
    getPrintableInvoice: delegated('print.source'),
    pullChanges: delegated('sync.pull'),
    pushChanges: delegated('sync.push'),
  });
}
