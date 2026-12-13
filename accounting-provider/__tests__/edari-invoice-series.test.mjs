// رقم الفاتورة التالي لكل دفتر بيع ومرتجع في الإداري (حمولة ameen_invoice_series). بيانات وهمية فقط.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildEdariInvoiceSeries } = require("../lib/edari-invoice-series.js");
const { buildArgs } = require("../workers/edari-report-publisher.js");
const MAPPING = require("../config/edari-odbc.mapping.json");

const H = (doc_id, book_code, number, date = "2026-12-13") => ({ doc_id, book_code, number, date });
const heads = [
  H("1", "4:1", "7210", "2026-12-12"), H("2", "4:1", "7211"), H("3", "4:0", "7266"), H("4", "4:0", "7265"),
  H("5", "5:1", "12", "2026-11-02"), H("6", "1:0", "999"), H("7", "6:0", "88"),
];

test("series: one per sale/return book, next = max existing + 1 (Edari reuses a deleted number), Ameen report shape", () => {
  const r = buildEdariInvoiceSeries({ heads, books: MAPPING.books, now: Date.parse("2026-12-13T12:00:00Z") });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  const by = Object.fromEntries(r.items.map((x) => [x.typeGuid, x]));
  assert.deepEqual(Object.keys(by).sort(), ["edari-book:4:0", "edari-book:4:1", "edari-book:5:0", "edari-book:5:1"]);
  assert.deepEqual(by["edari-book:4:1"], { typeGuid: "edari-book:4:1", typeName: "مبيعات", billType: 1, channel: "wholesale", lastNo: 7211, nextNo: 7212, bills: 2, lastDate: "2026-12-13" });
  assert.equal(by["edari-book:4:0"].nextNo, 7267);
  assert.equal(by["edari-book:4:0"].typeName, "مبيعات مركز");
  assert.equal(by["edari-book:5:1"].billType, 3);
  assert.deepEqual([by["edari-book:5:0"].lastNo, by["edari-book:5:0"].nextNo, by["edari-book:5:0"].bills], [0, 1, 0]);
  assert.equal(r.summary.provider, "edari");
  // الحمولة تمر من فحص الناشر نفسه.
  const args = buildArgs("invoice_series", r, { date: "2026-12-13", nowIso: "x" });
  assert.equal(args.p_domain, "invoices");
  assert.equal(args.p_payload.items.length, 4);
});

test("series: fail closed — no heads, a non-numeric number on a sale book, or no sale books", () => {
  assert.equal(buildEdariInvoiceSeries({ heads: [], books: MAPPING.books }).ok, false);
  const bad = buildEdariInvoiceSeries({ heads: [...heads, H("9", "4:1", "A-7")], books: MAPPING.books });
  assert.equal(bad.ok, false);
  assert.equal(bad.problems[0].kind, "BAD_NUMBER");
  assert.equal(buildEdariInvoiceSeries({ heads, books: { "1:0": { kind: "purchase" } } }).ok, false);
  // رقم غير صحيح في دفتر غير مبيع لا يعني شيئاً هنا.
  assert.equal(buildEdariInvoiceSeries({ heads: [...heads, H("10", "1:0", "X")], books: MAPPING.books }).ok, true);
});

test("publisher check mirrors migration 48: typeGuid edari-book:<kind>:<book>, nextNo = lastNo + 1", () => {
  const item = { typeGuid: "edari-book:4:1", lastNo: 5, nextNo: 6 };
  assert.ok(buildArgs("invoice_series", { items: [item] }, { date: "2026-12-13" }));
  assert.throws(() => buildArgs("invoice_series", { items: [] }, { date: "2026-12-13" }));
  assert.throws(() => buildArgs("invoice_series", { items: [{ ...item, typeGuid: "7f5b0921-61f3" }] }, { date: "2026-12-13" }));
  assert.throws(() => buildArgs("invoice_series", { items: [{ ...item, nextNo: 9 }] }, { date: "2026-12-13" }));
  const sql = fs.readFileSync(new URL("../../supabase/proposed/48-edari-invoice-series.sql", import.meta.url), "utf8");
  assert.match(sql, /\^edari-book:\[0-9\]\+:\[0-9\]\+\$/);
});
