// مطابقة الحركات الجديدة بين الأمين والإداري قبل التحويل: لا سجل يسقط، ولا «نظيف» مع أي فرق.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { reconcileMovements } = require("../lib/movement-reconcile.js");
const { main } = require("../workers/movement-reconcile.js");

const A = (type, number, extra = {}) => ({ type, number, date: "2026-12-06", total: 100, lineCount: 2, qty: 5, ...extra });
const E = (docId, remarks, extra = {}) => ({ docId, remarks, date: "2026-12-06", total: 100, lines: [{ qty: 2 }, { qty: 3 }], ...extra });

test("identical day ⇒ clean, every bill matched", () => {
  const r = reconcileMovements({
    ameenBills: [A("مبيعات", 10), A("مبيعات مركز", 10)],
    edariBills: [E("1", "أمين مبيعات 10"), E("2", "أمين مبيعات مركز 10 | ل.س. سعر 12000")],
    ameenCash: [{ key: "136|2026-12-06", value: 50 }], edariCash: [{ key: "136|2026-12-06", value: 50.004 }],
    ameenStock: [{ key: "23002|M", value: 12 }], edariStock: [{ key: "23002|M", value: 12 }],
  });
  assert.equal(r.clean, true);
  assert.equal(r.counts.matchedBills, 2);
  assert.equal(r.counts.matchedCash, 1);
  assert.equal(r.counts.matchedStock, 1);
});

test("missing, extra, duplicate and different bills are each reported, never dropped", () => {
  const r = reconcileMovements({
    ameenBills: [A("مبيعات", 1), A("مبيعات", 2), A("مشتريات", 3), A("مناقلة", 4, { db: "db2" })],
    edariBills: [
      E("10", "أمين مبيعات 1"),
      E("11", "أمين مبيعات 1"),                            // نفس الوسم مرتين
      E("12", "أمين مشتريات 3", { total: 101 }),           // فرق إجمالي
      E("13", "أمين مناقلة 4"),                            // القاعدة الأولى، والأمين Db2 ⇒ ليس هو
      E("14", "فاتورة جديدة بلا وسم"),
      E("15", "تصحيح مناقلة أمين 12"),
    ],
  });
  assert.equal(r.clean, false);
  assert.deepEqual(r.bills.ameenOnly.map((x) => x.ref).sort(), ["ameen:db2:مناقلة:4", "ameen:main:مبيعات:2"]);
  assert.deepEqual(r.bills.duplicateInEdari, [{ ref: "ameen:main:مبيعات:1", docIds: ["10", "11"] }]);
  assert.deepEqual(r.bills.diff.map((x) => [x.ref, x.fields]), [["ameen:main:مشتريات:3", ["total"]]]);
  assert.deepEqual(r.bills.edariOnly.map((x) => x.ref), ["ameen:main:مناقلة:4"]);
  assert.deepEqual(r.bills.edariUntagged.map((x) => x.docId), ["14"]);
  assert.deepEqual(r.bills.review.map((x) => x.docId), ["15"]);
  const seen = r.bills.matched.length + r.bills.ameenOnly.length + r.bills.diff.length;
  assert.equal(seen, 4, "every Ameen bill lands in exactly one class");
});

test("line count, quantity and date differences are separate fields", () => {
  const r = reconcileMovements({
    ameenBills: [A("مبيعات", 7)],
    edariBills: [E("1", "أمين مبيعات 7", { date: "2026-12-05", lines: [{ qty: 6 }] })],
  });
  assert.deepEqual(r.bills.diff[0].fields, ["lineCount", "qty", "date"]);
});

test("cash and stock: differences and one-sided keys break clean; duplicate keys are input errors", () => {
  const r = reconcileMovements({
    ameenStock: [{ key: "1|M", value: 10 }, { key: "2|M", value: 5 }],
    edariStock: [{ key: "1|M", value: 9 }, { key: "3|M", value: 1 }],
  });
  assert.equal(r.clean, false);
  assert.deepEqual(r.stock.diff, [{ key: "1|M", ameen: 10, edari: 9, delta: -1 }]);
  assert.deepEqual(r.stock.ameenOnly.map((x) => x.key), ["2|M"]);
  assert.deepEqual(r.stock.edariOnly.map((x) => x.key), ["3|M"]);
  assert.throws(() => reconcileMovements({ ameenCash: [{ key: "k", value: 1 }, { key: "k", value: 2 }] }), /duplicate ameen key/);
  assert.throws(() => reconcileMovements({ ameenBills: [{ number: 1 }] }), /without type\/number/);
});

test("absent values (null, empty, missing) never match — not even each other (Codex 3d826a0d)", () => {
  const cash = { ameenCash: [{ key: "136|2026-12-06", value: 50 }], edariCash: [{ key: "136|2026-12-06", value: 50 }] };
  for (const gap of [{ total: null }, { lineCount: null }, { qty: null }, { total: "" }, { qty: undefined }, { date: null }]) {
    // الطرفان ناقصان بالحقل نفسه (أسطر الإداري كأرقام مجمّعة كي يغيب الحقل فعلاً).
    const edari = { lines: undefined, lineCount: 2, qty: 5, ...gap };
    const r = reconcileMovements({ ameenBills: [A("مبيعات", 1, gap)], edariBills: [E("1", "أمين مبيعات 1", edari)], ...cash });
    assert.equal(r.clean, false, JSON.stringify(gap));
    assert.equal(r.problems.billDiff, 1, JSON.stringify(gap));
  }
  const r = reconcileMovements({ ameenBills: [A("مبيعات", 1)], edariBills: [E("1", "أمين مبيعات 1")],
    ameenCash: [{ key: "136|2026-12-06", value: null }], edariCash: [{ key: "136|2026-12-06", value: null }],
    ameenStock: [{ key: "23002|M", value: "" }], edariStock: [{ key: "23002|M" }] });
  assert.equal(r.clean, false);
  assert.equal(r.cash.diff.length, 1);
  assert.equal(r.stock.diff.length, 1);
  assert.equal(r.counts.matchedCash, 0);
});

test("worker: exit 0 clean, 2 with differences, 1 on bad input; writes both files", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "recon-"));
  const write = (o) => { const f = path.join(dir, "in.json"); fs.writeFileSync(f, JSON.stringify(o)); return f; };
  assert.equal(main(["--input", write({ ameenBills: [A("مبيعات", 1)], edariBills: [E("1", "أمين مبيعات 1")] }), "--out", path.join(dir, "ok")]), 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, "ok", "summary.json"), "utf8")).clean, true);
  assert.equal(main(["--input", write({ ameenBills: [A("مبيعات", 1)] }), "--out", path.join(dir, "diff")]), 2);
  assert.ok(fs.existsSync(path.join(dir, "diff", "movement-reconcile.json")));
  assert.throws(() => main(["--input", write({ ameenBills: [{}] }), "--out", path.join(dir, "bad")]), /without type/);
});

// قرار المالك 2026-12-10: الأمين مجمّد منذ 10/12، فدليل الفواتير يقارن ما قبل التجميد فقط.
test("freezeAt: only documents and cash days before the freeze are compared; excluded rows are counted", () => {
  const input = {
    ameenBills: [A("مبيعات", 10)],
    edariBills: [E("1", "أمين مبيعات 10"), E("2", "فاتورة جديدة", { date: "2026-12-10" }), E("3", "فاتورة جديدة", { date: "2026-12-11T09:00:00" })],
    ameenCash: [{ key: "136|2026-12-09", value: 50 }],
    edariCash: [{ key: "136|2026-12-09", value: 50 }, { key: "136|2026-12-10", value: 900 }],
  };
  const direct = reconcileMovements(input);
  assert.equal(direct.clean, false);
  assert.equal(direct.problems.edariUntagged, 2);
  const frozen = reconcileMovements(input, { freezeAt: "2026-12-10" });
  assert.equal(frozen.clean, true);
  assert.equal(frozen.meta.freezeAt, "2026-12-10");
  assert.deepEqual(frozen.counts.afterFreeze, { ameenBills: 0, edariBills: 2, ameenCash: 0, edariCash: 1 });
  assert.equal(frozen.counts.edariBills, 1);
});

test("freezeAt: a document dated before the freeze but entered after it is still a real difference", () => {
  const r = reconcileMovements({
    ameenBills: [A("مبيعات", 10)],
    edariBills: [E("1", "أمين مبيعات 10"), E("9", "فاتورة جديدة", { date: "2026-12-09" })],
    ameenCash: [{ key: "136|2026-12-09", value: 50 }], edariCash: [{ key: "136|2026-12-09", value: 50 }],
  }, { freezeAt: "2026-12-10" });
  assert.equal(r.clean, false);
  assert.deepEqual(r.bills.edariUntagged, [{ docId: "9", date: "2026-12-09" }]);
  // بلا تاريخ صالح لا يُستبعد أبداً.
  const undated = reconcileMovements({ ameenBills: [A("مبيعات", 10)], edariBills: [E("1", "أمين مبيعات 10"), E("8", "x", { date: "" })] }, { freezeAt: "2026-12-10" });
  assert.equal(undated.problems.edariUntagged, 1);
  assert.throws(() => reconcileMovements({}, { freezeAt: "10/12/2026" }), /freezeAt/);
});

test("ownerPairs: an untagged Edari document paired by the owner is compared like a tagged one, never guessed", () => {
  const base = { ameenBills: [A("مبيعات", 1461)], edariBills: [E("7172", "ادخال يدوي")] };
  assert.equal(reconcileMovements(base).problems.edariUntagged, 1);
  const paired = reconcileMovements({ ...base, ownerPairs: [{ docId: "7172", ref: "ameen:main:مبيعات:1461" }] });
  assert.equal(paired.clean, true);
  assert.deepEqual(paired.bills.pairedByOwner, [{ docId: "7172", ref: "ameen:main:مبيعات:1461" }]);
  assert.equal(paired.counts.pairedByOwner, 1);
  // الفرق يبقى فرقاً بعد الربط.
  const differ = reconcileMovements({ ameenBills: [A("مبيعات", 1461)], edariBills: [E("7172", "ادخال يدوي", { total: 90 })], ownerPairs: [{ docId: "7172", ref: "ameen:main:مبيعات:1461" }] });
  assert.equal(differ.problems.billDiff, 1);
  // أخطاء الإدخال: مرجع غير صالح، تكرار، مستند موسوم، مستند غير موجود.
  assert.throws(() => reconcileMovements({ ...base, ownerPairs: [{ docId: "7172", ref: "1461" }] }), /owner pair needs/);
  assert.throws(() => reconcileMovements({ ...base, ownerPairs: [{ docId: "7172", ref: "ameen:main:مبيعات:1461" }, { docId: "7172", ref: "ameen:main:مبيعات:1462" }] }), /repeated/);
  assert.throws(() => reconcileMovements({ ameenBills: [A("مبيعات", 10)], edariBills: [E("1", "أمين مبيعات 10")], ownerPairs: [{ docId: "1", ref: "ameen:main:مبيعات:10" }] }), /tagged edari doc/);
  assert.throws(() => reconcileMovements({ ...base, ownerPairs: [{ docId: "999", ref: "ameen:main:مبيعات:1461" }] }), /not in edari bills/);
});

test("worker CLI: --freeze-at reaches the reconcile and is written to the summary", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mr-freeze-"));
  const inFile = path.join(dir, "in.json");
  fs.writeFileSync(inFile, JSON.stringify({
    ameenBills: [A("مبيعات", 10)], edariBills: [E("1", "أمين مبيعات 10"), E("2", "جديدة", { date: "2026-12-10" })],
    ameenCash: [{ key: "136|2026-12-09", value: 1 }], edariCash: [{ key: "136|2026-12-09", value: 1 }],
  }));
  assert.equal(main(["--input", inFile, "--out", path.join(dir, "o1")]), 2);
  assert.equal(main(["--input", inFile, "--out", path.join(dir, "o2"), "--freeze-at", "2026-12-10"]), 0);
  const sum = JSON.parse(fs.readFileSync(path.join(dir, "o2", "summary.json"), "utf8"));
  assert.equal(sum.meta.freezeAt, "2026-12-10");
});

test("same item split over two Ameen lines but merged in Edari ⇒ matched by item, merge shown (3522 ↔ 13772)", () => {
  const items = (rows) => rows.map(([item, qty]) => ({ item, qty }));
  const ameenItems = items([["9025", 1], ["9025", 2], ["21004", 2], ["21004", 1], ["1001", 29]]);
  const edariItems = items([["9025", 3], ["21004", 3], ["1001", 29]]);
  const r = reconcileMovements({
    ameenBills: [A("مبيعات مركز", 3522, { total: 190.19, lineCount: 5, qty: 35, items: ameenItems })],
    edariBills: [E("13772", "أمين مبيعات مركز 3522", { total: 190.19, lines: [{ qty: 3 }, { qty: 3 }, { qty: 29 }], items: edariItems })],
    ameenCash: [], edariCash: [], ameenStock: [], edariStock: [],
  });
  assert.equal(r.clean, true);
  assert.deepEqual(r.bills.matched[0].linesMergedByItem, { ameen: 5, edari: 3 });
});

test("per-item comparison still reports a real item difference, and without items on both sides the raw line count rules", () => {
  const it = (rows) => rows.map(([item, qty]) => ({ item, qty }));
  const wrongItem = reconcileMovements({
    ameenBills: [A("مبيعات", 1, { lineCount: 2, qty: 5, items: it([["9025", 2], ["21004", 3]]) })],
    edariBills: [E("1", "أمين مبيعات 1", { items: it([["9025", 3], ["21004", 2]]) })],
    ameenCash: [], edariCash: [], ameenStock: [], edariStock: [],
  });
  assert.equal(wrongItem.clean, false);
  assert.deepEqual(wrongItem.bills.diff[0].fields, ["items"]);
  const oneSide = reconcileMovements({
    ameenBills: [A("مبيعات", 1, { lineCount: 3, items: it([["9025", 2], ["9025", 0], ["21004", 3]]) })],
    edariBills: [E("1", "أمين مبيعات 1")],
    ameenCash: [], edariCash: [], ameenStock: [], edariStock: [],
  });
  assert.equal(oneSide.clean, false);
  assert.deepEqual(oneSide.bills.diff[0].fields, ["lineCount"]);
  assert.throws(() => reconcileMovements({
    ameenBills: [A("مبيعات", 1, { items: [{ qty: 1 }] })], edariBills: [E("1", "أمين مبيعات 1", { items: [] })],
    ameenCash: [], edariCash: [], ameenStock: [], edariStock: [],
  }), /bill item without code/);
  for (const bad of [null, undefined, "", "x"]) {
    assert.throws(() => reconcileMovements({
      ameenBills: [A("مبيعات", 1, { lineCount: 2, qty: 5, items: [{ item: "9025", qty: bad }, { item: "9025", qty: 5 }] })],
      edariBills: [E("1", "أمين مبيعات 1", { lines: [{ qty: 5 }], items: [{ item: "9025", qty: 5 }] })],
      ameenCash: [], edariCash: [], ameenStock: [], edariStock: [],
    }), /bill item without valid qty/);
  }
});
