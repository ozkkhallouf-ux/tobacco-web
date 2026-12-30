// السنة المقفلة في تقارير السنة الجديدة، والرقابة والتحليلات عند تبديل السنة. بيانات وهمية.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { SCHEMA, buildYearTail, saleDaysOf, scopeDocuments, mergeYearTail } = require("../lib/previous-year-tail");
const { createYearIdentity } = require("../lib/year-identity");
const { floorDay } = require("../lib/fiscal-year");
const { runControlScan } = require("../workers/edari-control-scan");

const links = { schema: "ozk.fiscal-links.v1", links: [{ entity: "party", relation: "one_to_one", from_year: 2026, to_year: 2027, from: ["501"], to: ["93"], to_code: "12103001" }] };
const inv = (guid, date, isReturn = false) => ({ guid, number: "1", date, total: 10, isReturn });
const mv = (date, debit, balance, billGuid = "") => ({ date, debit, credit: 0, balance, billGuid });
const tail = () => ({
  schema: SCHEMA, year: 2026,
  customerInvoices: [{ name: "أ", customerGuid: "c1", invoices: [inv("edari:5", "2026-12-30"), inv("edari:4", "2026-10-01")] }, { name: "قديم", customerGuid: "c9", invoices: [inv("edari:6", "2026-12-29")] }],
  customerMovements: [{ customerGuid: "c1", openingBalance: 0, closingBalance: 30, movements: [mv("2026-12-30", 30, 30, "edari:5")] }, { customerGuid: "c2", openingBalance: 0, closingBalance: 7, movements: [mv("2026-12-30", 7, 7)] }],
  purchaseInvoices: [{ name: "م", supplierGuid: "edari-party:31", invoices: [inv("edari:8", "2026-12-20")] }],
  saleDays: [{ date: "2026-12-30", itemGuid: "i1", saleQty: 5, returnQty: 0, sales: 1, returns: 0 }, { date: "2026-11-01", itemGuid: "i1", saleQty: 99, returnQty: 0, sales: 1, returns: 0 }, { date: "2026-12-30", itemGuid: "gone", saleQty: 5, returnQty: 0, sales: 1, returns: 0 }],
});
const reports = () => ({
  invoices: { ok: true, items: [{ name: "أ", customerGuid: "c1", invoices: [inv("edari:5", "2027-01-03")] }], summary: { customers: 1, bills: 1 } },
  movements: { ok: true, items: [{ customerGuid: "c1", openingBalance: 30, closingBalance: 40, movements: [mv("2027-01-03", 10, 40, "edari:5")] }, { customerGuid: "c2", openingBalance: 8, closingBalance: 9, movements: [mv("2027-01-03", 1, 9)] }], summary: { fromDate: "2026-10-05" } },
  purchases: { ok: true, items: [{ name: "م", supplierGuid: "edari-party:31", invoices: [inv("edari:2", "2027-01-02")] }], summary: { fromDate: "2026-11-05" } },
  itemSales: { ok: true, items: [{ itemGuid: "i1", saleQty: 2, returnQty: 0, saleInvoiceCount: 1, returnInvoiceCount: 0 }], summary: { fromDate: "2026-12-05", toDate: "2027-01-03" } },
  stock: { rows: [{ item_guid: "i1", item_name: "مادة" }] },
});

test("the closed year's last weeks stay on the site, and the same internal number never collides", () => {
  const r = reports();
  scopeDocuments(r, 2027);
  const out = mergeYearTail({ reports: r, tail: tail(), year: 2027, invoicesFrom: "2026-11-04" });
  assert.deepEqual(r.invoices.items.map((g) => [g.customerGuid, g.invoices.map((i) => i.guid)]), [["c1", ["edari:2027:5", "edari:5"]], ["c9", ["edari:6"]]]);
  assert.deepEqual([r.invoices.summary.customers, r.invoices.summary.bills], [2, 3]);
  assert.deepEqual(r.purchases.items[0].invoices.map((i) => i.guid), ["edari:2027:2", "edari:8"]);
  assert.deepEqual([r.itemSales.items[0].saleQty, r.itemSales.items[0].saleInvoiceCount, r.itemSales.items.length], [7, 2, 1]);
  assert.deepEqual([out.invoices, out.statements, out.statementsNotContinued], [2, 1, 1]);
});

test("a statement continues only when the old closing equals the new opening", () => {
  const r = reports();
  mergeYearTail({ reports: r, tail: tail(), year: 2027, invoicesFrom: "2026-11-04" });
  const [a, b] = r.movements.items;
  assert.deepEqual([a.openingBalance, a.movements.length, a.closingBalance], [0, 2, 40]);
  assert.deepEqual([b.openingBalance, b.movements.length], [8, 1]);
});

test("a missing, wrong or incomplete tail stops the report; 2026 ids stay as they are", () => {
  assert.throws(() => mergeYearTail({ reports: reports(), tail: null, year: 2027 }), { code: "YEAR_TAIL_INVALID" });
  assert.throws(() => mergeYearTail({ reports: reports(), tail: { ...tail(), year: 2027 }, year: 2027 }), { code: "YEAR_TAIL_INVALID" });
  const bad = reports(); bad.invoices.summary.complete = false;
  assert.throws(() => buildYearTail({ year: 2026, reports: bad, saleDays: [] }), { code: "YEAR_TAIL_INVALID" });
  const r = reports(); scopeDocuments(r, 2026);
  assert.equal(r.invoices.items[0].invoices[0].guid, "edari:5");
  assert.deepEqual(saleDaysOf({ invoices: [{ kind: "sale", date: "2026-12-30", lines: [{ itemId: "1", qty: 2 }, { itemId: "1", qty: 3 }] }], keyByItemId: { 1: "i1" } }), [{ date: "2026-12-30", itemGuid: "i1", saleQty: 5, returnQty: 0, sales: 1, returns: 0 }]);
});

test("a new year never judges days it does not know", () => {
  assert.equal(floorDay(2026, "2026-01-01"), "2026-01-01");
  assert.equal(floorDay(null, "2026-01-01"), "2026-01-01");
  assert.equal(floorDay(2027, "2026-11-04"), "2027-01-01");
  assert.equal(floorDay(2027, "2027-02-04"), "2027-02-04");
});

test("control scan: ids of 2027 carry their year, a linked customer keeps his id, and the next pass is quiet", () => {
  const raw = {
    invoice_heads_raw: [{ Seq: 5, Num: 1, Kind: 4, Book: 1, Date: "2027-01-02T00:00:00", Two: 93, curr: 0, Equa: 1, Total: 10, DisCnt: 0, Discnt2: 0, UnPosted: false, remarks: "" }],
    invoice_lines_changed: [{ Seq: 1, BillSeq: 5, Kind: 4, Book: 1, Date: "2027-01-02T00:00:00", Mat: 11, Mst: 1, Quant: 2, OBonus: 0, Price: 5, Equa: 1, OUnt: 0, OCurAvrg: 4, DtCreated: "2027-01-02T10:00:00+03:00", DtModified: "2027-01-02T10:00:00+03:00" }],
    items_raw: [{ Seq: 11, Num: "1", Name1: "مادة", Unt1: "كروز", UFactor2: 0 }], item_groups_raw: [], ledger_raw: [], currency_rates: [],
    accounts_raw: [{ Seq: 93, Num: "12103001", Name1: "زبون", Master: 82, SubCount: 0, Acur: 0 }],
  };
  const mapping = require("../config/edari-odbc.mapping.json");
  const manifest = { schema: "ozk.edari-snapshot.v1", profile: "full", since: "1900-01-01T00:00:00" };
  const identity = createYearIdentity({ year: 2027, identityRows: [], links });
  const go = (state) => runControlScan({ raw, manifest, mapping, state, nowIso: "2027-01-03T09:00:00.000Z", fromDay: "2027-01-01", identity });
  const first = go(null);
  assert.deepEqual([first.saleLines[0].docKey, first.saleLines[0].partyId, first.saleLines[0].itemId], ["invoice:2027:5", "501", "2027:11"]);
  assert.match(first.saleLines[0].docKey, /^(invoice|voucher|fx|setting):[A-Za-z0-9_:.\-]{1,80}$/);
  assert.deepEqual(go({ audit: first.audit.state }).audit.events, []);
  assert.equal(identity.nativeKeyOf("party", "93"), "edari-party:501");
  assert.equal(identity.nativeKeyOf("party", "94"), "edari-party:2027000094");
});
