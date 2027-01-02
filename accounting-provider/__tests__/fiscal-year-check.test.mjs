// فحص الجاهزية قبل تبديل السنة وبعده. بيانات وهمية على إعداد 2027 الحقيقي.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { check, exitCode } = require("../workers/edari-fiscal-year-check");
const { loadFiscalYears } = require("../lib/fiscal-year");
const CFG = loadFiscalYears(), MAP = require("../config/edari-odbc.mapping-2027.json");

const acc = (Seq, Num, Name1, Master, SubCount, Acur = 0, m = {}) => ({ Seq, Num, Name1, Master, SubCount, Acur, Tot1: 0, Tot2: 0, CTot1: 0, CTot2: 0, Address: "", ...m });
const RAW = () => ({
  item_groups_raw: [{ G_seq: 1, G_name: "مجموعة" }], stock_by_store: [],
  items_raw: [{ Seq: 1, Num: "0001", Name1: "مادة", Group1: 1, Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, CurTot1: 0, CurAvrg: 0 }],
  masters_raw: Object.entries(MAP.stores).map(([Num, Name], i) => ({ Seq: 400 + i, Type: 2, Num: Number(Num), Name })),
  accounts_raw: [acc(1, "1", "الموجودات", 0, 9), acc(2, "2", "المطاليب", 0, 9), acc(4, "4", "مصاريف", 0, 9), acc(12, "12", "ذمم", 1, 9), acc(7, "13", "الأموال", 1, 2), acc(83, "1331", "دولار", 7, 3), acc(84, "1332", "ليرة", 7, 3),
    acc(94, "12104", "زبائن $", 12, 2), acc(93, "12103", "زبائن ل", 12, 0), acc(31, "221", "موردون", 2, 0), acc(16, "124", "شركاء", 12, 0), acc(15, "123", "موظفون", 12, 0), acc(133, "125", "شخصية", 12, 0), acc(44, "41", "مصاريف عامة", 4, 0), acc(34, "34", "حسم", 4, 0),
    acc(19, "130", "ص1", 83, 0), acc(20, "131", "ص2", 83, 0), acc(85, "132", "ص3", 83, 0), acc(86, "133", "ص4", 84, 0, 1), acc(87, "134", "ص5", 84, 0, 1), acc(88, "135", "ص6", 84, 0, 1),
    acc(100, "12104001", "زبون وهمي", 94, 0, 0, { Address: "0900000000" }), acc(101, "12104002", "زبون آخر", 94, 0, 0, { Address: "شارع وهمي" })],
});
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "fy-check-"));
function setup(raw = RAW(), alias = "edari2027") {
  const dir = tmp(), queries = {}, put = (n, v) => { const f = path.join(dir, n); fs.writeFileSync(f, JSON.stringify(v)); return f; };
  for (const [k, v] of Object.entries(raw)) { put(`${k}.json`, v); queries[k] = { rows: v.length }; }
  put("manifest.json", { alias, finishedAt: new Date().toISOString(), queries, profile: "cards" });
  return { snapshot: dir, put,
    links: put("links.json", { schema: "ozk.fiscal-links.v1", generatedAt: new Date().toISOString(), links: [{ entity: "item", relation: "one_to_one", from_year: 2026, to_year: 2027, from: ["5"], to: ["1"], to_code: "0001" }] }),
    noBalance: put("nb.json", { schema: "x", parties: ["219"], years: { 2027: ["100"] } }),
    tail: put("tail.json", { schema: "ozk.previous-year-tail.v1", year: 2026, builtAt: "2026-12-31T20:00:00Z" }) };
}
// قبل التفعيل: 2026 نشطة و2027 قيد التأسيس، بلا شروط ناقصة.
const ready = () => { const c = structuredClone(CFG); c.active = 2026; c.years[2026].status = "active"; c.years[2027].status = "founding"; delete c.years[2027].pending; return c; };
const bad = (rows) => rows.filter((r) => r.status !== "PASS");

test("a year with an unmet condition waits and never passes; the committed configuration is the active year", () => {
  const c = ready(); c.years[2027].pending = ["owner: one", "device: two"];
  const rows = check({ year: 2027, ...setup(), config: c });
  assert.equal(exitCode(rows), 2);
  assert.deepEqual(bad(rows).map((r) => r.detail), c.years[2027].pending);
  assert.deepEqual(bad(check({ year: 2027, ...setup(), after: true })), []);
});

test("everything met: ready; no customer name or phone is printed", () => {
  const rows = check({ year: 2027, ...setup(), config: ready() });
  assert.deepEqual(bad(rows), []);
  const all = JSON.stringify(rows);
  assert.match(all, /2 customers, 1 valid phones, 1 not a phone/);
  assert.ok(!all.includes("0900000000") && !all.includes("وهمي"));
});

test("a new box, a renumbered warehouse, a missing account or the wrong company fail before any document exists", () => {
  const run = (edit, alias) => { const raw = RAW(); if (edit) edit(raw); return bad(check({ year: 2027, ...setup(raw, alias), config: ready() })).map((r) => r.detail).join(" "); };
  assert.match(run((r) => r.accounts_raw.push(acc(140, "139", "صندوق جديد", 83, 0))), /cash box 140 is in no report group/);
  assert.match(run((r) => { r.masters_raw[2].Num = 4; }), /warehouse 4 is not in the mapping.*warehouse 3 does not exist/);
  assert.match(run((r) => { r.accounts_raw = r.accounts_raw.filter((a) => a.Num !== "34"); }), /discount account code 34/);
  assert.match(run((r) => { r.accounts_raw.find((a) => a.Seq === 94).Num = "999"; }), /94/);
  assert.match(run(null, "edari2026"), /snapshot is of edari2026/);
});

test("missing files wait; a stale links file or a tail of another year fails", () => {
  const s = setup(), wait = check({ year: 2027, snapshot: s.snapshot, noBalance: s.put("old.json", { parties: ["219"] }), config: ready() });
  assert.deepEqual(bad(wait).map((r) => [r.status, r.name]), [["PENDING", "approved links file"], ["PENDING", "no-balance accounts"], ["PENDING", "previous year tail"]]);
  const old = check({ year: 2027, ...s, links: s.put("l.json", { schema: "ozk.fiscal-links.v1", generatedAt: "2026-01-01T00:00:00Z", links: [] }), tail: s.put("t.json", { schema: "ozk.previous-year-tail.v1", year: 2025 }), config: ready() });
  assert.deepEqual(bad(old).map((r) => r.status), ["FAIL", "FAIL"]);
});

test("a device config naming the old company is a step before the switch and a failure after it", () => {
  const s = setup(), cfg = s.put("config.json", { edari: { alias: "edari2026" } }), c = ready();
  assert.equal(exitCode(check({ year: 2027, ...s, configs: [cfg], config: c })), 2);
  assert.equal(exitCode(check({ year: 2027, ...s, configs: [cfg], config: c, after: true })), 1);
  c.active = 2027; c.years[2027].status = "active"; c.years[2026].status = "closed";
  assert.equal(exitCode(check({ year: 2027, ...s, configs: [cfg], config: c, after: true })), 1);
  assert.equal(exitCode(check({ year: 2027, ...s, configs: [s.put("ok.json", { edari: {} })], config: c, after: true })), 0);
});
