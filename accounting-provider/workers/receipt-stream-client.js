"use strict";
// M2: قناة ssh مقيمة مقيَّدة إلى جهاز الطابعة (أمر `stream`) لإرسال الإيصالات بلا ssh جديد ولا PowerShell جديد لكل فاتورة.
// البروتوكول: سطر أمر `receipt <guid> <host> <sha256> <bytes>` ثم البايتات بالضبط؛ ردّ سطر JSON واحد لكل إطار.
// ضمانات: لا إعادة إرسال تلقائية أبداً. فشل قبل كتابة أي بايت (phase=connect) ⇒ المتصل يعود للمسار الفردي؛
// فشل بعد الكتابة (phase=written) ⇒ حالة غير مؤكدة (in_doubt) ولا إعادة تلقائية.
const { spawn: nodeSpawn } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_RECEIPT_BYTES = 262144;

class StreamError extends Error {
  constructor(message, phase, reason) {
    super(message);
    this.phase = phase; // connect = لم يُكتب أي بايت؛ written = كُتب الإطار (أو بعضه)
    this.reason = reason;
  }
}

function findSsh(env = process.env, exists = fs.existsSync) {
  const candidates = [
    path.join(env.SystemRoot || "C:\\Windows", "System32", "OpenSSH", "ssh.exe"),
    path.join(env.ProgramFiles || "C:\\Program Files", "OpenSSH", "ssh.exe"),
  ];
  for (const c of candidates) if (exists(c)) return c;
  return null;
}

// نفس فحوص Read-CashierReprintConfig للوضع البعيد.
function validateRemoteConfig(c) {
  const need = (cond, msg) => { if (!cond) throw new Error(`receipt stream config: ${msg}`); };
  if (c === null || c === undefined || typeof c !== "object") throw new Error("receipt stream config: mode must be remote");
  need(c.mode === "remote", "mode must be remote");
  need(/^[A-Za-z0-9.-]{1,253}$/.test(c.remoteHost || ""), "remoteHost");
  need(/^[A-Za-z0-9._-]{1,64}$/.test(c.remoteUser || ""), "remoteUser");
  need(/^[A-Za-z0-9-]{1,15}$/.test(c.remoteExpectedHostName || ""), "remoteExpectedHostName");
  need(typeof c.remoteKeyPath === "string" && c.remoteKeyPath !== "", "remoteKeyPath");
  need(typeof c.remoteKnownHostsPath === "string" && c.remoteKnownHostsPath !== "", "remoteKnownHostsPath");
  const port = Number(c.remotePort || 22);
  need(Number.isInteger(port) && port > 0 && port < 65536, "remotePort");
  return { ...c, remotePort: port };
}

function sshArgs(c) {
  return ["-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "PasswordAuthentication=no",
    "-o", `UserKnownHostsFile=${c.remoteKnownHostsPath}`, "-o", "ConnectTimeout=8",
    "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3",
    "-i", c.remoteKeyPath, "-p", String(c.remotePort), `${c.remoteUser}@${c.remoteHost}`, "stream"];
}

function sha256Hex(buf) { return crypto.createHash("sha256").update(buf).digest("hex"); }

// config: محتوى config.json لأداة cashier-reprint على جهاز الإرسال. options.spawn/sshPath للاختبار.
function createReceiptStream(config, options = {}) {
  const c = validateRemoteConfig(config);
  const spawn = options.spawn || nodeSpawn;
  const requestedFrom = options.requestedFrom || process.env.COMPUTERNAME || "OZK2026";
  const connectTimeoutMs = options.connectTimeoutMs || 12000;
  const replyTimeoutMs = options.replyTimeoutMs || Math.max(30, Math.min(600, Number(c.remoteTimeoutSeconds) || 180)) * 1000;
  // بعد أي تعثّر تتوقف القناة مدة التبريد: كل إرسال خلالها يفشل فوراً قبل أي كتابة (connect) فيمضي المتصل
  // إلى المسار الفردي بلا انتظار تحية جديدة لكل فاتورة (2026-12-16: عميل ssh على OZK2026 يعلق والإدخال مفتوح).
  const cooldownMs = options.cooldownMs === undefined ? 15 * 60 * 1000 : options.cooldownMs;
  const now = options.now || Date.now;
  let disabledUntil = 0;
  let child = null;
  let buf = "";
  let waiter = null; // { resolve, reject }
  let closedReason = null;
  let chain = Promise.resolve();

  function resetChild(reason) {
    closedReason = reason;
    const old = child;
    child = null;
    buf = "";
    if (old) { try { old.stdin.destroy(); } catch {} try { old.kill(); } catch {} }
    if (waiter) { const w = waiter; waiter = null; w.reject(new StreamError(`stream closed: ${reason}`, "closed", reason)); }
  }

  function nextLine(timeoutMs) {
    return new Promise((resolve, reject) => {
      let timer = null;
      const take = () => {
        const i = buf.indexOf("\n");
        if (i < 0) return false;
        const line = buf.slice(0, i).replace(/\r$/, "");
        buf = buf.slice(i + 1);
        clearTimeout(timer);
        waiter = null;
        resolve(line);
        return true;
      };
      timer = setTimeout(() => { waiter = null; reject(new StreamError("stream reply timeout", "timeout", "timeout")); }, timeoutMs);
      if (take()) return;
      waiter = { reject: (e) => { clearTimeout(timer); reject(e); }, poll: take };
    });
  }

  function open() {
    const ssh = options.sshPath || findSsh();
    if (!ssh) throw new StreamError("OpenSSH client not found", "connect", "ssh_missing");
    closedReason = null;
    buf = "";
    child = spawn(ssh, sshArgs(c), { stdio: ["pipe", "pipe", "ignore"], windowsHide: true });
    const mine = child;
    mine.stdout.setEncoding("utf8");
    mine.stdout.on("data", (d) => { if (child !== mine) return; buf += d; if (waiter && waiter.poll) waiter.poll(); });
    mine.on("error", () => { if (child === mine) resetChild("spawn_error"); });
    mine.on("close", () => { if (child === mine) resetChild("exited"); });
    mine.stdin.on("error", () => { if (child === mine) resetChild("stdin_error"); });
  }

  function trip() { if (cooldownMs > 0) disabledUntil = now() + cooldownMs; }

  async function ensureOpen() {
    if (child) return;
    if (now() < disabledUntil) throw new StreamError("stream cooling down after a failure", "connect", "cooldown");
    try { open(); } catch (e) { if (e instanceof StreamError) throw e; throw new StreamError(String(e.message || e), "connect", "spawn_failed"); }
    let line;
    try { line = await nextLine(connectTimeoutMs); }
    catch (e) { resetChild("hello_failed"); trip(); throw new StreamError(`stream hello failed: ${e.reason || e.message}`, "connect", "hello_failed"); }
    let hello = null;
    try { hello = JSON.parse(line); } catch {}
    if (!hello || hello.Status !== "stream_ready" || hello.Host !== c.remoteExpectedHostName) {
      resetChild("bad_hello");
      trip();
      throw new StreamError(`stream hello unexpected (host ${hello && hello.Host})`, "connect", "bad_hello");
    }
  }

  // يفتح القناة ويتحقق من التحية فقط (لا يرسل شيئاً): للتسخين قبل أول فاتورة.
  function warm() {
    const run = chain.then(() => ensureOpen());
    chain = run.catch(() => {});
    return run;
  }

  // يرسل إيصالاً ويعيد ردّ الخادم (كائن JSON). لا يعيد المحاولة أبداً.
  function send({ requestId, payload }) {
    const run = chain.then(async () => {
      if (!GUID.test(requestId || "")) throw new StreamError("bad request id", "connect", "bad_request");
      const bytes = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
      if (bytes.length < 1 || bytes.length > MAX_RECEIPT_BYTES) throw new StreamError("receipt size out of range", "connect", "bad_size");
      await ensureOpen();
      const mine = child;
      const header = `receipt ${requestId.toLowerCase()} ${requestedFrom} ${sha256Hex(bytes)} ${bytes.length}\n`;
      try {
        mine.stdin.write(Buffer.concat([Buffer.from(header, "ascii"), bytes]));
      } catch {
        resetChild("write_failed");
        trip();
        throw new StreamError("stream write failed", "connect", "write_failed");
      }
      let line;
      try { line = await nextLine(replyTimeoutMs); }
      catch (e) { resetChild(e.reason || "no_reply"); trip(); throw new StreamError(`stream no reply: ${e.reason || e.message}`, "written", e.reason || "no_reply"); }
      let reply = null;
      try { reply = JSON.parse(line); } catch {}
      if (!reply || typeof reply !== "object") { resetChild("bad_reply"); trip(); throw new StreamError("stream reply unreadable", "written", "bad_reply"); }
      if (reply.Host && reply.Host !== c.remoteExpectedHostName) { resetChild("wrong_host"); trip(); throw new StreamError(`stream reply from unexpected host ${reply.Host}`, "written", "wrong_host"); }
      // رفض الإطار (مشوّه) ⇒ الخادم أغلق القناة؛ نتخلى عنها لتُفتح من جديد.
      if (reply.Status === "rejected") resetChild("rejected");
      return reply;
    });
    chain = run.catch(() => {});
    return run;
  }

  function close() { resetChild("closed_by_client"); }

  return { send, warm, close, isOpen: () => child !== null, coolingDown: () => now() < disabledUntil, _closedReason: () => closedReason };
}

module.exports = { createReceiptStream, StreamError, findSsh, sshArgs, validateRemoteConfig };
