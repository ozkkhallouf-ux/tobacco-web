import "./helpers/as-of-2026.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildProposals, main } = require("../workers/edari-identity-proposal.js");

// لقطة balances وهمية بنفس ملفات edari-snapshot.ps1.
function writeSnapshot(dir, finishedAt) {
  const raw = {
    items_raw: [
      { Seq: 10, Num: "0005", Name1: "ماستر سليم ازرق", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, SellPr1: 5.76, SellPr2: 0, SellPr3: 0, SellPr4: 0, SellPr5: 0, CurTot1: 120 },
      { Seq: 11, Num: "23002", Name1: "مادة ب", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, SellPr1: 7, SellPr2: 7.1, SellPr3: 0, SellPr4: 0, SellPr5: 0, CurTot1: 0 },
    ],
    accounts_raw: [
      { Seq: 700, Num: "2210258", Name1: "زبون تجريبي", SubCount: 0, Tot1: 1500, Tot2: 1000 },
      { Seq: 701, Num: "5101", Name1: "مصروف", SubCount: 0, Tot1: 30, Tot2: 0 },
    ],
    masters_raw: [{ Type: 2, Seq: 1, Num: 1, Name: "مركز" }],
    stock_by_store: [{ Mat: 10, Mst: 1, Qty: 120 }, { Mat: 10, Mst: 4, Qty: 999 }, { Mat: 11, Mst: 1, Qty: 0 }],
  };
  const queries = {};
  for (const [k, v] of Object.entries(raw)) { fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(v)); queries[k] = { rows: v.length }; }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile: "balances", startedAt: finishedAt, finishedAt, queries }));
}
const ameenStock = [
  { itemGuid: "G-1", name: "ماستر سليم أزرق", unit2Factor: 50, stockQty: 120 },
  { itemGuid: "g-2", itemCode: "23002", name: "مادة ب", unit2Factor: 50, stockQty: 0 },
];
const ameenBalances = [{ customerGuid: "c-1", accountCode: "2210258", name: "زبون تجريبي", balance: 500 }];

test("identity proposal worker: items from code (report or site codes) + fingerprint, parties by code + balance", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-snap-"));
  const t = "2026-12-02T15:00:00+03:00";
  writeSnapshot(dir, t);
  const res = await buildProposals({ snapshotDir: dir, ameenStock, ameenBalances, itemCodes: [{ item_guid: "g-1", item_code: "0005" }], now: Date.parse(t) });
  assert.deepEqual(res.items.rows.map((r) => [r.ameenId, r.edariId, r.status]), [["g-1", "10", "verified"], ["g-2", "11", "proposed"]]);
  assert.equal(res.items.report.details[0].edariQty, 120, "Amanat store excluded");
  assert.deepEqual(res.parties.rows.map((r) => [r.ameenId, r.edariId, r.status]), [["c-1", "700", "verified"]]);
  assert.deepEqual(res.parties.report.edariUnclaimed.map((e) => e.code), ["5101"]);
  assert.deepEqual(res.summary.ameen, { items: 2, itemsWithCode: 2, parties: 1 });
  assert.ok(res.items.rows.every((r) => r.status !== "approved") && res.parties.rows.every((r) => r.status !== "approved"));
});

test("identity proposal worker: CLI writes review files; a stale snapshot is refused", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-snap-"));
  writeSnapshot(dir, new Date().toISOString());
  const io = fs.mkdtempSync(path.join(os.tmpdir(), "edari-prop-"));
  fs.writeFileSync(path.join(io, "stock.json"), JSON.stringify({ items: ameenStock.map((x) => ({ ...x, itemCode: x.itemCode || "0005" })) }));
  fs.writeFileSync(path.join(io, "bal.json"), "﻿" + JSON.stringify(ameenBalances));
  const out = path.join(io, "out");
  const write = process.stdout.write;
  process.stdout.write = () => true;
  try { await main(["--snapshot", dir, "--ameen-stock", path.join(io, "stock.json"), "--ameen-balances", path.join(io, "bal.json"), "--out", out]); } finally { process.stdout.write = write; }
  assert.deepEqual(fs.readdirSync(out).sort(), ["item-proposal.json", "party-proposal.json", "review-items.csv", "review-parties.csv", "summary.json"]);
  assert.match(fs.readFileSync(path.join(out, "review-items.csv"), "utf8"), /^﻿status,reason,itemCode/);
  const old = fs.mkdtempSync(path.join(os.tmpdir(), "edari-snap-"));
  writeSnapshot(old, "2026-01-01T00:00:00Z");
  await assert.rejects(buildProposals({ snapshotDir: old, ameenStock, ameenBalances }), /stale/);
});
