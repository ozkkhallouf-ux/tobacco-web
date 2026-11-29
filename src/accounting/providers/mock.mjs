// ============================================================================
// مزوّد وهمي في الذاكرة للاختبارات الأولية — بيانات مُختلقة بالكامل.
// الكتابة dry-run افتراضياً؛ لا تتغيّر الحالة إلا مع { apply: true }.
// ============================================================================

import { CAPABILITIES, assertPrintableInvoice } from '../contract.mjs';

const MOCK_ID_RE = /^MOCK-[A-Z]+-\d{3,}$/;

export function createMockProvider(fixture) {
  const items = new Map(fixture.items.map((i) => [i.id, { ...i }]));
  const prices = new Map(fixture.prices.map((p) => [p.externalId, p.price]));
  const invoices = new Map(fixture.invoices.map((inv) => [inv.id, structuredClone(inv)]));
  const changes = [];
  let seq = 0;

  const record = (type, payload) => changes.push({ seq: ++seq, type, payload });

  return Object.freeze({
    id: 'mock',
    describe() {
      return {
        id: 'mock',
        displayName: 'مزوّد وهمي للاختبار',
        capabilities: Object.fromEntries(CAPABILITIES.map((c) => [c, { status: 'implemented', access: 'mock' }])),
      };
    },
    isConfigured: () => true,
    validateExternalId: (_kind, id) => typeof id === 'string' && MOCK_ID_RE.test(id),
    listItems: () => [...items.values()].map((i) => ({ ...i })),
    getPrices: () => [...prices.entries()].map(([externalId, price]) => ({ externalId, price })),
    writePrices(updates, { apply = false } = {}) {
      const unknown = updates.filter((u) => !items.has(u.externalId)).map((u) => u.externalId);
      if (unknown.length) throw new Error(`مواد غير موجودة: ${unknown.join(', ')}`);
      if (apply) {
        for (const u of updates) prices.set(u.externalId, u.after);
        record('prices', updates.map((u) => u.externalId));
      }
      return { applied: apply, count: updates.length };
    },
    listInvoices: () => [...invoices.values()].map((i) => ({ id: i.id, number: i.number, date: i.date })),
    getInvoice: (id) => (invoices.has(id) ? structuredClone(invoices.get(id)) : null),
    writeInvoice(inv, { apply = false } = {}) {
      assertPrintableInvoice(inv);
      if (invoices.has(inv.id)) throw new Error(`الفاتورة ${inv.id} موجودة مسبقاً`);
      if (apply) {
        invoices.set(inv.id, structuredClone(inv));
        record('invoice', inv.id);
      }
      return { applied: apply, id: inv.id };
    },
    getPrintableInvoice(id) {
      const inv = invoices.get(id);
      if (!inv) return null;
      const { id: _id, ...printable } = structuredClone(inv);
      return assertPrintableInvoice(printable);
    },
    pullChanges: (sinceSeq = 0) => changes.filter((c) => c.seq > sinceSeq).map((c) => ({ ...c })),
    pushChanges(batch, { apply = false } = {}) {
      return { applied: apply, count: batch.length };
    },
  });
}
