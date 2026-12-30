// عامل بوت الموظفين وتنبيه المصاريف — بيانات وهمية، والخادم بالذاكرة بقواعد الهجرة 63 نفسها. بلا شبكة ولا إرسال.
import { test } from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const S = require("../workers/edari-archive-staff.js");
const X = require("../workers/edari-expense-alerts.js");
const mapping = require("../config/edari-odbc.mapping.json");
const { buildVoucherHtml } = require("../../tools/manual-a4-print/lib/voucher-html.js");
const vouchers = require("../workers/edari-archive-vouchers.js");
const { fingerprint } = require("../lib/canonical-invoice.js");
const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source.js");
const { canonicalOptions } = require("../workers/edari-archive.js");

const T0 = Date.parse("2026-12-22T09:00:00Z");
const NO_BAL = new Set(["219"]);
const ACCOUNTS = [
  { Seq: 82, Num: "1211", Name1: "زبائن", Master: 0, SubCount: 5 }, { Seq: 83, Num: "1212", Name1: "زبائن ل.س", Master: 0, SubCount: 5 },
  { Seq: 31, Num: "2211", Name1: "موردون", Master: 0, SubCount: 5 }, { Seq: 44, Num: "41", Name1: "المصاريف", Master: 0, SubCount: 5 },
  { Seq: 20, Num: "132", Name1: "صندوق الدولار", Master: 7, Acur: 0, SubCount: 0 }, { Seq: 21, Num: "134", Name1: "صندوق الليرة", Master: 7, Acur: 2, SubCount: 0 },
  { Seq: 22, Num: "136", Name1: "صندوق المركز", Master: 7, Acur: 0, SubCount: 0 },
  { Seq: 700, Num: "121101", Name1: "محل تجريبي", Master: 82, Acur: 0, SubCount: 0, Tot1: 1500, Tot2: 1000 },
  { Seq: 701, Num: "121201", Name1: "محل ليرة تجريبي", Master: 83, Acur: 2, SubCount: 0, Tot1: 100, Tot2: 0 },
  { Seq: 219, Num: "121199", Name1: "زبون نقدي عام", Master: 82, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 0 },
  { Seq: 419, Num: "221101", Name1: "مورد تجريبي", Master: 31, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 0 },
  { Seq: 500, Num: "4120", Name1: "كهرباء تجريبية", Master: 44, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 0 },
];
let seq = 9000;
const line = (o) => ({ Seq: ++seq, Date: "2026-12-22T00:00:00+03:00", Equal: 1, Curr: 0, BillKind: 0, ForBill: 0, BillSeq: 0, BillNum: 0, Exp1: "", Remarks: "", UnPosted: false, DtCreated: "2026-12-22T12:10:00+03:00", DtModified: null, ...o });
const pair = (num, box, party, receipt, am, o = {}) => [line({ Num: num, Acc: box, Two: party, Dept: receipt, Am: am, ...o }), line({ Num: num, Acc: party, Two: box, Dept: !receipt, Am: am, ...o })];
const unit = (num, no, box, party, receipt, am, o = {}) => pair(num, box, party, receipt, am, { ForBill: 2, BillKind: receipt ? 1 : 2, BillSeq: no, BillNum: no, Exp1: "ملاحظة داخلية سرية", ...o });
const OTHER = () => pair(1, 22, 700, true, 1); // قيد يبقي سنة 2026 حاضرة في الدفتر
const snapOf = (ledger, docs = []) => ({
  ledger_raw: [...OTHER(), ...ledger], accounts_raw: ACCOUNTS, items_raw: [{ Seq: 10, Num: "0005", Name1: "صنف", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 }],
  lines_watermark: [{ MaxCreated: "2026-12-22T12:15:00+03:00", MaxModified: null }], invoice_heads_raw: docs.map((d) => d.h), invoice_lines_changed: docs.flatMap((d) => d.l),
});

// الخادم: قواعد staff_bot_claim/finish/void كما في الهجرة 63 (تُختبر SQL نفسها في check-staff-bot).
function fakeServer({ on = {}, since = "2026-12-22T09:00:00Z" } = {}) {
  const s = { rows: [], sent: [], voids: [], syncs: [], on: { receipt: true, payment_voucher: true, wholesale_invoice: true, sale_return: true, ...on }, retry: [], fail: null, offline: false };
  const live = (g) => s.rows.find((r) => r.g === g && ["sent", "unknown"].includes(r.state) && !r.voided);
  const net = () => { if (s.offline) throw Object.assign(new Error("offline"), { code: "offline" }); };
  s.client = {
    async sync(b) { net(); s.syncs.push(structuredClone(b)); return { enabled: true, kinds: Object.fromEntries(S.DOC_TYPES.map((k) => [k, { on: s.on[k], since }])), retry: s.retry.splice(0) }; },
    async send(f, pdf) {
      net();
      assert.ok(Buffer.isBuffer(pdf) && pdf.length > 0);
      const l = live(f.source_guid);
      if (l) return l.hash === f.content_hash ? { status: l.state } : { status: "must_void" };
      if (!s.on[f.doc_type]) return { status: "disabled" };
      if (s.fail) { const x = s.fail; if (x.once) s.fail = null; if (x.status !== "unknown") return x; s.rows.push({ g: f.source_guid, hash: f.content_hash, state: "unknown" }); return x; }
      s.rows.push({ g: f.source_guid, hash: f.content_hash, state: "sent" });
      s.sent.push({ ...f, pdf: pdf.toString() });
      return { status: "sent", message_id: s.sent.length };
    },
    async voidDoc(g, reason) { net(); const l = live(g); if (!l) return { status: "none" }; l.voided = true; s.voids.push([g, reason]); return { status: "voided", state: "deleted" }; },
  };
  return s;
}

function env(server) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ozk-staff-"));
  const archiveDir = path.join(root, "archive");
  fs.mkdirSync(path.join(archiveDir, "jobs"), { recursive: true });
  fs.mkdirSync(path.join(archiveDir, "pdf"), { recursive: true });
  let clock = T0 + 600_000;
  let n = 0;
  const logs = [];
  const archiveCfg = { purchases: true, saleReturns: true };
  // محوّل وهمي: «الملف» هو نص الصفحة، فيُفحص المحتوى المرسل نفسه.
  const text = (html) => html.replace(/<style>[\s\S]*?<\/style>/g, "").replace(/<\/(td|th|div|h1|tr)>/g, "\n").replace(/<[^>]+>/g, "").replace(/&amp;/g, "&");
  const renderer = { async render(html, _p, out) { const t = text(html); fs.writeFileSync(out, t); return { fontOk: true, pages: 1, text: t }; } };
  const t = {
    root, archiveDir, server, logs,
    advance: (sec) => { clock += sec * 1000; },
    job(base) {
      const id = `job${++n}`;
      const j = { jobId: id, provider: "edari", version: 1, createdAt: new Date(clock).toISOString(), edariCreatedAt: "2026-12-22T09:10:00Z", ...base };
      fs.writeFileSync(path.join(archiveDir, "jobs", `${id}.json`), JSON.stringify(j));
      return j;
    },
    voucherJob(snap, num, over = {}) {
      const r = vouchers.classify(snap, String(num), { cutoverAt: "2026-12-01T00:00:00Z", mapping, noBalance: NO_BAL, ignoreCreated: true, unit: true });
      assert.ok(r.printable, r.blockReason);
      return t.job({ docType: r.docType, sourceGuid: guid(`v${num}`), edariDocId: `voucher:${num}`, number: String(num), date: r.voucher.date, voucherDoc: { voucher: r.voucher, balance: r.balance }, ...over });
    },
    invoiceJob(snap, id, over = {}) {
      const c = buildCanonicalInvoices(snap, snap, mapping, canonicalOptions(archiveCfg)).printable.find((x) => x.canonical.docId === String(id)).canonical;
      const j = t.job({ docType: c.kind === "sale_return" ? "sale_return" : "wholesale_invoice", sourceGuid: guid(`i${id}`), edariDocId: c.docId, number: c.number, date: c.date, customerName: c.partyName, amount: c.total, currencyIso: "USD", versionHash: fingerprint(c), pdfSha256: crypto.createHash("sha256").update(`pdf-${id}-${n}`).digest("hex"), ...over });
      fs.writeFileSync(path.join(archiveDir, "pdf", `${j.jobId}.pdf`), `pdf-${id}-${n - 1}`);
      return j;
    },
    async cycle(snap) {
      const check = S.createChecker({ snap, archiveCfg, mapping, noBalance: NO_BAL });
      return S.createStaffWorker({ cfg: S.staffConfig({ enabled: true, dataDir: path.join(root, "staff") }), archiveDir, client: server.client, check, renderer, paper: {}, now: () => clock, log: (e) => logs.push(e) }).cycle();
    },
  };
  return t;
}
const guid = (x) => crypto.createHash("sha256").update(x).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/, "$1-$2-$3-$4-$5");

test("receipts and payments in USD and SYP: each sent once, customer copy only, exact amounts", async () => {
  const srv = fakeServer();
  const t = env(srv);
  const snap = snapOf([...unit(100, 11, 20, 700, true, 250), ...unit(101, 5, 20, 700, false, 40), ...unit(102, 12, 21, 701, true, 1500000.5, { Curr: 2, Equal: 0.0000625 }), ...unit(103, 6, 21, 701, false, 90000, { Curr: 2, Equal: 0.0000625 })]);
  for (const n of [100, 101, 102, 103]) t.voucherJob(snap, n);
  const r = await t.cycle(snap);
  assert.deepEqual([r.status, r.sent, r.pending], ["ok", 4, 0]);
  assert.deepEqual(srv.sent.map((x) => [x.doc_type, x.doc_no, x.customer_name, x.amount, x.currency, x.whole]), [
    ["receipt", "R.V 11", "محل تجريبي", 250, "USD", 1], ["payment_voucher", "P.V 5", "محل تجريبي", 40, "USD", 1],
    ["receipt", "R.V 12", "محل ليرة تجريبي", 1500000.5, "SYP", 0], ["payment_voucher", "P.V 6", "محل ليرة تجريبي", 90000, "SYP", 0]]);
  assert.match(srv.sent[2].pdf, /1,500,000\.50/);
  for (const x of srv.sent) assert.doesNotMatch(x.pdf, /صندوق الدولار|صندوق الليرة|رقم القيد|ملاحظة داخلية|البيان|1211|1212|غير متاح/);
  t.advance(300);
  assert.equal((await t.cycle(snap)).sent, 0);
  fs.rmSync(path.join(t.root, "staff"), { recursive: true }); // ضياع الحالة المحلية لا يكرّر
  await t.cycle(snap);
  assert.equal(srv.sent.length, 4);
});

test("the owner copy of a voucher is unchanged by the customer option", () => {
  const snap = snapOf(unit(100, 11, 20, 700, true, 250));
  const r = vouchers.classify(snap, "100", { cutoverAt: "2026-12-01T00:00:00Z", mapping, noBalance: NO_BAL, unit: true });
  assert.equal(buildVoucherHtml(r.voucher, r.balance), r.html);
  assert.match(r.html, /صندوق الدولار/);
  assert.match(r.html, /ملاحظة داخلية سرية/);
  assert.match(r.html, /رقم القيد المحاسبي/);
});

test("never sent: supplier, generic cash account, purchase, retail job, catch-up, historical edit, before activation, disabled kind", async () => {
  const srv = fakeServer({ on: { payment_voucher: false } });
  const t = env(srv);
  const snap = snapOf([...unit(100, 11, 20, 419, true, 10), ...unit(101, 12, 20, 219, true, 10), ...unit(102, 13, 20, 700, true, 10), ...unit(103, 14, 20, 700, true, 10), ...unit(104, 15, 20, 700, true, 10), ...unit(105, 6, 20, 700, false, 10)]);
  t.voucherJob(snap, 100); t.voucherJob(snap, 101);
  t.voucherJob(snap, 102, { catchUp: true });
  t.voucherJob(snap, 103, { historicalEdit: true, version: 2 });
  t.voucherJob(snap, 104, { edariCreatedAt: "2026-12-22T08:59:59Z" });
  t.voucherJob(snap, 105);
  for (const docType of ["purchase_invoice", "purchase_return", "retail_invoice", "daily_summary"]) t.job({ docType, sourceGuid: guid(docType), edariDocId: "1", number: "1", date: "2026-12-22" });
  const r = await t.cycle(snap);
  assert.deepEqual([r.sent, r.pending], [0, 0]);
  assert.equal(srv.sent.length, 0);
});

test("a job archived before this feature (no voucherDoc) is ignored", async () => {
  const srv = fakeServer();
  const t = env(srv);
  const snap = snapOf(unit(100, 11, 20, 700, true, 250));
  t.voucherJob(snap, 100, { voucherDoc: undefined });
  assert.equal((await t.cycle(snap)).sent, 0);
});

test("edit: the old message is withdrawn before the new version arrives; an internal-only edit changes nothing", async () => {
  const srv = fakeServer();
  const t = env(srv);
  const v1 = snapOf(unit(100, 11, 20, 700, true, 250));
  t.voucherJob(v1, 100);
  await t.cycle(v1);
  const note = snapOf(unit(100, 11, 22, 700, true, 250, { Exp1: "بيان آخر" })); // الصندوق والبيان داخليان
  t.advance(60); t.voucherJob(note, 100, { version: 2 });
  await t.cycle(note); t.advance(120); await t.cycle(note);
  assert.deepEqual([srv.sent.length, srv.voids.length], [1, 0]);
  const v3 = snapOf(unit(100, 11, 22, 700, true, 300));
  await t.cycle(v3);
  assert.equal(srv.voids.length, 0, "one observation is not enough");
  t.advance(61); await t.cycle(v3);
  assert.deepEqual([srv.voids.map((x) => x[1]), srv.sent.length], [["edited"], 1], "withdrawn, nothing new until the archive worker confirms the edit");
  t.voucherJob(v3, 100, { version: 3 });
  await t.cycle(v3);
  assert.deepEqual(srv.sent.map((x) => x.amount), [250, 300]);
});

test("renaming the customer's account is not an edit of the voucher: nothing withdrawn, nothing resent", async () => {
  const srv = fakeServer();
  const t = env(srv);
  const snap = snapOf(unit(100, 11, 20, 700, true, 250));
  t.voucherJob(snap, 100);
  await t.cycle(snap);
  const renamed = { ...snap, accounts_raw: ACCOUNTS.map((a) => (a.Seq === 700 ? { ...a, Name1: "محل تجريبي الجديد" } : a)) };
  for (let i = 0; i < 3; i++) { await t.cycle(renamed); t.advance(120); }
  assert.deepEqual([srv.sent.length, srv.voids.length], [1, 0]);
});

test("edit of every kind (receipt, payment, invoice, return): old withdrawn, new sent once; further cycles silent", async () => {
  const srv = fakeServer();
  const t = env(srv);
  const doc = (s, kind, price) => ({ h: { Seq: s, Num: 7000 + s, Kind: kind, Book: 1, Date: "2026-12-22T00:00:00+03:00", Two: 700, curr: 0, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 2 * price, UnPosted: false, remarks: "" },
    l: [{ Seq: s * 10, BillSeq: s, Kind: kind, Book: 1, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: price, OUnt: 1, OCurAvrg: 290, DtCreated: "2026-12-22T12:10:00+03:00", DtModified: null, Version: 1 }] });
  const at = (am, price) => snapOf([...unit(100, 11, 20, 700, true, am), ...unit(101, 5, 20, 700, false, am)], [doc(1, 4, price), doc(2, 5, price)]);
  const jobs = (snap, version) => { t.voucherJob(snap, 100, { version }); t.voucherJob(snap, 101, { version }); t.invoiceJob(snap, 1, { version }); t.invoiceJob(snap, 2, { version }); };
  const v1 = at(250, 310), v2 = at(260, 320);
  jobs(v1, 1); await t.cycle(v1);
  assert.equal(srv.sent.length, 4);
  await t.cycle(v2); t.advance(61); jobs(v2, 2); await t.cycle(v2); await t.cycle(v2);
  assert.deepEqual([srv.sent.length, srv.voids.length], [8, 4]);
  assert.deepEqual(srv.sent.slice(4).map((x) => [x.doc_type, x.amount]).sort(), [["payment_voucher", 260], ["receipt", 260], ["sale_return", 640], ["wholesale_invoice", 640]]);
  for (let i = 0; i < 3; i++) { t.advance(300); await t.cycle(v2); }
  assert.deepEqual([srv.sent.length, srv.voids.length], [8, 4], "no edit ⇒ no message");
});

test("cancel (deleted or unposted): withdrawn after two observations; restored unchanged ⇒ sent again", async () => {
  for (const cancelled of [snapOf([]), snapOf(unit(100, 11, 20, 700, true, 250, { UnPosted: true }))]) {
    const srv = fakeServer();
    const t = env(srv);
    const snap = snapOf(unit(100, 11, 20, 700, true, 250));
    t.voucherJob(snap, 100);
    await t.cycle(snap);
    await t.cycle(cancelled); await t.cycle(snap); await t.cycle(cancelled);
    assert.equal(srv.voids.length, 0, "a single odd snapshot never withdraws");
    t.advance(61);
    await t.cycle(cancelled);
    assert.deepEqual(srv.voids.map((x) => x[1]), ["cancelled"]);
    t.advance(61); await t.cycle(cancelled);
    assert.equal(srv.voids.length, 1);
    await t.cycle(snap);
    assert.equal(srv.sent.length, 2);
  }
});

test("a new fiscal-year database or a mass disappearance is not treated as cancellations", async () => {
  const srv = fakeServer();
  const t = env(srv);
  const nums = [100, 101, 102, 103, 104, 105];
  const snap = snapOf(nums.flatMap((n) => unit(n, n, 20, 700, true, 10)));
  for (const n of nums) t.voucherJob(snap, n);
  await t.cycle(snap);
  assert.equal(srv.sent.length, 6);
  const newYear = { ...snapOf([]), ledger_raw: pair(1, 20, 700, true, 5, { Date: "2027-01-02T00:00:00+02:00" }) };
  for (let i = 0; i < 3; i++) { t.advance(120); await t.cycle(newYear); }
  assert.equal(srv.voids.length, 0);
  const empty = snapOf([]);
  await t.cycle(empty); t.advance(120);
  const r = await t.cycle(empty);
  assert.deepEqual([r.held, srv.voids.length], ["mass_cancellation", 0]);
  assert.equal(srv.syncs.at(-1).held, "mass_cancellation");
  t.advance(31 * 60); await t.cycle(empty);
  assert.equal(srv.voids.length, 6, "real once it lasts");
});

test("offline and Telegram failures retry with backoff; an ambiguous delivery waits for the owner", async () => {
  const srv = fakeServer();
  const t = env(srv);
  const snap = snapOf([...unit(100, 11, 20, 700, true, 250), ...unit(101, 12, 20, 700, true, 260)]);
  t.voucherJob(snap, 100); t.voucherJob(snap, 101);
  srv.offline = true;
  assert.equal((await t.cycle(snap)).status, "offline");
  srv.offline = false;
  srv.fail = { status: "failed", error: "rate_limited", retry_after: 200 };
  let r = await t.cycle(snap);
  assert.deepEqual([r.status, r.sent, r.pending], ["rate_limited", 0, 2], "stops the cycle, no hammering");
  srv.fail = null;
  t.advance(100); r = await t.cycle(snap);
  assert.equal(srv.sent.length, 1, "the other document goes; the limited one waits retry_after");
  t.advance(101); await t.cycle(snap);
  assert.equal(srv.sent.length, 2);

  const srv2 = fakeServer();
  const u = env(srv2);
  u.voucherJob(snap, 100);
  srv2.fail = { status: "unknown", once: true };
  await u.cycle(snap); u.advance(7200); r = await u.cycle(snap);
  assert.deepEqual([srv2.sent.length, r.unknown], [0, 1], "never resent automatically");
  srv2.rows.length = 0; srv2.retry.push(guid("v100")); // المالك: «لم يصل»
  await u.cycle(snap);
  assert.equal(srv2.sent.length, 1);
});

test("wholesale invoice and return: the owner's exact PDF; an edit withdraws it; retail never", async () => {
  const srv = fakeServer();
  const t = env(srv);
  const head = (s, o = {}) => ({ Seq: s, Num: 7000 + s, Kind: 4, Book: 1, Date: "2026-12-22T00:00:00+03:00", Two: 700, curr: 0, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 620, UnPosted: false, remarks: "", ...o });
  const il = (s, o = {}) => ({ Seq: s * 10, BillSeq: s, Kind: 4, Book: 1, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 310, OUnt: 1, OCurAvrg: 290, DtCreated: "2026-12-22T12:10:00+03:00", DtModified: null, Version: 1, ...o });
  const inv = { h: head(1), l: [il(1)] }, ret = { h: head(2, { Kind: 5 }), l: [il(2, { Kind: 5 })] };
  const snap = snapOf([], [inv, ret]);
  t.invoiceJob(snap, 1);
  t.invoiceJob(snap, 2);
  await t.cycle(snap);
  assert.deepEqual(srv.sent.map((x) => [x.doc_type, x.doc_no, x.amount, x.pdf]), [["wholesale_invoice", "7001", 620, "pdf-1-0"], ["sale_return", "7002", 620, "pdf-2-1"]]);
  const edited = snapOf([], [{ h: head(1, { Total: 930 }), l: [il(1, { Quant: 3, Version: 2 })] }, ret]);
  await t.cycle(edited); t.advance(61); await t.cycle(edited);
  assert.deepEqual(srv.voids, [[guid("i1"), "edited"]]);
  t.invoiceJob(edited, 1, { version: 2 });
  await t.cycle(edited);
  assert.equal(srv.sent.at(-1).amount, 930);
});

test("client: approved function URL only, secret in a header, no secret or token in errors", async () => {
  assert.throws(() => S.createStaffClient({ url: "https://x.supabase.co/functions/v1/document-archive-notify", secret: "s" }));
  assert.throws(() => S.createStaffClient({ url: "https://x.supabase.co/functions/v1/staff-voucher-notify", secret: null }));
  let seen;
  const c = S.createStaffClient({ url: "https://x.supabase.co/functions/v1/staff-voucher-notify", secret: "topsecret", fetchImpl: async (u, i) => { seen = [u, i.headers["x-ozk-staff-secret"]]; return new Response("{\"ok\":false,\"error\":\"staff_chat_missing\"}", { status: 503 }); } });
  await assert.rejects(c.sync({}), (e) => e.code === "server" && e.detail === "staff_chat_missing" && !/topsecret/.test(e.message));
  assert.deepEqual(seen, ["https://x.supabase.co/functions/v1/staff-voucher-notify/sync", "topsecret"]);
});

test("off by default: no config file ⇒ nothing is read or sent", async () => {
  process.env.OZK_EDARI_STAFF_CONFIG = path.join(os.tmpdir(), "no-such-staff-config.json");
  assert.deepEqual(await S.main(["--snap", "/nonexistent"]), { status: "off" });
});

test("isolation: the staff worker never touches the owner's sender, and expenses never go to the staff bot", () => {
  const src = (f) => fs.readFileSync(new URL(`../workers/${f}`, import.meta.url), "utf8");
  assert.doesNotMatch(src("edari-archive-staff.js"), /api\.telegram\.org|BOT_TOKEN|document-archive-notify["'`]|send-telegram-notification/);
  assert.doesNotMatch(src("edari-expense-alerts.js"), /staff-voucher-notify|fetch\(|api\.telegram\.org/);
});

// ─── المصاريف ────────────────────────────────────────────────────────────────
const plain = (s) => s.replace(/[\u200f\u2066-\u2069]/g, "");
function expenses() {
  const stateFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "ozk-exp-")), "state.json");
  let now = T0;
  return { advance: (s) => { now += s * 1000; }, run: (l) => X.run({ snap: snapOf(l), mapping, stateFile, now }) };
}
const EXP = (num, am, o = {}) => pair(num, 20, 500, false, am, { Remarks: "فاتورة كهرباء", ...o });

test("expenses: baseline is silent; a new one is reported once after it settles; edit and delete are reported", () => {
  const x = expenses();
  assert.deepEqual(x.run(EXP(200, 50)), { status: "baseline", known: 1, notices: [] });
  const added = [...EXP(200, 50), ...EXP(201, 75.5)];
  assert.equal(x.run(added).notices.length, 0);
  x.advance(60);
  let n = x.run(added).notices;
  assert.equal(n.length, 1);
  assert.equal(plain(n[0].text), "💸 مصروف جديد في الإداري\n• كهرباء تجريبية: 75.50 $\nمن: صندوق الدولار\nالبيان: فاتورة كهرباء\nالقيد: 201 — 2026-12-22");
  x.advance(60);
  assert.equal(x.run(added)
    .notices[0].key, n[0].key, "same key: the server sends it once");
  const edited = [...EXP(200, 50), ...EXP(201, 80)];
  x.run(edited); x.advance(60); n = x.run(edited).notices;
  assert.match(plain(n.at(-1).text), /مصروف معدّل[\s\S]*80\.00 \$/);
  x.run(EXP(200, 50)); x.advance(60); n = x.run(EXP(200, 50)).notices;
  assert.match(plain(n.at(-1).text), /مصروف أُلغي/);
  assert.equal(new Set(n.map((k) => k.key)).size, 3);
  // حذف مصروف من خط الأساس: لم يُبلَّغ عنه أصلاً فلا رسالة.
  x.run([]); x.advance(60);
  assert.equal(x.run([]).notices.length, 3);
});

test("expenses: SYP with USD equivalent, unposted marked; receipts, invoice discount and migrated entries are not expenses", () => {
  const x = expenses();
  x.run([]);
  const l = [...EXP(210, 160000, { Curr: 2, Equal: 0.0000625, UnPosted: true }), ...unit(211, 9, 20, 700, true, 10), ...EXP(212, 5, { BillKind: 4, ForBill: 1, BillSeq: 77 }), ...EXP(213, 5, { Remarks: "AMN-CE-1" })];
  x.run(l); x.advance(60);
  const n = x.run(l).notices;
  assert.equal(n.length, 1);
  assert.match(plain(n[0].text), /160,000\.00 ل\.س \(≈ 10\.00 \$\)[\s\S]*غير مرحّل/);
  const posted = l.map((r) => ({ ...r, UnPosted: false }));
  x.advance(60); x.run(posted); x.advance(60);
  assert.equal(x.run(posted).notices.length, 1, "posting alone is not an edit");
});

test("expense alerts: the row order of the snapshot is not an edit; old hashes upgrade silently (connector switch 2026-12-30)", () => {
  const rows = [...pair(50, 22, 500, false, 40), ...pair(50, 20, 500, false, 5, { Remarks: "بيان ثانٍ" }), ...pair(51, 22, 500, false, 7), ...pair(51, 21, 500, false, 3)];
  const years = new Set(["2026"]);
  const run = (state, ledger, now) => {
    const s = snapOf(ledger);
    return X.advance(state, X.expenseEntries(s, mapping), { now, years, rowOrder: state.order === 2 ? null : X.expenseEntries(s, mapping, { rowOrder: true }) });
  };
  const flipped = [...rows].reverse();
  assert.deepEqual([...X.expenseEntries(snapOf(rows), mapping)], [...X.expenseEntries(snapOf(rows), mapping)]);
  for (const num of ["50", "51"]) assert.deepEqual(X.expenseEntries(snapOf(rows), mapping).get(num), X.expenseEntries(snapOf(flipped), mapping).get(num));
  // حالة قديمة: بصمات بترتيب لقطة معكوس.
  const old = X.advance({}, X.expenseEntries(snapOf(flipped), mapping, { rowOrder: true }), { now: T0, years });
  delete old.order;
  let st = run({ ...old, notices: [] }, flipped, T0 + 60_000);
  assert.equal(st.order, 2);
  for (const [i, l] of [rows, flipped, rows, rows].entries()) st = run(st, l, T0 + (i + 2) * 60_000);
  assert.deepEqual([st.notices, st.seen], [[], {}]);
  // تعديل حقيقي أثناء الترقية وبعدها يُبلَّغ مرة واحدة.
  const edited = rows.map((r) => (r.Num === 51 && r.Am === 7 ? { ...r, Am: 8 } : r));
  let up = { ...old, notices: [] };
  for (let i = 1; i < 5; i++) up = run(up, i % 2 ? [...edited].reverse() : edited, T0 + i * 60_000);
  assert.deepEqual(up.notices.map((x) => x.key.split("-").slice(0, 5).join("-")), ["edari-expense-edited-2026-51"]);
});

test("expense alerts: after the upgrade a reordered snapshot still reports an added line, a removed line and a changed amount, each once", () => {
  const x = expenses();
  const base = [];
  for (const n of [301, 302, 303, 304, 305]) base.push(...EXP(n, 40), ...EXP(n, 5, { Remarks: "بيان ثانٍ" }));
  const settle = (l) => { x.run(l); x.advance(60); const r = x.run([...l].reverse()); x.advance(60); return r.notices.map((k) => k.key.split("-").slice(2, 5).join("-")); };
  x.run(base); // خط أساس بترتيب
  assert.deepEqual(settle([...base].reverse()), [], "five reordered entries: silent");
  const added = [...base, ...EXP(301, 9, { Remarks: "سطر ثالث" })];
  assert.deepEqual(settle(added), ["edited-2026-301"]);
  const removed = added.filter((r, i, a) => !(r.Num === 302 && a.findIndex((y) => y.Num === 302) <= i && i < a.findIndex((y) => y.Num === 302) + 2));
  assert.deepEqual(settle(removed), ["edited-2026-301", "edited-2026-302"]);
  assert.deepEqual(settle(removed.map((r) => (r.Num === 303 && r.Am === 40 ? { ...r, Am: 41 } : r))), ["edited-2026-301", "edited-2026-302", "edited-2026-303"]);
});
