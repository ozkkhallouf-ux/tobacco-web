#!/usr/bin/env node
"use strict";
// عامل بوت الموظفين «OZK STAFF» (طلب المالك 2026-12-22): مستندات الزبائن الجديدة إلى مجموعة الموظفين، كل مستند برسالة.
//
// عملية منفصلة يشغّلها run-edari-archive.ps1 بعد عامل الأرشيف، على اللقطة نفسها. تقرأ مهام الأرشيف قراءةً فقط ولا تكتب
// في مجلدها، ولا تنتظر Drive ولا تيليغرام المالك؛ حالتها وسجلها وسرّها ودالتها مستقلة، ففشل أي بوت لا يمسّ الآخر.
//
// ما يُرسل: سند قبض، سند دفع، فاتورة جملة، مرتجع مبيعات جملة. ولا شيء غيرها أبداً: المشتريات (كلفة)، والمفرق، والمناقلات،
// وسندات الموردين والمصاريف والحسابات النقدية العامة، والملخص اليومي والأرباح وأي تقرير لا مسار لها هنا.
//   • السند: القالب الرسمي نفسه بنسخة الزبون (customerCopy: بلا صندوق ولا رمز حساب ولا رقم قيد ولا بيان).
//   • الفاتورة والمرتجع: ملف PDF المالك نفسه بايتاً ببايت (لا معلومات داخلية فيه).
//
// الجديد فقط: مستند أُنشئ بعد لحظة تفعيل نوعه في لوحة المالك (يفرضه الخادم أيضاً). اللحاق والتعديل التاريخي لا يُرسلان.
// مرة واحدة: الخادم يحجز المستند قبل الإرسال (الهجرة 63)، وضياع حالة هذا العامل لا يكرّر شيئاً.
// التعديل والإلغاء: كل دورة تُطابق ما في المجموعة مع اللقطة الحالية. اختلاف ثبت في لقطتين ⇒ تُسحب الرسالة القديمة فوراً،
// ثم تُرسل النسخة المعدّلة حين يؤرشفها عامل الأرشيف. مستند يعود كما كان بعد إلغائه يُرسل من جديد.

const { activeMappingFile } = require("../lib/fiscal-year");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");

const vouchers = require("./edari-archive-vouchers");
const { voucherExpectations, renderAndCheck } = require("./edari-archive-check");
const { edariConfig, canonicalOptions, readUserConfig, armWatchdog } = require("./edari-archive");
const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source");
const { fingerprint } = require("../lib/canonical-invoice");

const TOOLS = path.join(__dirname, "..", "..", "tools");
const { buildVoucherHtml, voucherNumber } = require(path.join(TOOLS, "manual-a4-print", "lib", "voucher-html"));

const EDARI_DIR = path.join(process.env.ProgramData || process.env.PROGRAMDATA || path.join(os.homedir(), ".ozk"), "OZK-TOBACCO", "EdariArchive");
const CONFIG_FILE = path.join(EDARI_DIR, "staff-config.json");
const VOUCHER_TYPES = Object.freeze(["receipt", "payment_voucher"]);
const DOC_TYPES = Object.freeze([...VOUCHER_TYPES, "wholesale_invoice", "sale_return"]);
const DEFAULTS = Object.freeze({
  enabled: false, edgeUrl: "", dataDir: path.join(EDARI_DIR, "staff"), confirmSeconds: 60, maxPerCycle: 12, cycleTimeoutSeconds: 75,
  // إلغاءات كثيرة معاً غالباً لقطة ناقصة لا قرار محاسب: تُحجز حتى تثبت هذه المدة.
  massCancelLimit: 5, massCancelHoldMinutes: 30,
});
const OPEN_BOUND = "1970-01-01T00:00:00Z";
const INTERNAL_TEXT = /إلى الصندوق|من الصندوق|رقم القيد المحاسبي|غير متاح|(^|[\n\t])\s*البيان\s*([\n\t]|$)/;
// أعطال القناة كلها لا المستند: تُوقف الدورة بدل تكرارها على كل مستند.
const CHANNEL_ERRORS = new Set(["offline", "rate_limited", "bad_token", "bot_not_in_group", "chat_not_found", "chat_migrated", "unauthorized", "server"]);

const sha = (x) => crypto.createHash("sha256").update(x).digest("hex");

function staffConfig(user = {}) {
  const cfg = { ...DEFAULTS, ...user };
  if (cfg.enabled === true && !(Number(cfg.confirmSeconds) >= 30 && Number(cfg.maxPerCycle) >= 1 && Number(cfg.maxPerCycle) <= 18)) {
    throw new Error("staff-config.json: confirmSeconds لا يقل عن 30 وmaxPerCycle بين 1 و18");
  }
  return cfg;
}

// ما يراه الزبون من السند. الصندوق والبيان ورمز الحساب خارجه: تغييرها وحدها لا يعيد الإرسال ولا يسحب رسالة صحيحة.
function customerView(v) {
  return [v.kind, voucherNumber(v, v.kind === "receipt").docNo, v.date, v.party.seq, v.party.name, v.amount, v.currencyIso, v.partyAmount, v.partyCurrencyIso, v.amountUsd];
}
// المطابقة مع اللقطة الحالية بلا اسم الحساب: إعادة تسمية زبون في دليل الحسابات ليست تعديلاً لسنداته، ولا يصنع لها الأرشيف
// نسخة، فكان السحب يترك المحاسب بلا سند.
const comparable = (v) => JSON.stringify(customerView({ ...v, party: { ...v.party, name: "" } }));
const customerVoucher = (v, balance) => v.party && v.party.kind === "customer" && !(balance && balance.hidden === true);

// عميل دالة staff-voucher-notify. يرمي { code } لأعطال النقل؛ رفض تيليغرام الصريح يعود في الرد (status: failed).
function createStaffClient({ url, secret, fetchImpl = globalThis.fetch, timeoutMs = 65_000 }) {
  const base = String(url || "").replace(/\/$/, "");
  if (!/^https:\/\/[a-z0-9-]+\.supabase\.co\/functions\/v1\/staff-voucher-notify$/.test(base)) throw new Error("عنوان دالة بوت الموظفين غير معتمد");
  if (!secret) throw new Error("سرّ بوت الموظفين غير محفوظ (set-secret.ps1 -Name staff-notify)");
  async function post(route, init) {
    let res;
    try {
      res = await fetchImpl(`${base}/${route}`, { method: "POST", ...init, headers: { ...init.headers, "x-ozk-staff-secret": secret }, signal: AbortSignal.timeout(timeoutMs) });
    } catch {
      throw Object.assign(new Error("offline"), { code: "offline" });
    }
    const data = await res.json().catch(() => null);
    if (res.ok && data && data.ok === true) return data;
    const detail = String((data && data.error) || res.status).slice(0, 60);
    throw Object.assign(new Error(detail), { code: res.status === 401 ? "unauthorized" : res.status === 400 ? "rejected" : "server", detail });
  }
  const json = (route, body) => post(route, { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  return {
    sync: async (body) => (await json("sync", body)).settings,
    voidDoc: (sourceGuid, reason) => json("void", { source_guid: sourceGuid, reason }),
    send(fields, pdf) {
      const form = new FormData();
      for (const [k, v] of Object.entries(fields)) form.append(k, String(v));
      form.append("file", new Blob([pdf], { type: "application/pdf" }), "document.pdf");
      return post("send", { body: form });
    },
  };
}

// مهام الأرشيف كما هي على القرص، قراءة فقط (createStore يعزل الملف التالف وينشئ مجلدات، فلا يُستعمل هنا).
function readJobs(archiveDir) {
  const dir = path.join(archiveDir, "jobs");
  const out = [];
  for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
    if (!f.endsWith(".json")) continue;
    try { out.push(JSON.parse(fs.readFileSync(path.join(dir, f), "utf8"))); } catch { /* يُكتب ذرّياً؛ التالف شأن عامل الأرشيف */ }
  }
  return out.filter((j) => j.provider === "edari" && DOC_TYPES.includes(j.docType) && (!VOUCHER_TYPES.includes(j.docType) || j.voucherDoc));
}

function groupJobs(jobs) {
  const groups = new Map();
  for (const j of jobs) {
    if (!groups.has(j.sourceGuid)) groups.set(j.sourceGuid, []);
    groups.get(j.sourceGuid).push(j);
  }
  return [...groups.entries()].map(([guid, list]) => {
    // نوع السند قد يتغيّر بالتعديل (قبض ⇒ دفع) والترقيم لكل نوع، فالأحدث بوقت الإنشاء لا برقم النسخة.
    const job = list.reduce((a, b) => (Date.parse(b.createdAt) > Date.parse(a.createdAt) || (b.createdAt === a.createdAt && b.version > a.version) ? b : a));
    const created = Math.min(...list.map((j) => Date.parse(j.edariCreatedAt || "")));
    return { guid, job, created, historical: list.some((j) => j.catchUp || j.historicalEdit) || !Number.isFinite(created) };
  }).sort((a, b) => a.created - b.created);
}

// حالة المستند في اللقطة الحالية: match | differs | gone | frozen (لا حكم من هذه اللقطة).
function createChecker({ snap, archiveCfg, mapping, noBalance }) {
  const year = (d) => String(d || "").slice(0, 4);
  const rows = vouchers.voucherRows(snap, { unit: true });
  const ledgerYears = new Set(snap.ledger_raw.map((r) => year(r.Date)));
  const headYears = new Set((snap.invoice_heads_raw || []).map((h) => year(h.Date)));
  let built;
  function invoices() {
    if (built === undefined) {
      try {
        const b = buildCanonicalInvoices(snap, snap, mapping, canonicalOptions(archiveCfg));
        built = { byDoc: new Map(b.printable.map((x) => [String(x.canonical.docId).toLowerCase(), x.canonical])), refused: new Set(b.refused.map((x) => String(x.docId).toLowerCase())) };
      } catch (err) {
        if (!err || err.code !== "PRINT_UNMAPPED") throw err;
        built = null;
      }
    }
    return built;
  }
  return function check(job) {
    if (VOUCHER_TYPES.includes(job.docType)) {
      // سنة مالية جديدة بملفات جديدة: اختفاء سندات السنة كلها ليس إلغاءً.
      if (!ledgerYears.has(year(job.date))) return "frozen";
      const num = job.edariDocId.slice("voucher:".length);
      if (!rows.has(num)) return "gone";
      const r = vouchers.classify(snap, num, { cutoverAt: OPEN_BOUND, mapping, noBalance, ignoreCreated: true, unit: true });
      if (!r.printable || !r.posted || !customerVoucher(r.voucher, r.balance)) return "gone";
      return comparable(r.voucher) === comparable(job.voucherDoc.voucher) ? "match" : "differs";
    }
    if (!headYears.has(year(job.date))) return "frozen";
    const b = invoices();
    if (!b) return "frozen";
    const id = String(job.edariDocId).toLowerCase();
    const c = b.byDoc.get(id);
    if (!c) return b.refused.has(id) ? "differs" : "gone";
    if (!c.posted) return "gone";
    return fingerprint(c) === job.versionHash ? "match" : "differs";
  };
}

function createStaffWorker({ cfg, archiveDir, client, check, renderer = null, paper = null, now = () => Date.now(), log = () => {}, host = "" }) {
  const stateFile = path.join(cfg.dataDir, "state.json");
  fs.mkdirSync(path.join(cfg.dataDir, "pdf"), { recursive: true });
  let state = { items: {}, pending: [], held: null };
  try { state = { ...state, ...JSON.parse(fs.readFileSync(stateFile, "utf8")) }; } catch { /* أول تشغيل أو حالة تالفة: الخادم يمنع التكرار */ }
  function save() {
    fs.writeFileSync(`${stateFile}.tmp`, JSON.stringify(state));
    fs.renameSync(`${stateFile}.tmp`, stateFile);
  }
  const emit = (event, job, data = {}) => log({ at: new Date(now()).toISOString(), event, ...(job ? { docType: job.docType, number: job.number, version: job.version } : {}), ...data });

  // { hash, fields, pdf() } أو null إن لم يكن المستند لزبون محدد.
  function describe({ guid, job, created }) {
    const common = { source_guid: guid, doc_type: job.docType, doc_date: job.date, voucher_created_at: new Date(created).toISOString() };
    if (VOUCHER_TYPES.includes(job.docType)) {
      const { voucher: v, balance } = job.voucherDoc;
      if (!v.posted || !customerVoucher(v, balance)) return null;
      const docNo = voucherNumber(v, v.kind === "receipt").docNo;
      const hash = sha(JSON.stringify([customerView(v), balance && balance.found === true ? [balance.previous, balance.current] : null]));
      return {
        hash,
        fields: { ...common, doc_no: docNo, customer_name: v.party.name, amount: v.amount, currency: v.currencyIso, whole: v.party.currency === "USD" && v.currencyIso === "USD" ? 1 : 0, content_hash: hash },
        async pdf() {
          const out = path.join(cfg.dataDir, "pdf", `${hash.slice(0, 32)}.pdf`);
          const r = await renderAndCheck({ renderer, paper, requireOfficialFont: true }, buildVoucherHtml(v, balance, { customerCopy: true }), voucherExpectations(v, balance, { docNo }), out);
          const bytes = fs.readFileSync(out);
          fs.unlinkSync(out);
          if (INTERNAL_TEXT.test(r.text)) throw Object.assign(new Error("internal text in customer copy"), { code: "internal_text" });
          return bytes;
        },
      };
    }
    return {
      hash: job.versionHash,
      fields: { ...common, doc_no: job.number, customer_name: job.customerName, amount: job.amount, currency: job.currencyIso, whole: job.currencyIso === "USD" ? 1 : 0, content_hash: job.versionHash },
      async pdf() {
        const bytes = fs.readFileSync(path.join(archiveDir, "pdf", `${job.jobId}.pdf`));
        if (sha(bytes) !== job.pdfSha256) throw Object.assign(new Error("archive pdf changed"), { code: "pdf_changed" });
        return bytes;
      },
    };
  }

  function backoff(it, code, retryAfter) {
    it.attempts = (it.attempts || 0) + 1;
    it.error = String(code || "error").slice(0, 60);
    it.nextAt = now() + Math.max(Number(retryAfter) || 0, Math.min(1800, 30 * 2 ** Math.min(it.attempts, 6))) * 1000;
  }

  // اختلاف يُحتسب حين يثبت في دورتين متتاليتين تفصلهما confirmSeconds: اللقطة قد تُؤخذ أثناء حفظ القيد.
  function confirmed(it, seen) {
    if (seen === "match") { delete it.stale; return false; }
    if (!it.stale || it.stale.seen !== seen) it.stale = { seen, since: now(), n: 0 };
    it.stale.n++;
    return it.stale.n >= 2 && now() - it.stale.since >= cfg.confirmSeconds * 1000;
  }

  async function voidLive(it, g, reason) {
    const r = await client.voidDoc(g.guid, reason);
    if (r.status === "voided" || r.status === "none") {
      Object.assign(it, { status: "voided", attempts: 0, nextAt: 0, error: null });
      emit("voided", g.job, { reason, state: r.state || r.status });
      return true;
    }
    backoff(it, r.error || r.status, r.retry_after);
    emit("void_failed", g.job, { reason, error: it.error });
    return false;
  }

  async function send(it, g, doc) {
    const r = await client.send(doc.fields, await doc.pdf());
    emit("send", g.job, { status: r.status, error: r.error || null });
    if (r.status === "sent" || r.status === "unknown") Object.assign(it, { status: r.status, hash: doc.hash, delivered: true, attempts: 0, nextAt: 0, error: r.status === "unknown" ? "delivery_unknown" : null });
    else if (r.status === "must_void") Object.assign(it, { status: "sent", hash: null, delivered: true }); // حالة محلية ضائعة: السحب في الخطوة التالية
    else if (r.status === "in_progress") it.nextAt = now() + 60_000;
    else if (r.status === "disabled" || r.status === "before_activation") Object.assign(it, { status: r.status });
    else backoff(it, r.error || r.status, r.retry_after);
    return r;
  }

  const live = (it) => it.status === "sent" || it.status === "unknown";

  async function cycle() {
    const deadline = now() + (cfg.cycleTimeoutSeconds - 30) * 1000;
    const out = { status: "ok", sent: 0, voided: 0, pending: 0, unknown: 0, held: null };
    const beat = () => ({ host, pending: state.pending, pending_count: state.pendingCount || 0, held: state.held });
    let settings;
    try { settings = await client.sync(beat()); } catch (err) {
      emit("sync_failed", null, { error: err.code || "error", detail: err.detail });
      return { ...out, status: err.code || "error" };
    }
    for (const guid of settings.retry || []) {
      const it = state.items[guid];
      if (it && it.status !== "voided") Object.assign(it, { status: "pending", attempts: 0, nextAt: 0, error: null });
    }

    // المرحلة 1: مطابقة كل مستند معنيّ مع اللقطة الحالية، بلا أي أثر.
    const work = [];
    for (const g of groupJobs(readJobs(archiveDir))) {
      if (g.historical) continue;
      const k = (settings.kinds || {})[g.job.docType] || {};
      const it = state.items[g.guid] || {};
      const allowed = k.on === true && (it.delivered === true || g.created >= Date.parse(k.since || ""));
      if (!live(it) && !allowed) continue;
      const doc = describe(g);
      if (!doc && !live(it)) continue;
      const seen = doc ? check(g.job) : "gone";
      if (seen === "frozen") continue;
      state.items[g.guid] = it;
      work.push({ g, it, doc, allowed, seen, stale: confirmed(it, seen) });
    }

    const cancels = work.filter((w) => w.stale && w.seen === "gone" && live(w.it));
    if (cancels.length > cfg.massCancelLimit) {
      state.massSince = state.massSince || now();
      if (now() - state.massSince < cfg.massCancelHoldMinutes * 60_000) state.held = "mass_cancellation";
      else state.held = null;
    } else { state.held = null; delete state.massSince; }

    // المرحلة 2: السحب أولاً (رسالة خاطئة قائمة أخطر من تأخر جديدة)، ثم الإرسال بترتيب الإنشاء.
    let stop = null;
    const guard = async (w, fn) => {
      try { return await fn(); } catch (err) {
        backoff(w.it, err.code || err.check || "error");
        emit("failed", w.g.job, { error: w.it.error, detail: err.detail || err.check || null });
        return null;
      } finally {
        if (CHANNEL_ERRORS.has(w.it.error)) stop = w.it.error;
        save();
      }
    };
    const due = (it) => !(Number(it.nextAt) > now());
    for (const w of work) {
      if (stop || !live(w.it) || !due(w.it)) continue;
      const replaced = w.seen === "match" && w.doc.hash !== w.it.hash;
      if (!replaced && !w.stale) continue;
      if (w.seen === "gone" && state.held) continue;
      if (await guard(w, () => voidLive(w.it, w.g, w.seen === "gone" ? "cancelled" : "edited"))) out.voided++;
    }
    for (const w of work) {
      if (stop || out.sent >= cfg.maxPerCycle || now() > deadline) break;
      if (live(w.it) || !w.allowed || w.seen !== "match" || !due(w.it)) continue;
      const r = await guard(w, () => send(w.it, w.g, w.doc));
      if (r && r.status === "sent") out.sent++;
    }

    const waiting = work.filter((w) => (live(w.it) ? w.stale || w.seen !== "match" || w.it.hash !== w.doc.hash : w.allowed && w.seen === "match" && !["disabled", "before_activation"].includes(w.it.status)));
    const pending = waiting.slice(0, 50).map((w) => ({ doc_type: w.g.job.docType, doc_no: w.doc ? String(w.doc.fields.doc_no) : String(w.g.job.number), action: live(w.it) ? "void" : "send", attempts: w.it.attempts || 0, error: w.it.error || null }));
    const changed = JSON.stringify([pending, waiting.length, state.held]) !== JSON.stringify([state.pending, state.pendingCount || 0, state.reportedHeld || null]);
    Object.assign(state, { pending, pendingCount: waiting.length });
    Object.assign(out, { pending: waiting.length, unknown: work.filter((w) => w.it.status === "unknown").length, held: state.held, ...(stop ? { status: stop } : {}) });
    if (changed && stop !== "offline") {
      try { await client.sync(beat()); state.reportedHeld = state.held; } catch { /* تصل في الدورة التالية */ }
    }
    save();
    return out;
  }
  return { cycle, describe, get state() { return state; } };
}

async function main(argv) {
  const arg = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : null; };
  const file = process.env.OZK_EDARI_STAFF_CONFIG || CONFIG_FILE;
  const cfg = staffConfig(fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : {});
  if (cfg.enabled !== true) return { status: "off" };
  if (!arg("snap")) throw new Error("--snap required");
  const archiveCfg = edariConfig(readUserConfig());
  const watchdog = armWatchdog(cfg.cycleTimeoutSeconds, () => { console.error("edari-archive-staff: cycle timeout"); process.exit(124); });
  const DA = path.join(TOOLS, "drive-invoice-archive", "lib");
  const { createRenderer } = require(path.join(DA, "renderer"));
  const { paperFor } = require(path.join(TOOLS, "manual-a4-print", "lib", "paper"));
  const { readSecret } = require(path.join(DA, "secrets"));
  const { loadSnapshot } = require("./edari-shadow-sync");
  const { readNoBalanceParties } = require("./edari-print-preview");
  const client = createStaffClient({ url: cfg.edgeUrl, secret: readSecret("staff-notify", archiveCfg.secretDir) });
  const renderer = createRenderer({ browserPath: archiveCfg.browserPath });
  const logDir = path.join(cfg.dataDir, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const log = (e) => { try { fs.appendFileSync(path.join(logDir, `staff-${e.at.slice(0, 7)}.jsonl`), `${JSON.stringify(e)}\n`); } catch { /* السجل لا يوقف العامل */ } };
  try {
    const mapping = JSON.parse(fs.readFileSync(archiveCfg.mappingPath || activeMappingFile(), "utf8"));
    const check = createChecker({ snap: loadSnapshot(arg("snap")).raw, archiveCfg, mapping, noBalance: readNoBalanceParties(archiveCfg.noBalancePartiesPath) });
    return await createStaffWorker({ cfg, archiveDir: archiveCfg.dataDir, client, check, renderer, paper: paperFor("A4", { papers: ["A4"] }), log, host: os.hostname() }).cycle();
  } finally {
    await renderer.close().catch(() => {});
    watchdog.cancel();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((r) => { console.log(JSON.stringify(r)); process.exit(0); }, (e) => { console.error(e && e.message); process.exit(1); });
}

module.exports = { DEFAULTS, DOC_TYPES, CONFIG_FILE, INTERNAL_TEXT, staffConfig, customerView, createStaffClient, readJobs, groupJobs, createChecker, createStaffWorker, main };
