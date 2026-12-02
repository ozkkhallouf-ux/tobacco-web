// ملف ربط مرشّح من الاقتراح + أدلة إعادة التحقق: بيانات وهمية فقط.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildCandidate, parseCsv } = require("../workers/edari-identity-sign.js");

const code = { kind: "code", ref: "code" };
const itemProposal = {
  rows: [
    { entity: "item", ameenId: "g-1", edariId: "10", status: "proposed", cardinality: "one_to_one", evidence: [code, { kind: "name", ref: "n" }] },
    { entity: "item", ameenId: "g-2", edariId: "11", status: "proposed", cardinality: "one_to_one", evidence: [code] },
    { entity: "item", ameenId: "g-3", edariId: "12", status: "proposed", cardinality: "one_to_one", evidence: [code] },
    { entity: "item", ameenId: "g-4", edariId: "13", status: "proposed", cardinality: "one_to_one", evidence: [code] },
    { entity: "item", ameenId: "g-5", edariId: "14", status: "verified", cardinality: "one_to_one", evidence: [code, { kind: "fingerprint", ref: "stock" }] },
  ],
  report: { details: [{ itemGuid: "g-1", itemCode: "100" }, { itemGuid: "g-2", itemCode: "13006" }, { itemGuid: "g-3", itemCode: "300" }, { itemGuid: "g-4", itemCode: "400" }, { itemGuid: "g-5", itemCode: "500" }] },
};
const partyProposal = {
  rows: [
    { entity: "party", ameenId: "c-1", edariId: "700", status: "verified", cardinality: "one_to_one", evidence: [code, { kind: "balance_match", ref: "b" }] },
    { entity: "party", ameenId: "c-2", edariId: "701", status: "verified", cardinality: "one_to_one", evidence: [code, { kind: "balance_match", ref: "ameen 0 = edari 0" }] },
    { entity: "party", ameenId: "c-3", edariId: "702", status: "verified", cardinality: "one_to_one", evidence: [code, { kind: "balance_match", ref: "snapshot" }] },
    { entity: "party", ameenId: "c-4", edariId: "703", status: "proposed", cardinality: "one_to_one", evidence: [code] },
  ],
  report: { details: [{ customerGuid: "c-1", accountCode: "1101" }, { customerGuid: "c-2", accountCode: "1102" }, { customerGuid: "c-3", accountCode: "1103" }, { customerGuid: "c-4", accountCode: "1104" }] },
};
const itemsCsv = '﻿verdict,itemCode,edariItemId,ameenUnit1,edariUnit1,ameenPrice1,edariSellPr1,evUnit,evPrice\n'
  + 'confirmed_by_evidence,100,10,كروز,كروز,5.7,5.7,true,equal\n'
  + 'confirmed_by_evidence,13006,11,كروز,كروز,6.56,6.56,true,true\n'
  + 'likely_stock_timing,300,12,"كروز, علبة",كروز,4.9,4.9,true,true\n'
  + 'confirmed_by_evidence,400,13,كروز,كروز,4.9,5,true,close\n';
const partiesCsv = 'verdict,accountCode,edariAccountId,ameenBalance,edariBalance,cutoffClass,cutoffDiff,evBalSnapshot\r\nconfirmed_by_evidence,1101,700,5,5,exact,0,equal\r\nconfirmed_by_evidence,1102,701,0,0,exact,0,equal\r\nconfirmed_by_evidence,1103,702,9,9.7,different,0.7,differs\r\nconfirmed_by_evidence,1104,703,7,7,different,3,equal\r\n';

test("csv parser: BOM, quotes with commas, CRLF", () => {
  assert.equal(parseCsv(itemsCsv)[2].ameenUnit1, "كروز, علبة");
  assert.equal(parseCsv(partiesCsv)[2].cutoffClass, "different");
});

test("candidate: only re-verified rows sign; 13006 excluded; zero-zero balance, differing cut-off balance, close price and stock-only verdicts stay held", () => {
  const r = buildCandidate({ itemProposal, partyProposal, itemsEvidence: parseCsv(itemsCsv), partiesEvidence: parseCsv(partiesCsv), excludeItemCodes: ["13006"], approvedBy: "owner-in-principle", approvedAt: "2026-12-02T20:31:42Z" });
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows.map((x) => [x.entity, x.ameenId]), [["item", "g-1"], ["party", "c-1"], ["party", "c-4"]]);
  assert.deepEqual(r.held.map((h) => [h.ameenId, h.reason]), [["g-3", "NOT_REVERIFIED"], ["g-5", "NOT_REVERIFIED"], ["g-2", "EXCLUDED_BY_OWNER"], ["g-4", "ONE_INDEPENDENT_EVIDENCE"], ["c-2", "ONE_INDEPENDENT_EVIDENCE"], ["c-3", "ONE_INDEPENDENT_EVIDENCE"]]);
});

test("owner links: a renumbered party signs with fingerprint + owner_decision; unknown code refuses; a clash holds both rows", () => {
  const base = { itemProposal, partyProposal, itemsEvidence: [], partiesEvidence: [], approvedBy: "owner", approvedAt: "2026-12-02T21:58:01Z" };
  const ok = buildCandidate({ ...base, ownerLinks: parseCsv("accountCode,edariAccountId,evidenceRef,note\n1104,9000,168 invoices matched,renumbered\n") });
  const row = ok.rows.find((r) => r.ameenId === "c-4");
  assert.equal(ok.ok, true);
  assert.equal(row, undefined, "c-4 maps to two Edari accounts now (703 from the proposal, 9000 from the owner link): both are held");
  assert.deepEqual(ok.held.filter((h) => h.ameenId === "c-4").map((h) => h.reason), ["SOURCE_MAPPED_TWICE", "SOURCE_MAPPED_TWICE"]);

  const fresh = { ...partyProposal, report: { details: [...partyProposal.report.details, { customerGuid: "c-9", accountCode: "1211063" }] } };
  const r = buildCandidate({ ...base, partyProposal: fresh, ownerLinks: [{ accountCode: "1211063", edariAccountId: "2211063", evidenceRef: "invoices 168/177, ledger 159/221" }] });
  const signed = r.rows.find((x) => x.ameenId === "c-9");
  assert.equal(signed.edariId, "2211063");
  assert.deepEqual(signed.evidence.map((e) => e.kind), ["fingerprint", "owner_decision"]);

  assert.throws(() => buildCandidate({ ...base, ownerLinks: [{ accountCode: "999", edariAccountId: "1", evidenceRef: "x" }] }), /not in the party proposal report/);
  assert.throws(() => buildCandidate({ ...base, ownerLinks: [{ accountCode: "1104", edariAccountId: "1", evidenceRef: "" }] }), /needs accountCode/);
});
