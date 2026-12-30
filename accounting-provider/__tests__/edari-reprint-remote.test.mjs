// إعادة طباعة الكاشير على جهاز المحاسب عبر مستمع OZK2026 (workers/edari-reprint-remote.js) — بيانات وهمية فقط،
// بلا شبكة ولا إداري ولا Supabase ولا طابعة: الطلب البعيد بديل في الذاكرة.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const RR = require("../workers/edari-reprint-remote.js");
const { SCHEMA } = require("../../tools/manual-a4-print/lib/edari-remote.js");
const mappingFile = require("../config/edari-odbc.mapping.json");

const CUTOVER = "2026-12-05T00:00:00Z";
const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: false };
const MAPPING = { books: mappingFile.books, print: PRINT };
const NOW = Date.parse("2026-12-05T12:00:00Z");
const RID = "0b6f1c4e-2f0a-4d8e-9a51-6b1f0d3c2a11";

const items = [{ Seq: 10, Num: "0005", Name1: "ماستر سليم أزرق", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 }];
const accounts = [{ Seq: 700, Num: "2210258", Name1: "زبون نقدي تجريبي", SubCount: 0, Tot1: 0, Tot2: 0 }];
const head = (o) => ({ Seq: 1, Num: 42, Kind: 4, Book: 0, Date: "2026-12-05T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 620, UnPosted: false, remarks: "", ...o });
const line = (o) => ({ Seq: 1, BillSeq: 1, Kind: 4, Book: 0, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 310, OUnt: 1, OCurAvrg: 290, DtCreated: "2026-12-05T09:15:00+03:00", DtModified: null, Version: 1, ...o });
const byNumber = (heads = [head()], lines = [line()]) => ({ invoice_heads_by_number: heads, invoice_lines_by_number: lines, items_raw: items, accounts_raw: accounts });

// طلب بعيد في الذاكرة: يسجّل ما طُلب ويرد بما يُعطى.
function fakeRequest(reply) {
  const calls = [];
  const request = async (method, p, body) => { calls.push({ method, p, body }); if (reply instanceof Error) throw reply; return reply; };
  return { calls, request };
}
const ok = (snapshot = byNumber(), over = {}) => ({ status: 200, json: { schema: SCHEMA, source: "edari", cutoverAt: CUTOVER, reprint: "edari", noBalance: ["700"], snapshot, ...over } });
const opts = (request, over = {}) => ({ fetchByNumber: RR.createFetcher({ request }), number: 42, mapping: MAPPING, now: NOW, ...over });

test("remote resolve: by_number from OZK2026 ⇒ the same Edari cashier summary, marked remote, number only on the wire", async () => {
  const f = fakeRequest(ok());
  const r = await RR.runResolve(opts(f.request));
  assert.equal(r.Status, "ok");
  assert.equal(r.Provider, "edari");
  assert.equal(r.Remote, true);
  assert.equal(r.Invoice.Number, 42);
  assert.equal(r.Invoice.Total, 620);
  assert.deepEqual(f.calls, [{ method: "POST", p: "/edari/by-number", body: { number: 42, year: 0 } }]);
});

test("remote resolve: OZK2026 cutover is enforced (before cutover / migrated ⇒ refused, never Ameen)", async () => {
  const before = await RR.runResolve(opts(fakeRequest(ok(byNumber([head()], [line({ DtCreated: "2026-12-04T22:00:00+03:00" })]))).request));
  assert.equal(before.Status, "refused_before_cutover");
  const migrated = await RR.runResolve(opts(fakeRequest(ok(byNumber([head({ remarks: "أمين مبيعات مركز 9123" })]))).request));
  assert.equal(migrated.Status, "refused_migrated");
});

test("remote resolve: wholesale is not a cashier invoice; unknown number says «في الإداري»", async () => {
  const ws = await RR.runResolve(opts(fakeRequest(ok(byNumber([head({ Book: 1 })], [line({ Book: 1 })]))).request));
  assert.equal(ws.Status, "not_cashier");
  const none = await RR.runResolve(opts(fakeRequest(ok(byNumber([], []))).request, { number: 77 }));
  assert.equal(none.Status, "not_found");
  assert.match(none.Message, /بالرقم 77 في الإداري\./);
  assert.doesNotMatch(none.Message, /الأمين/);
});

test("remote resolve: OZK2026 off / denied / unreachable / bad schema ⇒ clear refusal, no fallback", async () => {
  assert.equal((await RR.runResolve(opts(fakeRequest({ status: 409, json: { error: "print_manual_off" } }).request))).Status, "not_active");
  assert.equal((await RR.runResolve(opts(fakeRequest(ok(byNumber(), { source: "off" })).request))).Status, "not_active");
  assert.equal((await RR.runResolve(opts(fakeRequest({ status: 401, json: {} }).request))).Status, "blocked");
  assert.equal((await RR.runResolve(opts(fakeRequest({ status: 403, json: {} }).request))).Status, "blocked");
  const down = await RR.runResolve(opts(fakeRequest(new Error("ECONNREFUSED")).request));
  assert.equal(down.Status, "connection_failed");
  assert.match(down.Message, /OZK2026/);
  assert.equal((await RR.runResolve(opts(fakeRequest({ status: 200, json: { schema: "x", snapshot: {} } }).request))).Status, "connection_failed");
  assert.equal((await RR.runResolve(opts(fakeRequest(ok({ items_raw: [] })).request))).Status, "connection_failed");
  for (const n of [0, -3, "x"]) assert.equal((await RR.runResolve(opts(fakeRequest(ok()).request, { number: n }))).Status, "invalid_input");
});

test("remote prepare: writes one receipt JSON; balance hidden for OZK2026 no-balance party; the file is never overwritten", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-reprint-remote-"));
  const out = path.join(dir, "r.json");
  const r = await RR.runPrepare({ ...opts(fakeRequest(ok()).request), requestId: RID, outFile: out, ledgerMode: "off" });
  assert.equal(r.Status, "ready");
  assert.equal(r.Remote, true);
  assert.equal(r.ReceiptPath, path.resolve(out));
  const receipt = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.equal(receipt.InvoiceNumber, 42);
  assert.notEqual(receipt.BalanceFound, true);
  const again = RR.runPrepare({ ...opts(fakeRequest(ok()).request), requestId: RID, outFile: out, ledgerMode: "off" });
  await assert.rejects(again, /EEXIST/);
});

test("remote: reprint domain on OZK2026 not edari (off, ameen, or an older listener without it) ⇒ refused, nothing written", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-reprint-remote-"));
  for (const over of [{ reprint: "off" }, { reprint: "ameen" }, { reprint: undefined }]) {
    const r = await RR.runResolve(opts(fakeRequest(ok(byNumber(), over)).request));
    assert.equal(r.Status, "not_active");
    assert.match(r.Message, /إعادة طباعة الكاشير ليست على الإداري/);
    const out = path.join(dir, `r-${String(over.reprint)}.json`);
    const p = await RR.runPrepare({ ...opts(fakeRequest(ok(byNumber(), over)).request), requestId: RID, outFile: out, ledgerMode: "off" });
    assert.equal(p.Status, "not_active");
    assert.equal(fs.existsSync(out), false);
  }
});

test("remote prepare: a refusal writes nothing", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-reprint-remote-"));
  const out = path.join(dir, "r.json");
  const r = await RR.runPrepare({ ...opts(fakeRequest({ status: 409, json: {} }).request), requestId: RID, outFile: out, ledgerMode: "off" });
  assert.equal(r.Status, "not_active");
  assert.equal(fs.existsSync(out), false);
});
