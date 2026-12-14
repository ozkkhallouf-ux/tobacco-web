import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildEdariDailyMovement } = require("../adapters/edari-odbc/daily-movement.js");
const mappingFile = require("../config/edari-odbc.mapping.json");

const box = (o) => ({ accountId: "901", code: "136", name: "صندوق $", currency: "USD", rateToUsd: 1, opening: 100, incoming: 60, outgoing: 10, closing: 150, externalIncoming: 50, externalOutgoing: 10, transferIn: 10, transferOut: 0, entries: [{}, {}], ...o });
const fake = {
  getCashMovement: async (date) => ({
    date,
    cashboxes: [box(), box({ accountId: "902", code: "134", name: "صندوق ل.س", currency: "SYP", opening: 1000000, incoming: 0, outgoing: 0, closing: 1000000, externalIncoming: 0, externalOutgoing: 0, transferIn: 0, entries: [] }), box({ accountId: "999", code: "139", name: "صندوق آخر" })],
    payments: [
      { voucherNo: "11", partyId: "8201", partyName: "زبون أ", cashboxId: "901", amountUsd: 40, remarks: "دفعة" },
      { voucherNo: "12", partyId: "8201", partyName: "زبون أ", cashboxId: "901", amountUsd: 10, remarks: "" },
      { voucherNo: "13", partyId: "8301", partyName: "زبون ب", cashboxId: "999", amountUsd: 70, remarks: "" },
      { voucherNo: "14", partyId: "8301", partyName: "زبون ب", cashboxId: null, amountUsd: 5, remarks: "تسوية" },
    ],
  }),
  getItems: async () => [{ itemId: "10", units: [{ unit: "كروز", factor: 1 }, { unit: "كرتونة", factor: 50 }] }],
  getInvoicesChangedSince: async () => ({ items: [
    { docId: "1", date: "2026-12-01", posted: true, kind: "sale", channel: "wholesale", lines: [{ itemId: "10", qty: 100, unitFactor: 1 }] },
    { docId: "2", date: "2026-12-01", posted: true, kind: "sale_return", channel: "wholesale", lines: [{ itemId: "10", qty: 1, unitFactor: 50 }] },
    { docId: "3", date: "2026-11-30", posted: true, kind: "sale", channel: "wholesale", lines: [{ itemId: "10", qty: 500, unitFactor: 1 }] },
  ], nextCursor: null }),
};
const MAP = { dailyMovement: { cashboxGroups: [{ key: "usd", label: "صناديق الدولار", codes: ["136"] }, { key: "syp", label: "صناديق السوري", codes: ["134"] }], ignoredCashCodes: [], liquidityExcludedCodes: ["139"] } };

test("daily movement: refused until cash box groups exist; unknown codes and bad groups refused", async () => {
  await assert.rejects(buildEdariDailyMovement({ adapter: fake, mapping: {}, date: "2026-12-01" }), (e) => e.code === "CASHBOXES_UNMAPPED");
  await assert.rejects(buildEdariDailyMovement({ adapter: fake, mapping: { dailyMovement: { cashboxGroups: [{ key: "usd", label: "$", codes: ["136", "777"] }], liquidityExcludedCodes: ["139", "134"] } }, date: "2026-12-01" }), /777/);
  await assert.rejects(buildEdariDailyMovement({ adapter: fake, mapping: { dailyMovement: { cashboxGroups: [{ key: "usd", label: "$", codes: ["136", "136"] }] } }, date: "2026-12-01" }), (e) => e.code === "BAD_MAPPING");
  await assert.rejects(buildEdariDailyMovement({ adapter: fake, mapping: { dailyMovement: { cashboxGroups: [{ key: "usd", label: "$", codes: ["136"] }], liquidityExcludedCodes: ["136"] } }, date: "2026-12-01" }), (e) => e.code === "BAD_MAPPING");
});

test("daily movement: a moving cash box in no group joins «صناديق أخرى» as is (owner 2026-12-13); an idle ignored one stays out", async () => {
  const moving = await buildEdariDailyMovement({ adapter: fake, mapping: { dailyMovement: { cashboxGroups: [{ key: "usd", label: "$", codes: ["136", "134"] }], ignoredCashCodes: ["139"] } }, date: "2026-12-01" });
  assert.deepEqual(moving.cashboxes.map((b) => [b.code, b.group]), [["136", "usd"], ["134", "usd"], ["139", "other"]]);
  assert.deepEqual(moving.unlistedCodes, ["139"]);
  const other = moving.cashboxGroups.find((g) => g.key === "other");
  assert.deepEqual([other.label, other.codes, other.closing], ["صناديق أخرى", ["139"], 150]);
  assert.equal(moving.liquidity.closing, moving.cashboxGroups.reduce((a, g) => a + g.closing, 0), "داخل السيولة");
  assert.ok(moving.payments.some((p) => p.number === "13"), "دفعات الصندوق الجديد لا تُسقط");
  const idle = { ...fake, getCashMovement: async (d) => { const m = await fake.getCashMovement(d); m.cashboxes[2] = { ...m.cashboxes[2], closing: 0, entries: [] }; return m; } };
  const p = await buildEdariDailyMovement({ adapter: idle, mapping: { dailyMovement: { cashboxGroups: [{ key: "usd", label: "$", codes: ["136", "134"] }], ignoredCashCodes: ["139"] } }, date: "2026-12-01" });
  assert.deepEqual(p.cashboxes.map((b) => b.code), ["136", "134"]);
  assert.equal(p.unlistedCodes, undefined);
});

test("daily movement: committed mapping groups every real box (USD, SYP, Sham Cash) and keeps cash differences out of liquidity", () => {
  const dm = mappingFile.dailyMovement;
  assert.deepEqual(dm.cashboxGroups.map((g) => [g.key, g.codes]), [["usd", ["132", "136"]], ["syp", ["135", "134"]], ["shamcash", ["137", "138"]]]);
  assert.deepEqual(dm.liquidityExcludedCodes, ["4113"]);
});

test("daily movement: Ameen payload shape, chosen boxes only, payments that reached a chosen box", async () => {
  const p = await buildEdariDailyMovement({ adapter: fake, mapping: MAP, date: "2026-12-01", generatedAt: new Date("2026-12-01T20:00:00Z") });
  assert.deepEqual(Object.keys(p), ["date", "generatedAt", "accountingBasis", "provider", "sales", "payments", "paymentSummary", "usdPayments", "cashboxes", "cashTotals", "cashboxGroups", "liquidity", "salesBaseUnits", "invoices", "bookMismatches"]);
  assert.deepEqual(p.cashboxes.map((b) => [b.code, b.closing, b.entries, b.group]), [["136", 150, 2, "usd"], ["134", 1000000, 0, "syp"]]);
  assert.deepEqual(p.payments.map((x) => [x.customer, x.amount, x.number]), [["زبون أ", 40, "11"], ["زبون أ", 10, "12"]]);
  assert.deepEqual(p.paymentSummary, { count: 2, totalUsd: 50 });
  assert.deepEqual(p.usdPayments, [{ customer: "زبون أ", paid: 50 }]);
  assert.deepEqual(p.cashTotals.map((t) => [t.currency, t.closing]), [["USD", 150], ["SYP", 1000000]]);
  assert.deepEqual(p.cashboxGroups.map((g) => [g.key, g.codes, g.closing]), [["usd", ["136"], 150], ["syp", ["134"], 1000000]]);
  // بلا رصيد بالليرة ولا سعر معتمد: السوري يبقى بقيمته الدفترية (basis book_usd)، لا تقييم مخمَّن.
  assert.deepEqual(p.liquidity, { amountCurrency: "USD", opening: 1000100, closing: 1000150, excludedCodes: ["139"], openingAtRate: 1000100, closingAtRate: 1000150, sypRate: null });
  assert.equal(p.cashboxes[1].valuation.basis, "book_usd");
  assert.deepEqual(p.sales, [
    { billType: "sale:wholesale", billClass: 1, label: "مبيعات الجملة", unit: "كرتونة", units: 2, bills: 1 },
    { billType: "sale_return:wholesale", billClass: 3, label: "مرتجع مبيعات الجملة", unit: "كرتونة", units: 1, bills: 1 },
  ]);
  assert.deepEqual(p.salesBaseUnits, [
    { billType: "sale:wholesale", billClass: 1, label: "مبيعات الجملة", unit: "كروز", qty: 100, bills: 1 },
    { billType: "sale_return:wholesale", billClass: 3, label: "مرتجع مبيعات الجملة", unit: "كروز", qty: 50, bills: 1 },
  ]);
  assert.equal(p.invoices.length, 2, "فاتورة اليوم السابق خارج القائمة");
  assert.deepEqual(p.bookMismatches, []);
});
