"use strict";
// هدف أسعار وهمي في الذاكرة — بيانات مصطنعة بالكامل. الفكرة مأخوذة من المزوّد
// الوهمي في PR #459 (src/accounting/providers/mock.mjs) بعد تكييفها لعقد الكتابة هنا.

function createMockPriceTarget(id, seed = [], opts = {}) {
  const store = new Map(seed.map((p) => [`${p.itemId.toLowerCase()}|${p.level}`, { ...p }]));
  const writes = [];
  return {
    id,
    writes,
    async readPrices(itemIds) {
      const want = new Set(itemIds.map((x) => x.toLowerCase()));
      return [...store.values()].filter((p) => want.has(p.itemId.toLowerCase())).map((p) => ({ ...p }));
    },
    async writePrices(entries, { batchId }) {
      writes.push({ batchId, count: entries.length });
      for (const e of entries) {
        const v = opts.corrupt && opts.corrupt(e) ? { ...e, unit2: e.unit2 + 1 } : e;
        store.set(`${e.itemId.toLowerCase()}|${e.level}`, { itemId: e.itemId, level: e.level, unit1: v.unit1, unit2: v.unit2 });
      }
    },
  };
}

// قفل في الذاكرة بنفس سلوك الدالة SQL.
function createMemoryLease(modesRef) {
  const { decideAcquire, assertLeaseValid } = require("../../lib/write-lease");
  let current = null;
  let clock = Date.parse("2026-12-01T12:00:00Z");
  const now = () => new Date(clock).toISOString();
  return {
    tick(ms) { clock += ms; },
    async acquire(domain, holder, token) {
      const r = decideAcquire({ modes: modesRef(), domain, holder, lease: current, now: now(), token });
      if (r.granted) current = r.lease;
      return r;
    },
    async assertValid(domain, holder, token) {
      return assertLeaseValid({ modes: modesRef(), domain, holder, lease: current, token, now: now() });
    },
    async release(domain, token) {
      if (current && current.token === token) current = null;
    },
  };
}

module.exports = { createMockPriceTarget, createMemoryLease };
