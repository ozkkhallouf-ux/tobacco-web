"use strict";
// إرسال إيصال الطباعة التلقائية إلى جهاز الطابعة بـssh مباشرة من node، بدل تشغيل PowerShell وسيط
// (cashier-reprint.ps1 -Mode SendReceipt) لكل فاتورة (~1.7 ث على OZK2026، قياس 2026-12-16).
// نسخة أمينة من Invoke-CashierRemotePrint في tools/cashier-reprint/cashier-reprint-lib.ps1:
// - الأمر نفسه `receipt <guid> <host> <sha256> <bytes>` والحمولة نفسها بالضبط على stdin ثم إغلاقه (اتصال لكل فاتورة،
//   فلا يمسّه عطل الاتصال المفتوح: خدمة ssh على OZKUSER لا تمرّر بيانات الحساب المقيّد إلا عند الإغلاق).
// - خيارات ssh نفسها (مفتاح مقيَّد، بصمة جهاز معروفة، BatchMode) والمهلة remoteTimeoutSeconds نفسها.
// - رد من جهاز غير المتوقع ⇒ wrong_host ولا يُعتمد. لا رد مفهوم ⇒ يُسأل الجهاز عن المعرّف نفسه (status، قراءة فقط):
//   not_received وحده يعني أنه لم يصل؛ in_progress أو تعذّر السؤال ⇒ unknown (غير مؤكد، لا إعادة تلقائية).
// - السجل نفسه (logs/manual-reprints.jsonl تحت جذر أداة الكاشير) بالأحداث نفسها remote_<status>.
const { spawnSync: nodeSpawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { findSsh, validateRemoteConfig } = require("./receipt-stream-client");

const MAX_RECEIPT_BYTES = 262144; // $script:CashierAgentReceiptMaxBytes
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Assert-CashierReceiptModel: InvoiceNumber وLines وNetTotal، الرقم 1..9 خانات > 0، أسطر ≥ 1، صافي رقمي.
function assertReceiptModel(model) {
  if (model === null || typeof model !== "object" || Array.isArray(model)) throw new Error("receipt model empty");
  for (const n of ["InvoiceNumber", "Lines", "NetTotal"]) if (!Object.prototype.hasOwnProperty.call(model, n)) throw new Error(`receipt model missing ${n}`);
  const num = String(model.InvoiceNumber);
  if (!/^\d{1,9}$/.test(num) || Number(num) <= 0) throw new Error("receipt invoice number invalid");
  const lines = Array.isArray(model.Lines) ? model.Lines : (model.Lines === null || model.Lines === undefined ? [] : [model.Lines]);
  if (lines.length < 1) throw new Error("receipt has no lines");
  if (!Number.isFinite(Number.parseFloat(String(model.NetTotal))) || !/^\s*[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(String(model.NetTotal))) throw new Error("receipt net total not numeric");
  return Number(num);
}

// قراءة الملف كما يقرؤه SendReceipt: UTF-8 صارم، ثم حذف BOM من البداية، ثم ترميز UTF-8 بلا BOM.
function readReceiptBytes(file) {
  const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(fs.readFileSync(file)).replace(/^﻿+/, "");
  return { text, bytes: Buffer.from(text, "utf8") };
}

function buildReceiptRequest(requestId, text, bytes, requestedFrom) {
  if (!GUID.test(requestId || "")) throw new Error("request id invalid");
  if (!/^[A-Za-z0-9-]{1,15}$/.test(requestedFrom || "")) throw new Error("requester host invalid");
  const number = assertReceiptModel(JSON.parse(text));
  if (bytes.length < 1 || bytes.length > MAX_RECEIPT_BYTES) throw new Error("receipt size out of range");
  const sha = crypto.createHash("sha256").update(bytes).digest("hex");
  return { command: `receipt ${requestId.toLowerCase()} ${requestedFrom} ${sha} ${bytes.length}`, payload: bytes, number };
}

function sshArgs(c, command, withInput) {
  return [...(withInput ? [] : ["-n"]), "-T", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes", "-o", "PasswordAuthentication=no",
    "-o", `UserKnownHostsFile=${c.remoteKnownHostsPath}`, "-o", "ConnectTimeout=8",
    "-o", "ServerAliveInterval=10", "-o", "ServerAliveCountMax=3",
    "-i", c.remoteKeyPath, "-p", String(c.remotePort), `${c.remoteUser}@${c.remoteHost}`, command];
}

// Get-CashierRemoteJson: آخر سطر يبدأ بـ{.
function remoteJson(stdout) {
  const lines = String(stdout || "").split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
  if (!lines.length) return null;
  try { return JSON.parse(lines[lines.length - 1]); } catch { return null; }
}

// Write-CashierReprintLog: best-effort، لا يرمي أبداً.
function appendLog(root, entry, env = process.env, now = () => new Date()) {
  try {
    const dir = path.join(root, "logs");
    fs.mkdirSync(dir, { recursive: true });
    const record = { at: now().toISOString(), host: env.COMPUTERNAME || "", user: env.USERNAME || "", ...entry };
    fs.appendFileSync(path.join(dir, "manual-reprints.jsonl"), `${JSON.stringify(record)}\r\n`, "utf8");
    return true;
  } catch { return false; }
}

// تشغيل ssh بإدخال وإخراج ملفات (مثل Invoke-CashierFileRedirectedProcess)، لا بأنابيب: عميل ssh لويندوز على OZK2026
// لا يخرج حين يُشغَّل بأنابيب node (قياس 2026-12-17: يصل الرد ثم يبقى حتى المهلة 60 ث، والحمولة على أنبوب لا تصل).
function fileRedirectedRun(sshPath, args, input, timeoutMs, deps = {}) {
  const spawnSync = deps.spawnSync || nodeSpawnSync;
  const base = path.join(deps.tmpDir || require("os").tmpdir(), `ozk-cashier-${crypto.randomUUID()}`);
  const files = [`${base}.in`, `${base}.out`, `${base}.err`];
  const fds = [];
  try {
    fs.writeFileSync(files[0], input);
    fds.push(fs.openSync(files[0], "r"), fs.openSync(files[1], "w"), fs.openSync(files[2], "w"));
    const r = spawnSync(sshPath, args, { stdio: fds, timeout: timeoutMs, windowsHide: true }) || {};
    for (const fd of fds.splice(0)) { try { fs.closeSync(fd); } catch {} }
    return { stdout: fs.readFileSync(files[1], "utf8"), error: r.error || null };
  } finally {
    for (const fd of fds) { try { fs.closeSync(fd); } catch {} }
    for (const f of files) { try { fs.unlinkSync(f); } catch {} }
  }
}

// root: جذر أداة الكاشير (config.json وlogs). يرمي قبل أي اتصال إن كان الإعداد أو ssh غير صالحين، فيعود المتصل
// للمسار القديم (لم يُرسَل شيء).
function createDirectReceiptSender(root, options = {}) {
  const runFile = options.exec || fileRedirectedRun;
  const env = options.env || process.env;
  const clock = options.clock || Date.now;
  const c = validateRemoteConfig(JSON.parse(fs.readFileSync(path.join(root, "config.json"), "utf8").replace(/^﻿/, "")));
  const ssh = options.sshPath || findSsh(env);
  if (!ssh) throw new Error("OpenSSH client not found");
  const requestedFrom = options.requestedFrom || env.COMPUTERNAME || "";
  const timeoutMs = Math.max(1, Number(c.remoteTimeoutSeconds) || 180) * 1000;
  const exec = (command, input) => runFile(ssh, sshArgs(c, command, input.length > 0), input, timeoutMs) || { stdout: "", error: null };

  // يعيد {Status, Message, Confirmation, Timing?} كما يعيده SendReceipt (سطر JSON الأخير لـOut-Result).
  function send(artifactFile, requestId) {
    const { text, bytes } = readReceiptBytes(artifactFile);
    const req = buildReceiptRequest(requestId, text, bytes, requestedFrom);
    const id = requestId.toLowerCase();
    const log = { requestId: id, invoiceNumber: req.number, invoiceDate: "", target: c.remoteExpectedHostName, kind: "edari_receipt" };
    const finish = (Status, Message, Confirmation = "") => {
      appendLog(root, { event: `remote_${Status}`, ...log, ...(Confirmation ? { confirmation: Confirmation } : {}) }, env);
      return { Status, Message, Confirmation };
    };
    const t0 = clock();
    let reply = null;
    try { reply = remoteJson(exec(req.command, req.payload).stdout); } catch { reply = null; }
    if (reply && reply.Host && reply.Host !== c.remoteExpectedHostName) {
      return finish("wrong_host", `reply from unexpected host (${reply.Host}) instead of ${c.remoteExpectedHostName}`);
    }
    if (reply && reply.Status) {
      const done = finish(String(reply.Status), String(reply.Message || ""), String(reply.Confirmation || ""));
      const timing = { sshRoundTripMs: clock() - t0 };
      if (reply.Timing && typeof reply.Timing === "object") Object.assign(timing, reply.Timing);
      return { ...done, Host: reply.Host || null, Timing: timing };
    }
    // لا رد مفهوم: لا افتراض نجاح ولا فشل. نسأل عن المعرّف نفسه.
    let status = null;
    try { status = remoteJson(exec(`status ${id}`, Buffer.alloc(0)).stdout); } catch { status = null; }
    if (!status || !status.Status || (status.Host && status.Host !== c.remoteExpectedHostName)) {
      return finish("unknown", `printer PC ${c.remoteExpectedHostName} unreachable; cannot confirm whether the request arrived`);
    }
    if (status.Status === "not_received") return finish("not_received", "the request did not reach the printer PC; nothing was printed");
    if (status.Status === "in_progress") return finish("unknown", "the request reached the printer PC and its result is not known yet");
    return finish(String(status.Status), `connection lost during the request; status on the printer PC: ${status.Status}`, String(status.Confirmation || ""));
  }

  return { send, sshPath: ssh, expectedHost: c.remoteExpectedHostName };
}

module.exports = { createDirectReceiptSender, fileRedirectedRun, assertReceiptModel, readReceiptBytes, buildReceiptRequest, sshArgs, remoteJson, appendLog, MAX_RECEIPT_BYTES };
