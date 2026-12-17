import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import crypto from "node:crypto";
const require = createRequire(import.meta.url);
const { createReceiptStream, StreamError, sshArgs } = require("../workers/receipt-stream-client.js");
const { createRemoteReceiptDispatch, streamOptionsFrom } = require("../workers/edari-autoprint.js");

const CFG = { mode: "remote", remoteHost: "100.64.0.9", remoteUser: "OZKKH", remotePort: 22, remoteKeyPath: "C:\\k\\id", remoteKnownHostsPath: "C:\\k\\kh", remoteExpectedHostName: "OZKUSER", remoteTimeoutSeconds: 30 };
const RID = "11111111-2222-3333-4444-555555555555";

// ssh وهمي: يرد بالتحية، ثم يقرأ الإطارات ويردّ بحسب handler(frame).
function fakeSsh({ hello = { Status: "stream_ready", Host: "OZKUSER" }, handler, spawned = [] }) {
  return (exe, args) => {
    const child = new EventEmitter();
    child.stdin = new PassThrough();
    child.stdout = new PassThrough();
    child.kill = () => { child.stdout.end(); child.emit("close", 0); };
    spawned.push({ exe, args, child });
    let acc = Buffer.alloc(0);
    child.stdin.on("data", (d) => {
      acc = Buffer.concat([acc, d]);
      for (;;) {
        const nl = acc.indexOf(10);
        if (nl < 0) return;
        const m = /^receipt (\S+) (\S+) ([0-9a-f]{64}) (\d+)$/.exec(acc.slice(0, nl).toString("ascii"));
        assert.ok(m, "header format");
        const len = Number(m[4]);
        if (acc.length < nl + 1 + len) return;
        const payload = acc.slice(nl + 1, nl + 1 + len);
        assert.equal(crypto.createHash("sha256").update(payload).digest("hex"), m[3]);
        acc = acc.slice(nl + 1 + len);
        const r = handler ? handler({ id: m[1], payload }) : null;
        if (r) child.stdout.write(JSON.stringify(r) + "\n");
      }
    });
    if (hello) setImmediate(() => child.stdout.write(JSON.stringify(hello) + "\n"));
    return child;
  };
}

test("القناة: تحية ثم إرسالان على اتصال واحد", async () => {
  const spawned = [];
  const s = createReceiptStream(CFG, { sshPath: "ssh", spawn: fakeSsh({ spawned, handler: () => ({ Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER" }) }), requestedFrom: "OZK2026" });
  const a = await s.send({ requestId: RID, payload: Buffer.from('{"a":1}') });
  const b = await s.send({ requestId: RID.replace("1111", "2222"), payload: Buffer.from('{"b":2}') });
  assert.equal(a.Confirmation, "spooler_completed");
  assert.equal(b.Status, "sent");
  assert.equal(spawned.length, 1, "ssh واحد فقط");
  assert.deepEqual(spawned[0].args.slice(-2), ["OZKKH@100.64.0.9", "stream"]);
  assert.ok(spawned[0].args.includes("StrictHostKeyChecking=yes") && spawned[0].args.includes("BatchMode=yes"));
  s.close();
});

test("القناة: تحية من جهاز غير متوقع أو بلا تحية ⇒ فشل قبل أي كتابة (connect)", async () => {
  const wrong = createReceiptStream(CFG, { sshPath: "ssh", spawn: fakeSsh({ hello: { Status: "stream_ready", Host: "OTHER" }, handler: () => assert.fail("لا إرسال") }) });
  await assert.rejects(wrong.send({ requestId: RID, payload: Buffer.from("{}") }), (e) => e instanceof StreamError && e.phase === "connect");
  const silent = createReceiptStream(CFG, { sshPath: "ssh", connectTimeoutMs: 60, spawn: fakeSsh({ hello: null, handler: () => assert.fail("لا إرسال") }) });
  await assert.rejects(silent.send({ requestId: RID, payload: Buffer.from("{}") }), (e) => e.phase === "connect");
  const noSsh = createReceiptStream(CFG, { spawn: () => assert.fail("x"), sshPath: null });
  // بلا ssh.exe على هذا النظام ⇒ connect
  await assert.rejects(noSsh.send({ requestId: RID, payload: Buffer.from("{}") }), (e) => e.phase === "connect");
});

test("القناة: لا رد بعد الكتابة ⇒ written (غير مؤكد) وتُغلق القناة", async () => {
  const spawned = [];
  const s = createReceiptStream(CFG, { sshPath: "ssh", replyTimeoutMs: 80, spawn: fakeSsh({ spawned, handler: () => null }) });
  await assert.rejects(s.send({ requestId: RID, payload: Buffer.from("{}") }), (e) => e.phase === "written");
  assert.equal(s.isOpen(), false);
});

test("القناة: رد من جهاز آخر ⇒ written ولا يُعتمد", async () => {
  const s = createReceiptStream(CFG, { sshPath: "ssh", spawn: fakeSsh({ handler: () => ({ Status: "sent", Confirmation: "spooler_completed", Host: "EVIL" }) }) });
  await assert.rejects(s.send({ requestId: RID, payload: Buffer.from("{}") }), (e) => e.phase === "written" && e.reason === "wrong_host");
});

test("القناة: معرّف أو حجم غير صالح لا يكتب شيئاً", async () => {
  const s = createReceiptStream(CFG, { sshPath: "ssh", spawn: () => assert.fail("لا اتصال") });
  await assert.rejects(s.send({ requestId: "x", payload: Buffer.from("{}") }), (e) => e.phase === "connect");
  await assert.rejects(s.send({ requestId: RID, payload: Buffer.alloc(0) }), (e) => e.phase === "connect");
});

test("الإعداد البعيد: يرفض الوضع المحلي وأسماء مشوّهة", () => {
  assert.throws(() => createReceiptStream({ ...CFG, mode: "local" }), /mode must be remote/);
  assert.throws(() => createReceiptStream({ ...CFG, remoteHost: "a b" }), /remoteHost/);
  for (const bad of [null, undefined, "x", 5]) assert.throws(() => createReceiptStream(bad), /mode must be remote/);
  assert.ok(createReceiptStream(CFG));
  assert.throws(() => createReceiptStream({ ...CFG, remotePort: 70000 }), /remotePort/);
  assert.ok(sshArgs({ ...CFG, remotePort: 22 }).includes("-T"));
});

const fakeReply = (reply) => ({ send: async () => reply, warm: async () => {}, close() {}, isOpen: () => true });
const noRun = () => assert.fail("المسار الفردي لا يجب أن يعمل");
const art = () => { const f = `${process.env.TMPDIR || "/tmp"}/rcpt-${Math.random().toString(16).slice(2)}.json`; require("node:fs").writeFileSync(f, '{"x":1}'); return f; };

test("الإرسال: القناة تنجح ⇒ بلا PowerShell", async () => {
  const d = createRemoteReceiptDispatch({}, noRun, () => fakeReply({ Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER", Timing: { renderMs: 5 } }));
  const r = await d(art(), { key: "edari:7", attempt: 1 });
  assert.equal(r.confirmation, "spooler_completed");
  assert.equal(r.timing.viaStream, true);
  assert.equal(r.timing.renderMs, 5);
});

test("الإرسال: فشل اتصال القناة قبل الكتابة ⇒ يعود للمسار الفردي بالمعرّف نفسه", async () => {
  let runCalls = 0;
  const streamer = { send: async () => { throw new StreamError("down", "connect", "hello_failed"); }, warm: async () => {}, close() {}, isOpen: () => false };
  const run = () => { runCalls += 1; return { status: 0, stdout: JSON.stringify({ Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER" }) }; };
  const d = createRemoteReceiptDispatch({}, run, () => streamer);
  const r = await d(art(), { key: "edari:7", attempt: 1 });
  assert.equal(runCalls, 1);
  assert.equal(r.confirmation, "spooler_completed");
  assert.equal(d.streamStats().fallbacks, 1);
});

const cashierRoot = () => {
  const fs = require("node:fs");
  const dir = fs.mkdtempSync(`${process.env.TMPDIR || "/tmp"}/cashier-`);
  fs.writeFileSync(`${dir}/config.json`, JSON.stringify({ ...CFG }));
  return dir;
};
const writtenFail = () => ({ send: async () => { throw new StreamError("no reply", "written", "timeout"); }, warm: async () => {}, close() {}, isOpen: () => false });

test("الإرسال: انقطاع بعد الكتابة وجهاز الطابعة لا يؤكد عدم الوصول ⇒ in_doubt بلا إرسال ثانٍ", async () => {
  for (const status of ["in_progress", "sent", "unknown", null]) {
    const calls = [];
    const run = (exe, args) => { calls.push(args[args.indexOf("-Mode") + 1]); return { status: 0, stdout: status ? JSON.stringify({ Status: status, Host: "OZKUSER" }) : "" }; };
    const d = createRemoteReceiptDispatch({ cashierRoot: cashierRoot() }, run, () => writtenFail());
    await assert.rejects(d(art(), { key: "edari:7", attempt: 1 }), (e) => e.inDoubt === true && e.reason === "stream_unconfirmed");
    assert.deepEqual(calls, ["Status"], `status ${status}: سؤال فقط، لا SendReceipt`);
  }
  const err = createRemoteReceiptDispatch({ cashierRoot: cashierRoot() }, () => ({ error: new Error("ETIMEDOUT"), stdout: "" }), () => writtenFail());
  await assert.rejects(err(art(), { key: "edari:7", attempt: 1 }), (e) => e.inDoubt === true);
  // not_received من جهاز غير المتوقع لا يكفي
  const wrong = createRemoteReceiptDispatch({ cashierRoot: cashierRoot() }, (exe, args) => (args.includes("Status") ? { status: 0, stdout: JSON.stringify({ Status: "not_received", Host: "EVIL" }) } : assert.fail("لا SendReceipt")), () => writtenFail());
  await assert.rejects(wrong(art(), { key: "edari:7", attempt: 1 }), (e) => e.inDoubt === true);
  // بلا إعداد أداة الكاشير (الجهاز المتوقع مجهول) ⇒ غير مؤكد
  const noCfg = createRemoteReceiptDispatch({}, () => ({ status: 0, stdout: JSON.stringify({ Status: "not_received", Host: "OZKUSER" }) }), () => writtenFail());
  await assert.rejects(noCfg(art(), { key: "edari:7", attempt: 1 }), (e) => e.inDoubt === true);
});

test("الإرسال: انقطاع بعد الكتابة وجهاز الطابعة يؤكد not_received ⇒ المسار الفردي بالمعرّف نفسه", async () => {
  const calls = [];
  const run = (exe, args) => {
    const mode = args[args.indexOf("-Mode") + 1];
    calls.push({ mode, id: args[args.indexOf("-RequestId") + 1] });
    if (mode === "Status") return { status: 0, stdout: JSON.stringify({ Status: "not_received", Host: "OZKUSER" }) };
    return { status: 0, stdout: JSON.stringify({ Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER" }) };
  };
  const d = createRemoteReceiptDispatch({ cashierRoot: cashierRoot() }, run, () => writtenFail());
  const r = await d(art(), { key: "edari:7", attempt: 1 });
  assert.equal(r.confirmation, "spooler_completed");
  assert.deepEqual(calls.map((c) => c.mode), ["Status", "SendReceipt"]);
  assert.equal(calls[0].id, calls[1].id, "المعرّف نفسه: وصول الإطار القديم متأخراً يُرفض كمكرر");
  assert.deepEqual(d.streamStats().recoveries, 1);
});

test("القناة: بعد تعثّر تبرد ⇒ الإرسال التالي يفشل فوراً قبل أي ssh (connect/cooldown)، ثم تعود بعد المدة", async () => {
  let t = 1000;
  const spawned = [];
  const s = createReceiptStream(CFG, { sshPath: "ssh", connectTimeoutMs: 40, cooldownMs: 5000, now: () => t, spawn: fakeSsh({ hello: null, spawned }) });
  await assert.rejects(s.send({ requestId: RID, payload: Buffer.from("{}") }), (e) => e.reason === "hello_failed");
  assert.equal(spawned.length, 1);
  assert.equal(s.coolingDown(), true);
  await assert.rejects(s.send({ requestId: RID, payload: Buffer.from("{}") }), (e) => e.phase === "connect" && e.reason === "cooldown");
  assert.equal(spawned.length, 1, "لا ssh جديد أثناء التبريد");
  t += 5001;
  await assert.rejects(s.send({ requestId: RID, payload: Buffer.from("{}") }), (e) => e.reason === "hello_failed");
  assert.equal(spawned.length, 2, "يُجرَّب من جديد بعد التبريد");
});

test("القناة: انقطاع بعد الكتابة يبرّدها أيضاً", async () => {
  const s = createReceiptStream(CFG, { sshPath: "ssh", replyTimeoutMs: 40, spawn: fakeSsh({ handler: () => null }) });
  await assert.rejects(s.send({ requestId: RID, payload: Buffer.from("{}") }), (e) => e.phase === "written");
  await assert.rejects(s.send({ requestId: RID, payload: Buffer.from("{}") }), (e) => e.reason === "cooldown");
});

test("الإرسال: رفض مؤكد قبل الطابور من الخادم ⇒ ليس in_doubt؛ وردّ غير مؤكد ⇒ in_doubt", async () => {
  const d1 = createRemoteReceiptDispatch({}, noRun, () => fakeReply({ Status: "agent_unavailable", Message: "x" }));
  await assert.rejects(d1(art(), { key: "edari:7", attempt: 1 }), (e) => e.inDoubt === false);
  const d2 = createRemoteReceiptDispatch({}, noRun, () => fakeReply({ Status: "sent", Confirmation: "printer_error" }));
  await assert.rejects(d2(art(), { key: "edari:7", attempt: 1 }), (e) => e.inDoubt === true);
});

test("الإرسال: بلا --serve لا قناة حتى لو stream=true (عملية الدورة الواحدة تنتهي بنظافة)", async () => {
  let runCalls = 0;
  const run = () => { runCalls += 1; return { status: 0, stdout: JSON.stringify({ Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER" }) }; };
  const d = createRemoteReceiptDispatch({ stream: true }, run);
  await d(art(), { key: "edari:7", attempt: 1 });
  assert.equal(runCalls, 1);
});

test("خيارات القناة: مهلة رد قصيرة افتراضياً، وعميل ssh مخصّص للقناة وحدها", () => {
  assert.equal(streamOptionsFrom({}).replyTimeoutMs, 20000);
  assert.equal(streamOptionsFrom(null).replyTimeoutMs, 20000);
  assert.equal(streamOptionsFrom({ streamReplySeconds: 1 }).replyTimeoutMs, 5000);
  assert.equal(streamOptionsFrom({ streamReplySeconds: 999 }).replyTimeoutMs, 120000);
  assert.equal(streamOptionsFrom({}).sshPath, undefined, "بلا ضبط ⇒ العميل الافتراضي كما كان");
  const f = art();
  assert.equal(streamOptionsFrom({ streamSshPath: f }).sshPath, f);
  assert.equal(streamOptionsFrom({ streamSshPath: `${f}.missing` }), null, "مضبوط وغير موجود ⇒ لا قناة");
  assert.equal(streamOptionsFrom({ streamSshPath: "ssh.exe" }), null, "مسار نسبي ⇒ لا قناة");
});
