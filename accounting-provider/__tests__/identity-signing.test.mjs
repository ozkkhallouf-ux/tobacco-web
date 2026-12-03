// توقيع ربط الهوية المرشّح: بيانات وهمية فقط.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { signIdentityRows } = require("../lib/identity-signing.js");
const { validateMap } = require("../lib/identity-map.js");

const code = (c) => ({ kind: "code", ref: `code ${c}` });
const name = { kind: "name", ref: "same name" };
const fp = { kind: "fingerprint", ref: "factor and stock" };
const item = (a, e, ev, status = "proposed") => ({ entity: "item", ameenId: a, edariId: e, status, cardinality: "one_to_one", evidence: ev });
const BY = { approvedBy: "owner-in-principle", approvedAt: "2026-12-02T20:31:42Z" };

test("signing: two counted kinds sign; name never counts; extra evidence only for the exact pair", () => {
  const rows = [item("g-1", "10", [code(1), fp], "verified"), item("g-2", "11", [code(2), name]), item("g-3", "12", [code(3), name])];
  const extra = [{ entity: "item", ameenId: "g-2", edariId: "11", kind: "fingerprint", ref: "unit + price equal" }, { entity: "item", ameenId: "g-3", edariId: "99", kind: "fingerprint", ref: "other target" }];
  const r = signIdentityRows({ rows, extraEvidence: extra, ...BY });
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows.map((x) => x.ameenId), ["g-1", "g-2"]);
  assert.deepEqual(r.held, [{ entity: "item", ameenId: "g-3", edariId: "12", reason: "ONE_INDEPENDENT_EVIDENCE", kinds: ["code"] }]);
  assert.equal(validateMap(r.rows).ok, true);
});

test("signing: owner exclusion by code, duplicates and conflicts are held, never signed", () => {
  const rows = [item("g-1", "10", [code(13006), fp]), item("g-2", "11", [code(2), fp]), item("g-2", "12", [code(2), fp]), item("g-4", "20", [code(4), fp]), item("g-5", "20", [code(5), fp])];
  const codes = { "g-1": "13006" };
  const r = signIdentityRows({ rows, excluded: [{ entity: "item", ameenCode: "13006" }], codeOf: (x) => codes[x.ameenId] || "", ...BY });
  assert.equal(r.ok, true);
  assert.deepEqual(r.rows, []);
  assert.deepEqual(r.held.map((h) => [h.ameenId, h.edariId, h.reason]), [
    ["g-1", "10", "EXCLUDED_BY_OWNER"], ["g-2", "11", "SOURCE_MAPPED_TWICE"], ["g-2", "12", "SOURCE_MAPPED_TWICE"], ["g-4", "20", "TARGET_MAPPED_TWICE"], ["g-5", "20", "TARGET_MAPPED_TWICE"],
  ]);
});

test("signing: rejected/unmatched rows ignored; approver required; uncounted extra kind refused", () => {
  assert.deepEqual(signIdentityRows({ rows: [item("g-1", "10", [code(1), fp], "rejected")], ...BY }).rows, []);
  assert.throws(() => signIdentityRows({ rows: [] }), /approvedBy/);
  assert.throws(() => signIdentityRows({ rows: [], extraEvidence: [{ entity: "item", ameenId: "a", edariId: "b", kind: "name" }], ...BY }), /does not count/);
});
