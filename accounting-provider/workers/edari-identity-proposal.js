"use strict";
// اقتراح ربط الهوية (مواد + زبائن) من لقطة إداري حيّة وتقريري الأمين الحاليين — قراءة ملفات فقط.
//
// لا اتصال بأي قاعدة ولا بالشبكة: المدخلات ملفات، والمخرجات ملفات للمراجعة. لا شيء يُعتمد هنا؛ الصفوف
// proposed/verified فقط، والاعتماد (approved) بتوقيع المالك في ملف identity map منفصل.
//
//   node accounting-provider/workers/edari-identity-proposal.js \
//     --snapshot <مجلد لقطة balances أو full من edari-snapshot.ps1> \
//     --ameen-stock <items تقرير ameen_sql_agent JSON> \
//     --ameen-balances <items تقرير ameen_customer_balances JSON> \
//     [--item-codes <[{item_guid,item_code}] من approved_price_items>] \
//     --out <مجلد المخرجات>
//
// --item-codes يسدّ رمز المادة للأمين ما دام تقرير المخزون المنشور لا يحمل itemCode بعد.
// المخرجات: item-proposal.json، party-proposal.json، review-items.csv، review-parties.csv، summary.json.

const { activeMappingFile } = require("../lib/fiscal-year");
const fs = require("fs");
const path = require("path");
const { loadSnapshot } = require("./edari-shadow-sync");
const { createEdariOdbcAdapter } = require("../adapters/edari-odbc/adapter");
const { proposeItemIdentity } = require("../lib/item-identity-proposal");
const { proposePartyIdentity } = require("../lib/party-identity-proposal");
const { edariNetByItem } = require("../lib/edari-stock-rows");

const MAPPING = require(activeMappingFile());

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k)) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  for (const need of ["snapshot", "ameen-stock", "ameen-balances", "out"]) if (!out[need]) throw new Error(`--${need} required`);
  return out;
}

// تقرير Supabase كاملاً ({items:[...]}) أو مصفوفة items وحدها.
function readItems(file) {
  const j = JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
  const items = Array.isArray(j) ? j : j && Array.isArray(j.items) ? j.items : null;
  if (!items) throw new Error(`${file}: expected an array or {items: [...]}`);
  return items;
}

const csvCell = (v) => { const t = v == null ? "" : String(v); return /[",\n]/.test(t) ? `"${t.replace(/"/g, '""')}"` : t; };
const csv = (rows, cols) => "﻿" + [cols.join(","), ...rows.map((r) => cols.map((c) => csvCell(r[c])).join(","))].join("\n") + "\n";

async function buildProposals({ snapshotDir, ameenStock, ameenBalances, itemCodes = [], mapping = MAPPING, now } = {}) {
  const { manifest, runQuery } = loadSnapshot(snapshotDir, now ? { now } : undefined);
  const adapter = createEdariOdbcAdapter({ runQuery, mapping });
  const codeByGuid = new Map(itemCodes.map((r) => [String(r.item_guid || "").trim().toLowerCase(), String(r.item_code || "").trim()]));

  const net = edariNetByItem(await adapter.getStock(), mapping.stockExcludedStores);
  const edariItems = (await adapter.getItems()).map((it) => ({
    itemId: it.itemId, code: it.code, name: it.name,
    unit2Factor: it.units[1] ? it.units[1].factor : 1,
    qty: (net.get(String(it.itemId).toLowerCase()) || { net: 0 }).net,
  }));
  const ameenItems = ameenStock.map((r) => {
    const guid = String(r.itemGuid || "").trim().toLowerCase();
    return { ...r, itemGuid: guid, itemCode: String(r.itemCode || "").trim() || codeByGuid.get(guid) || "" };
  });
  const items = proposeItemIdentity(ameenItems, edariItems);
  const parties = proposePartyIdentity(ameenBalances, (await adapter.getBalances()).map((b) => ({ account_id: b.accountId, code: b.code, name: b.name, balance: b.balance })));
  const count = (r) => ({ verified: r.verified, proposed: r.proposed, unmatched: r.unmatched, conflict: r.conflict, edariUnclaimed: r.edariUnclaimed.length });
  const summary = {
    schema: "ozk.edari-identity-proposal.v1",
    snapshot: { startedAt: manifest.startedAt, finishedAt: manifest.finishedAt, profile: manifest.profile },
    ameen: { items: ameenItems.length, itemsWithCode: ameenItems.filter((x) => x.itemCode).length, parties: ameenBalances.length },
    items: count(items.report), parties: count(parties.report),
    note: "proposals only: nothing is approved; approval needs the owner's signature in the identity map",
  };
  return { items, parties, summary };
}

async function main(argv) {
  const a = args(argv);
  const res = await buildProposals({
    snapshotDir: a.snapshot,
    ameenStock: readItems(a["ameen-stock"]),
    ameenBalances: readItems(a["ameen-balances"]),
    itemCodes: a["item-codes"] ? readItems(a["item-codes"]) : [],
  });
  fs.mkdirSync(a.out, { recursive: true });
  const w = (name, body) => fs.writeFileSync(path.join(a.out, name), body, "utf8");
  w("item-proposal.json", JSON.stringify(res.items, null, 2));
  w("party-proposal.json", JSON.stringify(res.parties, null, 2));
  w("review-items.csv", csv([...res.items.report.details, ...res.items.report.edariUnclaimed.map((e) => ({ status: "edari_unclaimed", edariItemId: e.itemId, itemCode: e.code, edariName: e.name, edariQty: e.qty }))],
    ["status", "reason", "itemCode", "itemGuid", "ameenName", "edariItemId", "edariName", "ameenFactor", "edariFactor", "ameenQty", "edariQty", "nameDiffers"]));
  w("review-parties.csv", csv([...res.parties.report.details, ...res.parties.report.edariUnclaimed.map((e) => ({ status: "edari_unclaimed", edariAccountId: e.accountId, accountCode: e.code, edariName: e.name, edariBalance: e.balance }))],
    ["status", "reason", "accountCode", "customerGuid", "ameenName", "edariAccountId", "edariName", "ameenBalance", "edariBalance", "nameDiffers"]));
  w("summary.json", JSON.stringify(res.summary, null, 2));
  process.stdout.write(JSON.stringify(res.summary) + "\n");
}

if (require.main === module) main(process.argv.slice(2)).catch((err) => { process.stderr.write(`edari-identity-proposal: ${err.message}\n`); process.exit(1); });

module.exports = { buildProposals, readItems, main };
