// المخزون: مستودعان في الأمين مربوطان many_to_one بمستودع إداري واحد تُجمع كمياتهما قبل المقارنة.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { validateMap } = require("../lib/identity-map.js");
const { compareStock } = require("../workers/edari-shadow-sync.js");

const ev = [{ kind: "code", ref: "t" }, { kind: "owner_decision", ref: "t" }];
const row = (entity, a, e, card) => ({ entity, ameenId: a, edariId: e, status: "approved", cardinality: card, evidence: ev, approvedBy: "owner-test", approvedAt: "2026-12-09T00:00:00Z" });
const map = validateMap([
  row("item", "item-a", "900001"),
  row("store", "store-amanat", "4", "many_to_one"),
  row("store", "store-shared", "4", "many_to_one"),
  row("store", "store-center", "1"),
]);

test("map is valid", () => assert.equal(map.ok, true, JSON.stringify(map.errors)));

test("merged stores are summed (negatives included) before comparing", () => {
  const ameen = [
    { itemId: "item-a", storeId: "store-amanat", qty: 30 },
    { itemId: "item-a", storeId: "store-shared", qty: -10 },
    { itemId: "item-a", storeId: "store-center", qty: 5 },
  ];
  const edari = [
    { itemId: "900001", storeId: "4", qty: 20 },
    { itemId: "900001", storeId: "1", qty: 5 },
  ];
  assert.deepEqual(compareStock(ameen, edari, map), []);
});

test("a real difference on the merged key is reported once", () => {
  const ameen = [
    { itemId: "item-a", storeId: "store-amanat", qty: 30 },
    { itemId: "item-a", storeId: "store-shared", qty: 5 },
  ];
  const diffs = compareStock(ameen, [{ itemId: "900001", storeId: "4", qty: 30 }], map);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].kind, "value");
  assert.equal(diffs[0].primary, 35);
  assert.equal(diffs[0].shadow, 30);
});

test("unmapped rows stay per row", () => {
  const diffs = compareStock([{ itemId: "item-x", storeId: "store-center", qty: 1 }], [], map);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].kind, "unmapped");
});
