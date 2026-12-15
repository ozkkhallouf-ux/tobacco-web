// إعادة طباعة إيصال كاشير من الإداري (workers/edari-reprint.js) — بيانات وهمية فقط، بلا إداري ولا Supabase ولا طابعة.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const ER = require("../workers/edari-reprint.js");
const modesLib = require("../lib/domain-modes.js");
const mappingFile = require("../config/edari-odbc.mapping.json");

const CUTOVER = "2026-12-05T00:00:00Z"; // 03:00 بتوقيت دمشق
const RW = { read: { verified: true, method: "test-only", evidence: "fixture" } };
const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: false };
const MAPPING = { books: mappingFile.books, print: PRINT };
const NOW = Date.parse("2026-12-05T12:00:00Z");

function loadedModes(reprint = "edari") {
  const m = modesLib.defaultModes();
  const edari = { primary: "edari", shadow: null, cutoverAt: CUTOVER, approvedBy: "owner", approvedAt: "2026-12-01T00:00:00Z" };
  if (reprint === "ameen") return { state: "ok", modes: modesLib.validateModes(m, RW) };
  for (const d of ["invoices", "print_auto", "print_manual", "archive"]) m.domains[d] = { ...edari };
  m.domains.reprint = reprint === "off" ? { primary: "off", shadow: null } : { ...edari };
  return { state: "ok", modes: modesLib.validateModes(m, RW) };
}

const REF = {
  items_raw: [{ Seq: 10, Num: "0005", Name1: "ماستر سليم أزرق", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 }],
  accounts_raw: [{ Seq: 700, Num: "2210258", Name1: "زبون نقدي تجريبي", SubCount: 0, Tot1: 0, Tot2: 0 }],
};
const head = (o) => ({ Seq: 1, Num: 42, Kind: 4, Book: 0, Date: "2026-12-05T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 620, UnPosted: false, remarks: "", ...o });
const line = (o) => ({ Seq: 1, BillSeq: 1, Kind: 4, Book: 0, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 310, OUnt: 1, OCurAvrg: 290, DtCreated: "2026-12-05T09:15:00+03:00", DtModified: null, Version: 1, ...o });
function snapOf(heads, lines) { return { invoice_heads_changed: heads, invoice_lines_changed: lines, ...REF }; }
const base = (over = {}) => ({ snap: snapOf([head()], [line()]), ref: REF, mapping: MAPPING, number: 42, now: NOW, loaded: loadedModes(), ...over });

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), "edari-reprint-")); }
const RID = "0b6f1c4e-2f0a-4d8e-9a51-6b1f0d3c2a11";

test("role: reprint provider follows the modes file; absent file ⇒ Ameen (no Edari path)", () => {
  assert.equal(ER.reprintProvider(loadedModes()), "edari");
  assert.equal(ER.reprintProvider(loadedModes("ameen")), "ameen");
  assert.equal(ER.reprintProvider(loadedModes("off")), "off");
  assert.equal(ER.reprintProvider({ state: "missing", modes: null }), "ameen");
  assert.equal(ER.reprintProvider({ state: "invalid", modes: null, error: "x" }), "ameen");
});

test("resolve: an Edari cashier sale after cutover resolves with its summary", () => {
  const r = ER.resolveReceipt(base());
  assert.equal(r.Status, "ok");
  assert.equal(r.Invoice.Number, 42);
  assert.equal(r.Invoice.Date, "2026-12-05");
  assert.equal(r.Invoice.Total, 620);
  assert.equal(r.Invoice.Customer, "زبون نقدي تجريبي");
  assert.equal(r.Decision, "emit");
});

test("resolve: Edari path idle when the reprint domain is on Ameen or off", () => {
  assert.equal(ER.resolveReceipt(base({ loaded: loadedModes("ameen") })).Status, "not_active");
  assert.equal(ER.resolveReceipt(base({ loaded: loadedModes("off") })).Status, "not_active");
});

test("resolve: migrated (Ameen-tagged) receipts are refused with a clear Arabic message", () => {
  const r = ER.resolveReceipt(base({ snap: snapOf([head({ remarks: "أمين مبيعات مركز 9123" })], [line()]) }));
  assert.equal(r.Status, "refused_migrated");
  assert.match(r.Message, /منقولة من الأمين/);
});

test("resolve: created before cutover, or dated before the cutover day, is refused", () => {
  const before = ER.resolveReceipt(base({ snap: snapOf([head()], [line({ DtCreated: "2026-12-04T22:00:00+03:00" })]) }));
  assert.equal(before.Status, "refused_before_cutover");
  assert.match(before.Message, /قبل لحظة التحويل/);
  // أسطر أُعيد إنشاؤها بعد التحويل (تعديل) لكن تاريخ الفاتورة قبل يومه ⇒ رفض أيضاً
  const oldDate = ER.resolveReceipt(base({ snap: snapOf([head({ Date: "2026-12-03T00:00:00+03:00" })], [line()]) }));
  assert.equal(oldDate.Status, "refused_before_cutover");
});

test("resolve: wholesale invoice never reaches the thermal printer; unknown number; ambiguity by date", () => {
  const ws = ER.resolveReceipt(base({ snap: snapOf([head({ Book: 1 })], [line({ Book: 1 })]) }));
  assert.equal(ws.Status, "not_cashier");
  assert.equal(ER.resolveReceipt(base({ number: 77 })).Status, "not_found");
  const two = snapOf([head(), head({ Seq: 2, Date: "2026-12-06T00:00:00+03:00" })], [line(), line({ Seq: 2, BillSeq: 2, DtCreated: "2026-12-06T09:00:00+03:00" })]);
  const amb = ER.resolveReceipt(base({ snap: two }));
  assert.equal(amb.Status, "ambiguous");
  assert.deepEqual(amb.Dates.sort(), ["2026-12-05", "2026-12-06"]);
  assert.equal(ER.resolveReceipt(base({ snap: two, date: "2026-12-06" })).Status, "ok");
  assert.equal(ER.resolveReceipt(base({ number: "x" })).Status, "invalid_input");
});

test("resolve: unproven print mapping refuses instead of guessing", () => {
  assert.equal(ER.resolveReceipt(base({ mapping: { ...mappingFile, print: { ...mappingFile.print, currencyByCurr: null, paidField: null } } })).Status, "unmapped");
});

test("prepare: ledger off ⇒ receipt JSON for the live 80mm renderer, no RPC", async () => {
  const dir = tmp();
  let calls = 0;
  const r = await ER.prepareReceipt({ ...base(), requestId: RID, outFile: path.join(dir, "r.json"), ledgerMode: "off", rpc: async () => { calls++; } });
  assert.equal(r.Status, "ready");
  assert.equal(calls, 0);
  const receipt = JSON.parse(fs.readFileSync(r.ReceiptPath, "utf8"));
  assert.equal(receipt.InvoiceNumber, 42);
  assert.equal(receipt.NetTotal, 620);
  assert.equal(receipt.Lines[0].Name, "ماستر سليم أزرق (كرتونة)");
  assert.equal(receipt.Time, "9:15 AM");
  // Codex P1 (4077e044): the account balance NOW minus this invoice is only right for the newest invoice;
  // a reprint cannot prove the balance at the invoice, so no balance lines are printed (never a wrong one).
  assert.equal(receipt.BalanceFound, false);
  assert.equal(receipt.PreviousBalance, 0);
  assert.equal(receipt.CurrentBalance, 0);
});

test("prepare: enforce ⇒ accounting_reprint_authorize per request; refusal, duplicate and unreachable print nothing", async () => {
  const dir = tmp();
  const seen = [];
  const rpc = async (name, args) => { seen.push([name, args]); return { go: true, reason: "reprint_authorized" }; };
  const ok = await ER.prepareReceipt({ ...base(), requestId: RID, outFile: path.join(dir, "a.json"), ledgerMode: "enforce", rpc });
  assert.equal(ok.Status, "ready");
  assert.equal(seen[0][0], "accounting_reprint_authorize");
  assert.deepEqual(seen[0][1], { p_provider: "edari", p_doc_type: "retail_invoice", p_doc_id: "1", p_request_id: RID, p_doc_date: "2026-12-05", p_created_at: "2026-12-05T09:15:00+03:00", p_migrated: false });

  const dup = await ER.prepareReceipt({ ...base(), requestId: RID, outFile: path.join(dir, "b.json"), ledgerMode: "enforce", rpc: async () => ({ go: false, reason: "request_already_authorized" }) });
  assert.equal(dup.Status, "duplicate_request");
  assert.ok(!fs.existsSync(path.join(dir, "b.json")));

  const migrated = await ER.prepareReceipt({ ...base(), requestId: RID, outFile: path.join(dir, "c.json"), ledgerMode: "enforce", rpc: async () => ({ go: false, reason: "suppress_migrated" }) });
  assert.equal(migrated.Status, "refused_migrated");

  const down = await ER.prepareReceipt({ ...base(), requestId: RID, outFile: path.join(dir, "d.json"), ledgerMode: "enforce", rpc: async () => { throw new Error("offline"); } });
  assert.equal(down.Status, "authorization_unavailable");
  assert.ok(!fs.existsSync(path.join(dir, "d.json")));

  const observed = await ER.prepareReceipt({ ...base(), requestId: RID, outFile: path.join(dir, "e.json"), ledgerMode: "observe", rpc: async () => ({ go: false, reason: "suppress_before_cutover" }) });
  assert.equal(observed.Status, "ready", "observe never blocks");
});

test("prepare: migrated / before-cutover never reach the RPC nor produce a receipt file", async () => {
  const dir = tmp();
  let calls = 0;
  const rpc = async () => { calls++; return { go: true }; };
  const m = await ER.prepareReceipt({ ...base({ snap: snapOf([head({ remarks: "أمين مبيعات مركز 9123" })], [line()]) }), requestId: RID, outFile: path.join(dir, "m.json"), ledgerMode: "enforce", rpc });
  const b = await ER.prepareReceipt({ ...base({ snap: snapOf([head()], [line({ DtCreated: "2026-12-04T09:00:00+03:00" })]) }), requestId: RID, outFile: path.join(dir, "b.json"), ledgerMode: "enforce", rpc });
  assert.equal(m.Status, "refused_migrated");
  assert.equal(b.Status, "refused_before_cutover");
  assert.equal(calls, 0);
  assert.deepEqual(fs.readdirSync(dir), []);
});

test("CLI output is ASCII-only JSON (Windows PowerShell 5.1 reads it without code-page damage)", () => {
  const text = ER.asciiJson({ Message: "فاتورة" });
  assert.match(text, /^[\x00-\x7f]*$/);
  assert.equal(JSON.parse(text).Message, "فاتورة");
});

test("reprint balance: unproven ⇒ not printed; cash parties stay hidden", () => {
  const item = { partyAccount: { seq: 219, balanceBase: 120 }, canonical: { currency: "USD", rate: 1, total: 20, discount: 0, extra: 0, paid: 0, kind: "sale" } };
  // بلا إثبات من الدفتر ⇒ لا رقم، ومعلَّم unverified كي تُطبع عبارة «تعذّر التحقق» بدل الإخفاء الصامت.
  assert.deepEqual(ER.reprintBalance(item, null), { found: false, unverified: true, reason: "balance_unproven_no_ledger", accountCurrency: null });
  assert.deepEqual(ER.reprintBalance(item, new Set(["219"])), { found: false, hidden: true });
});
