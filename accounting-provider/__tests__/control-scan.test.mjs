// منظومة الرقابة: لقطة إداري وهمية ← وثائق موحّدة ← سجل الرقابة، وأداة الفحص بلا شبكة.
// كل الأرقام والأسماء وهمية.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildControlInputs, snapshotIsComplete } = require("../workers/control-canonical.js");
const scan = require("../workers/edari-control-scan.js");
const mapping = JSON.parse(fs.readFileSync(new URL("../config/edari-odbc.mapping.json", import.meta.url), "utf8"));

const NOW = "2026-12-17T09:00:00.000Z";
function raw({ price = 5.5, qty = 50, extraLine = false, dropInvoice = false, voucherAmount = 100, baseEqual = 1 / 15500 } = {}) {
  const heads = [
    { Seq: 9001, Num: 701, Kind: 4, Book: 1, Date: "2026-12-16T00:00:00", Two: 501, curr: 0, Equa: 1, Total: qty * price + (extraLine ? 30 : 0), DisCnt: 0, Discnt2: 0, UnPosted: false, remarks: "" },
    ...(dropInvoice ? [] : [{ Seq: 9002, Num: 702, Kind: 5, Book: 1, Date: "2026-12-16T00:00:00", Two: 501, curr: 0, Equa: 1, Total: 11, DisCnt: 0, Discnt2: 0, UnPosted: false, remarks: "" }]),
    { Seq: 8000, Num: 600, Kind: 4, Book: 1, Date: "2026-09-01T00:00:00", Two: 501, curr: 0, Equa: 1, Total: 1, DisCnt: 0, Discnt2: 0, UnPosted: false, remarks: "" }
  ];
  const lines = [
    { Seq: 1, BillSeq: 9001, Kind: 4, Book: 1, Date: "2026-12-16T00:00:00", Mat: 11, Mst: 3, Quant: qty, OBonus: 0, Price: price, Equa: 1, OUnt: 0, OCurAvrg: 4.1, DtCreated: "2026-12-16T10:00:00+03:00", DtModified: "2026-12-16T10:00:00+03:00", Version: 1 },
    ...(extraLine ? [{ Seq: 2, BillSeq: 9001, Kind: 4, Book: 1, Date: "2026-12-16T00:00:00", Mat: 12, Mst: 3, Quant: 10, OBonus: 0, Price: 3, Equa: 1, OUnt: 0, OCurAvrg: 2, DtCreated: "2026-12-17T11:00:00+03:00", DtModified: "2026-12-17T11:00:00+03:00", Version: 1 }] : []),
    ...(dropInvoice ? [] : [{ Seq: 3, BillSeq: 9002, Kind: 5, Book: 1, Date: "2026-12-16T00:00:00", Mat: 11, Mst: 3, Quant: 2, OBonus: 0, Price: 5.5, Equa: 1, OUnt: 0, OCurAvrg: 4.1, DtCreated: "2026-12-16T12:00:00+03:00", DtModified: "2026-12-16T12:00:00+03:00", Version: 1 }]),
    { Seq: 4, BillSeq: 8000, Kind: 4, Book: 1, Date: "2026-09-01T00:00:00", Mat: 11, Mst: 3, Quant: 1, OBonus: 0, Price: 1, Equa: 1, OUnt: 0, OCurAvrg: 1, DtCreated: "2026-09-01T10:00:00+03:00", DtModified: "2026-09-01T10:00:00+03:00", Version: 1 }
  ];
  return {
    invoice_heads_raw: heads, invoice_lines_changed: lines,
    items_raw: [{ Seq: 11, Num: "0011", Name1: "مادة وهمية أ", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, Group1: 1 }, { Seq: 12, Num: "0012", Name1: "مادة وهمية ب", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 10, Group1: 1 }],
    item_groups_raw: [{ G_seq: 1, G_name: "مجموعة وهمية" }],
    accounts_raw: [
      { Seq: 501, Num: "82001", Name1: "زبون وهمي", Master: 82, SubCount: 0, Acur: 0 },
      { Seq: 132, Num: "132", Name1: "صندوق وهمي", Master: 7, SubCount: 0, Acur: 0 }
    ],
    ledger_raw: [
      { Seq: 70, Num: 55, Date: "2026-12-16T00:00:00", Acc: 132, Two: 501, Dept: true, Am: voucherAmount, Equal: 1, Curr: 0, BillKind: 1, BillSeq: 12, ForBill: 2, UnPosted: false, DtCreated: "2026-12-16T13:00:00+03:00", DtModified: "2026-12-16T13:00:00+03:00" },
      { Seq: 71, Num: 55, Date: "2026-12-16T00:00:00", Acc: 501, Two: 132, Dept: false, Am: voucherAmount, Equal: 1, Curr: 0, BillKind: 1, BillSeq: 12, ForBill: 2, UnPosted: false, DtCreated: "2026-12-16T13:00:00+03:00", DtModified: "2026-12-16T13:00:00+03:00" },
      { Seq: 72, Num: 0, Date: "2026-12-16T00:00:00", Acc: 501, Two: 0, Dept: true, Am: 275, Equal: 1, Curr: 0, BillKind: 4, BillSeq: 9001, ForBill: 1, UnPosted: false }
    ],
    currency_rates: [{ Seq: 1, Curr: 2, Date: null, Equal: baseEqual }]
  };
}
const manifest = { schema: "ozk.edari-snapshot.v1", profile: "full", since: "1900-01-01T00:00:00" };

test("الاكتمال: full منذ 1900 فقط؛ incremental ليس مروراً كاملاً", () => {
  assert.equal(snapshotIsComplete(manifest, "2026-11-01"), true);
  assert.equal(snapshotIsComplete({ ...manifest, profile: "incremental" }, "2026-11-01"), false);
  assert.equal(snapshotIsComplete({ ...manifest, since: "2026-12-16T00:00:00" }, "2026-11-01"), false);
  // حتى since قبل النافذة لا يكفي: الأسطر ترشَّح بطابع الإدخال لا بتاريخ الفاتورة.
  assert.equal(snapshotIsComplete({ ...manifest, since: "2026-10-01T00:00:00" }, "2026-11-17"), false);
});

test("لقطة full محدودة بـsince: فاتورة داخل النافذة أُدخلت قبل since (رأس بلا أسطر) ⇒ لا line_removed زائف ولا مرور كامل", () => {
  const fromDay = "2026-11-17";
  const s0 = scan.runControlScan({ raw: raw(), manifest, mapping, state: null, nowIso: NOW, fromDay });
  const r = raw();
  r.invoice_lines_changed = r.invoice_lines_changed.filter((l) => l.BillSeq !== 9002); // جسم 9002 خارج طابع since
  const bounded = { ...manifest, since: "2026-11-17T00:00:00" };
  const s1 = scan.runControlScan({ raw: r, manifest: bounded, mapping, state: { audit: s0.audit.state }, nowIso: "2026-12-17T09:05:00.000Z", fromDay });
  assert.equal(s1.complete, false);
  assert.equal(s1.audit.events.filter((e) => e.docKey === "invoice:9002").length, 0, JSON.stringify(s1.audit.events.map((e) => [e.docKey, e.eventType])));
});

test("الوثائق: فاتورة ومرتجع وسند قبض وسعر صرف؛ السطر المولّد من الفاتورة ليس سنداً؛ خارج النافذة مستبعد", () => {
  const r = buildControlInputs(raw(), manifest, { mapping, fromDay: "2026-11-17", nowIso: NOW });
  const keys = r.pass.documents.map((d) => d.docKey).sort();
  assert.deepEqual(keys, ["fx:2:base", "invoice:9001", "invoice:9002", "voucher:u1:12"]);
  assert.equal(r.pass.complete, true);
  const inv = r.pass.documents.find((d) => d.docKey === "invoice:9001");
  assert.equal(inv.header.docType, "sale");
  assert.equal(inv.meta.channel, "wholesale");
  assert.equal(inv.partyName, "زبون وهمي");
  assert.equal(inv.meta.actor ?? null, null, "لا موظف بلا حقل مثبت");
  assert.equal(r.saleLines.length, 2);
  assert.equal(r.saleLines.find((l) => l.kind === "sale_return").qty, 2);
  assert.equal(r.saleLines[0].unitCostUsd, 4.1);
  assert.equal(r.receipts.length, 1);
  assert.equal(r.receipts[0].partyId, "501");
  assert.equal(r.receipts[0].amount, 100);
  assert.equal(r.receipts[0].currency, "USD");
});

test("سند قبض بالليرة على حساب دولار: العملة عملة الحركة لا الحساب، ولا يسدّد تعهداً بالدولار", () => {
  const base = raw();
  // سند قبض 1,500,000 ل.س (Curr 2) على حساب زبون بالدولار؛ Equal = سعر التحويل إلى الدولار.
  base.ledger_raw = base.ledger_raw.map((l) => (l.BillKind === 1 ? { ...l, Am: 1500000, Curr: 2, Equal: 1 / 15000 } : l));
  const r = buildControlInputs(base, manifest, { mapping, fromDay: "2026-11-17", nowIso: NOW });
  assert.equal(r.receipts.length, 1);
  assert.equal(r.receipts[0].currency, "SYP", "عملة السند = عملة الحركة");
  assert.equal(r.receipts[0].accountCurrency, "USD");
  assert.equal(r.receipts[0].amount, 1500000);
  assert.equal(Math.round(r.receipts[0].amountUsd), 100);
  // عملة غير معرّفة في الربط ⇒ السند لا يُنشر بعملة مخمّنة، ويظهر خللاً صريحاً.
  const odd = raw();
  odd.ledger_raw = odd.ledger_raw.map((l) => (l.BillKind === 1 ? { ...l, Curr: 9 } : l));
  const r2 = buildControlInputs(odd, manifest, { mapping, fromDay: "2026-11-17", nowIso: NOW });
  assert.equal(r2.receipts.length, 0);
  assert.ok(r2.problems.some((p) => p.code === "RECEIPT_CURRENCY_UNMAPPED" && p.curr === "9"));
});

test("لقطة رؤوس فقط (fingerprint) بعد مرور كامل: لا وثائق فواتير ولا حدث «حذف سطر» زائف", () => {
  const fromDay = "2026-11-17";
  const s0 = scan.runControlScan({ raw: raw(), manifest, mapping, state: null, nowIso: NOW, fromDay });
  const fp = raw();
  delete fp.invoice_lines_changed; // كما يخرجها edari-snapshot.ps1 -Profile fingerprint
  const r = buildControlInputs(fp, { ...manifest, profile: "fingerprint" }, { mapping, fromDay, nowIso: NOW });
  assert.equal(r.pass.complete, false);
  assert.equal(r.pass.documents.filter((d) => d.kind === "invoice").length, 0);
  assert.ok(r.problems.some((p) => p.code === "INVOICE_BODIES_MISSING"));
  const s1 = scan.runControlScan({ raw: fp, manifest: { ...manifest, profile: "fingerprint" }, mapping, state: { audit: s0.audit.state }, nowIso: "2026-12-17T09:05:00.000Z", fromDay });
  assert.deepEqual(s1.audit.events, [], "لا تعديل ولا حذف من لقطة بلا أجسام");
  // incremental: رأس بلا أسطره في اللقطة لا يصير وثيقة (جسمه غير مقروء)، ورأس معه أسطره يُقارن.
  const inc = raw();
  inc.invoice_heads_changed = inc.invoice_heads_raw; delete inc.invoice_heads_raw;
  inc.invoice_lines_changed = inc.invoice_lines_changed.filter((l) => l.BillSeq === 9001);
  const ri = buildControlInputs(inc, { ...manifest, profile: "incremental" }, { mapping, fromDay, nowIso: NOW });
  assert.deepEqual(ri.pass.documents.filter((d) => d.kind === "invoice").map((d) => d.docKey), ["invoice:9001"]);
});

test("التدفق الكامل: أساس ← تعديل سعر وإضافة مادة ← حذف مؤكد بعد مرورين، والسعر الأساسي حرج", () => {
  const fromDay = "2026-11-17";
  const s0 = scan.runControlScan({ raw: raw(), manifest, mapping, state: null, nowIso: NOW, fromDay });
  assert.equal(s0.audit.events.length, 0);
  const st1 = { audit: s0.audit.state };
  const s1 = scan.runControlScan({ raw: raw({ price: 5, extraLine: true, voucherAmount: 90, baseEqual: 1 }), manifest, mapping, state: st1, nowIso: "2026-12-17T09:05:00.000Z", fromDay });
  const byKey = Object.fromEntries(s1.audit.events.map((e) => [e.docKey, e]));
  assert.ok(byKey["invoice:9001"].tags.includes("price_change"));
  assert.ok(byKey["invoice:9001"].tags.includes("line_added"));
  assert.equal(byKey["invoice:9001"].occurredAt, "2026-12-17T08:00:00.000Z");
  assert.equal(byKey["voucher:u1:12"].eventType, "amount_change");
  assert.equal(byKey["fx:2:base"].severity, "critical");
  const s2 = scan.runControlScan({ raw: raw({ price: 5, extraLine: true, voucherAmount: 90, baseEqual: 1, dropInvoice: true }), manifest, mapping, state: { audit: s1.audit.state }, nowIso: "2026-12-17T09:10:00.000Z", fromDay });
  assert.equal(s2.audit.events.length, 0, "أول غياب: اشتباه فقط");
  const s3 = scan.runControlScan({ raw: raw({ price: 5, extraLine: true, voucherAmount: 90, baseEqual: 1, dropInvoice: true }), manifest, mapping, state: { audit: s2.audit.state }, nowIso: "2026-12-17T09:15:00.000Z", fromDay });
  assert.deepEqual(s3.audit.events.map((e) => [e.docKey, e.eventType]), [["invoice:9002", "deleted"]]);
});

test("فاتورة وسند رُجّع تاريخهما خارج النافذة ⇒ حدث تغيّر تاريخ لا حذف، والسند يبقى منشوراً بتاريخه الجديد", () => {
  const fromDay = "2026-11-17";
  const back = (x) => {
    x.invoice_heads_raw = x.invoice_heads_raw.map((h) => h.Seq === 9002 ? { ...h, Date: "2026-09-01T00:00:00" } : h);
    x.invoice_lines_changed = x.invoice_lines_changed.map((l) => l.BillSeq === 9002 ? { ...l, Date: "2026-09-01T00:00:00" } : l);
    x.ledger_raw = x.ledger_raw.map((e) => e.BillSeq === 12 ? { ...e, Date: "2026-09-02T00:00:00" } : e);
    return x;
  };
  const s0 = scan.runControlScan({ raw: raw(), manifest, mapping, state: null, nowIso: NOW, fromDay });
  let state = { audit: s0.audit.state };
  const events = [];
  let s1 = null;
  for (const t of ["2026-12-17T09:05:00.000Z", "2026-12-17T09:10:00.000Z", "2026-12-17T09:15:00.000Z"]) {
    const s = scan.runControlScan({ raw: back(raw()), manifest, mapping, state, nowIso: t, fromDay });
    if (!s1) s1 = s;
    events.push(...s.audit.events);
    state = { audit: s.audit.state };
  }
  assert.equal(events.filter((e) => e.eventType === "deleted").length, 0, JSON.stringify(events.map((e) => [e.docKey, e.eventType])));
  const inv = events.filter((e) => e.docKey === "invoice:9002");
  assert.equal(inv.length, 1);
  assert.equal(inv[0].toVersion, 2);
  assert.equal(events.filter((e) => e.docKey === "voucher:u1:12").length, 1);
  assert.equal(state.audit.docs["invoice:9002"].doc.date, "2026-09-01");
  // لا أسطر بيع من الفاتورة خارج النافذة، والسند ينشر بتاريخه الجديد.
  assert.equal(s1.saleLines.filter((l) => l.docKey === "invoice:9002").length, 0);
  assert.ok(s1.receipts.some((r) => r.voucherKey === "voucher:u1:12" && r.date === "2026-09-02"));
});

test("لقطة incremental لا تعلن حذفاً مهما غابت الوثيقة", () => {
  const fromDay = "2026-11-17";
  const s0 = scan.runControlScan({ raw: raw(), manifest, mapping, state: null, nowIso: NOW, fromDay });
  let state = { audit: s0.audit.state };
  for (const t of ["2026-12-17T09:05:00.000Z", "2026-12-17T09:10:00.000Z", "2026-12-17T09:15:00.000Z"]) {
    const s = scan.runControlScan({ raw: raw({ dropInvoice: true }), manifest: { ...manifest, profile: "incremental" }, mapping, state, nowIso: t, fromDay });
    assert.equal(s.audit.events.filter((e) => e.eventType === "deleted").length, 0);
    state = { audit: s.audit.state };
  }
});

test("أداة الفحص: الجاف لا ينادي الشبكة ولا يلمس ملف الحالة؛ --apply بلا علم التفعيل يُرفض", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctrl-scan-"));
  const snap = path.join(dir, "snap");
  fs.mkdirSync(snap);
  const r = raw();
  const queries = {};
  for (const [k, v] of Object.entries(r)) { fs.writeFileSync(path.join(snap, `${k}.json`), JSON.stringify(v)); queries[k] = { rows: v.length }; }
  fs.writeFileSync(path.join(snap, "manifest.json"), JSON.stringify({ ...manifest, finishedAt: NOW, queries }));
  const stateFile = path.join(dir, "state.json");
  fs.writeFileSync(stateFile, "{\"sentinel\":true}");
  let calls = 0;
  const factory = async () => async () => { calls++; return {}; };
  const sum = await scan.main(["--snapshot", snap, "--out", path.join(dir, "out"), "--state-file", stateFile, "--now", NOW], { rpcFactory: factory });
  assert.equal(sum.applied, false);
  assert.equal(calls, 0);
  assert.equal(fs.readFileSync(stateFile, "utf8"), "{\"sentinel\":true}");
  assert.ok(fs.existsSync(path.join(dir, "out", "state.next.json")));
  await assert.rejects(scan.main(["--snapshot", snap, "--out", path.join(dir, "out2"), "--state-file", stateFile, "--now", NOW, "--apply"], { rpcFactory: factory }), /apply disabled/);
  assert.equal(calls, 0);
  // مع العلم والمتغير: يرسل ثم يحفظ الحالة.
  fs.writeFileSync(path.join(dir, "control-apply-enabled.flag"), "");
  process.env.OZK_CONTROL_APPLY = "1";
  try {
    fs.writeFileSync(stateFile, "null");
    const applied = await scan.main(["--snapshot", snap, "--out", path.join(dir, "out3"), "--state-file", stateFile, "--now", NOW, "--apply"], { rpcFactory: factory });
    assert.equal(applied.applied, true);
    assert.ok(calls > 0);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).audit.baselineDone, true);
    // فشل الإرسال ⇒ لا تُحفظ الحالة
    const before = fs.readFileSync(stateFile, "utf8");
    await assert.rejects(scan.main(["--snapshot", snap, "--out", path.join(dir, "out4"), "--state-file", stateFile, "--now", NOW, "--apply"], { rpcFactory: async () => async () => { throw new Error("network down"); } }), /network down/);
    assert.equal(fs.readFileSync(stateFile, "utf8"), before);
  } finally {
    delete process.env.OZK_CONTROL_APPLY;
  }
});

test("دقة سعر الصرف: فاتورة ليرة بـEqua = 1/14000 ⇒ 1,400,000 ل.س = 100$ تماماً، ولا مخالفة صرف مقابل السعر نفسه، وتغيير السعر يُرى", () => {
  const r = raw();
  r.invoice_heads_raw = r.invoice_heads_raw.map((h) => h.Seq === 9001 ? { ...h, curr: 2, Equa: 1 / 14000, Total: 1400000 } : h);
  r.invoice_lines_changed = r.invoice_lines_changed.map((l) => l.BillSeq === 9001 ? { ...l, Quant: 100, Price: 14000, Equa: 1 / 14000 } : l);
  r.currency_rates = [{ Seq: 1, Curr: 2, Date: "2026-12-01T00:00:00", Equal: 1 / 14000 }];
  const out = scan.runControlScan({ raw: r, manifest, mapping, state: null, nowIso: NOW, fromDay: "2026-11-17" });
  const lines = out.saleLines.filter((l) => l.docKey === "invoice:9001");
  assert.equal(lines[0].currency, "SYP");
  const fact = out.profit.facts.filter((f) => f.kind === "sale").reduce((a, f) => a + f.grossUsd, 0);
  assert.ok(Math.abs(fact - 100) < 0.005, `إجمالي البيع بالدولار ${fact}`); // الفاتورة 8000 خارج النافذة
  assert.equal(out.sales.findings.filter((f) => f.type === "fx_mismatch" && f.classification === "confirmed").length, 0);
  // تغيير صغير في سعر الصرف (14000 → 14050) يغيّر بصمة الوثيقة.
  const doc = (x) => buildControlInputs(x, manifest, { mapping, fromDay: "2026-11-17", nowIso: NOW }).pass.documents.find((d) => d.docKey === "invoice:9001");
  const r2 = JSON.parse(JSON.stringify(r));
  r2.invoice_heads_raw = r2.invoice_heads_raw.map((h) => h.Seq === 9001 ? { ...h, Equa: 1 / 14050 } : h);
  assert.notEqual(globalThis.ozkControlCore.canonicalJson(doc(r).header), globalThis.ozkControlCore.canonicalJson(doc(r2).header));
});

test("دفعة معلّقة: فشل بعد قبول النسخ ⇒ الدورة التالية تعيد إرسالها وتتبنّى حالتها، فلا رقم نسخة لبصمتين؛ والتعارض يوقف النشر", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ctrl-pending-"));
  const stateFile = path.join(dir, "state.json");
  fs.writeFileSync(path.join(dir, "control-apply-enabled.flag"), "");
  const snapOf = (name, r, at) => {
    const snap = path.join(dir, name);
    fs.mkdirSync(snap);
    const queries = {};
    for (const [k, v] of Object.entries(r)) { fs.writeFileSync(path.join(snap, `${k}.json`), JSON.stringify(v)); queries[k] = { rows: v.length }; }
    fs.writeFileSync(path.join(snap, "manifest.json"), JSON.stringify({ ...manifest, finishedAt: at, queries }));
    return snap;
  };
  // قاعدة وهمية تحاكي control_ingest_doc_versions (مكرر/تعارض) وتخزّن الأحداث.
  const db = { versions: new Map(), events: new Map() };
  let failKind = null;
  const factory = async () => async (fn, args) => {
    if (failKind && args.p_kind === failKind) { failKind = null; throw new Error(`rpc ${args.p_kind} failed`); }
    if (args.p_kind === "doc_versions") {
      let conflicts = 0;
      for (const v of args.p_batch.versions) {
        const k = `${v.docKey}|${v.version}`;
        if (db.versions.has(k)) { if (db.versions.get(k) !== v.hash) conflicts += 1; continue; }
        db.versions.set(k, v.hash);
      }
      return { conflicts };
    }
    if (args.p_kind === "audit_events") { for (const e of args.p_batch.events) if (!db.events.has(e.eventKey)) db.events.set(e.eventKey, e); return {}; }
    return {};
  };
  const run = (snap, now) => scan.main(["--snapshot", snap, "--out", path.join(dir, `out-${now.replace(/\W/g, "")}`), "--state-file", stateFile, "--now", now, "--apply"], { rpcFactory: factory });
  process.env.OZK_CONTROL_APPLY = "1";
  try {
    const T1 = "2026-12-17T09:00:00.000Z", T2 = "2026-12-17T09:05:00.000Z", T3 = "2026-12-17T09:10:00.000Z";
    await run(snapOf("s1", raw(), T1), T1);
    // المرور 2: الفاتورة تتغيّر؛ النسخ تُقبل ثم يفشل نداء الأحداث ⇒ الحالة لا تتقدّم والدفعة معلّقة.
    failKind = "audit_events";
    await assert.rejects(run(snapOf("s2", raw({ price: 6 }), T2), T2), /audit_events failed/);
    assert.ok(fs.existsSync(`${stateFile}.pending.json`));
    assert.equal(db.versions.get("invoice:9001|2") !== undefined, true);
    // المرور 3: تغيّرت مرة أخرى قبل الإعادة.
    const s3 = await run(snapOf("s3", raw({ price: 7 }), T3), T3);
    assert.equal(s3.applied, true);
    assert.ok(s3.pendingReplayed && s3.pendingReplayed.audit >= 1);
    assert.equal(fs.existsSync(`${stateFile}.pending.json`), false);
    const inv = [...db.events.values()].filter((e) => e.docKey === "invoice:9001").sort((a, b) => a.toVersion - b.toVersion);
    assert.deepEqual(inv.map((e) => [e.fromVersion, e.toVersion]), [[1, 2], [2, 3]], "الانتقال الوسيط محفوظ");
    for (const e of db.events.values()) assert.equal(db.versions.get(`${e.docKey}|${e.toVersion}`), e.toHash, `toHash يطابق النسخة المخزّنة ${e.docKey}`);
    assert.equal(JSON.parse(fs.readFileSync(stateFile, "utf8")).audit.docs["invoice:9001"].version, 3);
    // تعارض حقيقي (حالة ضائعة): لا أحداث، ولا حفظ حالة.
    const eventsBefore = db.events.size;
    const stateBefore = fs.readFileSync(stateFile, "utf8");
    db.versions.set("invoice:9001|4", "someone-else");
    const T4 = "2026-12-17T09:15:00.000Z";
    await assert.rejects(run(snapOf("s4", raw({ price: 8 }), T4), T4), /doc version conflict/);
    assert.equal(db.events.size, eventsBefore);
    assert.equal(fs.readFileSync(stateFile, "utf8"), stateBefore);
  } finally {
    delete process.env.OZK_CONTROL_APPLY;
  }
});

test("المشروع 2 في الفحص: سجل الأسعار من SellPr1/SellPr2 يُحفظ في الحالة، والبيع تحت المعتمد مخالفة «محتملة» قبل أول رصد ثم «مؤكدة» بعده", () => {
  const fromDay = "2026-11-17";
  const priced = (r) => ({ ...r, items_raw: r.items_raw.map((i) => ({ ...i, SellPr1: 6, SellPr2: 7 })) });
  const s0 = scan.runControlScan({ raw: priced(raw()), manifest, mapping, state: null, nowIso: NOW, fromDay });
  assert.deepEqual(s0.priceState.priceHistory["11"].wholesale, [{ from: "2026-12-17", price: 6 }]);
  assert.equal(s0.priceState.priceObservedSince, NOW);
  const below = s0.sales.findings.find((f) => f.type === "below_approved");
  assert.equal(below.classification, "possible", "بيع 12-16 قبل أول رصد 12-17");
  assert.equal(below.impactUsd, -25);
  // الحالة محفوظة: بيع لاحق بعد بداية السجل يصبح مؤكداً.
  const later = priced(raw());
  later.invoice_heads_raw = later.invoice_heads_raw.map((h) => (h.Seq === 9001 ? { ...h, Date: "2026-12-18T00:00:00" } : h));
  later.invoice_lines_changed = later.invoice_lines_changed.map((l) => (l.BillSeq === 9001 ? { ...l, Date: "2026-12-18T00:00:00" } : l));
  const s1 = scan.runControlScan({ raw: later, manifest, mapping, state: { audit: s0.audit.state, ...s0.priceState }, nowIso: "2026-12-18T09:00:00.000Z", fromDay });
  assert.equal(s1.sales.findings.find((f) => f.type === "below_approved").classification, "confirmed");
  assert.equal(s1.priceState.priceObservedSince, NOW, "بداية السجل لا تتغير");
  assert.deepEqual(s1.priceState.priceHistory["11"].wholesale.length, 1, "لا سجل جديد بلا تغيّر");
});

test("المشروع 3 في الفحص: الأطراف بأرصدتها، والسندات ثم نطاقها، وتنبيه التعهد بعد السحب بلا تكرار ولا تنبيه لقسط أقدم من النافذة", async () => {
  const fromDay = "2026-11-17";
  const res = scan.runControlScan({ raw: raw(), manifest, mapping, state: null, nowIso: NOW, fromDay });
  assert.deepEqual(res.parties.map((p) => [p.partyId, p.kind, p.accountCurrency]), [["501", "customer", "USD"]]);
  const calls = [];
  const rpc = async (_name, args) => {
    calls.push(args.p_kind);
    if (args.p_kind === "promises_pull") {
      return { installments: [
        // قسط 300$ مستحق 2026-12-15، أُنشئ 12-10؛ سند 100$ في 12-16 ⇒ مسدّد جزئياً ومتأخر.
        { id: "41", promiseId: "7", partyId: "501", partyName: "زبون وهمي", currency: "USD", amount: 300, dueDate: "2026-12-15", createdAt: "2026-12-10T08:00:00Z", state: "active", accountCurrency: "USD" },
        // قسط أُنشئ قبل النافذة: لا تنبيه (سنداته قد تكون خارج المقروء).
        { id: "42", promiseId: "8", partyId: "501", partyName: "زبون وهمي", currency: "USD", amount: 50, dueDate: "2026-12-01", createdAt: "2026-10-01T08:00:00Z", state: "active", accountCurrency: "USD" }
      ] };
    }
    return {};
  };
  const sent = await scan.publish(rpc, res);
  assert.equal(sent.parties, 1);
  assert.equal(sent.receipts, 1);
  assert.ok(calls.indexOf("receipts_scope") > calls.indexOf("receipts"));
  assert.ok(calls.indexOf("promise_alerts") > calls.indexOf("promises_pull"));
  const alerts = await scan.promiseAlerts(rpc, res);
  assert.deepEqual(alerts.map((a) => a.dedupeKey), ["promise:41:overdue"]);
  assert.match(alerts[0].dedupeKey, /^promise:[0-9]+:(due_today|overdue|not_kept)$/);
  // مرور ناقص: لا سحب ولا تنبيه.
  const before = calls.length;
  assert.deepEqual(await scan.promiseAlerts(rpc, { ...res, complete: false }), []);
  assert.equal(calls.length, before);
});

test("المشروع 3: قسط قديم سُدّد بسند خرج من النافذة لا يسحب سند قسط أحدث (تاريخ السندات من القاعدة + حد التغطية)", async () => {
  const fromDay = "2026-11-17";
  const res = scan.runControlScan({ raw: raw(), manifest, mapping, state: null, nowIso: NOW, fromDay }); // سند 100$ في 12-16
  const inst = [
    // أيلول: 100$ سُدّد في وقته بسند 09-14 (خارج النافذة، محفوظ في القاعدة).
    { id: "51", promiseId: "9", partyId: "501", partyName: "زبون وهمي", currency: "USD", amount: 100, dueDate: "2026-09-15", createdAt: "2026-09-01T08:00:00Z", state: "active", accountCurrency: "USD" },
    // كانون الأول: 100$ مستحق 12-10، سُدّد بسند 12-16 داخل النافذة.
    { id: "52", promiseId: "10", partyId: "501", partyName: "زبون وهمي", currency: "USD", amount: 100, dueDate: "2026-12-10", createdAt: "2026-12-01T08:00:00Z", state: "active", accountCurrency: "USD" }
  ];
  const seen = [];
  const withHistory = async (_n, args) => {
    seen.push(args.p_batch);
    return { installments: inst, receiptsSince: "2026-08-01", receipts: [
      { receiptKey: "voucher:old:1", partyId: "501", date: "2026-09-14", currency: "USD", amount: 100, amountUsd: 100, posted: true },
      // سند داخل النافذة من القاعدة يُهمل: مرجع النافذة هو المرور نفسه.
      { receiptKey: "voucher:dup:2", partyId: "501", date: "2026-12-16", currency: "USD", amount: 999, amountUsd: 999, posted: true }
    ] };
  };
  assert.deepEqual(await scan.promiseAlerts(withHistory, res), [], "قسط كانون الأول مسدّد، لا تنبيه زائف");
  assert.equal(seen[0].beforeDay, fromDay);
  // بلا تاريخ محفوظ: القسط الأقدم من التغطية يُستبعد من التقييم بدل أن يسرق سند الأحدث.
  const noHistory = async () => ({ installments: inst });
  assert.deepEqual(await scan.promiseAlerts(noHistory, res), []);
  // والقسط الأحدث غير المسدّد فعلاً ما زال يُنبَّه عليه.
  const unpaid = async () => ({ installments: [inst[0], { ...inst[1], amount: 300 }], receiptsSince: "2026-08-01", receipts: [
    { receiptKey: "voucher:old:1", partyId: "501", date: "2026-09-14", currency: "USD", amount: 100, amountUsd: 100, posted: true }] });
  assert.deepEqual((await scan.promiseAlerts(unpaid, res)).map((a) => a.dedupeKey), ["promise:52:overdue"]);
});

test("المشروع 4 في الفحص: أرصدة الصناديق بعملتها، ولقطة التوقع وتنبيه العجز بعد السحب؛ صندوق بلا رصيد ⇒ لا تنبيه", async () => {
  const fromDay = "2026-11-17";
  const withBoxes = (r, tot = true) => ({ ...r, accounts_raw: [
    ...r.accounts_raw.filter((a) => a.Seq !== 132),
    { Seq: 132, Num: "132", Name1: "صندوق وهمي", Master: 7, SubCount: 0, Acur: 0, ...(tot ? { Tot1: 1500, Tot2: 500 } : {}) },
    { Seq: 135, Num: "135", Name1: "صندوق ليرة وهمي", Master: 7, SubCount: 0, Acur: 2, Tot1: 100, Tot2: 0, CTot1: 2000000, CTot2: 500000 },
    { Seq: 4113, Num: "4113", Name1: "فروقات وهمية", Master: 7, SubCount: 0, Acur: 0, Tot1: 5, Tot2: 0 }
  ] });
  const res = scan.runControlScan({ raw: withBoxes(raw()), manifest, mapping, state: null, nowIso: NOW, fromDay });
  assert.deepEqual(res.cashBoxes.map((b) => [b.code, b.currency, b.balance]), [["132", "USD", 1000], ["135", "SYP", 1500000]]);
  const calls = [];
  const rpc = async (_n, args) => {
    calls.push(args);
    if (args.p_kind === "cash_pull") {
      return { items: [{ id: 1, kind: "supplier_due", currency: "USD", amount: 1600, date: "2026-12-20", status: "confirmed" }], safety: { USD: 100, SYP: 0 }, receivables: [], collections: [], suppliers: [], collectionWindowDays: 60 };
    }
    return {};
  };
  await scan.publish(rpc, res);
  const kinds = calls.map((c) => c.p_kind);
  assert.ok(kinds.includes("cash_boxes"));
  const snap = calls.find((c) => c.p_kind === "cash_snapshot");
  assert.equal(snap.p_batch.madeOn, "2026-12-17");
  assert.equal(snap.p_batch.rows.length, 120); // 60 يوماً × عملتان
  const al = calls.find((c) => c.p_kind === "cash_alerts");
  assert.deepEqual(al.p_batch.alerts.map((a) => a.dedupeKey), ["cash:USD:shortage:2026-12-20"]);
  // صندوق بلا رصيد مقروء ⇒ التوقع غير مكتمل ⇒ لقطة بلا تنبيه.
  const res2 = scan.runControlScan({ raw: withBoxes(raw(), false), manifest, mapping, state: null, nowIso: NOW, fromDay });
  const out = await scan.cashForecast(rpc, res2, null);
  assert.equal(out.forecast.complete, false);
  assert.deepEqual(out.alerts, []);
});

test("تقييم فاشل لا يمسح شيئاً: مبيعات too_many_lines ⇒ لا sales_findings ولا sales_scope؛ تعهدات غير صالحة ⇒ لا لقطة سيولة", async () => {
  const fromDay = "2026-11-17";
  const res = scan.runControlScan({ raw: raw(), manifest, mapping, state: null, nowIso: NOW, fromDay, options: { sales: { tolerances: { maxLines: 0 } } } });
  assert.equal(res.complete, true);
  assert.equal(res.sales.ok, false);
  const calls = [];
  const sent = await scan.publish(async (_n, a) => { calls.push(a.p_kind); return {}; }, res);
  assert.ok(!calls.includes("sales_findings") && !calls.includes("sales_scope"), calls.join(","));
  assert.equal(sent.salesError, "too_many_lines");
  // تعهد غير صالح (مبلغ صفر) ⇒ evaluate.ok=false ⇒ لا لقطة سيولة «مكتملة» بلا وارد التعهدات.
  const withBox = { ...raw(), accounts_raw: [...raw().accounts_raw.filter((a) => a.Seq !== 132), { Seq: 132, Num: "132", Name1: "صندوق وهمي", Master: 7, SubCount: 0, Acur: 0, Tot1: 1500, Tot2: 500 }] };
  const res2 = scan.runControlScan({ raw: withBox, manifest, mapping, state: null, nowIso: NOW, fromDay });
  assert.ok(res2.cashBoxes.length > 0);
  const calls2 = [];
  const sent2 = await scan.publish(async (_n, a) => {
    calls2.push(a.p_kind);
    if (a.p_kind === "promises_pull") return { installments: [{ id: "1", promiseId: "1", partyId: "501", currency: "USD", amount: 0, dueDate: "2026-12-20", createdAt: "2026-12-16T10:00:00Z", state: "active" }], receiptsSince: "2026-11-17", receipts: [] };
    if (a.p_kind === "cash_pull") return { items: [], safety: { USD: 0, SYP: 0 }, receivables: [], collections: [], suppliers: [], collectionWindowDays: 60 };
    return {};
  }, res2);
  assert.ok(sent2.promisesError && sent2.promisesError.includes("INVALID_INSTALLMENT"));
  assert.ok(!calls2.includes("cash_snapshot") && !calls2.includes("cash_alerts"), calls2.join(","));
});

test("المشروع 5 في الفحص: حقائق الربحية من أسطر الفاتورة (بيع ومرتجع منفصلان) ثم نطاقها بعد الإرسال", async () => {
  const res = scan.runControlScan({ raw: raw(), manifest, mapping, state: null, nowIso: NOW, fromDay: "2026-11-17" });
  assert.ok(res.profit && Array.isArray(res.profit.facts));
  const kinds = res.profit.facts.map((f) => f.kind).sort();
  assert.deepEqual(kinds, ["sale", "sale_return"]);
  const sale = res.profit.facts.find((f) => f.kind === "sale");
  assert.equal(sale.grossUsd, 275);
  assert.equal(sale.cogsUsd, 205);
  const ret = res.profit.facts.find((f) => f.kind === "sale_return");
  assert.ok(ret.grossUsd < 0);
  const calls = [];
  await scan.publish(async (_n, a) => { calls.push(a.p_kind); return {}; }, res);
  assert.ok(calls.indexOf("profit_scope") > calls.indexOf("profit_facts"));
  // مرور incremental: الحقائق مجمّعة والقاعدة تستبدل المفتاح ⇒ لا نشر حقائق ولا نطاق من مرور ناقص.
  const inc = scan.runControlScan({ raw: raw(), manifest: { ...manifest, profile: "incremental" }, mapping, state: null, nowIso: NOW, fromDay: "2026-11-17" });
  assert.equal(inc.complete, false);
  const incCalls = [];
  const sent = await scan.publish(async (_n, a) => { incCalls.push(a.p_kind); return {}; }, inc);
  assert.equal(sent.profit, 0);
  assert.ok(!incCalls.includes("profit_facts") && !incCalls.includes("profit_scope"));
});

test("التفعيل التدريجي --domains: السجل إلزامي، كل مجال لا يُنشر إلا إن طُلب، والسيولة تحتاج التحصيل", async () => {
  assert.deepEqual([...scan.parseDomains(undefined)], scan.ALL_DOMAINS);
  assert.deepEqual([...scan.parseDomains("all")], scan.ALL_DOMAINS);
  assert.deepEqual([...scan.parseDomains("sales")].sort(), ["audit", "sales"]);
  assert.throws(() => scan.parseDomains("audit,salez"), /unknown domain/);
  assert.throws(() => scan.parseDomains("cash"), /cash needs collections/);
  const withBox = { ...raw(), accounts_raw: [...raw().accounts_raw.filter((a) => a.Seq !== 132), { Seq: 132, Num: "132", Name1: "صندوق وهمي", Master: 7, SubCount: 0, Acur: 0, Tot1: 1500, Tot2: 500 }] };
  const res = scan.runControlScan({ raw: withBox, manifest, mapping, state: null, nowIso: NOW, fromDay: "2026-11-17" });
  const run = async (domains) => {
    const calls = [];
    const sent = await scan.publish(async (_n, a) => {
      calls.push(a.p_kind);
      if (a.p_kind === "promises_pull") return { installments: [], receipts: [] };
      if (a.p_kind === "cash_pull") return { items: [], safety: { USD: 0, SYP: 0 }, receivables: [], collections: [], suppliers: [], collectionWindowDays: 60 };
      return {};
    }, res, { domains });
    return { calls, sent };
  };
  const auditOnly = await run("audit");
  assert.deepEqual(auditOnly.sent.domains, ["audit"]);
  assert.ok(auditOnly.calls.length > 0 && auditOnly.calls.every((k) => k === "doc_versions" || k === "audit_events"), auditOnly.calls.join(","));
  const sales = await run("audit,sales");
  assert.ok(sales.calls.includes("sales_scope"));
  assert.ok(!sales.calls.some((k) => /^(profit_|parties|receipts|promise|cash_)/.test(k)), sales.calls.join(","));
  const coll = await run("collections");
  assert.ok(coll.calls.includes("receipts_scope") && coll.calls.includes("parties") && coll.calls.includes("promises_pull"));
  assert.ok(!coll.calls.some((k) => /^(sales_|profit_|cash_)/.test(k)), coll.calls.join(","));
  const all = await run(undefined);
  assert.ok(["sales_scope", "profit_scope", "receipts_scope", "cash_boxes", "cash_pull"].every((k) => all.calls.includes(k)), all.calls.join(","));
});

test("--domains غير صالح يوقف الأداة قبل أي قراءة أو إرسال", async () => {
  await assert.rejects(() => scan.main(["--snapshot", "/nonexistent", "--out", os.tmpdir(), "--domains", "cash"], { rpcFactory: async () => { throw new Error("rpc must not be created"); } }), /cash needs collections/);
});
