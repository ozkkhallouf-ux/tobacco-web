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
      if (opts.failReadAfterWrite && writes.length) throw new Error("read-back timeout");
      const want = new Set(itemIds.map((x) => x.toLowerCase()));
      return [...store.values()].filter((p) => want.has(p.itemId.toLowerCase())).map((p) => ({ ...p }));
    },
    async writePrices(entries, { batchId, fence }) {
      if (opts.onWrite) await opts.onWrite();
      if (opts.fail) throw opts.fail;
      writes.push({ batchId, fence, count: entries.length });
      for (const e of entries) {
        const v = opts.corrupt && opts.corrupt(e) ? { ...e, unit2: e.unit2 + 1 } : e;
        store.set(`${e.itemId.toLowerCase()}|${e.level}`, { itemId: e.itemId, level: e.level, unit1: v.unit1, unit2: v.unit2 });
      }
    },
  };
}

// قفل ودفعات في الذاكرة بنفس سلوك دوال SQL (الهجرة 32).
function createMemoryLease(modesRef) {
  const { decideAcquire, assertLeaseValid } = require("../../lib/write-lease");
  const UNRECONCILED = new Set(["in_doubt", "mismatch"]);
  let current = null;
  let fence = 0;
  const usedTokens = new Set();
  const batches = [];
  let clock = Date.parse("2026-12-01T12:00:00Z");
  const now = () => new Date(clock).toISOString();
  return {
    batches,
    tick(ms) { clock += ms; },
    current: () => current,
    async acquire(domain, holder, token) {
      // كالدالة SQL: دفعة in_doubt أو mismatch تحجب أي كتابة جديدة حتى المصالحة.
      if (batches.some((b) => UNRECONCILED.has(b.status))) return { granted: false, reason: "write_batch_unreconciled" };
      // كالدالة SQL: رمز منح سابقاً ولم يعد صاحب القفل لا يُمنح ثانية.
      if (usedTokens.has(token) && !(current && current.token === token)) return { granted: false, reason: "token_reused" };
      const r = decideAcquire({ modes: modesRef(), domain, holder, lease: current, now: now(), token, nextFence: fence + 1 });
      if (r.granted) { if (!r.renewed) { fence += 1; usedTokens.add(token); } current = r.lease; return { granted: true, fence: current.fence }; }
      return r;
    },
    async assertValid(domain, holder, token, f) {
      return assertLeaseValid({ modes: modesRef(), domain, holder, lease: current, token, fence: f, now: now() });
    },
    async beginBatch(domain, token, f, batchId, entries) {
      // كالدالة SQL: القفل والسياج أولاً (lease_lost)، ثم الصلاحية والمهلة.
      if (!current || current.token !== token || current.fence !== f) throw Object.assign(new Error("lease_lost"), { code: "LEASE_LOST" });
      assertLeaseValid({ modes: modesRef(), domain, holder: current && current.holder, lease: current, token, fence: f, now: now() });
      if (batches.some((b) => UNRECONCILED.has(b.status))) throw Object.assign(new Error("write_batch_unreconciled"), { code: "WRITE_BATCH_UNRECONCILED" });
      const same = batches.find((b) => b.fence === f && b.batchId === batchId);
      if (same && same.status === "started" && same.token === token) return same.id;
      if (same) throw Object.assign(new Error("batch_id_reused_in_run"), { code: "BATCH_ID_REUSED_IN_RUN" });
      batches.push({ id: batches.length + 1, token, fence: f, batchId, entries, status: "started" });
      return batches.length;
    },
    async finishBatch(id, token, status) {
      const b = batches[id - 1];
      if (b.token !== token) return "token_mismatch";
      if (b.status !== "started") return `not_started:${b.status}`;
      const lost = !(current && current.token === token && current.fence === b.fence && Date.parse(current.expiresAt) > clock);
      b.status = lost ? "in_doubt" : status;
      return lost ? `${status}:lease_lost` : status;
    },
    // كسر قفل منتهٍ (قرار المالك): الدفعة الجارية تصير in_doubt.
    breakLease() {
      for (const b of batches) if (current && b.token === current.token && b.status === "started") b.status = "in_doubt";
      current = null;
    },
    // مصالحة المالك بدليل.
    reconcile(id, outcome) {
      const b = batches[id - 1];
      if (!UNRECONCILED.has(b.status)) return `not_unreconciled:${b.status}`;
      b.status = `reconciled_${outcome}`;
      return b.status;
    },
    async release(domain, token, f) {
      if (f === undefined || f === null) throw Object.assign(new Error("fence_required"), { code: "FENCE_REQUIRED" });
      if (!(current && current.token === token && current.fence === f)) return false;
      if (batches.some((b) => b.fence === f && b.status === "started")) throw new Error("batch_unfinished");
      current = null;
      return true;
    },
  };
}

module.exports = { createMockPriceTarget, createMemoryLease };
