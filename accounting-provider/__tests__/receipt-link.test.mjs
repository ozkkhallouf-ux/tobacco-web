// محاكاة معزولة لتمرير الإيصال: خادم القناة الحقيقي + مسار الإرسال الحقيقي + عامل الطباعة الحقيقي (PowerShell) بطابعة
// وهمية («الورقة» سطر في paper.log). بلا فاتورة ولا إداري ولا Supabase ولا طابعة. على Windows في CI: OZK_PS=powershell.exe (5.1).
import test, { after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import net from "node:net";
import tls from "node:tls";
import crypto from "node:crypto";
import { spawn, spawnSync, execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
const require = createRequire(import.meta.url);
const { createReceiptLink, LinkError } = require("../workers/receipt-link.js");
const { createRemoteReceiptDispatch, openReceiptLink } = require("../workers/edari-autoprint.js");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "ozk-link-"));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }));
const f = (n) => path.join(tmp, n);
execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", f("k.pem"), "-out", f("c.pem"), "-days", "2", "-subj", "/CN=OZK2026"], { stdio: "ignore", env: { ...process.env, MSYS_NO_PATHCONV: "1" } });
const cert = fs.readFileSync(f("c.pem"), "utf8");
const certSha256 = new crypto.X509Certificate(cert).fingerprint256.replace(/:/g, "");
const TOKEN = "t".repeat(40);
const CFG = { port: 0, bind: "127.0.0.1", clientHost: "OZKUSER", allowFrom: ["127.0.0.1"], token: TOKEN, key: fs.readFileSync(f("k.pem"), "utf8"), cert };
const receipt = (n) => Buffer.from(JSON.stringify({ InvoiceNumber: n, Lines: [{ Name: "مادة", Qty: 1 }], NetTotal: "12000" }));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function until(fn, ms, what) { const t = Date.now(); while (!fn()) { if (Date.now() - t > ms) throw new Error(`timeout: ${what}`); await sleep(10); } }
const newLink = async (opts = {}, cfg = {}) => { const l = createReceiptLink({ ...CFG, ...cfg }, { requestedFrom: "OZK2026", ...opts }); await l.listening(); return l; };

// ---- البروتوكول بعميل وهمي ----
function client(link, on, { token = TOKEN, host = "OZKUSER" } = {}) {
  const s = tls.connect({ port: link.port(), host: "127.0.0.1", ca: cert, checkServerIdentity: () => undefined });
  const say = (o) => s.write(JSON.stringify(o) + "\n");
  let acc = "";
  s.on("error", () => {});
  s.on("data", (d) => { acc += d; for (let i; (i = acc.indexOf("\n")) >= 0; acc = acc.slice(i + 1)) { const m = JSON.parse(acc.slice(0, i)); if (m.op !== "ping") on(m, say, s); } });
  say({ op: "hello", token, host });
  return s;
}
const ID = "11111111-2222-4333-8444-555555555555";

test("القناة: مطفأة افتراضياً، وإعداد ناقص يُرفض", () => {
  assert.equal(openReceiptLink({ dispatch: "remote", link: { enabled: true, port: 1 } }, () => assert.fail("خارج --serve")), false);
  for (const bad of [{ allowFrom: [] }, { clientHost: "" }, { token: "short" }, { port: 70000 }]) assert.throws(() => createReceiptLink({ ...CFG, ...bad }));
});

test("القناة: رمز أو جهاز أو عنوان غير مقبول ⇒ لا اتصال، والإرسال يفشل قبل أي إذن طباعة", async () => {
  const l = await newLink();
  const closed = (o) => new Promise((r) => client(l, () => assert.fail("no reply"), o).on("close", r));
  await closed({ token: "x".repeat(40) });
  await closed({ host: "OTHER" });
  await assert.rejects(l.send({ requestId: ID, payload: receipt(1) }), (e) => e instanceof LinkError && e.phase === "before_go" && e.reason === "not_connected");
  l.close();
  const far = await newLink({}, { allowFrom: ["10.0.0.1"] });
  await new Promise((r) => client(far, () => assert.fail("no reply")).on("close", r));
  far.close();
});

test("القناة: received ثم go ثم spooled ثم result، وزمن كل مرحلة مسجّل", async () => {
  const l = await newLink();
  const seen = [];
  client(l, (m, say) => {
    seen.push(m.op);
    if (m.op === "receipt") { assert.match(m.cmd, /^receipt \S+ OZK2026 [0-9a-f]{64} \d+$/); say({ op: "received", id: ID }); }
    if (m.op === "go") { say({ op: "spooled", id: ID, jobId: 7 }); say({ op: "result", id: ID, Status: "sent", Confirmation: "spooler_completed", Timing: { renderMs: 5 } }); }
  });
  await until(() => l.connected(), 3000, "connected");
  const r = await l.send({ requestId: ID, payload: receipt(1) });
  assert.deepEqual(seen, ["ready", "receipt", "go"]);
  assert.equal(r.Confirmation, "spooler_completed");
  for (const k of ["linkReceivedMs", "linkSpooledMs", "linkDoneMs", "renderMs"]) assert.equal(typeof r.Timing[k], "number", k);
  l.close();
});

test("القناة: انقطاع أو صمت قبل go ⇒ before_go؛ وبعده ⇒ after_go", async () => {
  for (const [when, phase] of [["receipt", "before_go"], ["go", "after_go"], ["silent", "before_go"], ["silent-go", "after_go"]]) {
    const l = await newLink({ receivedMs: 150, resultMs: 150 });
    client(l, (m, say, s) => { if (m.op === when) s.destroy(); else if (m.op === "receipt" && when !== "silent") say({ op: "received", id: ID }); });
    await until(() => l.connected(), 3000, "connected");
    await assert.rejects(l.send({ requestId: ID, payload: receipt(1) }), (e) => e.phase === phase, when);
    await assert.rejects(l.send({ requestId: ID, payload: receipt(1) }), (e) => e.reason === "not_connected", "القناة المشكوك فيها لا تُستعمل ثانية");
    l.close();
  }
});

test("القناة: اتصال صامت (جهاز انطفأ بلا إغلاق) لا يُستعمل، واتصال جديد يحل محله", async () => {
  const l = await newLink({ staleMs: 120 });
  client(l, () => {});
  await until(() => l.connected(), 3000, "connected");
  await sleep(200);
  await assert.rejects(l.send({ requestId: ID, payload: receipt(1) }), (e) => e.reason === "not_connected");
  client(l, (m, say) => { if (m.op === "receipt") say({ op: "result", id: ID, Status: "duplicate_request" }); });
  await until(() => l.connected(), 3000, "reconnected");
  assert.equal((await l.send({ requestId: ID, payload: receipt(1) })).Status, "duplicate_request");
  l.close();
});

test("الإرسال: قبل go ⇒ ssh بالمعرّف نفسه مرة واحدة؛ بعد go ⇒ لا إعادة أبداً، والحالة من الجهاز وحده", async () => {
  fs.writeFileSync(f("config.json"), JSON.stringify({ remoteExpectedHostName: "OZKUSER" }));
  fs.writeFileSync(f("r.json"), receipt(9));
  const attempt = async (phase, statusReply) => {
    const modes = [];
    const run = (_e, a) => { const mode = a[a.indexOf("-Mode") + 1]; modes.push(mode); return { stdout: JSON.stringify(mode === "Status" ? statusReply : { Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER" }) }; };
    const link = { send: async () => { throw new LinkError(phase, "cut"); } };
    const d = createRemoteReceiptDispatch({ cashierRoot: tmp }, run, null, null, { link, sleep: async () => {} });
    try { return { ok: await d(f("r.json"), { key: "edari:9", attempt: 1 }), modes }; } catch (err) { return { err, modes }; }
  };
  assert.deepEqual((await attempt("before_go")).modes, ["SendReceipt"]);
  const done = await attempt("after_go", { Status: "sent", Confirmation: "spooler_completed", Host: "OZKUSER" });
  assert.ok(done.ok); assert.deepEqual(done.modes, ["Status"]);
  for (const s of [{ Status: "not_received", Host: "OZKUSER" }, { Status: "in_progress", Host: "OZKUSER" }, { Status: "sent", Confirmation: "spooler_completed", Host: "OTHER" }, {}]) {
    const r = await attempt("after_go", s);
    assert.equal(r.err.inDoubt, true, JSON.stringify(s));
    assert.ok(!r.modes.includes("SendReceipt"), "لا إعادة إرسال بعد إذن الطباعة");
  }
});

// ---- محاكاة كاملة بعامل الطباعة الحقيقي ----
const PS = process.env.OZK_PS || ["pwsh", "powershell.exe"].find((x) => !spawnSync(x, ["-NoProfile", "-Command", "exit 0"]).error);
const HARNESS = fileURLToPath(new URL("../../tools/tests/cashier-link-agent.ps1", import.meta.url));
const psArgs = (root, extra = []) => ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", HARNESS, "-Root", root, ...extra];

async function rig(name, { renderMs = 0, queueMs = 0, linkOpts = {} } = {}) {
  const root = f(name);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "config.json"), JSON.stringify({ remoteExpectedHostName: "OZKUSER", edari: {} }));
  const link = await newLink(linkOpts);
  // وسيط TCP يُقطع عمداً لمحاكاة انقطاع الشبكة.
  const pipes = new Set();
  const state = { up: true };
  const proxy = net.createServer((a) => {
    if (!state.up) { a.destroy(); return; }
    const b = net.connect(link.port(), "127.0.0.1");
    for (const [x, y] of [[a, b], [b, a]]) { x.on("error", () => {}); x.on("close", () => y.destroy()); x.pipe(y); }
    pipes.add(a);
  });
  await new Promise((r) => proxy.listen(0, "127.0.0.1", r));
  fs.writeFileSync(path.join(root, "link.json"), JSON.stringify({ host: "127.0.0.1", port: proxy.address().port, certSha256, token: TOKEN }));
  let agent = null, errors = "";
  const start = async () => {
    agent = spawn(PS, psArgs(root, ["-RenderMs", renderMs, "-QueueMs", queueMs]), { stdio: ["ignore", "ignore", "pipe"] });
    agent.stderr.on("data", (d) => { errors += d; });
    await until(() => link.connected(), 40000, `agent connects ${errors}`);
  };
  const kill = async () => { if (agent.exitCode === null && agent.signalCode === null) { agent.kill("SIGKILL"); await new Promise((r) => agent.once("close", r)); } };
  const calls = [];
  // ssh البديل: الحالة من ملفات العامل نفسها، والإرسال يُسجَّل ولا يطبع (جهاز غير متاح).
  const run = (_e, a) => {
    const mode = a[a.indexOf("-Mode") + 1], id = a[a.indexOf("-RequestId") + 1];
    calls.push(mode);
    if (mode === "Status") return spawnSync(PS, psArgs(root, ["-StatusId", id]), { encoding: "utf8" });
    return { stdout: JSON.stringify({ Status: "agent_unavailable" }) };
  };
  const dispatch = createRemoteReceiptDispatch({ cashierRoot: root }, run, null, null, { link });
  const print = async (n, attempt = 1) => {
    const file = path.join(root, `r${n}.json`);
    fs.writeFileSync(file, receipt(n));
    try { return { job: await dispatch(file, { key: `edari:${n}`, attempt }) }; } catch (err) { return { err }; }
  };
  const paper = (n) => { try { return fs.readFileSync(path.join(root, "paper.log"), "utf8").split("\n").filter((x) => x === String(n)).length; } catch { return 0; } };
  const cut = (up) => { state.up = up; if (!up) { for (const p of pipes) p.destroy(); pipes.clear(); } };
  return { root, link, start, kill, print, paper, calls, cut, trap: (n) => fs.writeFileSync(path.join(root, n), ""), untrap: (n) => fs.rmSync(path.join(root, n)), stop: async () => { await kill(); link.close(); proxy.close(); cut(false); } };
}
const sim = { skip: PS ? false : "no PowerShell", concurrency: true, timeout: 110000 };

test("محاكاة: 30 إيصالاً متتالياً، ورقة واحدة لكل منها، وزمن التمرير", sim, async (t) => {
  const r = await rig("speed");
  try {
    await r.start();
    const ms = [];
    for (let n = 1; n <= 30; n++) { const o = await r.print(n); assert.ifError(o.err); ms.push(o.job.timing); assert.equal(r.paper(n), 1); }
    const med = (k) => { const v = ms.map((x) => x[k]).sort((a, b) => a - b); return { median: v[15], max: v[29] }; };
    t.diagnostic(`received ${JSON.stringify(med("linkReceivedMs"))} spooled ${JSON.stringify(med("linkSpooledMs"))} done ${JSON.stringify(med("linkDoneMs"))} ms (fake render 0 ms)`);
    assert.ok(med("linkSpooledMs").median < 500, "تمرير الإيصال حتى قبول الطابعة الوهمية دون نصف ثانية");
    assert.deepEqual(r.calls, [], "لا ssh");
    // المعرّف نفسه ثانية: لا ورقة، وغير مؤكد لا «فشل قابل للإعادة».
    const dup = await r.print(5);
    assert.equal(dup.err.reason, "duplicate_request"); assert.equal(dup.err.inDoubt, true); assert.equal(r.paper(5), 1);
    // خطأ طابعة: أُرسل ولم يتأكد ⇒ غير مؤكد.
    r.trap("printer-error");
    const pe = await r.print(31);
    assert.equal(pe.err.reason, "sent_printer_error"); assert.equal(pe.err.inDoubt, true);
  } finally { await r.stop(); }
});

test("محاكاة: انقطاع الشبكة أثناء الطباعة ⇒ ورقة واحدة والنتيجة من سجل الجهاز؛ والاتصال يعود وحده", sim, async () => {
  const r = await rig("cut", { renderMs: 400, queueMs: 300 });
  try {
    await r.start();
    const p = r.print(1);
    await sleep(250); r.cut(false);
    const o = await p;
    assert.ifError(o.err);
    assert.equal(r.paper(1), 1); assert.ok(!r.calls.includes("SendReceipt"));
    // والشبكة مقطوعة: لا إذن طباعة ⇒ المسار الاحتياطي، ولا ورقة من القناة.
    const off = await r.print(2);
    assert.equal(off.err.inDoubt, false); assert.equal(r.calls.at(-1), "SendReceipt"); assert.equal(r.paper(2), 0);
    r.cut(true);
    await until(() => r.link.connected(), 20000, "reconnect");
    assert.ifError((await r.print(2, 2)).err);
    assert.equal(r.paper(2), 1);
  } finally { await r.stop(); }
});

test("محاكاة: انطفاء جهاز المحاسب قبل الورقة وبعدها ثم إعادة تشغيله ⇒ لا ورقة ثانية ولا إعادة تلقائية", sim, async () => {
  const r = await rig("power");
  try {
    for (const [n, trap, papers] of [[1, "die-before-paper", 0], [2, "die-after-paper", 1]]) {
      await r.start();
      r.trap(trap);
      const o = await r.print(n);
      assert.equal(o.err.inDoubt, true, trap);
      await r.kill();
      await r.start(); // إقلاع جديد: Restore-CashierAgentState يحسم التذكرة المنقطعة
      await sleep(600);
      assert.equal(r.paper(n), papers, trap);
      const again = await r.print(n);
      assert.equal(again.err.inDoubt, true, "المعرّف نفسه مرفوض بعد إعادة التشغيل");
      assert.equal(r.paper(n), papers);
      await r.kill();
    }
    assert.ok(!r.calls.includes("SendReceipt"));
  } finally { await r.stop(); }
});

test("محاكاة: إذن طباعة متأخر ⇒ لا ورقة، وغير مؤكد بلا إعادة", sim, async () => {
  const r = await rig("late", { linkOpts: { resultMs: 700 } });
  try {
    await r.start();
    r.trap("ignore-go");
    await sleep(500);
    const o = await r.print(1);
    assert.equal(o.err.inDoubt, true);
    assert.equal(r.paper(1), 0);
    assert.ok(!r.calls.includes("SendReceipt"));
  } finally { await r.stop(); }
});
