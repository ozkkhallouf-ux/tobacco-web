import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { proposePartyIdentity } = require("../lib/party-identity-proposal.js");
const idmap = require("../lib/identity-map.js");

const ameen = [
  { customerGuid: "g-1", accountCode: "2210367", name: "زبون أ", balance: -411750 },
  { customerGuid: "g-2", accountCode: "2210258", name: "زبون ب", balance: 100 },
  { customerGuid: "g-3", accountCode: "", name: "بلا رقم", balance: 0 },
  { customerGuid: "g-4", accountCode: "2219999", name: "غير موجود", balance: 5 },
  { customerGuid: "g-5", accountCode: "2210500", name: "مكرر 1", balance: 1 },
  { customerGuid: "g-6", accountCode: "2210500", name: "مكرر 2", balance: 1 },
];
const edari = [
  { account_id: "11", code: "2210367", name: "زبون أ - معدّل", balance: -411750.004 },
  { account_id: "12", code: "2210258", name: "زبون ب", balance: 97 },
  { account_id: "13", code: "2210500", name: "x", balance: 1 },
  { account_id: "14", code: "5101", name: "مصروف", balance: 30 },
  { account_id: "15", code: "5102", name: "صفري", balance: 0 },
];

test("party identity: code + balance => verified; code only => proposed; never by name", () => {
  const { rows, report } = proposePartyIdentity(ameen, edari);
  assert.deepEqual(rows.map((r) => [r.ameenId, r.edariId, r.status]), [["g-1", "11", "verified"], ["g-2", "12", "proposed"]]);
  assert.equal(report.verified, 1); assert.equal(report.proposed, 1);
  assert.equal(report.unmatched, 2); assert.equal(report.conflict, 2);
  assert.ok(report.details.find((d) => d.customerGuid === "g-1").nameDiffers, "name difference is reported, not used");
  assert.deepEqual(report.edariUnclaimed.map((e) => e.code), ["2210500", "5101"]);
});

test("party identity: proposals are never approved and pass identity-map only after owner sign-off", () => {
  const { rows } = proposePartyIdentity(ameen, edari);
  assert.ok(rows.every((r) => r.status !== "approved" && !r.approvedBy));
  const v = idmap.validateMap(rows);
  assert.equal(v.ok, true);
  assert.equal(v.index.byAmeen.size, 0, "nothing usable before approval");
  const signed = rows.filter((r) => r.status === "verified").map((r) => ({ ...r, status: "approved", approvedBy: "owner", approvedAt: "2026-12-02T15:00:00Z" }));
  const ok = idmap.validateMap(signed);
  assert.equal(ok.ok, true);
  assert.equal(idmap.resolve(ok, "party", "g-1"), "11");
  const weak = rows.filter((r) => r.status === "proposed").map((r) => ({ ...r, status: "approved", approvedBy: "owner", approvedAt: "2026-12-02T15:00:00Z" }));
  assert.equal(idmap.validateMap(weak).ok, false, "code alone (+name) is not enough to approve");
});
