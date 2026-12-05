import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { parseAmeenMigrationTag, mentionsAmeenUntagged } = require("../lib/ameen-migration-tag.js");
const { toCanonical, emissionDecision, fingerprint } = require("../lib/canonical-invoice.js");

// أشكال البيان كما وُجدت في لقطة الإداري (أرقام وهمية): الوسم في الأول، والذيل بعد « | » وقد يُقص عند 50 حرفاً.
test("migration tag: the leading «أمين <type>[ Db2] <num>» tag is read, longest type first, Db2 kept", () => {
  assert.deepEqual(parseAmeenMigrationTag("أمين مبيعات مركز 518 | ل.س. سعر 12000 | أمين2 518"),
    { type: "مبيعات مركز", db: "main", number: "518", ref: "ameen:main:مبيعات مركز:518" });
  assert.equal(parseAmeenMigrationTag("أمين مبيعات 33 | أمي").ref, "ameen:main:مبيعات:33", "truncated tail ignored");
  assert.equal(parseAmeenMigrationTag("أمين مرتجع مبيعات مركز 7").type, "مرتجع مبيعات مركز");
  assert.equal(parseAmeenMigrationTag("أمين مرتجع مبيعات 7").type, "مرتجع مبيعات");
  assert.equal(parseAmeenMigrationTag("أمين مناقلة Db2 554").ref, "ameen:db2:مناقلة:554", "Db2 numbers overlap the main DB");
  assert.notEqual(parseAmeenMigrationTag("أمين مناقلة Db2 554").ref, parseAmeenMigrationTag("أمين مناقلة 554").ref);
  assert.equal(parseAmeenMigrationTag("أمين طلبيات 12 | 0999999999").number, "12");
  assert.equal(parseAmeenMigrationTag("أمين مبيعات دولار امريكي 5").type, "مبيعات دولار امريكي");
  assert.equal(parseAmeenMigrationTag("أمين ادخال يؤثر ع الكلفة 6").type, "ادخال يؤثر ع الكلفة");
});

test("migration tag: corrections, unknown types, mid-text mentions and empty remarks are not migrations", () => {
  for (const r of ["تصحيح مناقلة أمين 12", "أمين فاتورة 5", "أمين مبيعات", "أمين مبيعات 12ب", "نقل من أمين مبيعات 3", "", null, undefined, "ل.س. سعر 12000"]) {
    assert.equal(parseAmeenMigrationTag(r), null, String(r));
  }
  assert.equal(mentionsAmeenUntagged("تصحيح مناقلة أمين 12"), true, "flagged for review, never claimed");
  assert.equal(mentionsAmeenUntagged("أمين مناقلة 9 - ملاحظة"), false, "a valid tag followed by free text is a tag");
  assert.equal(mentionsAmeenUntagged("ل.س. سعر 12000"), false);
});

test("migration tag: a tagged Edari invoice never emits, and the reference stays out of the fingerprint", () => {
  const raw = { docId: "1", number: "9001", kind: "sale", channel: "retail", date: "2026-11-30", currency: "SYP", total: 1, lines: [{ itemId: "a", unit: "علبة", qty: 1, price: 1 }], createdAt: "2026-12-05T08:00:00Z" };
  const plain = toCanonical("edari", raw);
  const tagged = toCanonical("edari", { ...raw, migratedFromAmeen: true, ameenRef: "ameen:main:مبيعات مركز:518" });
  assert.equal(tagged.ameenRef, "ameen:main:مبيعات مركز:518");
  assert.equal(emissionDecision(tagged, { activeProvider: "edari", cutoverAt: "2026-12-01T00:00:00Z" }), "suppress_migrated");
  assert.equal(emissionDecision(plain, { activeProvider: "edari", cutoverAt: "2026-12-01T00:00:00Z" }), "emit");
  assert.equal(fingerprint(tagged), fingerprint(plain));
});
