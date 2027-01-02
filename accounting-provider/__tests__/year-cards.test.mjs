// بطاقات السنتين لصفحة الربط: مجموعات كل سنة من إعدادها، لا أرقام ثابتة. بيانات وهمية.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { yearCards, closingActivity, stockRows } = require("../adapters/edari-odbc/year-cards");
const { loadFiscalYears } = require("../lib/fiscal-year");
const { run } = require("../workers/edari-year-cards");
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const CFG = loadFiscalYears();

const acc = (Seq, Num, Name1, Master, SubCount, Acur = 0, m = {}) => ({ Seq, Num, Name1, Master, SubCount, Acur, Tot1: 0, Tot2: 0, CTot1: 0, CTot2: 0, ...m });
const common = {
  item_groups_raw: [{ G_seq: 1, G_name: "مجموعة" }],
  items_raw: [{ Seq: 1, Num: "0001", Name1: " مادة ", Group1: 1, Unt1: "كروز ", Unt2: "كرتونة", UFactor2: 50, SellPr1: 9, CurTot1: 100, CurAvrg: 7.5 }, { Seq: 2, Num: "0002", Name1: "مادة ب", Group1: 9, Unt1: "علبة", Unt2: "", UFactor2: 0, CurTot1: 0, CurAvrg: 0 }],
  stock_by_store: [{ Mat: 1, Mst: 1, Qty: 60 }, { Mat: 1, Mst: 2, Qty: 40 }],
};
const ROOTS = [acc(1, "1", "الموجودات", 0, 9), acc(2, "2", "المطاليب", 0, 9), acc(12, "12", "ذمم", 1, 9), acc(13, "121", "زبائن", 12, 9), acc(24, "22", "موردون", 2, 9), acc(4, "4", "مصاريف", 0, 9)];
const entry = (Seq, Num, day, Acc, Two, Dept, Am, m = {}) => ({ Seq, Num, Date: `${day}T00:00:00+03:00`, Acc, Two, Dept, Am, Equal: 1, Curr: 0, BillKind: 0, BillSeq: 0, ForBill: 0, ...m });
const R26 = { ...common, masters_raw: [{ Seq: 471, Type: 2, Num: 1, Name: "مركز" }, { Seq: 5, Type: 4, Num: 1, Name: "دفتر" }], accounts_raw: [ ...ROOTS,
  acc(7, "13", "الأموال", 1, 1), acc(82, "1211", "زبائن $", 13, 1), acc(83, "1212", "زبائن ل", 13, 1), acc(31, "221", "موردون", 24, 0), acc(16, "124", "شركاء", 12, 0), acc(424, "130", "موظفون", 12, 0),
  acc(20, "132", "صندوق دولار", 7, 0, 0, { Tot1: 700, Tot2: 200 }), acc(90, "134", "صندوق ليرة", 7, 0, 2, { Tot1: 10, Tot2: 0, CTot1: 150000, CTot2: 0 }), acc(100, "1211001", "زبون أ", 82, 0, 0, { Tot1: 5 }), acc(300, "41", "مصروف", 4, 0), acc(301, "110", "حساب جارٍ", 1, 0, 0, { Tot1: 40 }),
],
ledger_raw: [
  entry(1, 1, "2026-01-05", 100, 0, true, 900, { BillKind: 4, BillSeq: 9, BillBook: 1, ForBill: 1 }),
  entry(2, 2, "2026-03-01", 100, 20, false, 200), entry(3, 3, "2026-03-01", 100, 20, false, 50),
  entry(4, 4, "2026-06-01", 100, 300, false, 30),
],
invoice_heads_raw: [{ Seq: 9, Num: 5, Kind: 4, Book: 1, Date: "2026-01-05T00:00:00+03:00" }] };
const R27 = { ...common, masters_raw: [{ Seq: 432, Type: 2, Num: 1, Name: "المركز" }], accounts_raw: [ ...ROOTS,
  acc(7, "13", "الأموال", 1, 2), acc(83, "1331", "صناديق الدولار", 7, 1), acc(84, "1332", "صناديق الليرة", 7, 1), acc(94, "12104", "زبائن $", 13, 1), acc(93, "12103", "زبائن ل", 13, 1), acc(31, "221", "موردون", 24, 0), acc(16, "124", "شركاء", 12, 0), acc(15, "123", "موظفون", 12, 0), acc(133, "125", "شخصية", 12, 0),
  acc(20, "131", "صندوق دولار", 83, 0, 0, { Tot1: 500 }), acc(87, "134", "صندوق ليرة", 84, 0, 1, { Tot1: 10, CTot1: 1500 }), acc(100, "12104001", "زبون أ", 94, 0),
] };
const pick = (cards, entity) => cards.filter((c) => c.entity === entity).map((c) => [c.seq, c.currency, c.balance]);

test("each year uses its own chart: account 83 is SYP customers in 2026 and USD cash boxes in 2027", () => {
  const a = yearCards(R26, 2026, CFG.years[2026].chart), b = yearCards(R27, 2027, CFG.years[2027].chart);
  assert.deepEqual(pick(a, "cashbox"), [["20", "USD", 500], ["90", "SYP", 150000]]);
  assert.deepEqual(pick(b, "cashbox"), [["20", "USD", 500], ["87", "SYP", 1500]]);
  assert.ok(pick(b, "party").some(([s]) => s === "100") && !pick(b, "party").some(([s]) => s === "20"));
  assert.deepEqual(a.filter((c) => c.entity === "account"), [
    { entity: "account", seq: "300", code: "41", name: "مصروف", grp: "مصاريف", currency: "USD", nature: "nominal" },
    { entity: "account", seq: "301", code: "110", name: "حساب جارٍ", grp: "الموجودات", currency: "USD", nature: "balance", balance: 40 },
  ]);
  assert.deepEqual(a[0], { entity: "item", seq: "1", code: "0001", name: "مادة", grp: "مجموعة", unit: "كروز", unit2: "كرتونة", factor: 50 });
  assert.equal(a[1].factor, null);
  assert.deepEqual(pick(a, "store").map((x) => x[0]), ["1"]); // رقم المستودع في الأسطر، لا معرّف السجل 471
  assert.ok(!JSON.stringify(a).includes("SellPr"));
});

test("a changed chart, a duplicate or an incomplete snapshot stops the year", () => {
  const chart = CFG.years[2027].chart;
  assert.throws(() => yearCards(R26, 2027, chart), { code: "CHART_CHANGED" });
  assert.throws(() => yearCards({ ...R27, items_raw: [...R27.items_raw, R27.items_raw[0]] }, 2027, chart), { code: "CARD_DUPLICATE" });
  assert.throws(() => yearCards({ ...R27, items_raw: [] }, 2027, chart), { code: "CARDS_EMPTY" });
  assert.throws(() => yearCards({ ...R27, masters_raw: undefined }, 2027, chart), { code: "SNAPSHOT_INCOMPLETE" });
  assert.throws(() => yearCards(R27, 2027, undefined), { code: "CHART_MISSING" });
});

test("a SYP box without a SYP balance is unknown, and an opening is locked once the year has started", () => {
  const raw = structuredClone(R27);
  delete raw.accounts_raw.find((r) => r.Seq === 87).CTot1; delete raw.accounts_raw.find((r) => r.Seq === 87).CTot2;
  assert.equal(yearCards(raw, 2027, CFG.years[2027].chart).find((c) => c.entity === "cashbox" && c.seq === "87").balance, null);
  assert.ok(yearCards(R27, 2027, CFG.years[2027].chart, { openingLocked: true }).every((c) => !("balance" in c)));
});

test("closing activity: a payment is money through a real box; a discount or a write-off is a movement, never a payment", () => {
  const mapping = require("../config/edari-odbc.mapping.json");
  const a = closingActivity(R26, CFG.years[2026].chart, mapping);
  assert.deepEqual(a.get("100"), { last_payment: "2026-03-01", last_payment_amount: 250, last_payment_currency: "USD", last_invoice: "2026-01-05", last_move: "2026-06-01", since: "2026-01-05" });
  // لا حركة إطلاقاً: «لا دفعة منذ بداية السجل»، لا تاريخ مخترع.
  assert.deepEqual(a.get("301"), { last_payment: null, last_payment_amount: null, last_payment_currency: null, last_invoice: null, last_move: null, since: "2026-01-05" });
  const cards = yearCards(R26, 2026, CFG.years[2026].chart, { activity: a });
  assert.equal(cards.find((c) => c.entity === "party" && c.seq === "100").activity.last_payment_amount, 250);
  assert.ok(!("activity" in cards.find((c) => c.seq === "300" && c.entity === "account")));
});

test("stock snapshot: all stores together, in the item's own unit; a total that does not add up stops it", () => {
  const rows = stockRows(R26, 2026);
  assert.deepEqual(rows[0], { seq: "1", code: "0001", name: "مادة", unit: "كروز", unit2: "كرتونة", factor: 50, cost: 7.5, qty: 100, stores: { 1: 60, 2: 40 } });
  assert.deepEqual([rows[1].qty, rows[1].cost], [0, null]);
  assert.throws(() => stockRows({ ...R26, stock_by_store: [{ Mat: 1, Mst: 1, Qty: 60 }] }, 2026), { code: "STOCK_MISMATCH" });
  assert.throws(() => stockRows({ ...R26, stock_by_store: [...R26.stock_by_store, { Mat: 77, Mst: 1, Qty: 1 }] }, 2026), { code: "STOCK_ORPHAN" });
});

function snap(alias, raw, finishedAt = new Date().toISOString()) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cards-"));
  const queries = {};
  for (const [k, v] of Object.entries(raw)) { fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(v)); queries[k] = { rows: v.length }; }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ alias, finishedAt, queries, profile: raw.ledger_raw ? "closing" : "cards" }));
  return dir;
}

test("worker: dry run touches no network; apply sends both years, or none when one is bad", async () => {
  const dirs = [snap("edari2027", R27), snap("edari2026", R26)], sent = [];
  // قبل التفعيل: 2026 نشطة و2027 قيد التأسيس.
  const before = structuredClone(CFG); before.active = 2026; before.years[2026].status = "active"; before.years[2027].status = "founding";
  const getRpc = async () => async (name, args) => { sent.push([name.replace(/^accounting_fiscal_|_publish$/g, ""), args.p_year]); return { changed: 1 }; };
  const dry = await run({ dirs, getRpc: () => assert.fail("network in dry run") });
  assert.equal(dry.years[2027].cashbox, 2);
  assert.ok(!JSON.stringify(dry).includes("صندوق"));
  await run({ dirs, apply: true, getRpc, config: before });
  assert.deepEqual(sent, [["cards", 2026], ["stock", 2026], ["cards", 2027], ["stock", 2027]]);
  sent.length = 0;
  // بعد التفعيل: افتتاحي السنة الجديدة وجردها محفوظان من قبل أول بيع، فلا يُستبدلان برصيد وكمية بعد البيع.
  await run({ dirs, apply: true, getRpc });
  assert.deepEqual(sent, [["cards", 2026], ["stock", 2026], ["cards", 2027]]);
  sent.length = 0;
  for (const bad of [[dirs[1], dirs[1]], [dirs[1], snap("edari2027", { ...R27, items_raw: [] })], [dirs[1], snap("edari2027", R27, "2020-01-01T00:00:00Z")], [dirs[1], snap("other", R27)]]) await assert.rejects(run({ dirs: bad, apply: true, getRpc }));
  assert.equal(sent.length, 0);
});

test("only the cards snapshot may open the company being built, and nothing that writes asks for it", () => {
  const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
  const conn = read("tools/edari-read/edari-connection.ps1"), shot = read("tools/edari-read/edari-snapshot.ps1");
  assert.match(conn, /EdariLiveAliases = @\(\$script:EdariYears \| Where-Object \{ \$_\.status -in @\('active', 'closed'\) \}/);
  assert.match(conn, /EdariFoundingAliases = @\(\$script:EdariYears \| Where-Object \{ \$_\.status -eq 'founding' \}/);
  assert.ok(conn.indexOf("training company refused") < conn.indexOf("if ($CardsRead -and"));
  assert.match(shot, /-CardsRead:\(\$Profile -eq 'cards'\)/);
  assert.match(shot, /-Query is not allowed with the cards profile/);
  assert.match(shot, /cards {7}= @\('items_raw', 'item_groups_raw', 'accounts_raw', 'masters_raw', 'stock_by_store'\)/);
  for (const dir of ["tools/edari-write", "tools/edari-read"]) for (const f of fs.readdirSync(path.join(root, dir)).filter((x) => x.endsWith(".ps1") && !["edari-connection.ps1", "edari-read-lib.ps1", "edari-snapshot.ps1"].includes(x))) assert.doesNotMatch(read(`${dir}/${f}`), /CardsRead/, f);
});

test("reading a snapshot uses the chart of its own company, so 2027 USD boxes never become customers", () => {
  const { loadSnapshot } = require("../workers/edari-shadow-sync");
  const { readSnapshot: preview } = require("../workers/edari-print-preview");
  const { readSnapshotDir, fromByNumberSnapshot } = require("../../tools/manual-a4-print/lib/edari-source");
  const normalize = require("../adapters/edari-odbc/normalize");
  const write = (alias, raw) => { const d = snap(alias, raw), f = path.join(d, "manifest.json"); fs.writeFileSync(f, JSON.stringify({ schema: "ozk.edari-snapshot.v1", ...JSON.parse(fs.readFileSync(f)) })); return d; };
  const kinds = (raw) => normalize.parties(raw).map((p) => `${p.account_id}:${p.kind}:${p.currency}`).sort();
  const d26 = write("edari2026", R26), d27 = write("edari2027", R27);
  for (const read of [(d) => loadSnapshot(d).raw, preview, readSnapshotDir]) {
    const a = read(d26), b = read(d27);
    assert.ok(kinds(a).includes("100:customer:USD") && !kinds(a).some((k) => k.startsWith("90:")));
    assert.ok(kinds(b).includes("100:customer:USD") && !kinds(b).some((k) => /^(20|87):/.test(k)), kinds(b).join());
    assert.equal(normalize.accounts(b).find((x) => x.account_id === "87").currency, "SYP");
    assert.equal(normalize.balances(b).find((x) => x.account_id === "87").balance_native, 1500);
    // 2026 بلا أي فرق عن السلوك القائم.
    const { chart, ...bare } = a;
    assert.ok(chart);
    assert.deepEqual(normalize.parties(a), normalize.parties(bare));
    assert.deepEqual(normalize.balances(a), normalize.balances(bare));
  }
  const by = fromByNumberSnapshot({ ...loadSnapshot(d27).raw, invoice_heads_by_number: [], invoice_lines_by_number: [] });
  assert.equal(by.chart.currency[1], "SYP");
  assert.throws(() => loadSnapshot(write("edari2027", R26)), { code: "FISCAL_CHART_CHANGED" });
});

test("prices are read and written on the active year only", () => {
  const { createLivePsIo } = require("../workers/edari-price-live");
  assert.throws(() => createLivePsIo("edari2026", { apply: true, maxBatch: 1, levels: [1], run: () => assert.fail("reached Edari") }), { code: "FISCAL_YEAR_NOT_ACTIVE" });
  const read = (f) => fs.readFileSync(path.join(root, f), "utf8");
  const w = read("tools/edari-write/edari-price-write.ps1");
  for (const mode of ["live plan", "live probe"]) assert.match(w, new RegExp(`Assert-EdariActiveYear -Alias \\$LiveAlias\\r?\\n  \\$full = "[^"]*\\(${mode}`));
  assert.match(read("tools/edari-write/edari-full-sync-lib.ps1"), /Assert-EdariActiveYear -Alias \$Alias\r?\n(  #[^\n]*\n)?  if \(\$Alias -ne 'edari2026'\) \{ throw [^\n]+\n  New-EdariConnString/);
});

test("mapping and the no-balance list follow the active year; the 2026 list never reaches another year", () => {
  const { activeMappingFile, noBalanceList, validateFiscalYears } = require("../lib/fiscal-year");
  assert.equal(path.basename(activeMappingFile()), "edari-odbc.mapping-2027.json");
  const next = structuredClone(CFG);
  next.years[2027].pending = ["owner: one"];
  assert.throws(() => validateFiscalYears(next), { code: "FISCAL_YEAR_NOT_READY" }); // شرط جاهزية ناقص
  next.years[2027].pending = [];
  const bare = structuredClone(next); delete bare.years[2027].mapping;
  assert.throws(() => validateFiscalYears(bare), { code: "FISCAL_CONFIG_INVALID" }); // لا تفعيل بلا mapping
  assert.equal(path.basename(activeMappingFile(validateFiscalYears(next))), "edari-odbc.mapping-2027.json");
  assert.deepEqual(noBalanceList({ parties: ["1"] }, 2026), ["1"]);
  assert.throws(() => noBalanceList({ parties: ["1"] }, 2027), { code: "FISCAL_NO_BALANCE_LIST_MISSING" });
  assert.deepEqual(noBalanceList({ parties: ["1"], years: { 2027: ["9"] } }, 2027), ["9"]);
  // لا عامل يثبّت ملف 2026 باسمه.
  for (const f of fs.readdirSync(path.join(root, "accounting-provider/workers"))) assert.doesNotMatch(fs.readFileSync(path.join(root, "accounting-provider/workers", f), "utf8").replace(/^\s*\/\/.*$/gm, ""), /edari-odbc\.mapping\.json/, f);
});
