// فواتير المشتريات من الإداري إلى تيليغرام (طلب المالك 2026-12-19) — عامل الأرشيف نفسه (workers/edari-archive.js)،
// Drive وEdge والدفتر وهمية بالذاكرة، وفواتير ودفتر إداري مصطنعة بالكامل. بلا شبكة ولا بيانات زبائن حقيقية.
//
// اتجاه الرصيد: Tot1 − Tot2 موجب = مدين (عليه). شراء بضاعة من الطرف يُنقص ما عليه بقيمة الفاتورة ناقص المدفوع منها.
import "./helpers/as-of-2026.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const EA = require("../workers/edari-archive.js");
const modesLib = require("../lib/domain-modes.js");
const mappingFile = require("../config/edari-odbc.mapping.json");
const { buildCanonicalInvoices, partyEffectSign } = require("../adapters/edari-odbc/print-source.js");
const DA = path.join(path.dirname(require.resolve("../workers/edari-archive.js")), "..", "..", "tools", "drive-invoice-archive");
const fakes = require(path.join(DA, "__tests__", "fakes.cjs"));
const { createStore } = require(path.join(DA, "lib", "store.js"));
const { createDrive } = require(path.join(DA, "lib", "drive.js"));
const { createEdge } = require(path.join(DA, "lib", "edge.js"));
const { paperFor } = require(path.join(DA, "..", "manual-a4-print", "lib", "paper.js"));

const CUTOVER = "2026-12-05T00:00:00Z";
const RW = { read: { verified: true, method: "test-only", evidence: "fixture" } };
// كربط الإنتاج: المدفوع من حقل Payment، والليرة رمزها 2 (Equa = دولار لكل ليرة).
const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD", 2: "SYP" }, amountsIn: "invoice", paidField: "Payment", extraField: "none", retailSypRate: false };
const MAPPING = { books: mappingFile.books, print: PRINT, dailyMovement: mappingFile.dailyMovement };

function modes() {
  const m = modesLib.defaultModes();
  const e = { primary: "edari", shadow: null, cutoverAt: CUTOVER, approvedBy: "owner", approvedAt: "2026-12-01T00:00:00Z" };
  for (const d of ["invoices", "print_auto", "print_manual", "reprint", "archive", "telegram"]) m.domains[d] = { ...e };
  return { state: "ok", modes: modesLib.validateModes(m, RW) };
}

// الحسابات: 700 زبون بالدولار، 710 مورد بالدولار، 720 زبون بالليرة، 730 حساب كاش (بلا سطر رصيد).
const ACC = (seq, o = {}) => ({ Seq: seq, Num: String(2210000 + seq), Name1: `طرف تجريبي ${seq}`, Address: "", SubCount: 0, Acur: 0, Tot1: 0, Tot2: 0, ...o });
const ITEMS = [{ Seq: 10, Num: "0005", Name1: "صنف تجريبي أزرق", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 }];
// Kind 1 Book 0 = «مشتريات» في ربط الإنتاج؛ Kind 4 Book 1 = «مبيعات جملة».
const head = (seq, o = {}) => ({ Seq: seq, Num: 100 + seq, Kind: 1, Book: 0, Date: "2026-12-06T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 800, Payment: 0, UnPosted: false, remarks: "", ...o });
const line = (seq, o = {}) => ({ Seq: seq * 10, BillSeq: seq, Kind: 1, Book: 0, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 400, OUnt: 1, OCurAvrg: 400, DtCreated: "2026-12-06T09:15:00+03:00", DtModified: null, Version: 1, ...o });
const doc = (seq, h = {}, l = {}) => ({ h: head(seq, h), l: [line(seq, { Kind: h.Kind ?? 1, Book: h.Book ?? 0, ...l })] });
let lseq = 1000;
// سطر دفتر File12n: Dept = مدين. Acc = حساب الطرف.
const LG = (o) => ({ Seq: ++lseq, Num: 1, Date: "2026-12-06T00:00:00+03:00", Acc: 700, Two: 4100, Dept: false, Am: 0, Equal: 1, Curr: 1, BillKind: 1, BillSeq: 0, BillNum: 0, ForBill: 1, UnPosted: false, DtCreated: "2026-12-06T10:00:00+03:00", ...o });
// أسطر فاتورة مشتريات في الدفتر: دائن للطرف بالإجمالي، ومدين له بما دُفع منها.
const purchaseLedger = (seq, acc, total, paid = 0, o = {}) => [
  LG({ Acc: acc, Am: total, Dept: false, BillSeq: seq, BillNum: 100 + seq, ...o }),
  ...(paid ? [LG({ Acc: acc, Am: paid, Dept: true, BillSeq: seq, BillNum: 100 + seq, ...o })] : []),
];
const opening = (acc, am, dept, o = {}) => LG({ Acc: acc, Am: am, Dept: dept, BillKind: 0, BillSeq: 0, Date: "2026-12-01T00:00:00+03:00", ...o });

function snap(docs, accounts, ledger) {
  return {
    lines_watermark: [{ MaxCreated: "2026-12-06T09:15:00+03:00", MaxModified: null }],
    invoice_heads_raw: docs.map((d) => d.h), invoice_lines_changed: docs.flatMap((d) => d.l), ledger_raw: ledger, items_raw: ITEMS, accounts_raw: accounts,
  };
}

function fakeLedger() {
  const rows = new Map();
  const calls = [];
  const key = (a) => `${a.p_emitter}|${a.p_provider}|${a.p_doc_type}|${a.p_doc_id}`;
  async function rpc(name, a) {
    calls.push([name, a]);
    if (name === "accounting_emitter_claim") {
      if (a.p_migrated !== false) return { emit: false, reason: "suppress_migrated" };
      if (a.p_created_at && Date.parse(a.p_created_at) < Date.parse(CUTOVER)) return { emit: false, reason: "suppress_before_cutover" };
      const r = rows.get(key(a));
      if (!r) { rows.set(key(a), { token: a.p_token, confirmed: false, docKey: a.p_doc_key }); return { emit: true, reason: "claimed" }; }
      return { emit: false, reason: r.confirmed ? "already_emitted" : "in_progress" };
    }
    if (name === "accounting_emitter_begin_effect") return { go: true, reason: "effect_started" };
    if (name === "accounting_emitter_finish") { const r = rows.get(key(a)); if (!r) return "not_claimed"; r.confirmed = true; return "confirmed"; }
    throw new Error(`unexpected rpc ${name}`);
  }
  return { rows, calls, rpc };
}

async function setup({ purchases = true, saleReturns = false, noBalance = null, wrapDriveFetch = (f) => f } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-purchases-"));
  const drive = fakes.createFakeDrive();
  const edgeFake = await fakes.createFakeEdge();
  const ledger = fakeLedger();
  const texts = [];
  const base = fakes.createFakeRenderer();
  const renderer = { ...base, async render(html, paper, out) { const r = await base.render(html, paper, out); texts.push(r.text); return r; } };
  let clock = Date.parse("2026-12-06T12:00:00Z");
  const now = () => clock;
  const logs = [];
  const cfg = EA.edariConfig({ mode: "live", ledgerMode: "enforce", dataDir, edgeUrl: edgeFake.url, purchases, saleReturns });
  const build = () => {
    const store = createStore(dataDir, now);
    const driveClient = createDrive({ credentials: { client_id: "cid.apps.googleusercontent.com", client_secret: "GOCSPX-test-secret-value", refresh_token: "1//refresh-token-for-tests-only" }, expectedEmail: cfg.expectedAccountEmail, fetchImpl: wrapDriveFetch(drive.fetchImpl), now });
    const edge = createEdge({ url: edgeFake.url, secret: edgeFake.state.secret, fetchImpl: edgeFake.fetchImpl, host: "TEST" });
    const ea = EA.createEdariArchive({ cfg, store, renderer, paper: paperFor("A4", { papers: ["A4"] }), getDrive: () => driveClient, edge, rpc: ledger.rpc, log: (e) => logs.push(e), now,
      loadModesFile: () => modes(), flagPresent: () => true, mapping: MAPPING, noBalance });
    return { store, ea };
  };
  let env = build();
  return {
    cfg, drive, edgeFake, ledger, logs, texts, dataDir,
    get store() { return env.store; },
    restart() { env = build(); },
    advance(sec) { clock += sec * 1000; },
    baseline(s) { return env.ea.baseline(s); },
    cycle(s) { return env.ea.cycle({ snap: s, host: "TEST", version: "test" }); },
    async settle(s) { await env.ea.cycle({ snap: s, host: "TEST", version: "test" }); clock += 300_000; return env.ea.cycle({ snap: s, host: "TEST", version: "test" }); },
  };
}

const SALE_HIST = doc(1, { Kind: 4, Book: 1, Date: "2026-11-20T00:00:00+03:00", Total: 620 }, { Price: 310, DtCreated: "2026-11-20T10:00:00+03:00" });
const OLD_PURCHASE = doc(2, { Date: "2026-12-05T00:00:00+03:00" }, { DtCreated: "2026-12-05T11:00:00+03:00" });
const purchaseJobs = (t) => t.store.jobs().filter((j) => j.docType === "purchase_invoice");

test("print-source: purchases are built only when asked; party effect sign is negative for a purchase", () => {
  const s = snap([SALE_HIST, OLD_PURCHASE], [ACC(700, { Tot1: 1000 })], []);
  const def = buildCanonicalInvoices(s, s, MAPPING);
  assert.deepEqual(def.printable.map((x) => x.canonical.kind), ["sale"], "default kinds unchanged: autoprint, reprint and A4 never see purchases");
  const withP = buildCanonicalInvoices(s, s, MAPPING, { kinds: ["sale", "sale_return", "purchase"] });
  assert.deepEqual(withP.printable.map((x) => x.canonical.kind).sort(), ["purchase", "sale"]);
  assert.equal(partyEffectSign("sale"), 1);
  assert.equal(partyEffectSign("sale_return"), -1);
  assert.equal(partyEffectSign("purchase"), -1);
  assert.equal(partyEffectSign("purchase_return"), 1);
  assert.throws(() => partyEffectSign("other"), /no party effect sign/);
});

test("purchases off (default): no purchase is ever archived or sent; sales unchanged", async () => {
  const t = await setup({ purchases: false });
  const accounts = [ACC(700, { Tot1: 1000 })];
  t.baseline(snap([SALE_HIST], accounts, [opening(700, 1000, true)]));
  const P = doc(3);
  const s = snap([SALE_HIST, P], [ACC(700, { Tot1: 200 })], [opening(700, 1000, true), ...purchaseLedger(3, 700, 800)]);
  await t.settle(s);
  assert.equal(t.store.jobs().length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
});

test("activation: existing purchases are historical (never sent, edits included); a new purchase from a debtor customer turning creditor is sent once", async () => {
  const t = await setup();
  const before = [opening(700, 500, true), ...purchaseLedger(2, 700, 800)];
  t.baseline(snap([SALE_HIST, OLD_PURCHASE], [ACC(700, { Tot1: 500, Tot2: 800 })], before));
  // أول دورة بعد التفعيل: أساس المشتريات، فالقديمة لا تُرسل ولا تعديلها.
  const editedOld = { h: OLD_PURCHASE.h, l: [line(2, { Quant: 3, DtModified: "2026-12-06T09:00:00+03:00" })] };
  editedOld.h = { ...OLD_PURCHASE.h, Total: 1200 };
  await t.settle(snap([SALE_HIST, editedOld], [ACC(700, { Tot1: 500, Tot2: 1200 })], [opening(700, 500, true), ...purchaseLedger(2, 700, 1200)]));
  assert.equal(purchaseJobs(t).length, 0, "historical purchase edit not sent");
  assert.ok(t.logs.some((e) => e.event === "edari_purchase_historical" && e.docId === "2"));
  assert.ok(t.logs.some((e) => e.event === "edari_purchase_baseline"));
  // فاتورة جديدة: مدين 500 − (800 بلا دفع) ⇒ دائن 300.
  const t2 = await setup();
  t2.baseline(snap([SALE_HIST], [ACC(700, { Tot1: 500 })], [opening(700, 500, true)]));
  await t2.cycle(snap([SALE_HIST], [ACC(700, { Tot1: 500 })], [opening(700, 500, true)])); // دورة التفعيل
  const P = doc(3);
  const s = snap([SALE_HIST, P], [ACC(700, { Tot1: 500, Tot2: 800 })], [opening(700, 500, true), ...purchaseLedger(3, 700, 800)]);
  const r = await t2.settle(s);
  assert.equal(r.detect.created, 1);
  const [job] = purchaseJobs(t2);
  assert.equal(job.status, "notified");
  assert.equal(job.sourceGuid, EA.derivedGuid("purchase", "3"));
  assert.equal(job.amount, 800);
  assert.match(t2.drive.pathOf(t2.drive.pdfFiles()[0]), /^OZK Tobacco Archive\/فواتير المشتريات\/2026\/12\/طرف تجريبي 700 \[[0-9a-f]{8}\]\/طرف تجريبي 700 - فاتورة مشتريات رقم 103 - 06-12-2026\.pdf$/);
  const text = t2.texts.at(-1);
  assert.match(text, /فاتورة مشتريات/);
  assert.match(text, /الرصيد السابق قبل الفاتورة \$ 500\.00 · مدين \(عليه\)/);
  assert.match(text, /المتبقي لحسابه من الفاتورة \$ 800\.00/);
  assert.match(text, /الرصيد الجديد بعد الفاتورة \$ 300\.00 · دائن \(له\)/);
  assert.doesNotMatch(text, /صفة البيع/);
  const claims = t2.ledger.calls.filter(([n]) => n === "accounting_emitter_claim").map(([, a]) => `${a.p_emitter}:${a.p_doc_type}:${a.p_doc_key}`);
  assert.deepEqual(claims, ["archive:purchase_invoice:purchase:none:103:2026-12-06", "telegram:purchase_invoice:purchase:none:103:2026-12-06"]);
  const sent = t2.edgeFake.state.sent;
  assert.equal(sent.length, 1);
  assert.match(sent[0].caption, /فاتورة مشتريات جديدة/);
  assert.match(sent[0].caption, /الطرف \(مورد\/زبون\)/);
  t2.advance(300);
  await t2.cycle(s);
  assert.equal(t2.edgeFake.state.sent.length, 1, "never resent");
});

// الحالات المحاسبية: [الوصف، الافتتاحي (موجب مدين)، الإجمالي، المدفوع، السابق المتوقع، الجديد المتوقع]
const CASES = [
  ["debtor customer stays debtor", 1000, 300, 0, "$ 1,000.00 · مدين (عليه)", "$ 700.00 · مدين (عليه)"],
  ["creditor supplier becomes more creditor", -200, 500, 0, "$ 200.00 · دائن (له)", "$ 700.00 · دائن (له)"],
  ["balance exactly zero after the invoice", 400, 400, 0, "$ 400.00 · مدين (عليه)", "$ 0.00 · رصيد صفري"],
  ["cash purchase fully paid (balance unchanged)", -150, 600, 600, "$ 150.00 · دائن (له)", "$ 150.00 · دائن (له)"],
  ["credit purchase with a linked partial payment (not counted twice)", 0, 800, 300, "$ 0.00 · رصيد صفري", "$ 500.00 · دائن (له)"],
];
for (const [name, open, total, paid, prevText, newText] of CASES) {
  test(`balance: ${name}`, async () => {
    const t = await setup();
    const acc = (tot1, tot2) => [ACC(710, { Tot1: tot1, Tot2: tot2 })];
    const openRow = open ? [opening(710, Math.abs(open), open > 0)] : [];
    const o1 = open > 0 ? open : 0, o2 = open < 0 ? -open : 0;
    t.baseline(snap([SALE_HIST], acc(o1, o2), openRow));
    await t.cycle(snap([SALE_HIST], acc(o1, o2), openRow));
    const P = doc(4, { Two: 710, Total: total, Payment: paid }, { Quant: 1, Price: total });
    const s = snap([SALE_HIST, P], acc(o1 + paid, o2 + total), [...openRow, ...purchaseLedger(4, 710, total, paid)]);
    const r = await t.settle(s);
    assert.equal(r.detect.created, 1);
    const text = t.texts.at(-1);
    assert.ok(text.includes(`الرصيد السابق قبل الفاتورة ${prevText}`), text);
    assert.ok(text.includes(`الرصيد الجديد بعد الفاتورة ${newText}`), text);
    assert.ok(text.includes(`المدفوع من قيمة الفاتورة $ ${paid.toFixed(2).replace(/\B(?=(\d{3})+(?!\d))/g, ",")}`));
  });
}

test("SYP account and SYP purchase: native balance from CTot, unaffected by a different exchange rate", async () => {
  const t = await setup();
  const acc = (c1, c2) => [ACC(720, { Acur: 2, Tot1: 0, Tot2: 0, CTot1: c1, CTot2: c2 })];
  const openRow = [opening(720, 2_000_000, true, { Curr: 2, Equal: 1 / 15500 })];
  t.baseline(snap([SALE_HIST], acc(2_000_000, 0), openRow));
  await t.cycle(snap([SALE_HIST], acc(2_000_000, 0), openRow));
  // سعر الفاتورة 16,000 (لا 15,500 السابق): الرصيد بالليرة كما في الدفتر، بلا أي ضرب بسعر.
  const P = doc(5, { Two: 720, curr: 2, Equa: 1 / 16000, Total: 1_500_000 }, { Quant: 1, Price: 1_500_000 });
  const s = snap([SALE_HIST, P], acc(2_000_000, 1_500_000), [...openRow, ...purchaseLedger(5, 720, 1_500_000, 0, { Curr: 2, Equal: 1 / 16000 })]);
  const r = await t.settle(s);
  assert.equal(r.detect.created, 1);
  const text = t.texts.at(-1);
  assert.match(text, /الرصيد السابق قبل الفاتورة 2,000,000\.00 ل\.س · مدين \(عليه\)/);
  assert.match(text, /الرصيد الجديد بعد الفاتورة 500,000\.00 ل\.س · مدين \(عليه\)/);
  assert.equal(purchaseJobs(t)[0].currencyIso, "SYP");
});

test("cash account (by Seq): no balance rows, still sent; unverifiable balance: held, owner alerted, retried, sent once when proven", async () => {
  const t = await setup({ noBalance: new Set(["730"]) });
  t.baseline(snap([SALE_HIST], [ACC(730), ACC(700, { Tot1: 900 })], [opening(700, 900, true)]));
  await t.cycle(snap([SALE_HIST], [ACC(730), ACC(700, { Tot1: 900 })], [opening(700, 900, true)]));
  const CASH = doc(6, { Two: 730, Total: 300, Payment: 300 }, { Quant: 1, Price: 300 });
  const P = doc(7, { Two: 700, Total: 400 }, { Quant: 1, Price: 400 });
  const accs = [ACC(730, { Tot1: 300, Tot2: 300 }), ACC(700, { Tot1: 900, Tot2: 400 })];
  // الدفتر بلا أسطر الفاتورة 7 ⇒ رصيدها غير مثبت.
  const broken = snap([SALE_HIST, CASH, P], accs, [opening(700, 900, true), ...purchaseLedger(6, 730, 300, 300)]);
  const r = await t.settle(broken);
  assert.equal(r.detect.created, 1, "the cash purchase goes; the unproven one waits");
  const cashText = t.texts.at(-1);
  assert.doesNotMatch(cashText, /الرصيد السابق|الرصيد الجديد/);
  assert.match(cashText, /المدفوع من قيمة الفاتورة \$ 300\.00/);
  assert.deepEqual(r.purchaseHeld, [{ number: "107", reason: "invoice_not_in_ledger", docType: "purchase_invoice", label: "فاتورة مشتريات" }]);
  assert.ok(t.logs.some((e) => e.event === "edari_purchase_balance_unverified" && e.docId === "7"));
  t.advance(300);
  assert.equal((await t.cycle(broken)).detect.created, 0, "still held, never sent without a proven balance");
  const fixed = snap([SALE_HIST, CASH, P], accs, [opening(700, 900, true), ...purchaseLedger(6, 730, 300, 300), ...purchaseLedger(7, 700, 400)]);
  await t.settle(fixed);
  t.advance(300);
  const r3 = await t.cycle(fixed);
  assert.deepEqual(r3.purchaseHeld, []);
  assert.equal(purchaseJobs(t).length, 2);
  assert.match(t.texts.at(-1), /الرصيد الجديد بعد الفاتورة \$ 500\.00 · مدين \(عليه\)/);
  assert.equal(t.edgeFake.state.sent.length, 2);
});

test("same number as a sale (and identity by Seq + type): both archived separately, no collision", async () => {
  const t = await setup();
  const accs = (t2) => [ACC(700, { Tot1: 1620, Tot2: t2 })];
  const L0 = [opening(700, 1000, true)];
  t.baseline(snap([SALE_HIST], accs(0), L0));
  await t.cycle(snap([SALE_HIST], accs(0), L0));
  // الفاتورتان برقم 150: بيع جملة (Seq 50) وشراء (Seq 51).
  const S = doc(50, { Kind: 4, Book: 1, Num: 150, Total: 620 }, { Price: 310, Kind: 4, Book: 1 });
  const P = doc(51, { Num: 150, Total: 800 });
  const ledger = [...L0, LG({ Acc: 700, Am: 620, Dept: true, BillKind: 4, BillSeq: 50, BillNum: 150, Date: "2026-12-06T00:00:00+03:00" }), ...purchaseLedger(51, 700, 800)];
  const s = snap([SALE_HIST, S, P], accs(800), ledger);
  const r = await t.settle(s);
  assert.equal(r.detect.created, 2);
  const jobs = t.store.jobs();
  assert.deepEqual(jobs.map((j) => j.docType).sort(), ["purchase_invoice", "wholesale_invoice"]);
  assert.equal(new Set(jobs.map((j) => j.sourceGuid)).size, 2);
  const keys = t.ledger.calls.filter(([n, a]) => n === "accounting_emitter_claim" && a.p_emitter === "telegram").map(([, a]) => a.p_doc_key).sort();
  assert.deepEqual(keys, ["purchase:none:150:2026-12-06", "sale:wholesale:150:2026-12-06"]);
  assert.equal(t.edgeFake.state.sent.length, 2);
});

test("internet down then worker restart: the purchase waits, then is sent exactly once", async () => {
  const net = { down: true };
  const t = await setup({ wrapDriveFetch: (f) => async (u, i) => { if (net.down) throw new Error("ENOTFOUND"); return f(u, i); } });
  const L0 = [opening(700, 100, true)];
  t.baseline(snap([SALE_HIST], [ACC(700, { Tot1: 100 })], L0));
  await t.cycle(snap([SALE_HIST], [ACC(700, { Tot1: 100 })], L0));
  const s = snap([SALE_HIST, doc(8, { Total: 50 }, { Quant: 1, Price: 50 })], [ACC(700, { Tot1: 100, Tot2: 50 })], [...L0, ...purchaseLedger(8, 700, 50)]);
  await t.settle(s);
  assert.equal(purchaseJobs(t)[0].status, "rendered", "PDF ready, not uploaded while offline");
  assert.equal(t.edgeFake.state.sent.length, 0);
  t.restart(); // إعادة تشغيل الجهاز/الخدمة: الحالة من القرص
  net.down = false;
  t.advance(3600);
  await t.cycle(s);
  t.advance(3600);
  await t.cycle(s);
  assert.equal(purchaseJobs(t)[0].status, "notified");
  assert.equal(t.drive.pdfFiles().length, 1);
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("a sent purchase deleted or unposted in Edari: one clear cancellation notice; re-posted ⇒ a new version", async () => {
  const t = await setup();
  const L0 = [opening(700, 1000, true)];
  t.baseline(snap([SALE_HIST], [ACC(700, { Tot1: 1000 })], L0));
  await t.cycle(snap([SALE_HIST], [ACC(700, { Tot1: 1000 })], L0));
  const A = doc(60, { Total: 100 }, { Quant: 1, Price: 100 });
  const B = doc(61, { Total: 200 }, { Quant: 1, Price: 200 });
  const posted = snap([SALE_HIST, A, B], [ACC(700, { Tot1: 1000, Tot2: 300 })], [...L0, ...purchaseLedger(60, 700, 100), ...purchaseLedger(61, 700, 200)]);
  await t.settle(posted);
  assert.equal(t.edgeFake.state.sent.length, 2);
  // A حُذفت، وB أُلغي ترحيلها.
  const Bun = { h: { ...B.h, UnPosted: true }, l: [line(61, { Quant: 1, Price: 200, DtModified: "2026-12-06T13:00:00+03:00" })] };
  const after = snap([SALE_HIST, Bun], [ACC(700, { Tot1: 1000, Tot2: 200 })], [...L0, ...purchaseLedger(61, 700, 200, 0, { UnPosted: true })]);
  t.advance(60);
  const r = await t.cycle(after);
  assert.equal(r.notices.length, 2);
  assert.ok(r.notices.some((n) => /فاتورة مشتريات رقم 160 .*حُذفت من الإداري/.test(n.text)));
  assert.ok(r.notices.some((n) => /فاتورة مشتريات رقم 161 .*أُلغي ترحيلها/.test(n.text)));
  const keys = r.notices.map((n) => n.key);
  t.advance(60);
  const again = await t.cycle(after);
  assert.deepEqual(again.notices.map((n) => n.key), keys, "same keys (server dedupe sends once)");
  t.advance(4 * 86400);
  assert.deepEqual((await t.cycle(after)).notices, [], "listed for a bounded window only");
  // إعادة ترحيل B بالمحتوى نفسه ⇒ V2 «معدّلة».
  const Bre = { h: B.h, l: [line(61, { Quant: 1, Price: 200, DtModified: "2026-12-10T13:00:00+03:00" })] };
  const back = snap([SALE_HIST, Bre], [ACC(700, { Tot1: 1000, Tot2: 300 })], [...L0, ...purchaseLedger(61, 700, 200)]);
  await t.settle(back);
  const versions = purchaseJobs(t).filter((j) => j.number === "161").map((j) => j.version).sort();
  assert.deepEqual(versions, [1, 2]);
  assert.equal(t.edgeFake.state.sent.length, 3);
});

test("evidence script (read only): printed balances equal an independent re-derivation from the raw ledger; cases tagged", async () => {
  const EV = require("../workers/edari-purchase-evidence.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "purchase-evidence-"));
  const snapDir = path.join(dir, "snap");
  fs.mkdirSync(snapDir);
  const S = doc(50, { Kind: 4, Book: 1, Num: 152, Total: 620 }, { Price: 310, Kind: 4, Book: 1 });
  const P1 = doc(52, { Two: 700, Total: 800 });
  const P2 = doc(53, { Two: 720, curr: 2, Equa: 1 / 16000, Total: 1_500_000, Payment: 500_000 }, { Quant: 1, Price: 1_500_000 });
  const ledger = [opening(700, 500, true), ...purchaseLedger(52, 700, 800), LG({ Acc: 700, Am: 100, Dept: true, BillKind: 0, Date: "2026-12-07T00:00:00+03:00" }),
    opening(720, 2_000_000, true, { Curr: 2, Equal: 1 / 15500 }), ...purchaseLedger(53, 720, 1_500_000, 500_000, { Curr: 2, Equal: 1 / 16000 })];
  const raw = snap([SALE_HIST, S, P1, P2], [ACC(700, { Tot1: 600, Tot2: 800 }), ACC(720, { Acur: 2, CTot1: 2_500_000, CTot2: 1_500_000 })], ledger);
  for (const [k, v] of Object.entries(raw)) fs.writeFileSync(path.join(snapDir, `${k}.json`), JSON.stringify(v));
  fs.writeFileSync(path.join(snapDir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", queries: Object.fromEntries(Object.keys(raw).map((k) => [k, {}])) }));
  const nb = path.join(dir, "nb.json");
  fs.writeFileSync(nb, JSON.stringify({ schema: "ozk.no-balance-parties.v1", parties: ["730"] }));
  const out = path.join(dir, "out");
  const r = await EV.main(["--snap", snapDir, "--from", "2026-12-06T00:00:00+03:00", "--out", out, "--no-balance", nb, "--mapping", writeMapping(dir)]);
  assert.equal(r.count, 2);
  assert.equal(r.matched, 2);
  assert.equal(r.mismatched, 0);
  const ev = JSON.parse(fs.readFileSync(path.join(out, "purchase-evidence.json"), "utf8"));
  const p1 = ev.invoices.find((x) => x.number === "152" && x.docId === "52");
  assert.deepEqual([p1.printed.previous, p1.printed.current], [500, -300], "a later payment (100) is not in the invoice's balances");
  assert.ok(p1.cases.includes("debtor→creditor") && p1.cases.includes("number_collision"));
  const p2 = ev.invoices.find((x) => x.docId === "53");
  assert.deepEqual([p2.printed.previous, p2.printed.current], [2_000_000, 1_000_000]);
  assert.ok(p2.cases.includes("currency:SYP") && p2.cases.includes("credit+linked_payment"));
  // فاتورة هدية قديمة (قبل --from) تُضمّ بـ--include، ومرتجع بسطره: الإجمالي يطابق الأسطر المسعّرة، والسلسلة صفر.
  const G = doc(54, { Two: 700, Total: 400, Date: "2026-12-01T00:00:00+03:00" }, { Quant: 1, Price: 400, OBonus: 2, DtCreated: "2026-12-01T09:00:00+03:00" });
  const RT = doc(55, { Kind: 2, Book: 0, Two: 700, Total: 100 }, { Kind: 2, Book: 0, Quant: 1, Price: 100 });
  const ledger2 = [opening(700, 500, true, { Date: "2026-11-30T00:00:00+03:00" }), ...purchaseLedger(54, 700, 400, 0, { Date: "2026-12-01T00:00:00+03:00" }),
    LG({ Acc: 700, Am: 100, Dept: true, BillKind: 2, BillSeq: 55, BillNum: 155 })];
  const raw2 = snap([G, RT], [ACC(700, { Tot1: 600, Tot2: 400 })], ledger2);
  for (const [k, v] of Object.entries(raw2)) fs.writeFileSync(path.join(snapDir, `${k}.json`), JSON.stringify(v));
  const out2 = path.join(dir, "out2");
  const r2 = await EV.main(["--snap", snapDir, "--from", "2026-12-06T00:00:00+03:00", "--out", out2, "--no-balance", nb, "--mapping", writeMapping(dir), "--include", "154"]);
  assert.deepEqual([r2.count, r2.matched, r2.bonusInvoices, r2.bonusTotalsOk], [2, 2, 1, true]);
  assert.deepEqual(r2.kinds, { purchase: 1, purchase_return: 1 });
  const ev2 = JSON.parse(fs.readFileSync(path.join(out2, "purchase-evidence.json"), "utf8"));
  const g = ev2.invoices.find((x) => x.docId === "54");
  // كرتونة مشتراة + كرتونتا هدية (OUnt 1، عامل 50): 150 كروزاً، وكلفة الكروز الفعلية 400 ÷ 150.
  assert.deepEqual([g.bonus.rawBonus, g.bonus.printedBonusBase, g.bonus.effectiveUnitCostBase, g.chain], [100, 100, Math.round((400 / 150) * 1e6) / 1e6, 0]);
  const rt = ev2.invoices.find((x) => x.docId === "55");
  assert.deepEqual([rt.kind, rt.printed.previous, rt.printed.current, rt.chain], ["purchase_return", 100, 200, 0]);
});

function writeMapping(dir) {
  const f = path.join(dir, "mapping.json");
  fs.writeFileSync(f, JSON.stringify(MAPPING));
  return f;
}

test("USD purchase stays outside the customer whole-dollar rule (#566): totals and balances keep cents", () => {
  const T = require(path.join(DA, "..", "invoice-print", "invoice-html.js"));
  const inv = {
    number: "88", date: "2026-12-19", customer: "مورد تجريبي", currencyIso: "USD", total: 1234.56, discount: 0, extra: 0,
    firstPay: 0.75, customerBalanceFound: true, customerPreviousBalance: 10.4, customerBalance: -1223.41,
    items: [{ name: "صنف تجريبي أزرق", qty: 2, unit: "كرتونة", unitPrice: 617.28, lineTotal: 1234.56 }],
  };
  const purchase = T.buildInvoiceHtml({ ...inv, docKind: "purchase" }, { ...EA.PURCHASE_HTML_OPTIONS });
  for (const s of ["1,234.56", "1,233.81", "$ 10.40</span> · مدين (عليه)", "$ 1,223.41</span> · دائن (له)"]) assert.ok(purchase.includes(s), s);
  // فاتورة بيع بالدولار للمقارنة: القاعدة تحذف الكسور من إجمالياتها.
  const sale = T.buildInvoiceHtml(inv, { usdDetail: true, flowPages: true });
  assert.ok(!sale.includes("1,233.81"));
});

// ——— المرحلة الثانية (طلب عمر 2026-12-19 18:31Z): الهدايا، المرتجع، مصفوفة العملات، التعديل ———

test("bonus line in a purchase: a separate gift row (zero value), totals and balances unchanged; sale bonus still refused", async () => {
  const t = await setup();
  const L0 = [opening(710, 500, false)];
  t.baseline(snap([SALE_HIST], [ACC(710, { Tot2: 500 })], L0));
  await t.cycle(snap([SALE_HIST], [ACC(710, { Tot2: 500 })], L0));
  // كرتونتان بـ400 + كرتونة هدية: الإجمالي 800 كما يحفظه الإداري.
  const P = doc(70, { Two: 710, Total: 800 }, { Quant: 2, Price: 400, OBonus: 1 });
  const s = snap([SALE_HIST, P], [ACC(710, { Tot2: 1300 })], [...L0, ...purchaseLedger(70, 710, 800)]);
  const built = buildCanonicalInvoices(s, s, MAPPING, { kinds: ["purchase"] });
  const c = built.printable[0].canonical;
  assert.deepEqual(c.lines.map((l) => [l.qty, l.price, l.bonus === true]), [[2, 400, false], [1, 0, true]]);
  const r = await t.settle(s);
  assert.equal(r.detect.created, 1);
  const text = t.texts.at(-1);
  assert.match(text, /صنف تجريبي أزرق \(هدية\)/);
  assert.match(text, /الرصيد السابق قبل الفاتورة \$ 500\.00 · دائن \(له\)/);
  assert.match(text, /الرصيد الجديد بعد الفاتورة \$ 1,300\.00 · دائن \(له\)/);
  assert.equal(purchaseJobs(t)[0].amount, 800);
  // تعديل كمية الهدية وحدها بعد الإرسال ⇒ نسخة «معدّلة» واحدة.
  const P2 = { h: P.h, l: [line(70, { Quant: 2, Price: 400, OBonus: 2, DtModified: "2026-12-06T14:00:00+03:00" })] };
  t.advance(120);
  await t.settle(snap([SALE_HIST, P2], [ACC(710, { Tot2: 1300 })], [...L0, ...purchaseLedger(70, 710, 800)]));
  assert.deepEqual(purchaseJobs(t).map((j) => j.version).sort(), [1, 2]);
  assert.equal(t.edgeFake.state.sent.length, 2);
  assert.match(t.edgeFake.state.sent[1].caption, /فاتورة مشتريات معدّلة/);
  // البيع بهدية يبقى مرفوضاً كما كان.
  const S = doc(71, { Kind: 4, Book: 1, Total: 620 }, { Kind: 4, Book: 1, Price: 310, OBonus: 1 });
  const sb = snap([S], [ACC(700)], []);
  assert.equal(buildCanonicalInvoices(sb, sb, MAPPING).refused[0].code, "BONUS_UNSUPPORTED");
});

test("bonus valued inside the Edari total: refused (BONUS_TOTAL_MISMATCH), held with an alert, never sent", async () => {
  const t = await setup();
  const L0 = [opening(710, 0, false)];
  t.baseline(snap([SALE_HIST], [ACC(710)], L0));
  await t.cycle(snap([SALE_HIST], [ACC(710)], L0));
  const P = doc(72, { Two: 710, Total: 1200 }, { Quant: 2, Price: 400, OBonus: 1 });
  const s = snap([SALE_HIST, P], [ACC(710, { Tot2: 1200 })], [...L0, ...purchaseLedger(72, 710, 1200)]);
  assert.equal(buildCanonicalInvoices(s, s, MAPPING, { kinds: ["purchase"] }).refused[0].code, "BONUS_TOTAL_MISMATCH");
  const r = await t.settle(s);
  assert.equal(t.edgeFake.state.sent.length, 0);
  assert.equal(r.purchaseHeld.length, 1);
  assert.match(r.purchaseHeld[0].reason, /BONUS_TOTAL_MISMATCH|lines 800/);
});

test("purchase return: own type, title and folder; effect +1 on the party (creditor supplier owed less)", async () => {
  const t = await setup();
  const L0 = [opening(710, 1000, false)];
  t.baseline(snap([SALE_HIST], [ACC(710, { Tot2: 1000 })], L0));
  await t.cycle(snap([SALE_HIST], [ACC(710, { Tot2: 1000 })], L0));
  // «مرتجع مشتريات» Kind 2 Book 0: 300 تُنقص ما للمورد 1000 ⇒ 700 له.
  const R = doc(73, { Kind: 2, Book: 0, Two: 710, Total: 300 }, { Kind: 2, Book: 0, Quant: 1, Price: 300 });
  const ledger = [...L0, LG({ Acc: 710, Am: 300, Dept: true, BillKind: 2, BillSeq: 73, BillNum: 173 })];
  const s = snap([SALE_HIST, R], [ACC(710, { Tot1: 300, Tot2: 1000 })], ledger);
  const r = await t.settle(s);
  assert.equal(r.detect.created, 1);
  const [job] = t.store.jobs().filter((j) => j.docType === "purchase_return");
  assert.equal(job.status, "notified");
  assert.equal(job.sourceGuid, EA.derivedGuid("purchase_return", "73"));
  assert.match(t.drive.pathOf(t.drive.pdfFiles()[0]), /^OZK Tobacco Archive\/مرتجعات المشتريات\/2026\/12\/.*مرتجع مشتريات رقم 173/);
  const text = t.texts.at(-1);
  assert.match(text, /مرتجع مشتريات/);
  assert.match(text, /الرصيد السابق قبل المرتجع \$ 1,000\.00 · دائن \(له\)/);
  assert.match(text, /الرصيد الجديد بعد المرتجع \$ 700\.00 · دائن \(له\)/);
  assert.match(t.edgeFake.state.sent[0].caption, /مرتجع مشتريات جديد/);
  const keys = t.ledger.calls.filter(([n, a]) => n === "accounting_emitter_claim" && a.p_emitter === "telegram").map(([, a]) => `${a.p_doc_type}:${a.p_doc_key}`);
  assert.deepEqual(keys, ["purchase_return:purchase_return:none:173:2026-12-06"]);
});

// المصفوفة: نقدي/آجل × دولار/ليرة × زبون (مدين)/مورد (دائن). الحساب بعملة الفاتورة نفسها.
for (const ccy of ["USD", "SYP"]) {
  for (const party of ["customer", "supplier"]) {
    for (const pay of ["cash", "credit"]) {
      test(`matrix: ${pay} ${ccy} purchase from a ${party}`, async () => {
        const t = await setup();
        const syp = ccy === "SYP";
        const k = syp ? 1000 : 1; // مبالغ الليرة ×1000
        const seq = syp ? 720 : party === "customer" ? 700 : 710;
        const open = (party === "customer" ? 900 : -900) * k;
        const total = 400 * k, paid = pay === "cash" ? total : 0;
        const ext = syp ? { Curr: 2, Equal: 1 / 16000 } : {};
        const acc = (d, c) => [syp ? ACC(seq, { Acur: 2, CTot1: d, CTot2: c }) : ACC(seq, { Tot1: d, Tot2: c })];
        const openRow = [opening(seq, Math.abs(open), open > 0, syp ? { Curr: 2, Equal: 1 / 15500 } : {})];
        const o1 = open > 0 ? open : 0, o2 = open < 0 ? -open : 0;
        t.baseline(snap([SALE_HIST], acc(o1, o2), openRow));
        await t.cycle(snap([SALE_HIST], acc(o1, o2), openRow));
        const P = doc(80, { Two: seq, Total: total, Payment: paid, ...(syp ? { curr: 2, Equa: 1 / 16000 } : {}) }, { Quant: 1, Price: total });
        const s = snap([SALE_HIST, P], acc(o1 + paid, o2 + total), [...openRow, ...purchaseLedger(80, seq, total, paid, ext)]);
        const r = await t.settle(s);
        assert.equal(r.detect.created, 1);
        const after = open - total + paid;
        const side = (v) => (Math.abs(v) < 0.005 ? "رصيد صفري" : v > 0 ? "مدين (عليه)" : "دائن (له)");
        const fmt = (v) => `${syp ? "" : "$ "}${Math.abs(v).toLocaleString("en-US", { minimumFractionDigits: 2 })}${syp ? " ل.س" : ""}`;
        const text = t.texts.at(-1);
        assert.ok(text.includes(`الرصيد السابق قبل الفاتورة ${fmt(open)} · ${side(open)}`), text);
        assert.ok(text.includes(`الرصيد الجديد بعد الفاتورة ${fmt(after)} · ${side(after)}`), text);
        assert.equal(purchaseJobs(t)[0].currencyIso, ccy);
      });
    }
  }
}

test("account currency differs from the invoice: USD purchase on a SYP account is held (no assumed rate); SYP purchase on a USD account proven in USD", async () => {
  const t = await setup();
  const sypOpen = [opening(720, 1_000_000, false, { Curr: 2, Equal: 1 / 15500 })];
  const usdOpen = [opening(710, 500, false)];
  const accs0 = [ACC(720, { Acur: 2, CTot2: 1_000_000 }), ACC(710, { Tot2: 500 })];
  t.baseline(snap([SALE_HIST], accs0, [...sypOpen, ...usdOpen]));
  await t.cycle(snap([SALE_HIST], accs0, [...sypOpen, ...usdOpen]));
  const U = doc(90, { Two: 720, Total: 100 }, { Quant: 1, Price: 100 }); // دولار على حساب ليرة
  const S = doc(91, { Two: 710, curr: 2, Equa: 1 / 16000, Total: 1_600_000 }, { Quant: 1, Price: 1_600_000 }); // ليرة على حساب دولار
  const ledger = [...sypOpen, ...usdOpen, ...purchaseLedger(90, 720, 100), ...purchaseLedger(91, 710, 1_600_000, 0, { Curr: 2, Equal: 1 / 16000 })];
  const accs = [ACC(720, { Acur: 2, CTot2: 2_550_000 }), ACC(710, { Tot2: 600 })];
  const r = await t.settle(snap([SALE_HIST, U, S], accs, ledger));
  assert.deepEqual(r.purchaseHeld.map((h) => h.number), ["190"], "USD on SYP account never sent with a guessed rate");
  const sent = purchaseJobs(t).filter((j) => j.status === "notified").map((j) => j.number);
  assert.deepEqual(sent, ["191"]);
  const text = t.texts.at(-1);
  // كقاعدة البيع المعتمدة (عمر 2026-12-15): رصيد حساب الدولار على مستند بالليرة × سعر الفاتورة نفسها (16,000)، لا سعر اليوم:
  // 500$ ⇒ 8,000,000 ل.س، و600$ ⇒ 9,600,000 ل.س.
  assert.match(text, /الرصيد السابق قبل الفاتورة 8,000,000\.00 ل\.س · دائن \(له\)/);
  assert.match(text, /الرصيد الجديد بعد الفاتورة 9,600,000\.00 ل\.س · دائن \(له\)/);
});

test("a new purchase edited after it was sent (quantity and total): one «edited» version with the new balance", async () => {
  const t = await setup();
  const L0 = [opening(700, 1000, true)];
  t.baseline(snap([SALE_HIST], [ACC(700, { Tot1: 1000 })], L0));
  await t.cycle(snap([SALE_HIST], [ACC(700, { Tot1: 1000 })], L0));
  const P = doc(95, { Total: 400 }, { Quant: 1, Price: 400 });
  await t.settle(snap([SALE_HIST, P], [ACC(700, { Tot1: 1000, Tot2: 400 })], [...L0, ...purchaseLedger(95, 700, 400)]));
  const E = { h: { ...P.h, Total: 800 }, l: [line(95, { Quant: 2, Price: 400, DtModified: "2026-12-06T15:00:00+03:00" })] };
  t.advance(120);
  await t.settle(snap([SALE_HIST, E], [ACC(700, { Tot1: 1000, Tot2: 800 })], [...L0, ...purchaseLedger(95, 700, 800)]));
  assert.deepEqual(purchaseJobs(t).map((j) => j.version).sort(), [1, 2]);
  assert.match(t.texts.at(-1), /الرصيد الجديد بعد الفاتورة \$ 200\.00 · مدين \(عليه\)/);
  assert.equal(t.edgeFake.state.sent.length, 2);
  t.advance(300);
  await t.cycle(snap([SALE_HIST, E], [ACC(700, { Tot1: 1000, Tot2: 800 })], [...L0, ...purchaseLedger(95, 700, 800)]));
  assert.equal(t.edgeFake.state.sent.length, 2, "no third send");
});

test("pure gift line (purchased quantity 0, bonus only): printed as the gift row alone; a purchase return with a gift stays refused", () => {
  const P = { h: head(74, { Two: 710, Total: 800 }), l: [line(74, { Quant: 2, Price: 400 }), { ...line(74, { Quant: 0, Price: 400, OBonus: 3 }), Seq: 741 }] };
  const s = snap([P], [ACC(710)], []);
  const c = buildCanonicalInvoices(s, s, MAPPING, { kinds: ["purchase"] }).printable[0].canonical;
  assert.deepEqual(c.lines.map((l) => [l.qty, l.price, l.bonus === true]), [[2, 400, false], [3, 0, true]]);
  const R = doc(75, { Kind: 2, Book: 0, Two: 710, Total: 300 }, { Kind: 2, Book: 0, Quant: 1, Price: 300, OBonus: 1 });
  const sr = snap([R], [ACC(710)], []);
  assert.equal(buildCanonicalInvoices(sr, sr, MAPPING, { kinds: ["purchase_return"] }).refused[0].code, "BONUS_UNSUPPORTED");
});

test("bonus purchase with a header discount (Codex P2): total is before the discount, so it is built and the net reflects the discount", async () => {
  const t = await setup();
  const L0 = [opening(710, 0, false)];
  t.baseline(snap([SALE_HIST], [ACC(710)], L0));
  await t.cycle(snap([SALE_HIST], [ACC(710)], L0));
  const P = doc(76, { Two: 710, Total: 800, DisCnt: 10 }, { Quant: 2, Price: 400, OBonus: 1 });
  const s = snap([SALE_HIST, P], [ACC(710, { Tot2: 790 })], [...L0, ...purchaseLedger(76, 710, 790)]);
  const built = buildCanonicalInvoices(s, s, MAPPING, { kinds: ["purchase"] });
  assert.equal(built.refused.length, 0, JSON.stringify(built.refused));
  const r = await t.settle(s);
  assert.equal(r.detect.created, 1);
  assert.match(t.texts.at(-1), /الرصيد الجديد بعد الفاتورة \$ 790\.00 · دائن \(له\)/);
});

// ——— مرتجعات المبيعات (طلب عمر 2026-12-20 12:39Z؛ قراره 13:30Z: الجملة 5:1 وحدها، مرتجع المفرق 5:0 لا يُرسل أبداً) ———
// أثر مرتجع البيع على الزبون −1: يُنقص ما عليه بقيمة المرتجع، والمسترد نقداً منه يعيده.
// في الدفتر: دائن للطرف بقيمة المرتجع، ومدين له بما رُدّ نقداً.
const saleReturnLedger = (seq, acc, total, refunded = 0, o = {}) => [
  LG({ Acc: acc, Am: total, Dept: false, BillKind: 5, BillSeq: seq, BillNum: 100 + seq, ...o }),
  ...(refunded ? [LG({ Acc: acc, Am: refunded, Dept: true, BillKind: 5, BillSeq: seq, BillNum: 100 + seq, ...o })] : []),
];
const SR = (seq, h = {}, l = {}) => doc(seq, { Kind: 5, Book: 1, ...h }, { Kind: 5, Book: 1, ...l });
const SR_RETAIL = (seq, h = {}, l = {}) => doc(seq, { Kind: 5, Book: 0, ...h }, { Kind: 5, Book: 0, ...l });
const returnJobs = (t) => t.store.jobs().filter((j) => j.docType === "sale_return");
async function armed(o, accounts, ledger) {
  const t = await setup({ purchases: false, saleReturns: true, ...o });
  t.baseline(snap([SALE_HIST], accounts, ledger));
  await t.cycle(snap([SALE_HIST], accounts, ledger)); // دورة التفعيل: خط أساس المرتجعات
  return t;
}

test("sale returns off (default): no return is archived or sent, wholesale or retail", async () => {
  const t = await setup({ purchases: true, saleReturns: false });
  const L0 = [opening(700, 1000, true)];
  t.baseline(snap([SALE_HIST], [ACC(700, { Tot1: 1000 })], L0));
  await t.cycle(snap([SALE_HIST], [ACC(700, { Tot1: 1000 })], L0));
  const s = snap([SALE_HIST, SR(200, { Total: 300 }, { Quant: 1, Price: 300 })], [ACC(700, { Tot1: 1000, Tot2: 300 })], [...L0, ...saleReturnLedger(200, 700, 300)]);
  await t.settle(s);
  assert.equal(returnJobs(t).length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
});

test("wholesale sale return: own type, title, folder and caption; debtor customer owes less; whole dollars; sent once", async () => {
  const t = await armed({}, [ACC(700, { Tot1: 1000 })], [opening(700, 1000, true)]);
  const R = SR(201, { Total: 300 }, { Quant: 1, Price: 300 });
  const s = snap([SALE_HIST, R], [ACC(700, { Tot1: 1000, Tot2: 300 })], [opening(700, 1000, true), ...saleReturnLedger(201, 700, 300)]);
  const r = await t.settle(s);
  assert.equal(r.detect.created, 1);
  const [job] = returnJobs(t);
  assert.equal(job.status, "notified");
  assert.equal(job.sourceGuid, EA.derivedGuid("sale_return", "201"));
  assert.equal(job.amount, 300);
  assert.match(t.drive.pathOf(t.drive.pdfFiles()[0]), /^OZK Tobacco Archive\/مرتجعات المبيعات\/2026\/12\/.*مرتجع مبيعات رقم 301/);
  const text = t.texts.at(-1);
  assert.match(text, /فاتورة مرتجع مبيعات/);
  assert.match(text, /الرصيد السابق قبل المرتجع \$ 1,000 · مدين \(عليه\)/);
  assert.match(text, /المتبقي لحسابه من المرتجع \$ 300/);
  assert.match(text, /الرصيد الجديد بعد المرتجع \$ 700 · مدين \(عليه\)/);
  assert.doesNotMatch(text, /فاتورة مبيعات|فاتورة مشتريات|الفاتورة الأصلية/);
  const keys = t.ledger.calls.filter(([n]) => n === "accounting_emitter_claim").map(([, a]) => `${a.p_emitter}:${a.p_doc_type}:${a.p_doc_key}`);
  assert.deepEqual(keys, ["archive:sale_return:sale_return:wholesale:301:2026-12-06", "telegram:sale_return:sale_return:wholesale:301:2026-12-06"]);
  const sent = t.edgeFake.state.sent;
  assert.equal(sent.length, 1);
  assert.match(sent[0].caption, /مرتجع مبيعات جديد/);
  assert.match(sent[0].caption, /قيمة المرتجع/);
  t.advance(300);
  await t.cycle(s);
  assert.equal(t.edgeFake.state.sent.length, 1, "never resent");
});

test("retail sale return (5:0) is never archived or sent, even with sale returns on", async () => {
  const t = await armed({}, [ACC(700, { Tot1: 1000 })], [opening(700, 1000, true)]);
  const s = snap([SALE_HIST, SR_RETAIL(202, { Total: 30 }, { Quant: 1, Price: 30 })], [ACC(700, { Tot1: 1000, Tot2: 30 })], [opening(700, 1000, true), ...saleReturnLedger(202, 700, 30)]);
  const r = await t.settle(s);
  assert.equal(r.detect.created, 0);
  assert.equal(t.store.jobs().length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
  assert.deepEqual(r.purchaseHeld, []);
});

test("activation: existing wholesale returns are historical (never sent, edits included)", async () => {
  const OLD = SR(203, { Total: 100, Date: "2026-12-05T00:00:00+03:00" }, { Quant: 1, Price: 100, DtCreated: "2026-12-05T11:00:00+03:00" });
  const L = [opening(700, 1000, true), ...saleReturnLedger(203, 700, 100)];
  const t = await setup({ purchases: false, saleReturns: true });
  t.baseline(snap([SALE_HIST, OLD], [ACC(700, { Tot1: 1000, Tot2: 100 })], L));
  const edited = { h: { ...OLD.h, Total: 200 }, l: [line(203, { Kind: 5, Book: 1, Quant: 2, Price: 100, DtModified: "2026-12-06T09:00:00+03:00" })] };
  await t.settle(snap([SALE_HIST, edited], [ACC(700, { Tot1: 1000, Tot2: 200 })], [opening(700, 1000, true), ...saleReturnLedger(203, 700, 200)]));
  assert.equal(returnJobs(t).length, 0);
  assert.equal(t.edgeFake.state.sent.length, 0);
  assert.ok(t.logs.some((e) => e.event === "edari_sale_return_baseline"));
  assert.ok(t.logs.some((e) => e.event === "edari_sale_return_historical" && e.docId === "203"));
});

// [الوصف، الافتتاحي (موجب مدين)، قيمة المرتجع، المسترد نقداً، السابق، الجديد]
const RETURN_CASES = [
  ["debtor stays debtor (credit return, partial)", 1000, 300, 0, "$ 1,000 · مدين (عليه)", "$ 700 · مدين (عليه)"],
  ["debtor becomes creditor (return larger than the debt)", 200, 500, 0, "$ 200 · مدين (عليه)", "$ 300 · دائن (له)"],
  ["balance exactly zero after the return", 400, 400, 0, "$ 400 · مدين (عليه)", "$ 0 · رصيد صفري"],
  ["cash return fully refunded (balance unchanged)", 150, 600, 600, "$ 150 · مدين (عليه)", "$ 150 · مدين (عليه)"],
  ["partial cash refund, the rest to the account (refund not counted twice)", 0, 800, 300, "$ 0 · رصيد صفري", "$ 500 · دائن (له)"],
  ["creditor customer becomes more creditor", -100, 250, 0, "$ 100 · دائن (له)", "$ 350 · دائن (له)"],
];
for (const [name, open, total, refunded, prevText, newText] of RETURN_CASES) {
  test(`sale return balance: ${name}`, async () => {
    const acc = (d, c) => [ACC(700, { Tot1: d, Tot2: c })];
    const openRow = open ? [opening(700, Math.abs(open), open > 0)] : [];
    const o1 = open > 0 ? open : 0, o2 = open < 0 ? -open : 0;
    const t = await armed({}, acc(o1, o2), openRow);
    const R = SR(204, { Total: total, Payment: refunded }, { Quant: 1, Price: total });
    const s = snap([SALE_HIST, R], acc(o1 + refunded, o2 + total), [...openRow, ...saleReturnLedger(204, 700, total, refunded)]);
    const r = await t.settle(s);
    assert.equal(r.detect.created, 1);
    const text = t.texts.at(-1);
    assert.ok(text.includes(`الرصيد السابق قبل المرتجع ${prevText}`), text);
    assert.ok(text.includes(`الرصيد الجديد بعد المرتجع ${newText}`), text);
    assert.ok(text.includes(`المسترد نقداً من قيمة المرتجع $ ${refunded.toLocaleString("en-US")}`), text);
  });
}

test("SYP sale return on a SYP account: native balance, no exchange-rate drift", async () => {
  const acc = (c1, c2) => [ACC(720, { Acur: 2, CTot1: c1, CTot2: c2 })];
  const openRow = [opening(720, 3_000_000, true, { Curr: 2, Equal: 1 / 15500 })];
  const t = await armed({}, acc(3_000_000, 0), openRow);
  const R = SR(205, { Two: 720, curr: 2, Equa: 1 / 16000, Total: 1_200_000 }, { Quant: 1, Price: 1_200_000 });
  const s = snap([SALE_HIST, R], acc(3_000_000, 1_200_000), [...openRow, ...saleReturnLedger(205, 720, 1_200_000, 0, { Curr: 2, Equal: 1 / 16000 })]);
  const r = await t.settle(s);
  assert.equal(r.detect.created, 1);
  const text = t.texts.at(-1);
  assert.match(text, /الرصيد السابق قبل المرتجع 3,000,000(\.00)? ل\.س · مدين \(عليه\)/);
  assert.match(text, /الرصيد الجديد بعد المرتجع 1,800,000(\.00)? ل\.س · مدين \(عليه\)/);
  assert.equal(returnJobs(t)[0].currencyIso, "SYP");
});

test("USD sale return on a SYP account is held with an alert (no assumed rate), never sent", async () => {
  const openRow = [opening(720, 3_000_000, true, { Curr: 2, Equal: 1 / 15500 })];
  const t = await armed({}, [ACC(720, { Acur: 2, CTot1: 3_000_000 })], openRow);
  const R = SR(206, { Two: 720, Total: 100 }, { Quant: 1, Price: 100 });
  const r = await t.settle(snap([SALE_HIST, R], [ACC(720, { Acur: 2, CTot1: 3_000_000, CTot2: 1_550_000 })], [...openRow, ...saleReturnLedger(206, 720, 100)]));
  assert.deepEqual(r.purchaseHeld.map((h) => [h.number, h.docType, h.label]), [["306", "sale_return", "مرتجع مبيعات"]]);
  assert.equal(t.edgeFake.state.sent.length, 0);
  assert.ok(t.logs.some((e) => e.event === "edari_sale_return_balance_unverified" && e.docId === "206"));
});

test("sale return missing from the ledger: held + alert, sent once when the balance is proven; cash account has no balance rows", async () => {
  const t = await armed({ noBalance: new Set(["730"]) }, [ACC(730), ACC(700, { Tot1: 900 })], [opening(700, 900, true)]);
  const CASH = SR(207, { Two: 730, Total: 50, Payment: 50 }, { Quant: 1, Price: 50 });
  const R = SR(208, { Total: 400 }, { Quant: 1, Price: 400 });
  const accs = [ACC(730, { Tot1: 50, Tot2: 50 }), ACC(700, { Tot1: 900, Tot2: 400 })];
  const broken = snap([SALE_HIST, CASH, R], accs, [opening(700, 900, true), ...saleReturnLedger(207, 730, 50, 50)]);
  const r = await t.settle(broken);
  assert.equal(r.detect.created, 1, "the cash-account return goes; the unproven one waits");
  assert.doesNotMatch(t.texts.at(-1), /الرصيد السابق|الرصيد الجديد/);
  assert.deepEqual(r.purchaseHeld, [{ number: "308", reason: "invoice_not_in_ledger", docType: "sale_return", label: "مرتجع مبيعات" }]);
  t.advance(300);
  assert.equal((await t.cycle(broken)).detect.created, 0);
  const fixed = snap([SALE_HIST, CASH, R], accs, [opening(700, 900, true), ...saleReturnLedger(207, 730, 50, 50), ...saleReturnLedger(208, 700, 400)]);
  await t.settle(fixed);
  t.advance(300);
  assert.deepEqual((await t.cycle(fixed)).purchaseHeld, []);
  assert.match(t.texts.at(-1), /الرصيد الجديد بعد المرتجع \$ 500 · مدين \(عليه\)/);
  assert.equal(t.edgeFake.state.sent.length, 2);
});

test("sale return with the same number as a sale and a purchase: three separate documents, no collision", async () => {
  const t = await setup({ purchases: true, saleReturns: true });
  const L0 = [opening(700, 1000, true)];
  t.baseline(snap([SALE_HIST], [ACC(700, { Tot1: 1000 })], L0));
  await t.cycle(snap([SALE_HIST], [ACC(700, { Tot1: 1000 })], L0));
  const S = doc(210, { Kind: 4, Book: 1, Num: 400, Total: 620 }, { Kind: 4, Book: 1, Price: 310 });
  const P = doc(211, { Num: 400, Total: 800 });
  const R = SR(212, { Num: 400, Total: 100 }, { Quant: 1, Price: 100 });
  const ledger = [...L0, LG({ Acc: 700, Am: 620, Dept: true, BillKind: 4, BillSeq: 210, BillNum: 400 }), ...purchaseLedger(211, 700, 800, 0, { BillNum: 400 }), ...saleReturnLedger(212, 700, 100, 0, { BillNum: 400 })];
  const r = await t.settle(snap([SALE_HIST, S, P, R], [ACC(700, { Tot1: 1620, Tot2: 900 })], ledger));
  assert.equal(r.detect.created, 3);
  assert.deepEqual(t.store.jobs().map((j) => j.docType).sort(), ["purchase_invoice", "sale_return", "wholesale_invoice"]);
  assert.equal(new Set(t.store.jobs().map((j) => j.sourceGuid)).size, 3);
  const keys = t.ledger.calls.filter(([n, a]) => n === "accounting_emitter_claim" && a.p_emitter === "telegram").map(([, a]) => a.p_doc_key).sort();
  assert.deepEqual(keys, ["purchase:none:400:2026-12-06", "sale:wholesale:400:2026-12-06", "sale_return:wholesale:400:2026-12-06"]);
});

test("sale return edited after sending ⇒ one «edited» version; deleted ⇒ one cancellation notice; re-posted ⇒ new version", async () => {
  const L0 = [opening(700, 1000, true)];
  const t = await armed({}, [ACC(700, { Tot1: 1000 })], L0);
  const R = SR(213, { Total: 100 }, { Quant: 1, Price: 100 });
  await t.settle(snap([SALE_HIST, R], [ACC(700, { Tot1: 1000, Tot2: 100 })], [...L0, ...saleReturnLedger(213, 700, 100)]));
  const E = { h: { ...R.h, Total: 200 }, l: [line(213, { Kind: 5, Book: 1, Quant: 2, Price: 100, DtModified: "2026-12-06T15:00:00+03:00" })] };
  t.advance(120);
  await t.settle(snap([SALE_HIST, E], [ACC(700, { Tot1: 1000, Tot2: 200 })], [...L0, ...saleReturnLedger(213, 700, 200)]));
  assert.deepEqual(returnJobs(t).map((j) => j.version).sort(), [1, 2]);
  assert.match(t.edgeFake.state.sent[1].caption, /مرتجع مبيعات معدّل/);
  assert.match(t.texts.at(-1), /الرصيد الجديد بعد المرتجع \$ 800 · مدين \(عليه\)/);
  // إلغاء الترحيل بعد الإرسال ⇒ إشعار واحد، ثم إعادة الترحيل بالمحتوى نفسه ⇒ نسخة جديدة.
  const Eun = { h: { ...E.h, UnPosted: true }, l: [line(213, { Kind: 5, Book: 1, Quant: 2, Price: 100, DtModified: "2026-12-06T15:10:00+03:00" })] };
  t.advance(60);
  const un = await t.cycle(snap([SALE_HIST, Eun], [ACC(700, { Tot1: 1000 })], [...L0, ...saleReturnLedger(213, 700, 200, 0, { UnPosted: true })]));
  assert.equal(un.notices.length, 1);
  assert.match(un.notices[0].text, /مرتجع مبيعات رقم 313 .*أُلغي ترحيلها/);
  const back = { h: E.h, l: [line(213, { Kind: 5, Book: 1, Quant: 2, Price: 100, DtModified: "2026-12-06T15:12:00+03:00" })] };
  await t.settle(snap([SALE_HIST, back], [ACC(700, { Tot1: 1000, Tot2: 200 })], [...L0, ...saleReturnLedger(213, 700, 200)]));
  assert.deepEqual(returnJobs(t).map((j) => j.version).sort(), [1, 2, 3]);
  assert.equal(t.edgeFake.state.sent.length, 3);
  // الحذف من الإداري بعد الإرسال ⇒ إشعار إلغاء صريح.
  t.advance(60);
  const gone = await t.cycle(snap([SALE_HIST], [ACC(700, { Tot1: 1000 })], L0));
  assert.ok(gone.notices.some((n) => /مرتجع مبيعات رقم 313 .*حُذفت من الإداري/.test(n.text)));
});

test("sale return with a gift line (valued 0) and with a header discount: built, net reflects the discount, balance proven", async () => {
  const L0 = [opening(700, 1000, true)];
  const t = await armed({}, [ACC(700, { Tot1: 1000 })], L0);
  // مرتجع كرتونتين بـ300 + كرتونة هدية مرتجعة: الإجمالي 600 (الهدية بلا قيمة).
  const G = SR(214, { Total: 600 }, { Quant: 2, Price: 300, OBonus: 1 });
  const s1 = snap([SALE_HIST, G], [ACC(700, { Tot1: 1000, Tot2: 600 })], [...L0, ...saleReturnLedger(214, 700, 600)]);
  const c = buildCanonicalInvoices(s1, s1, MAPPING, { kinds: ["sale_return"], bonusKinds: ["sale_return"] }).printable[0].canonical;
  assert.deepEqual(c.lines.map((l) => [l.qty, l.price, l.bonus === true]), [[2, 300, false], [1, 0, true]]);
  assert.equal(buildCanonicalInvoices(s1, s1, MAPPING).refused[0].code, "BONUS_UNSUPPORTED", "default (autoprint/A4) unchanged");
  await t.settle(s1);
  let text = t.texts.at(-1);
  assert.match(text, /صنف تجريبي أزرق \(هدية\)/);
  assert.match(text, /الرصيد الجديد بعد المرتجع \$ 400 · مدين \(عليه\)/);
  // حسم رأس 50 على مرتجع 500: الصافي 450 يُنقص ما عليه.
  const D = SR(215, { Total: 500, DisCnt: 50 }, { Quant: 1, Price: 500 });
  const L1 = [...L0, ...saleReturnLedger(214, 700, 600)];
  t.advance(60);
  await t.settle(snap([SALE_HIST, G, D], [ACC(700, { Tot1: 1000, Tot2: 1050 })], [...L1, ...saleReturnLedger(215, 700, 450)]));
  text = t.texts.at(-1);
  assert.match(text, /الرصيد السابق قبل المرتجع \$ 400 · مدين \(عليه\)/);
  assert.match(text, /الرصيد الجديد بعد المرتجع \$ 50 · دائن \(له\)/);
  assert.equal(t.edgeFake.state.sent.length, 2);
});

test("A4 tool: a sale return's previous balance is linked with the −1 effect (not «unavailable»)", () => {
  const src = require(path.join(DA, "..", "manual-a4-print", "lib", "edari-source.js"));
  const ret = { kind: "sale_return", currency: "USD", total: 300, discount: 0, extra: 0, paid: 0 };
  const pm = { customerBalanceFound: true, customerBalance: 700 };
  src.linkPreviousBalance(pm, ret, { previous: 1000, current: 700 });
  assert.deepEqual([pm.customerBalanceFound, pm.customerPreviousBalance], [true, 1000]);
  // بإشارة البيع (+1) كان 1000 + 300 ≠ 700 فيسقط إلى «غير متاح»: البيع نفسه بلا تغيير.
  const sale = { customerBalanceFound: true, customerBalance: 1300 };
  src.linkPreviousBalance(sale, { ...ret, kind: "sale" }, { previous: 1000, current: 1300 });
  assert.equal(sale.customerPreviousBalance, 1000);
  const wrong = { customerBalanceFound: true, customerBalance: 1300 };
  src.linkPreviousBalance(wrong, ret, { previous: 1000, current: 1300 });
  assert.deepEqual([wrong.customerBalanceFound, wrong.customerBalance], [false, null]);
});

test("evidence script --kinds returns (read only): all historical returns, wholesale and retail, matched independently with line counts", async () => {
  const EV = require("../workers/edari-purchase-evidence.js");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "return-evidence-"));
  const snapDir = path.join(dir, "snap");
  fs.mkdirSync(snapDir);
  const W = SR(220, { Total: 300, Date: "2026-11-02T00:00:00+03:00" }, { Quant: 1, Price: 300, DtCreated: "2026-11-02T10:00:00+03:00" });
  const RT = SR_RETAIL(221, { Two: 730, Total: 30, Payment: 30 }, { Quant: 1, Price: 30 });
  const PR = doc(222, { Kind: 2, Book: 0, Two: 710, Total: 100 }, { Kind: 2, Book: 0, Quant: 1, Price: 100 });
  const G = { h: head(223, { Kind: 5, Book: 1, Total: 600, DisCnt: 50 }), l: [line(223, { Kind: 5, Book: 1, Quant: 2, Price: 300, OBonus: 1 }), { ...line(223, { Kind: 5, Book: 1, Quant: 0, Price: 300, OBonus: 2 }), Seq: 2231 }] };
  const ledger = [opening(700, 1000, true, { Date: "2026-10-01T00:00:00+03:00" }), ...saleReturnLedger(220, 700, 300, 0, { Date: "2026-11-02T00:00:00+03:00" }),
    ...saleReturnLedger(221, 730, 30, 30), LG({ Acc: 710, Am: 100, Dept: true, BillKind: 2, BillSeq: 222, BillNum: 322 }), opening(710, 900, false, { Date: "2026-10-01T00:00:00+03:00" }),
    ...saleReturnLedger(223, 700, 550)];
  const raw = snap([SALE_HIST, W, RT, PR, G], [ACC(700, { Tot1: 1000, Tot2: 850 }), ACC(710, { Tot1: 100, Tot2: 900 }), ACC(730, { Tot1: 30, Tot2: 30 })], ledger);
  for (const [k, v] of Object.entries(raw)) fs.writeFileSync(path.join(snapDir, `${k}.json`), JSON.stringify(v));
  fs.writeFileSync(path.join(snapDir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", queries: Object.fromEntries(Object.keys(raw).map((k) => [k, {}])) }));
  const nb = path.join(dir, "nb.json");
  fs.writeFileSync(nb, JSON.stringify({ schema: "ozk.no-balance-parties.v1", parties: ["730"] }));
  const out = path.join(dir, "out");
  const r = await EV.main(["--snap", snapDir, "--from", "2000-01-01T00:00:00Z", "--out", out, "--no-balance", nb, "--mapping", writeMapping(dir), "--kinds", "sale_return,purchase_return"]);
  assert.deepEqual([r.count, r.matched, r.mismatched, r.unverified, r.chainNonZero, r.lines], [4, 3, 0, 0, 0, 5]);
  assert.deepEqual(r.kinds, { sale_return: 3, purchase_return: 1 });
  assert.deepEqual(r.byChannel, { "sale_return:wholesale": 2, "sale_return:retail": 1, "purchase_return:none": 1 });
  const ev = JSON.parse(fs.readFileSync(path.join(out, "purchase-evidence.json"), "utf8"));
  const w = ev.invoices.find((x) => x.docId === "220");
  assert.deepEqual([w.printed.previous, w.printed.current, w.match], [1000, 700, true]);
  const g = ev.invoices.find((x) => x.docId === "223");
  assert.deepEqual([g.printed.previous, g.printed.current, g.match, g.bonus.totalMatches, g.lines, g.rawLines], [700, 150, true, true, 3, 2]);
  assert.ok(ev.invoices.find((x) => x.docId === "221").cases.includes("cash_account(no_balance_rows)"));
  const pr = ev.invoices.find((x) => x.docId === "222");
  assert.deepEqual([pr.printed.previous, pr.printed.current, pr.match], [-900, -800, true]);
  await assert.rejects(EV.main(["--snap", snapDir, "--from", "2000-01-01T00:00:00Z", "--out", out, "--no-balance", nb, "--mapping", writeMapping(dir), "--kinds", "sale"]), /--kinds/);
});

test("SYP return with lira fractions: balances printed rounded to the lira (2026-12-15 rule) pass the content check and are sent", async () => {
  const acc = (c1, c2) => [ACC(720, { Acur: 2, CTot1: c1, CTot2: c2 })];
  const openRow = [opening(720, 1000.6, true, { Curr: 2, Equal: 1 / 15500 })];
  const t = await armed({}, acc(1000.6, 0), openRow);
  const R = SR(230, { Two: 720, curr: 2, Equa: 1 / 16000, Total: 300.3 }, { Quant: 1, Price: 300.3 });
  const r = await t.settle(snap([SALE_HIST, R], acc(1000.6, 300.3), [...openRow, ...saleReturnLedger(230, 720, 300.3, 0, { Curr: 2, Equal: 1 / 16000 })]));
  assert.equal(r.detect.created, 1, JSON.stringify(t.logs.filter((e) => /fail|error|check/i.test(e.event)).slice(-3)));
  const text = t.texts.at(-1);
  assert.match(text, /الرصيد السابق قبل المرتجع 1,001(\.00)? ل\.س · مدين \(عليه\)/);
  assert.match(text, /الرصيد الجديد بعد المرتجع 700(\.00)? ل\.س · مدين \(عليه\)/);
  assert.equal(t.edgeFake.state.sent.length, 1);
});

test("evidence: SYP account with a USD line before the return is derived backward from the official balance; a USD line after it is not", () => {
  const EV = require("../workers/edari-purchase-evidence.js");
  const usdOld = LG({ Acc: 720, Am: 10, Dept: true, Curr: 1, Equal: 1, BillKind: 0, Date: "2026-11-01T00:00:00+03:00" });
  const sypOpen = opening(720, 1_000_000, true, { Curr: 2, Equal: 1 / 15500, Date: "2026-11-02T00:00:00+03:00" });
  const own = saleReturnLedger(231, 720, 300_000, 0, { Curr: 2, Equal: 1 / 16000 });
  const later = LG({ Acc: 720, Am: 50_000, Dept: true, Curr: 2, Equal: 1 / 16000, BillKind: 0, Date: "2026-12-07T00:00:00+03:00" });
  const b = EV.independentBalance([usdOld, sypOpen, ...own, later], { accountSeq: 720, docId: 231, accountCurrency: "SYP", official: 750_000, includesUnposted: false });
  assert.deepEqual([b.derived, b.method, b.previous, b.current, b.foreignLinesBefore], [true, "backward_from_official", 1_000_000, 700_000, 1]);
  const usdAfter = LG({ Acc: 720, Am: 5, Dept: true, Curr: 1, Equal: 1, BillKind: 0, Date: "2026-12-08T00:00:00+03:00" });
  const n = EV.independentBalance([sypOpen, ...own, usdAfter], { accountSeq: 720, docId: 231, accountCurrency: "SYP", official: 700_000, includesUnposted: false });
  assert.deepEqual([n.derived, n.reason], [false, "non_syp_line_in_or_after_invoice"]);
});
