import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
const require = createRequire(import.meta.url);
const { createDirectReceiptSender, buildReceiptRequest, readReceiptBytes, assertReceiptModel, fileRedirectedRun } = require("../workers/receipt-direct-ssh.js");
const { createRemoteReceiptDispatch } = require("../workers/edari-autoprint.js");

const CFG = { mode: "remote", remoteHost: "100.64.0.9", remoteUser: "ozk-reprint-svc", remotePort: 22, remoteKeyPath: "C:\\k\\id", remoteKnownHostsPath: "C:\\k\\kh", remoteExpectedHostName: "OZKUSER", remoteTimeoutSeconds: 30 };
const RID = "11111111-2222-3333-4444-555555555555";
const MODEL = { InvoiceNumber: 7336, Lines: [{ Name: "مادة", Qty: 1 }], NetTotal: 12.5 };
const ENV = { COMPUTERNAME: "OZK2026", USERNAME: "LOQ" };

function rootDir(cfg = CFG) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cashier-direct-"));
  fs.writeFileSync(path.join(dir, "config.json"), "\uFEFF" + JSON.stringify(cfg));
  return dir;
}
function artifact(model = MODEL, bom = false) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rcpt-")), "r.json");
  fs.writeFileSync(f, (bom ? "\uFEFF" : "") + JSON.stringify(model));
  return f;
}
const logLines = (root) => fs.readFileSync(path.join(root, "logs", "manual-reprints.jsonl"), "utf8").trim().split(/\r?\n/).map((l) => JSON.parse(l));
// ssh وهمي: handler(command, input) ⇒ نص stdout أو {error}.
function fakeRun(handler, calls = []) {
  return (exe, args, input, timeout) => {
    const command = args[args.length - 1];
    calls.push({ exe, args, command, input, timeout });
    const out = handler(command, input);
    if (out && out.error) return { error: out.error, stdout: "" };
    return { stdout: out || "", error: null };
  };
}

test("الطلب: الأمر نفسه لـSendReceipt (البصمة والطول على بايتات UTF-8 بلا BOM)", () => {
  const f = artifact(MODEL, true);
  const { text, bytes } = readReceiptBytes(f);
  assert.equal(text.charCodeAt(0), "{".charCodeAt(0), "BOM محذوف");
  const req = buildReceiptRequest(RID.toUpperCase(), text, bytes, "OZK2026");
  const sha = crypto.createHash("sha256").update(Buffer.from(JSON.stringify(MODEL), "utf8")).digest("hex");
  assert.equal(req.command, `receipt ${RID} OZK2026 ${sha} ${Buffer.byteLength(JSON.stringify(MODEL))}`);
  assert.equal(req.number, 7336);
});

test("نموذج الإيصال: نفس شروط Assert-CashierReceiptModel", () => {
  assert.equal(assertReceiptModel(MODEL), 7336);
  assert.equal(assertReceiptModel({ ...MODEL, InvoiceNumber: "42", NetTotal: "-1.5e2" }), 42);
  for (const bad of [null, [], { Lines: [1], NetTotal: 1 }, { ...MODEL, InvoiceNumber: 0 }, { ...MODEL, InvoiceNumber: "x" }, { ...MODEL, Lines: [] }, { ...MODEL, NetTotal: "abc" }]) {
    assert.throws(() => assertReceiptModel(bad));
  }
});

test("الإرسال: ssh واحد بالأمر والحمولة على stdin (بلا -n)، والرد يُعاد مع التوقيت ويُسجَّل", () => {
  const root = rootDir();
  const calls = [];
  const run = fakeRun(() => JSON.stringify({ Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER", Timing: { renderMs: 400 } }), calls);
  let t = 1000;
  const s = createDirectReceiptSender(root, { exec: run, env: ENV, sshPath: "C:\\ssh.exe", clock: () => (t += 50) });
  const f = artifact();
  const r = s.send(f, RID);
  assert.equal(r.Status, "sent");
  assert.equal(r.Confirmation, "spooler_completed");
  assert.equal(r.Timing.renderMs, 400);
  assert.equal(r.Timing.sshRoundTripMs, 50);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, "C:\\ssh.exe");
  assert.ok(!calls[0].args.includes("-n"), "الحمولة على stdin");
  assert.ok(calls[0].args.includes("StrictHostKeyChecking=yes") && calls[0].args.includes("BatchMode=yes"));
  assert.ok(calls[0].args.includes("ozk-reprint-svc@100.64.0.9"));
  assert.ok(calls[0].command.startsWith(`receipt ${RID} OZK2026 `));
  assert.deepEqual(calls[0].input, fs.readFileSync(f));
  assert.equal(calls[0].timeout, 30000);
  const [entry] = logLines(root);
  assert.equal(entry.event, "remote_sent");
  assert.equal(entry.confirmation, "spooler_completed");
  assert.equal(entry.invoiceNumber, 7336);
  assert.equal(entry.target, "OZKUSER");
  assert.equal(entry.kind, "edari_receipt");
  assert.equal(entry.host, "OZK2026");
});

test("الإرسال: رد من جهاز غير متوقع ⇒ wrong_host ولا يُعتمد ولا سؤال ثانٍ", () => {
  const root = rootDir();
  const calls = [];
  const s = createDirectReceiptSender(root, { exec: fakeRun(() => JSON.stringify({ Status: "sent", Confirmation: "spooler_completed", Host: "EVIL" }), calls), env: ENV, sshPath: "ssh" });
  assert.equal(s.send(artifact(), RID).Status, "wrong_host");
  assert.equal(calls.length, 1);
});

test("الإرسال: لا رد مفهوم ⇒ سؤال status عن المعرّف نفسه بـ-n", () => {
  const cases = [
    [{ Status: "not_received", Host: "OZKUSER" }, "not_received"],
    [{ Status: "in_progress", Host: "OZKUSER" }, "unknown"],
    [{ Status: "not_received", Host: "EVIL" }, "unknown"],
    [null, "unknown"],
    [{ error: new Error("ETIMEDOUT") }, "unknown"],
    [{ Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER" }, "sent"],
  ];
  for (const [probe, expected] of cases) {
    const root = rootDir();
    const calls = [];
    const run = fakeRun((command) => {
      if (command.startsWith("receipt ")) return "garbage, no json";
      if (probe && probe.error) return probe;
      return probe ? JSON.stringify(probe) : "";
    }, calls);
    const r = createDirectReceiptSender(root, { exec: run, env: ENV, sshPath: "ssh" }).send(artifact(), RID);
    assert.equal(r.Status, expected, JSON.stringify(probe));
    assert.equal(calls.length, 2);
    assert.equal(calls[1].command, `status ${RID}`);
    assert.ok(calls[1].args.includes("-n"));
    assert.equal(logLines(root)[0].event, `remote_${expected}`);
  }
});

test("الإرسال: نموذج غير صالح أو ملف بترميز تالف ⇒ يرمي قبل أي ssh", () => {
  const root = rootDir();
  const run = () => assert.fail("لا اتصال");
  const s = createDirectReceiptSender(root, { exec: run, env: ENV, sshPath: "ssh" });
  assert.throws(() => s.send(artifact({ ...MODEL, Lines: [] }), RID));
  const bad = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "rcpt-")), "bad.json");
  fs.writeFileSync(bad, Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));
  assert.throws(() => s.send(bad, RID));
  assert.throws(() => s.send(artifact(), "not-a-guid"));
  assert.throws(() => createDirectReceiptSender(rootDir(), { exec: run, env: { USERNAME: "x" }, sshPath: "ssh" }).send(artifact(), RID), /requester host/);
});

test("الإنشاء: إعداد محلي أو مفقود ⇒ يرمي (المتصل يعود للمسار القديم)", () => {
  assert.throws(() => createDirectReceiptSender(rootDir({ ...CFG, mode: "local" }), { env: ENV, sshPath: "ssh" }));
  assert.throws(() => createDirectReceiptSender(path.join(os.tmpdir(), "no-such-root-xyz"), { env: ENV, sshPath: "ssh" }));
});

const okReply = { Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER", Timing: { sshRoundTripMs: 3000 } };
const psRun = (counter) => () => { counter.n += 1; return { status: 0, stdout: JSON.stringify({ Status: "sent", Confirmation: "spooler_completed", Host: "OZK2026" }) }; };

test("الإرسال التلقائي: directSsh=true ⇒ بلا PowerShell، والتوقيت يحمل viaDirectSsh", async () => {
  const ps = { n: 0 };
  const d = createRemoteReceiptDispatch({ directSsh: true, cashierRoot: "C:\\R" }, psRun(ps), null, () => ({ send: () => okReply }));
  const r = await d(artifact(), { key: "edari:7", attempt: 1 });
  assert.equal(r.confirmation, "spooler_completed");
  assert.equal(r.timing.viaDirectSsh, true);
  assert.equal(ps.n, 0);
  assert.deepEqual(d.directStats(), { sends: 1, fallbacks: 0 });
});

test("الإرسال التلقائي: بلا directSsh أو تعذّر الإنشاء أو رمي قبل الاتصال ⇒ PowerShell كما كان", async () => {
  for (const [rcfg, factory] of [
    [{}, () => assert.fail("لا مسار مباشر")],
    [{ directSsh: "yes" }, () => assert.fail("true فقط")],
    [{ directSsh: true }, () => { throw new Error("no config"); }],
    [{ directSsh: true }, () => ({ send: () => { throw new Error("bad model"); } })],
  ]) {
    const ps = { n: 0 };
    const d = createRemoteReceiptDispatch(rcfg, psRun(ps), null, factory);
    const r = await d(artifact(), { key: "edari:7", attempt: 1 });
    assert.equal(r.confirmation, "spooler_completed");
    assert.equal(ps.n, 1, JSON.stringify(rcfg));
  }
});

test("الإرسال التلقائي: رد المسار المباشر يُحكم بالقواعد نفسها، ولا مسار ثانٍ بعد الإرسال", async () => {
  const noPs = () => assert.fail("لا PowerShell بعد إرسال فعلي");
  const cases = [
    [{ Status: "not_received", Message: "x", Host: "OZKUSER" }, false],
    [{ Status: "agent_unavailable", Host: "OZKUSER" }, false],
    [{ Status: "sent", Confirmation: "printer_error", Host: "OZKUSER" }, true],
    [{ Status: "unknown" }, true],
    [{ Status: "wrong_host" }, true],
  ];
  for (const [reply, inDoubt] of cases) {
    const d = createRemoteReceiptDispatch({ directSsh: true }, noPs, null, () => ({ send: () => reply }));
    await assert.rejects(d(artifact(), { key: "edari:7", attempt: 1 }), (e) => e.inDoubt === inDoubt && typeof e.requestId === "string");
  }
});

test("التشغيل بملفات: الإدخال من ملف والإخراج إلى ملف، والملفات المؤقتة تُحذف", () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "redir-"));
  let seen = null;
  const spawnSync = (exe, args, opts) => {
    assert.equal(opts.stdio.length, 3);
    for (const fd of opts.stdio) assert.equal(typeof fd, "number", "واصفات ملفات لا أنابيب");
    seen = fs.readFileSync(opts.stdio[0]).toString("utf8");
    fs.writeSync(opts.stdio[1], '{"Status":"sent"}\n');
    return { status: 0 };
  };
  const r = fileRedirectedRun("ssh", ["x"], Buffer.from("payload"), 1000, { spawnSync, tmpDir });
  assert.equal(seen, "payload");
  assert.equal(r.stdout.trim(), '{"Status":"sent"}');
  assert.deepEqual(fs.readdirSync(tmpDir), [], "لا ملفات مؤقتة باقية");
  assert.throws(() => fileRedirectedRun("ssh", [], Buffer.from("x"), 1000, { spawnSync: () => { throw new Error("boom"); }, tmpDir }), /boom/);
  assert.deepEqual(fs.readdirSync(tmpDir), [], "تنظيف حتى عند الخطأ");
});
