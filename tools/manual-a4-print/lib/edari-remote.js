"use strict";
// قراءة الإداري لأداة A4 على جهاز لا يعمل عليه خادم الإداري (جهاز المحاسب OZKUSER) — قرار المالك 2026-12-10:
// «عبر أداة OZK2026». قارئ الإداري يبقى واحداً على OZK2026 بحراسه نفسها (edari-snapshot.ps1 على 127.0.0.1،
// SELECT وحده)، وهذه الوحدة تنقل اللقطة الخام برقم الفاتورة فقط:
//
//   الاتصال TLS دائماً (ملاحظة Codex P1 على #493): شهادة ذاتية على OZK2026، وجهاز المحاسب يثبّتها بعينها
//   (لا سلطة شهادات ولا اسم مضيف)، فلا يُرسل الرمز ولا تمر البيانات المالية إلا بعد التحقق منها. لا http أبداً.
//   OZK2026: `node server.js --serve-edari-remote` ⇒ مستمع مستقل (لا واجهة ولا طباعة) يقبل طلبين فقط:
//            GET /edari/ping و POST /edari/by-number {number}. شروطه كلها معاً: عنوان العميل في allowFrom،
//            رمز سري (Bearer) يُقارن بزمن ثابت، طلب واحد في كل مرة، وحدّ للطلبات بالدقيقة. يرد بمصدر الطباعة
//            حسب ملف أوضاع المزوّد على OZK2026 (لا الإداري ⇒ رفض)، ووقت التحويل، وقائمة الحسابات النقدية بلا رصيد.
//   OZKUSER: config.edariRemote {url, tokenFile} ⇒ مصدر «الإداري عن بُعد». التصنيف والرفض (منقولة، قبل
//            التحويل، غير الجملة) وإثبات الأسعار والرصيد كلها هنا بالكود نفسه (buildEdariHeaders/edari*Invoice)،
//            فلا يثق العميل بحكم جاهز. تعذّر الاتصال ⇒ رسالة واضحة، ولا رجوع للأمين أبداً.

const https = require("https");
const crypto = require("crypto");
const fs = require("fs");

const edariLib = require("./edari-source");
const { BARE_ID_YEAR, requestedYear } = edariLib;

const SCHEMA = "ozk.edari-remote.v1";
const MAX_BODY = 1024;
// لقطة by_number تحمل دفتر اليومية الكامل لحسابات الفاتورة (ledger_raw) لحساب الرصيد: الفاتورة 7190 في 10/12/2026
// كانت 17.5 MB فرفضها حدّ 8 MB القديم. الخادم مثبّت بشهادته، والحدّ حماية ذاكرة فقط مع هامش لنموّ السنة.
const MAX_RESPONSE = 128 * 1024 * 1024;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,256}$/;

function readTokenFile(file) {
  if (!file) throw new Error("edari remote: tokenFile مطلوب");
  const t = fs.readFileSync(file, "utf8").replace(/^﻿/, "").trim();
  if (!TOKEN_RE.test(t)) throw new Error("edari remote: الرمز السري غير صالح (32 حرفاً على الأقل من A-Z a-z 0-9 _ -)");
  return t;
}

const digest = (s) => crypto.createHash("sha256").update(String(s), "utf8").digest();
function tokenMatches(header, token) {
  const m = /^Bearer ([A-Za-z0-9_-]{1,256})$/.exec(String(header || ""));
  return Boolean(m) && crypto.timingSafeEqual(digest(m[1]), digest(token));
}

const plainIp = (a) => String(a || "").replace(/^::ffff:/i, "");

// allowFrom: عناوين IPv4 صريحة أو شبكة IPv4/طول (مثل 192.168.1.0/24، لا أوسع من /16). أي صيغة أخرى ⇒ خطأ.
const ipv4 = (a) => {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(a);
  if (!m || m.slice(1).some((x) => Number(x) > 255)) return null;
  return m.slice(1).reduce((n, x) => n * 256 + Number(x), 0);
};
function ipMatcher(list) {
  const rules = (list || []).map((raw) => {
    const r = plainIp(String(raw || "").trim());
    const [addr, bits] = r.split("/");
    const n = ipv4(addr);
    if (r === "127.0.0.1" || (n !== null && bits === undefined)) return { n, mask: 0xffffffff };
    const b = Number(bits);
    if (n === null || !/^\d{1,2}$/.test(String(bits)) || b < 16 || b > 32) throw new Error(`edari remote: allowFrom غير صالح: ${raw}`);
    const mask = b === 32 ? 0xffffffff : (~((1 << (32 - b)) - 1)) >>> 0;
    return { n: (n & mask) >>> 0, mask };
  });
  if (!rules.length) throw new Error("edari remote: allowFrom مطلوب (عناوين الأجهزة المسموح لها)");
  return (ip) => {
    const n = ipv4(plainIp(ip));
    return n !== null && rules.some((r) => ((n & r.mask) >>> 0) === r.n);
  };
}

// ─── OZK2026: المستمع ───────────────────────────────────────────────────────
// lookup(number) ⇒ لقطة by_number خام (createSnapshotLookup). resolveSource() ⇒ resolvePrintSource.
// noBalance() ⇒ Set أرقام Seq أو null. allowFrom: عناوين أو شبكات IPv4 (ipMatcher؛ لا قائمة فارغة).
function createRemoteServeHandler({ lookup, voucherLookup = null, resolveSource, resolveReprint = () => "off", token, allowFrom, noBalance = () => null, log = () => {}, maxPerMinute = 30, now = Date.now }) {
  if (!TOKEN_RE.test(String(token || ""))) throw new Error("edari remote: token غير صالح");
  const allowed = ipMatcher(allowFrom);
  let busy = Promise.resolve();
  let windowStart = 0;
  let count = 0;

  function send(res, status, body) {
    res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
    res.end(JSON.stringify(body));
  }
  function readBody(req) {
    return new Promise((resolve, reject) => {
      let size = 0;
      const chunks = [];
      req.on("data", (c) => { size += c.length; if (size > MAX_BODY) { reject(Object.assign(new Error("big"), { status: 413 })); req.destroy(); } else chunks.push(c); });
      req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
      req.on("error", reject);
    });
  }
  function sourceNow() {
    const s = resolveSource() || {};
    let reprint = "off";
    try { reprint = resolveReprint() === "edari" ? "edari" : "off"; } catch { /* off */ }
    // reprint: مجال إعادة طباعة الكاشير هنا؛ عامل جهاز المحاسب يرفض أي إعادة ما لم يكن "edari" (print_manual لا يكفي).
    return { source: s.source === "edari" ? "edari" : "off", cutoverAt: s.source === "edari" ? s.cutoverAt || null : null, reprint };
  }

  // البوابة قبل أي قراءة: العنوان، ثم الرمز، ثم حدّ الدقيقة. يرجع [status, body] للرفض أو null للمرور.
  function gate(req, ip) {
    if (!allowed(ip)) { log({ event: "remote_refused", ip, reason: "ip" }); return [403, { error: "forbidden" }]; }
    if (!tokenMatches(req.headers.authorization, token)) { log({ event: "remote_refused", ip, reason: "token" }); return [401, { error: "unauthorized" }]; }
    const t = now();
    if (t - windowStart >= 60_000) { windowStart = t; count = 0; }
    return ++count > maxPerMinute ? [429, { error: "too_many_requests" }] : null;
  }

  async function readRequest(req) {
    try { return JSON.parse(await readBody(req)) || {}; } catch (e) { throw Object.assign(new Error("bad"), { reply: [e && e.status === 413 ? 413 : 400, { error: "bad_request" }] }); }
  }

  async function byNumber(req, ip, read = lookup, what = "invoice") {
    const body = await readRequest(req), { number } = body;
    if (!Number.isInteger(number) || number < 1 || number > 999999999) return [400, { error: "bad_number" }];
    // طلب بلا سنة من نسخة قديمة على جهاز المحاسب: لا تعرف إلا 2026، فلا تُعطى مستند سنة أخرى أبداً. 0 = السنة النشطة.
    let year;
    try { year = body.year === undefined ? BARE_ID_YEAR : requestedYear(body.year); } catch { return [400, { error: "bad_year" }]; }
    const src = sourceNow();
    if (src.source !== "edari") return [409, { error: "print_manual_off", ...src }];
    // قارئ واحد في كل مرة: اللقطة PowerShell + NexusDB، ولا داعي لتوازٍ على خادم الإنتاج.
    const run = busy.then(() => read(number, year));
    busy = run.catch(() => {});
    const snapshot = await run;
    if (snapshot && snapshot.fiscal_year && Number(snapshot.fiscal_year) !== year) throw new Error("snapshot of another year");
    const nb = noBalance(year);
    log({ event: "remote_lookup", ip, number, what, year });
    return [200, { schema: SCHEMA, ...src, year, noBalance: nb ? [...nb] : null, snapshot }];
  }

  async function route(req, ip, key) {
    const refused = gate(req, ip);
    if (refused) return refused;
    if (key === "GET /edari/ping") return [200, { schema: SCHEMA, ...sourceNow(), ...edariLib.yearsInfo() }];
    if (key === "POST /edari/by-number") return byNumber(req, ip);
    if (key === "POST /edari/voucher-by-number" && voucherLookup) return byNumber(req, ip, voucherLookup, "voucher");
    return [404, { error: "not_found" }];
  }

  return async function handle(req, res) {
    const ip = plainIp(req.socket && req.socket.remoteAddress);
    const key = `${req.method} ${String(req.url || "").split("?")[0]}`;
    try {
      const [status, body] = await route(req, ip, key);
      return send(res, status, body);
    } catch (err) {
      if (err && err.reply) return send(res, err.reply[0], err.reply[1]);
      log({ event: "remote_error", ip, route: key, error: String(err && err.message || err).slice(0, 200) });
      return send(res, 503, { error: "edari_unavailable" });
    }
  };
}

// ─── OZKUSER: العميل ────────────────────────────────────────────────────────
// شهادة OZK2026 المثبّتة: PEM واحدة؛ التحقق ببصمتها SHA-256 بالضبط بدل اسم المضيف (الاتصال بعنوان IP).
function pinnedCert(certPem) {
  let x;
  try { x = new crypto.X509Certificate(String(certPem || "")); } catch { throw new Error("edari remote: شهادة OZK2026 غير صالحة"); }
  const fp = x.fingerprint256;
  return {
    ca: x.toString(),
    checkServerIdentity: (_host, cert) => (cert && cert.fingerprint256 === fp ? undefined : new Error("edari remote: شهادة الخادم لا تطابق شهادة OZK2026 المثبّتة")),
  };
}

function remoteRequest({ url, token, timeoutMs, certPem }) {
  const base = new URL(url);
  if (base.protocol !== "https:" || base.username || base.password || (base.pathname !== "/" && base.pathname !== "")) {
    throw new Error("edari remote: url يجب أن يكون https://<عنوان>:<منفذ> فقط");
  }
  const pin = pinnedCert(certPem);
  return (method, pathName, body) => new Promise((resolve, reject) => {
    const payload = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const req = https.request({
      host: base.hostname, port: base.port || 443, method, path: pathName, timeout: timeoutMs,
      ca: pin.ca, checkServerIdentity: pin.checkServerIdentity, rejectUnauthorized: true, minVersion: "TLSv1.2", agent: false,
      headers: { Authorization: `Bearer ${token}`, Accept: "application/json", ...(payload ? { "Content-Type": "application/json", "Content-Length": payload.length } : {}) },
    }, (res) => {
      let size = 0;
      const chunks = [];
      res.on("data", (c) => { size += c.length; if (size > MAX_RESPONSE) { req.destroy(new Error("edari remote: response too large")); } else chunks.push(c); });
      res.on("end", () => {
        let json = null;
        try { json = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* يُرفض أدناه */ }
        resolve({ status: res.statusCode, json });
      });
      res.on("error", reject);
    });
    req.on("timeout", () => req.destroy(new Error("edari remote: timeout")));
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

class RemoteRefusal extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

// واجهة createEdariFlow نفسها، فلا يتغيّر في الخادم إلا مصدر اللقطة.
function createRemoteEdariFlow({ url, token, certPem, timeoutMs = 130_000, mapping, request = null }) {
  if (!TOKEN_RE.test(String(token || ""))) throw new Error("edari remote: token غير صالح");
  const raw = request || remoteRequest({ url, token, timeoutMs, certPem });
  // انقطاع الشبكة أو مهلة ⇒ «غير متاح» برسالة ثابتة (التفاصيل في سجل الخادم وحده).
  const call = async (...args) => {
    try { return await raw(...args); } catch (err) {
      console.error(`Edari remote: ${err && err.message || err}`);
      return { status: 0, json: null };
    }
  };
  // التدفق المحلي نفسه (createEdariFlow) واللقطة وحدها من OZK2026؛ mapping غائب ⇒ ربط المستودع الملتزم.
  const flowFor = (lookup) => edariLib.createEdariFlow(mapping ? { lookup, mapping } : { lookup });
  const local = flowFor(null);
  let lastNoBalance = null;
  let lastCutoverAt = null;
  // السنوات كما يعلنها OZK2026 (هو مرجع السنة النشطة). مستمع قديم لا يعلنها ⇒ 2026 وحدها.
  let years = { years: [BARE_ID_YEAR], activeYear: BARE_ID_YEAR };
  function noteYears(j) {
    if (Array.isArray(j.years) && j.years.length && j.years.every((y) => Number.isInteger(y)) && j.years.includes(j.activeYear)) years = { years: j.years, activeYear: j.activeYear };
  }

  function refusalFor(r) {
    if (r.status === 409) return new RemoteRefusal("REMOTE_OFF", "الطباعة اليدوية متوقفة في ملف أوضاع المزوّد على OZK2026.");
    if (r.status === 401 || r.status === 403) return new RemoteRefusal("REMOTE_DENIED", "جهاز الإداري OZK2026 رفض هذا الجهاز (العنوان أو الرمز السري).");
    return new RemoteRefusal("REMOTE_UNAVAILABLE", "تعذّرت القراءة من الإداري عبر OZK2026 — تأكد أن OZK2026 يعمل ومتصل بالشبكة.");
  }

  async function ping() {
    const r = await call("GET", "/edari/ping");
    if (r.status !== 200 || !r.json || r.json.schema !== SCHEMA) throw refusalFor(r);
    noteYears(r.json);
    return { source: r.json.source, cutoverAt: r.json.cutoverAt || null };
  }

  // لقطة خام من OZK2026 + حالته (وقت التحويل وقائمة الحسابات النقدية) مع كل قراءة.
  async function fetchSnapshot(route, number, year) {
    const r = await call("POST", route, { number, year: Number(year) || 0 });
    if (r.status !== 200 || !r.json || r.json.schema !== SCHEMA || !r.json.snapshot) throw refusalFor(r);
    if (r.json.source !== "edari") throw new RemoteRefusal("REMOTE_OFF", "الطباعة اليدوية متوقفة في ملف أوضاع المزوّد على OZK2026.");
    lastNoBalance = Array.isArray(r.json.noBalance) ? new Set(r.json.noBalance.map((x) => String(x))) : null;
    // مستمع قديم لا يذكر السنة ⇒ لقطته من 2026. سنة غير المطلوبة ⇒ رفض، لا مستند من سنة أخرى.
    const got = r.json.year === undefined ? BARE_ID_YEAR : r.json.year;
    if (year && Number(year) !== got) throw new RemoteRefusal("REMOTE_UNAVAILABLE", `أداة OZK2026 لا تقرأ سنة ${Number(year)} — حدّثها أولاً. لم يُطبع شيء.`);
    lastCutoverAt = r.json.cutoverAt || null;
    return { ...r, year: got };
  }

  async function search(number, { year = null } = {}) {
    const r = await fetchSnapshot("/edari/by-number", number, year);
    // التصنيف والرفض محلياً بالكود نفسه وبوقت التحويل المعلن على OZK2026 (ملف أوضاعه هو المرجع).
    const snapshot = r.json.snapshot;
    return edariLib.buildEdariHeaders(edariLib.fromByNumberSnapshot(snapshot), local.mappingFor(r.year), { number, cutoverAt: r.json.cutoverAt || null, year: r.year });
  }

  return {
    remote: true,
    ping,
    isDocId: local.isDocId,
    mappingReady: local.mappingReady,
    search,
    // سندات القبض والدفع: اللقطة الخام وحدها، والتصنيف محلياً (voucher-source.js) بوقت تحويل OZK2026.
    voucherLookup: async (number, year) => { const r = await fetchSnapshot("/edari/voucher-by-number", number, year); return { ...r.json.snapshot, fiscal_year: r.year }; },
    years: () => years,
    mappingFor: local.mappingFor,
    cutoverAt: () => lastCutoverAt,
    noBalance: () => lastNoBalance,
    roadInvoice: local.roadInvoice,
    // الحسابات النقدية بلا رصيد: ملف هذا الجهاز إن وُجد، وإلا قائمة OZK2026 مع آخر قراءة.
    originalInvoice: (header, opts = {}) => local.originalInvoice(header, { ...opts, noBalance: opts.noBalance || lastNoBalance }),
  };
}

module.exports = { SCHEMA, ipMatcher, pinnedCert, readTokenFile, tokenMatches, createRemoteServeHandler, createRemoteEdariFlow, remoteRequest, RemoteRefusal };
