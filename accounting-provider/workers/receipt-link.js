"use strict";
// قناة الإيصال الدائمة (receipt.link، مطفأة افتراضياً): بدل فتح ssh وتشغيل PowerShell على جهاز المحاسب لكل إيصال
// (~3 ث، قياس 31/12 على 236 إيصالاً)، يفتح عامل الطباعة هناك (cashier-receipt-link.ps1) اتصال TLS واحداً إلى هذا
// العامل المقيم ويبقيه مفتوحاً. منفذ وشهادة ورمز خاصة بها، منفصلة تماماً عن مستمع A4 (47617).
//
// الرسائل: سطر JSON (ASCII) لكل رسالة في الاتجاهين.
//   عميل:  {op:"hello",token,host}            خادم: {op:"ready",host} أو قطع
//   خادم:  {op:"receipt",cmd,data}            cmd بصيغة أمر ssh نفسها (معرّف، جهاز، sha256، طول)، data = base64
//   عميل:  {op:"received",id}                 وصل كاملاً وبصمته صحيحة ومعرّفه جديد؛ لم يُطبع بعد
//   خادم:  {op:"go",id}                       الإذن الوحيد بالطباعة، مرة واحدة
//   عميل:  {op:"spooled",id,jobId}            قبلته طابعة Windows (Spooler)
//   عميل:  {op:"result",id,Status,Confirmation,Timing}   نفس نتيجة العامل المعتادة
//   الطرفان: {op:"ping"} كل ثانية.
//
// منع التكرار: العامل لا يطبع أبداً بلا go. أي فشل قبل كتابة go ⇒ LinkError.phase="before_go" = لم يُطبع ولن يُطبع
// من هذه القناة، فيجوز المسار القديم. بعد كتابة go لا إعادة إرسال من أي مسار: "after_go" ويُسأل الجهاز عن المعرّف.
const tls = require("node:tls");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");
const { buildReceiptRequest } = require("./receipt-direct-ssh");

const MAX_LINE = 1024 * 1024;

class LinkError extends Error {
  constructor(phase, reason, message) { super(message || reason); this.phase = phase; this.reason = reason; }
}

const sameSecret = (a, b) => {
  const h = (s) => crypto.createHash("sha256").update(String(s)).digest();
  return crypto.timingSafeEqual(h(a), h(b));
};
const plainAddress = (a) => String(a || "").replace(/^::ffff:/i, "");

function validateLinkConfig(c) {
  const port = Number(c && c.port);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new Error("receipt.link.port invalid");
  if (!/^[A-Za-z0-9-]{1,15}$/.test(String(c.clientHost || ""))) throw new Error("receipt.link.clientHost required");
  if (!Array.isArray(c.allowFrom) || !c.allowFrom.length) throw new Error("receipt.link.allowFrom required");
  const token = c.token || fs.readFileSync(c.tokenFile, "utf8").trim();
  if (!/^[A-Za-z0-9_-]{32,256}$/.test(token)) throw new Error("receipt.link token invalid");
  const secure = c.pfxFile ? { pfx: fs.readFileSync(c.pfxFile), passphrase: fs.readFileSync(c.pfxPassFile, "utf8").trim() } : { key: c.key, cert: c.cert };
  return { port, bind: c.bind || "0.0.0.0", clientHost: c.clientHost.toUpperCase(), allowFrom: c.allowFrom.map(plainAddress), token, secure };
}

function createReceiptLink(cfg, {
  requestedFrom = process.env.COMPUTERNAME || os.hostname(), log = () => {}, pingMs = 1000, staleMs = 3000, helloMs = 5000,
  receivedMs = 2000, resultMs = 45000, relistenMs = 5000,
} = {}) {
  const c = validateLinkConfig(cfg);
  let peer = null; // اتصال واحد موثّق
  let pending = null; // إيصال واحد في كل مرة
  let closed = false;
  let timer = null;

  const write = (sock, o) => sock.write(JSON.stringify(o) + "\n");
  function drop(p, why) {
    if (!p) return;
    p.sock.destroy();
    if (peer === p) { peer = null; log(`receipt link: disconnected (${why})`); }
    if (pending && pending.peer === p) pending.fail(why);
  }

  const server = tls.createServer({ ...c.secure, minVersion: "TLSv1.2" }, (sock) => {
    const from = plainAddress(sock.remoteAddress);
    sock.on("error", () => {});
    if (!c.allowFrom.includes(from)) { sock.destroy(); return; }
    sock.setNoDelay(true);
    const p = { sock, heardAt: Date.now(), ok: false };
    const helloTimer = setTimeout(() => { if (!p.ok) sock.destroy(); }, helloMs);
    let acc = "";
    sock.setEncoding("latin1");
    sock.on("data", (d) => {
      acc += d;
      if (acc.length > MAX_LINE || (!p.ok && acc.length > 1024)) { drop(p, "line_too_long"); sock.destroy(); return; }
      for (let nl = acc.indexOf("\n"); nl >= 0; nl = acc.indexOf("\n")) {
        const line = acc.slice(0, nl).trim();
        acc = acc.slice(nl + 1);
        let m;
        try { m = JSON.parse(line); } catch { drop(p, "bad_message"); sock.destroy(); return; }
        p.heardAt = Date.now();
        if (!p.ok) {
          clearTimeout(helloTimer);
          if (m.op !== "hello" || !sameSecret(m.token, c.token) || String(m.host || "").toUpperCase() !== c.clientHost) { log("receipt link: client refused"); sock.destroy(); return; }
          p.ok = true;
          drop(peer, "replaced"); // اتصال أقدم نصف مفتوح بعد انقطاع
          peer = p;
          write(sock, { op: "ready", host: requestedFrom });
          log("receipt link: connected");
        } else if (m.op !== "ping" && pending && pending.peer === p && m.id === pending.id) pending.on(m);
      }
    });
    sock.on("close", () => { clearTimeout(helloTimer); drop(p, "closed"); });
  });
  server.on("tlsClientError", () => {});
  server.on("error", (e) => {
    log(`receipt link: not listening (${e.code || e.message})`);
    if (!closed) { const t = setTimeout(() => { if (!closed && !server.listening) server.listen(c.port, c.bind); }, relistenMs); t.unref(); }
  });

  const fresh = () => Boolean(peer) && Date.now() - peer.heardAt < staleMs;
  async function ready() {
    // دورة سابقة قد تكون شغلت الحلقة (ssh متزامن): تُقرأ النبضات المنتظرة قبل الحكم.
    for (let i = 0; i < 4 && !fresh(); i++) await new Promise((r) => setTimeout(r, 15));
    return fresh();
  }

  async function send({ requestId, payload }) {
    const bytes = Buffer.from(payload);
    const id = String(requestId).toLowerCase();
    let req;
    try { req = buildReceiptRequest(id, new TextDecoder("utf-8", { fatal: true }).decode(bytes), bytes, requestedFrom); }
    catch (e) { throw new LinkError("before_go", "bad_receipt", e.message); }
    if (pending) throw new LinkError("before_go", "busy");
    if (!(await ready())) throw new LinkError("before_go", "not_connected");
    const p = peer;
    const t0 = Date.now();
    const timing = { viaLink: true };
    return new Promise((resolve, reject) => {
      let wentAt = null;
      let t = null;
      const end = (fn, v) => { clearTimeout(t); pending = null; fn(v); };
      const fail = (why) => end(reject, new LinkError(wentAt === null ? "before_go" : "after_go", why));
      const arm = (ms, why) => { clearTimeout(t); t = setTimeout(() => { fail(why); drop(p, why); }, ms); };
      pending = {
        id, peer: p, fail,
        on(m) {
          if (m.op === "received" && wentAt === null) {
            timing.linkReceivedMs = Date.now() - t0;
            wentAt = Date.now(); // قبل الكتابة: من هنا فصاعداً «ربما طُبع»
            arm(resultMs, "no_result");
            write(p.sock, { op: "go", id });
          } else if (m.op === "spooled" && wentAt !== null) timing.linkSpooledMs = Date.now() - t0;
          else if (m.op === "result") {
            // نتيجة قبل go = رفض (معرّف مكرر، بصمة، نموذج): لا ورقة.
            timing.linkDoneMs = Date.now() - t0;
            end(resolve, { Status: String(m.Status || ""), Confirmation: String(m.Confirmation || ""), Message: String(m.Message || ""), Host: c.clientHost, Timing: { ...(m.Timing || {}), ...timing } });
          }
        },
      };
      arm(receivedMs, "not_received");
      write(p.sock, { op: "receipt", cmd: req.command, data: bytes.toString("base64") });
    });
  }

  server.listen(c.port, c.bind);
  timer = setInterval(() => { if (peer) write(peer.sock, { op: "ping" }); }, pingMs);
  timer.unref();
  return {
    send,
    connected: fresh,
    port: () => (server.address() ? server.address().port : null),
    listening: () => new Promise((r) => (server.listening ? r() : server.once("listening", r))),
    close() { closed = true; clearInterval(timer); drop(peer, "shutdown"); server.close(); },
  };
}

module.exports = { createReceiptLink, validateLinkConfig, LinkError };
