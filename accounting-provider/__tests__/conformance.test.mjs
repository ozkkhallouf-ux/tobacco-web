// حزمة مطابقة المحوّلات: الهدف الوهمي يجتازها، والمحوّلات المعطوبة تُكشف. بيانات مصطنعة فقط.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { priceTargetConformance, invoiceReaderConformance, itemsReaderConformance } = require("../conformance/index.js");
const { createMockPriceTarget } = require("./helpers/mock-target.js");
const { WRITE_DOMAINS } = require("../lib/contract.js");
const { runPriceWrite } = require("../lib/price-write-runner.js");
const { createEdariProvider } = require("../lib/providers/edari.js");

const E1 = "E-1";
const E2 = "E-2";
const seed = () => [
  { itemId: E1, level: "wholesale", unit1: 10, unit2: 100 },
  { itemId: E1, level: "retail", unit1: 11, unit2: 110 },
  { itemId: E2, level: "wholesale", unit1: 20, unit2: 200 },
];
const fixture = { items: [E1, E2], levels: ["wholesale", "retail"], values: (id, level, round) => ({ unit1: round * 3 + (level === "retail" ? 1 : 0), unit2: round * 30 }) };

test("عقد write.prices = الدوال التي ينادي بها المنفّذ", () => {
  assert.deepEqual(WRITE_DOMAINS["write.prices"], ["writePrices", "readPrices"]);
});

test("الهدف الوهمي يجتاز حزمة مطابقة الأسعار كاملة", async () => {
  const r = await priceTargetConformance(createMockPriceTarget("edari", seed()), fixture);
  assert.equal(r.ok, true, JSON.stringify(r.results.filter((x) => !x.ok)));
  assert.equal(r.passed, r.total);
});

test("محوّل أسعار معطوب يُكشف: يقرأ كل شيء، أو يكتب على صنف آخر، أو يكرر الأسطر", async () => {
  const leaky = createMockPriceTarget("edari", seed());
  leaky.readPrices = async () => seed();
  assert.equal((await priceTargetConformance(leaky, fixture)).ok, false);

  const spill = createMockPriceTarget("edari", seed());
  const w = spill.writePrices.bind(spill);
  spill.writePrices = async (entries, o) => w([...entries, ...entries.map((e) => ({ ...e, itemId: E2 }))], o);
  const r2 = await priceTargetConformance(spill, fixture);
  assert.equal(r2.results.find((x) => x.name.startsWith("write جزئي")).ok, false);

  const dup = createMockPriceTarget("edari", seed());
  const rd = dup.readPrices.bind(dup);
  dup.readPrices = async (ids) => { const x = await rd(ids); return [...x, ...x]; };
  assert.equal((await priceTargetConformance(dup, fixture)).ok, false);
});

test("بلا محوّل: الحزمتان ترجعان فشلاً صريحاً لا استثناء", async () => {
  assert.equal((await priceTargetConformance(null, fixture)).ok, false);
  assert.equal((await invoiceReaderConformance(undefined, "edari", { expectedDocIds: [] })).ok, false);
});

test("المنفّذ يرفض هدفاً لا يطابق العقد قبل أي قفل أو كتابة", async () => {
  let acquired = false;
  const lease = { acquire: async () => { acquired = true; return { granted: true, fence: 1 }; } };
  await assert.rejects(
    runPriceWrite({ modes: {}, target: { id: "edari", writePrices: async () => {}, readBackPrices: async () => [] }, lease, rows: [], mapResult: {}, token: "t".repeat(12) }),
    { code: "BAD_TARGET" });
  assert.equal(acquired, false);
});

test("مزوّد الإداري بلا محوّل متحقق منه: دالتا العقد موجودتان وترفضان", async () => {
  const p = createEdariProvider({});
  for (const m of WRITE_DOMAINS["write.prices"]) {
    assert.equal(typeof p[m], "function");
    await assert.rejects(p[m]([]), { code: "EDARI_NOT_CONFIGURED" });
  }
});

// ── الفواتير ────────────────────────────────────────────────────────────────────────────
const rawInvoice = (n) => ({
  docId: `DOC-${n}`, number: String(n), kind: "sale", channel: "wholesale", date: "2026-12-01", currency: "USD", total: 10 * n,
  lines: [{ itemId: E1, unit: "كروز", qty: n, price: 10 }],
});
function mockInvoiceAdapter(count, pageSize, opts = {}) {
  const all = Array.from({ length: count }, (_, i) => rawInvoice(i + 1));
  return {
    async getInvoicesChangedSince(cursor) {
      const start = cursor == null ? 0 : Number(cursor);
      const items = all.slice(start, start + pageSize);
      const next = start + pageSize >= all.length ? null : String(opts.stuck ? start : start + pageSize);
      return { items: opts.overlap && start ? [all[start - 1], ...items] : items, nextCursor: next };
    },
    async getInvoice(id) {
      const r = all.find((x) => x.docId.toLowerCase() === String(id).toLowerCase());
      return opts.drift && r ? { ...r, total: r.total + 1 } : r;
    },
  };
}
const expectedDocIds = Array.from({ length: 7 }, (_, i) => `DOC-${i + 1}`);

test("محوّل فواتير وهمي يجتاز حزمة مطابقة الفواتير", async () => {
  const r = await invoiceReaderConformance(mockInvoiceAdapter(7, 3), "edari", { expectedDocIds });
  assert.equal(r.ok, true, JSON.stringify(r.results.filter((x) => !x.ok)));
});

test("محوّل فواتير معطوب يُكشف: مؤشر لا يتقدم، صفحات متداخلة، أو getInvoice يختلف عن القائمة", async () => {
  assert.equal((await invoiceReaderConformance(mockInvoiceAdapter(7, 3, { stuck: true }), "edari", { expectedDocIds, maxPages: 10 })).ok, false);
  assert.equal((await invoiceReaderConformance(mockInvoiceAdapter(7, 3, { overlap: true }), "edari", { expectedDocIds })).ok, false);
  assert.equal((await invoiceReaderConformance(mockInvoiceAdapter(7, 3, { drift: true }), "edari", { expectedDocIds })).ok, false);
});

// ── المواد والأسعار (قراءة) ───────────────────────────────────────────────────────────────
function mockItemsAdapter(opts = {}) {
  const items = [{ itemId: E1, name: "صنف أ", unit2Factor: 10 }, { itemId: E2, name: "صنف ب", unit2Factor: 50 }];
  let calls = 0;
  return {
    async getItems() {
      calls++;
      if (opts.dupItem) return [...items, { ...items[0], itemId: E1.toLowerCase() }];
      if (opts.badFactor) return [{ ...items[0], unit2Factor: 0 }, items[1]];
      if (opts.unstable && calls > 1) return items.slice(0, 1);
      return items;
    },
    async getPrices(ids) {
      const want = new Set(ids.map((x) => String(x).toLowerCase()));
      const rows = opts.leaky ? seed() : seed().filter((p) => want.has(p.itemId.toLowerCase()));
      if (opts.missingLevel) return rows.filter((p) => !(p.itemId === E2 && p.level === "retail"));
      return rows;
    },
  };
}
const itemsFixture = { expectedItemIds: [E1], levels: ["wholesale", "retail"] };

test("محوّل مواد وأسعار وهمي يجتاز حزمة القراءة", async () => {
  const r = await itemsReaderConformance(mockItemsAdapter(), itemsFixture);
  assert.equal(r.ok, true, JSON.stringify(r.results.filter((x) => !x.ok)));
  assert.equal(r.passed, r.total);
});

test("محوّل مواد وأسعار معطوب يُكشف: تكرار، عامل صفري، مجموعة متقلبة، قراءة زائدة، مستوى ناقص", async () => {
  for (const opts of [{ dupItem: true }, { badFactor: true }, { unstable: true }, { leaky: true }]) {
    assert.equal((await itemsReaderConformance(mockItemsAdapter(opts), itemsFixture)).ok, false, JSON.stringify(opts));
  }
  const r = await itemsReaderConformance(mockItemsAdapter({ missingLevel: true }), { expectedItemIds: [E1, E2], levels: ["wholesale", "retail"] });
  assert.equal(r.ok, false);
  assert.equal(await itemsReaderConformance(null, itemsFixture).then((x) => x.ok), false);
});
