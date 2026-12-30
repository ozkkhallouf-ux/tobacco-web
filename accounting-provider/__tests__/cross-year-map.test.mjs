import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const M = require("../lib/cross-year-map.js");
const A = { status: "approved", approvedBy: "owner", approvedAt: "2027-01-01T10:00:00Z" };
const it = (year, seq, factor = 50, unit = "كروز") => ({ year, seq, factor, unit });
const box = (year, seq, currency = "USD") => ({ year, seq, currency });
const errs = (r) => M.rowErrors({ id: "x", ...A, ...r });

test("only approved links count; a proposal has no effect", () => {
  const p = { id: 1, entity: "item", relation: "one_to_one", from: [it(2026, 5)], to: [it(2027, 9)], status: "proposed" };
  assert.deepEqual(M.historyOf("item", it(2027, 9), [p]), []);
  assert.equal(M.historyOf("item", it(2027, 9), [{ ...p, ...A }])[0].seq, 5);
  assert.deepEqual(M.rowErrors({ ...p, status: "approved" }), ["approval_evidence_required"]);
});

test("same Seq in the new year is not linked by itself", () => {
  assert.deepEqual(M.historyOf("party", { year: 2027, seq: 219 }, [{ id: 1, entity: "party", relation: "one_to_one", from: [{ year: 2026, seq: 219 }], to: [{ year: 2027, seq: 95 }], ...A }]), []);
});

test("history chains across more than two years", () => {
  const rows = [{ id: 1, entity: "item", relation: "one_to_one", from: [it(2026, 5)], to: [it(2027, 9)], ...A }, { id: 2, entity: "item", relation: "one_to_one", from: [it(2027, 9)], to: [it(2028, 3)], ...A }];
  assert.deepEqual(M.historyOf("item", it(2028, 3), rows).map((s) => s.year), [2027, 2026]);
});

test("rejected shapes", () => {
  assert.ok(errs({ entity: "item", relation: "merge", from: [it(2026, 1), it(2026, 2)], to: [it(2027, 1)] }).includes("merge_split_not_allowed_for_entity"));
  assert.ok(errs({ entity: "cashbox", relation: "one_to_one", from: [box(2026, 1, "SYP")], to: [box(2027, 1)] }).includes("currency_mismatch"));
  assert.ok(errs({ entity: "item", relation: "one_to_one", from: [it(2026, 1)], to: [it(2027, 1, 50, "علبة")] }).includes("base_unit_differs"));
  assert.ok(errs({ entity: "store", relation: "one_to_one", from: [{ year: 2027, seq: 1 }], to: [{ year: 2026, seq: 1 }] }).includes("from_must_be_older"));
  assert.ok(errs({ entity: "store", relation: "merge", from: [{ year: 2026, seq: 1 }], to: [{ year: 2027, seq: 1 }] }).includes("sides_do_not_match_relation"));
});

test("a card claimed twice drops every link that claims it", () => {
  const r = (id, to) => ({ id, entity: "party", relation: "one_to_one", from: [{ year: 2026, seq: 7 }], to: [{ year: 2027, seq: to }], ...A });
  const v = M.validateLinks([r(1, 1), r(2, 2)]);
  assert.equal(v.rows.length, 0);
  assert.deepEqual(v.conflicts[0].ids, [1, 2]);
});

test("coverage lists what is missing on both sides", () => {
  const c = M.coverage("store", [{ year: 2026, seq: 1 }, { year: 2026, seq: 3 }], [{ year: 2027, seq: 1 }], [{ id: 1, entity: "store", relation: "one_to_one", from: [{ year: 2026, seq: 1 }], to: [{ year: 2027, seq: 1 }], ...A }]);
  assert.equal(c.complete, false);
  assert.equal(c.percent, 66);
  assert.deepEqual(c.unlinkedOld.map((x) => x.seq), [3]);
});

test("factor change keeps the base quantity", () => {
  assert.equal(M.secondUnitQty(100, it(2026, 1, 50)), 2);
  assert.equal(M.secondUnitQty(100, it(2027, 1, 25)), 4);
});

test("boxes: merge, split, redenominated lira, retired, new", () => {
  const rows = [
    { id: "m", entity: "cashbox", relation: "merge", from: [box(2026, 1), box(2026, 2)], to: [box(2027, 1)], ...A },
    { id: "s", entity: "cashbox", relation: "split", from: [box(2026, 3)], to: [box(2027, 3), box(2027, 4)], shares: [60, 40], ...A },
    { id: "l", entity: "cashbox", relation: "one_to_one", from: [box(2026, 5, "SYP")], to: [box(2027, 5, "SYP")], ...A },
    { id: "r", entity: "cashbox", relation: "retired", from: [box(2026, 6)], to: [], ...A },
    { id: "n", entity: "cashbox", relation: "new", from: [], to: [box(2027, 7)], ...A }];
  const closing = new Map([["2026|1", 1000.1], ["2026|2", 500.2], ["2026|3", 100], ["2026|5", 200000], ["2026|6", 0]]);
  const opening = new Map([["2027|1", 1500.3], ["2027|3", 60], ["2027|4", 40], ["2027|5", 2000], ["2027|7", 0]]);
  assert.equal(M.reconcileBoxes(rows, { closing, opening, sypDivisor: 100 }).ok, true);
  const bad = (c, o) => M.reconcileBoxes(rows, { closing: new Map([...closing, ...c]), opening: new Map([...opening, ...o]), sypDivisor: 100 }).results.filter((x) => !x.match).map((x) => x.id);
  assert.deepEqual(bad([], [["2027|5", 1950]]), ["l"]);
  assert.deepEqual(bad([["2026|6", 5]], []), ["r"], "متقاعد وفيه مال");
  assert.deepEqual(bad([], [["2027|3", 50], ["2027|4", 50]]), ["s"], "المجموع صحيح والتوزيع خاطئ");
  assert.deepEqual(bad([], [["2027|7", 10]]), ["n"]);
  const noOpening = new Map(opening); noOpening.delete("2027|1");
  assert.equal(M.reconcileBoxes(rows, { closing, opening: noOpening, sypDivisor: 100 }).ok, false);
});
