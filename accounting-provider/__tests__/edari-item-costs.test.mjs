// متوسط تكلفة المواد من الإداري (accounting-provider/lib/edari-item-costs.js) وحمولته في الناشر (item_costs ← stock).
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildEdariItemCosts, costKey } = require("../lib/edari-item-costs.js");
const { buildArgs, PAYLOADS } = require("../workers/edari-report-publisher.js");

const NOW = Date.parse("2026-12-14T12:30:00Z");
const G = "00000000-0000-4000-8000-0000000000a1";
const stock = () => ({
  ok: true,
  keyByItemId: { "1": G, "2": "edari-item:2", "3": "00000000-0000-4000-8000-0000000000b2", "4": "00000000-0000-4000-8000-0000000000c3" },
  rows: [
    { item_guid: G, item_name: "ماستر طويل", unit2_factor: 50 },
    { item_guid: "edari-item:2", item_name: "مادة إداري", unit2_factor: 10 },
    { item_guid: "00000000-0000-4000-8000-0000000000b2", item_name: "ماستر كوين", unit2_factor: 50 },
    { item_guid: "00000000-0000-4000-8000-0000000000c3", item_name: "عامل مختلف", unit2_factor: 50 },
  ],
});
const raw = () => [
  { Seq: 1, Name1: "ماستر طويل ورق", CurAvrg: 7.289087077, UFactor2: 50 },
  { Seq: 2, Name1: "مادة إداري", CurAvrg: 31.25, UFactor2: 10 },
  { Seq: 3, Name1: "ماستر كوين", CurAvrg: null, UFactor2: 50 },
  { Seq: 4, Name1: "عامل مختلف", CurAvrg: 6.5, UFactor2: 20 },
  { Seq: 9, Name1: "بلا صف مخزون", CurAvrg: 5 },
];

test("costKey: Ameen GUID upper-case (existing match_key), edari-item kept, anything else refused", () => {
  assert.equal(costKey(G), G.toUpperCase());
  assert.equal(costKey("edari-item:17"), "edari-item:17");
  assert.equal(costKey("ماستر"), "");
  assert.equal(costKey("edari-party:3"), "");
});

test("build: CurAvrg per unit1 rounded to 3, keys of the stock report, published name, no cost ⇒ 0", () => {
  const r = buildEdariItemCosts({ itemsRaw: raw(), stock: stock(), now: NOW });
  assert.equal(r.ok, true);
  assert.deepEqual(r.items, [
    { itemGuid: G.toUpperCase(), name: "ماستر طويل", avgCost: 7.289 },
    { itemGuid: "edari-item:2", name: "مادة إداري", avgCost: 31.25 },
    { itemGuid: "00000000-0000-4000-8000-0000000000B2", name: "ماستر كوين", avgCost: 0 },
    { itemGuid: "00000000-0000-4000-8000-0000000000C3", name: "عامل مختلف", avgCost: 0 },
  ]);
  assert.deepEqual(r.warnings, [{ kind: "UNIT_FACTOR_MISMATCH", edariItemId: "4", edariFactor: 20, siteFactor: 50 }], "a mapped item whose carton factor differs gets no cost");
  assert.equal(r.summary.source, "edari_item_costs");
  assert.equal(r.summary.payloadVersion, 1);
  assert.equal(r.summary.currency, "$");
  assert.equal(r.summary.item_count, 4);
  assert.equal(r.summary.with_cost, 2);
});

test("build: negative or non-numeric cost ⇒ 0 with a warning; no stock keys ⇒ throws; bad key ⇒ refused", () => {
  const rows = raw();
  rows[0].CurAvrg = -3;
  rows[1].CurAvrg = "x";
  const r = buildEdariItemCosts({ itemsRaw: rows, stock: stock(), now: NOW });
  assert.equal(r.items[0].avgCost, 0);
  assert.equal(r.items[1].avgCost, 0);
  assert.equal(r.warnings.filter((w) => w.kind === "BAD_COST").length, 2);
  assert.throws(() => buildEdariItemCosts({ itemsRaw: raw(), stock: { ok: false } }), /keyByItemId/);
  const s = stock();
  s.keyByItemId["1"] = "ماستر طويل";
  const bad = buildEdariItemCosts({ itemsRaw: raw(), stock: s, now: NOW });
  assert.equal(bad.ok, false);
  assert.equal(bad.problems[0].kind, "BAD_KEY");
});

test("publisher: item_costs belongs to stock; buildArgs mirrors the server checks", () => {
  assert.equal(PAYLOADS.find((p) => p.kind === "item_costs").domain, "stock");
  const r = buildEdariItemCosts({ itemsRaw: raw(), stock: stock(), now: NOW });
  const a = buildArgs("item_costs", r, { date: "2026-12-14", nowIso: new Date(NOW).toISOString() });
  assert.equal(a.p_domain, "stock");
  assert.equal(a.p_payload.report_date, "2026-12-14");
  assert.equal(a.p_payload.items.length, 4);
  const bad = (mut) => { const b = JSON.parse(JSON.stringify(r)); mut(b); return () => buildArgs("item_costs", b, { date: "2026-12-14" }); };
  assert.throws(bad((b) => { b.items[0].itemGuid = G; }), /itemGuid/, "lower-case GUID would duplicate the existing row");
  assert.throws(bad((b) => { b.items[1].itemGuid = b.items[0].itemGuid; }), /unique/);
  assert.throws(bad((b) => { b.items[0].avgCost = -1; }), /avgCost/);
  assert.throws(bad((b) => { b.items[0].name = ""; }), /name/);
  assert.throws(bad((b) => { b.items = []; }), /items required/);
  assert.throws(bad((b) => { b.summary.currency = "SYP"; }), /currency/);
});
