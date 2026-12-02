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
const MAP = { dailyMovement: { cashboxCodes: ["136", "134"] } };

test("daily movement: refused until the owner maps the cash boxes (committed mapping)", async () => {
  await assert.rejects(buildEdariDailyMovement({ adapter: fake, mapping: mappingFile, date: "2026-12-01" }), (e) => e.code === "CASHBOXES_UNMAPPED");
  await assert.rejects(buildEdariDailyMovement({ adapter: fake, mapping: { dailyMovement: { cashboxCodes: ["136", "777"] } }, date: "2026-12-01" }), /777/);
});

test("daily movement: Ameen payload shape, chosen boxes only, payments that reached a chosen box", async () => {
  const p = await buildEdariDailyMovement({ adapter: fake, mapping: MAP, date: "2026-12-01", generatedAt: new Date("2026-12-01T20:00:00Z") });
  assert.deepEqual(Object.keys(p), ["date", "generatedAt", "accountingBasis", "provider", "sales", "payments", "paymentSummary", "usdPayments", "cashboxes", "cashTotals"]);
  assert.deepEqual(p.cashboxes.map((b) => [b.code, b.closing, b.entries]), [["136", 150, 2], ["134", 1000000, 0]]);
  assert.deepEqual(p.payments.map((x) => [x.customer, x.amount, x.number]), [["زبون أ", 40, "11"], ["زبون أ", 10, "12"]]);
  assert.deepEqual(p.paymentSummary, { count: 2, totalUsd: 50 });
  assert.deepEqual(p.usdPayments, [{ customer: "زبون أ", paid: 50 }]);
  assert.deepEqual(p.cashTotals.map((t) => [t.currency, t.closing]), [["USD", 150], ["SYP", 1000000]]);
  assert.deepEqual(p.sales, [
    { billType: "sale:wholesale", billClass: 1, unit: "كرتونة", units: 2, bills: 1 },
    { billType: "sale_return:wholesale", billClass: 3, unit: "كرتونة", units: 1, bills: 1 },
  ]);
});
