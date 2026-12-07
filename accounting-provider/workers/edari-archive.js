"use strict";
// مصدر الإداري لعامل أرشفة الفواتير على Google Drive + إرسالها على تيليغرام (المرحلة A) — مسودة، غير مجدول.
//
// لا يغيّر عامل الأمين (tools/drive-invoice-archive/worker.js): ذاك يبقى كما هو ويصير idle حين يقول ملف الأوضاع
// إن الأرشفة على الإداري. هذا عامل مستقل يعيد استعمال مراحل الأمين نفسها حرفياً (store + archiver.uploadStage
// + notifyStage + reportStage + Drive + دالة Edge)، ويستبدل مرحلة «الرصد» وحدها بمصدر الإداري:
//
//   لقطة الإداري (edari-snapshot.ps1) ← edari-sync-state (ADDED/CHANGED مقابل خط الأساس) ← الفاتورة الموحّدة
//   ← فاتورة جملة بيع وحدها (دفتر المفرق «مبيعات مركز» مستثنى كما في الأمين) ← emissionDecision (لا منقول من الأمين،
//   لا قبل التحويل) ← ثبات stableSeconds ← PDF بالقالب الرسمي A4 ← طابور الأمين نفسه
//   ← قبل الرفع: مطالبة دفتر المُصدِرات «archive» ← رفع ← تأكيد (finish)
//   ← قبل الإرسال: مطالبة «telegram» (حين يتبع مجال telegram الإداري) ← إرسال ← تأكيد.
//
// النسخ: عامل الأمين يؤرشف الفاتورة المعدّلة نسخةً جديدة (V2) بجانب الأولى إن تغيّرت بصمتها. هنا كذلك، لكن
// CHANGED لا يُقبل إلا لفاتورة أرشفها هذا العامل نفسه (أو ما زالت في انتظاره): الإداري يعيد إنشاء أسطر الفاتورة
// المعدّلة بوقت إنشاء جديد، فتعديل فاتورة تاريخية لا يجعلها «جديدة» أبداً.
//
// التشغيل الحقيقي (رفع أو إرسال) يتطلب الأمرين معاً: وضع العامل drive|live في الإعداد (مفتاح العامل القائم)
// وملف C:\ProgramData\OZK-TOBACCO\EdariArchive\archive-enabled.flag. غياب أيهما ⇒ dry-run (PDF محلي فقط).
//
//   node edari-archive.js --baseline --snap <لقطة full>     خط الأساس (قراءة فقط، بلا أي أثر) — قبل التحويل
//   node edari-archive.js --once --snap <لقطة> [--ref <لقطة مرجعية>]   دورة واحدة
//   node edari-archive.js --status

const fs = require("fs");
const os = require("os");
const path = require("path");
const crypto = require("crypto");

const { loadModes, roleFor, DEFAULT_PATH: MODES_PATH } = require("../lib/local-modes");
const { loadEdariAccess } = require("../lib/worker-gate");
const { createEmitterLedger, MODES: LEDGER_MODES } = require("../lib/emitter-ledger-client");
const { emissionDecision, accountingDocKey, fingerprint, consistencyIssues } = require("../lib/canonical-invoice");
const { toPrintModel } = require("../lib/print-model");
const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source");
const syncState = require("./edari-sync-state");
const { balanceFor, readNoBalanceParties } = require("./edari-print-preview");
const { loadSnapshot } = require("./edari-shadow-sync");
const { damascusDate } = require("./edari-reprint");

const DA = path.join(__dirname, "..", "..", "tools", "drive-invoice-archive", "lib");
const { createStore, STATUS } = require(path.join(DA, "store"));
const { createArchiver } = require(path.join(DA, "archiver"));
const { MODES, DEFAULTS, APPROVED_ACCOUNT, BASE_DIR: DRIVE_BASE_DIR } = require(path.join(DA, "config"));
const { jobIdFor, sha256 } = require(path.join(DA, "fingerprint"));
const template = require(path.join(__dirname, "..", "..", "tools", "ameen-autoprint", "invoice-html.js"));

const DOC_TYPE = "wholesale_invoice"; // المجلد نفسه على Drive والنوع نفسه في جدول الأرشيف
const HASH_SCHEMA = "edari-canonical-v1";
const PROGRAM_DATA = process.env.ProgramData || process.env.PROGRAMDATA || path.join(os.homedir(), ".ozk");
const EDARI_DIR = path.join(PROGRAM_DATA, "OZK-TOBACCO", "EdariArchive");
const FLAG_FILE = path.join(EDARI_DIR, "archive-enabled.flag");
const CONFIG_FILE = path.join(EDARI_DIR, "config.json");

const EDARI_DEFAULTS = Object.freeze({
  mode: "dry-run",
  ledgerMode: "off",
  stableSeconds: 180,
  dataDir: path.join(EDARI_DIR, "data"),
  secretDir: DRIVE_BASE_DIR, // نفس أسرار عامل الأمين (حساب Google المعتمد وسرّ دالة الإشعار)
  modesPath: MODES_PATH,
  mappingPath: "",
  noBalancePartiesPath: "",
  lockPort: 47618,
  maxPendingDays: 7,
});

// UUID ثابت بنمط الإصدار 5 من sha256 (كمعرّف سند القبض المشتق): جدول الأرشيف ودالة Edge يطلبان source_guid
// وcustomer_guid بصيغة UUID، ومعرّفات الإداري أرقام (Seq). البادئة تمنع أي تصادم مع معرّف أمين.
function derivedGuid(kind, id) {
  const h = crypto.createHash("sha256").update(`ozk-edari-${kind}|${String(id).trim().toLowerCase()}`).digest();
  h[6] = (h[6] & 0x0f) | 0x50;
  h[8] = (h[8] & 0x3f) | 0x80;
  const x = h.subarray(0, 16).toString("hex");
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20, 32)}`;
}

function validateEdariConfig(cfg) {
  const errors = [];
  if (!MODES[cfg.mode]) errors.push(`mode غير معروف: ${cfg.mode}`);
  if (!LEDGER_MODES.includes(cfg.ledgerMode)) errors.push(`ledgerMode يجب أن يكون ${LEDGER_MODES.join("|")}`);
  if (String(cfg.expectedAccountEmail || "").trim().toLowerCase() !== APPROVED_ACCOUNT) errors.push("expectedAccountEmail يجب أن يكون الحساب المعتمد وحده");
  if (!(Number(cfg.stableSeconds) >= 60)) errors.push("stableSeconds لا يقل عن 60");
  if (MODES[cfg.mode] && MODES[cfg.mode].notify && !cfg.edgeUrl) errors.push("live يتطلب edgeUrl");
  if (errors.length) throw new Error(`إعداد أرشيف الإداري غير صالح: ${errors.join("؛ ")}`);
  return cfg;
}

// إعداد العامل: افتراضات عامل الأمين (المحاولات، التراجع، التجميع...) + مفاتيح الإداري. لا حصر تجربة ولا
// لقطة أساس أمين هنا: نطاق الإنتاج = خط أساس edari-sync-state + cutoverAt + emissionDecision.
function edariConfig(user = {}) {
  const cfg = { ...DEFAULTS, ...EDARI_DEFAULTS, ...user, receipts: { ...DEFAULTS.receipts, enabled: false } };
  cfg.pilotInvoiceGuids = [];
  cfg.baselineGuids = [];
  cfg.newInvoicesFrom = "";
  return validateEdariConfig(cfg);
}

// الوضع الفعلي: التشغيل الحقيقي يحتاج مفتاح العامل القائم (mode) وملف التفعيل معاً.
function effectiveMode(cfgMode, flagPresent) {
  return flagPresent && MODES[cfgMode] ? cfgMode : "dry-run";
}

function createEdariArchive({ cfg, store, renderer, paper, getDrive = () => null, edge = null, rpc = null, log = () => {}, now = () => Date.now(),
  loadModesFile = () => loadModes(cfg.modesPath, loadEdariAccess()), flagPresent = () => fs.existsSync(FLAG_FILE), mapping, noBalance = null,
  syncFile = path.join(cfg.dataDir, "edari-sync-state.json") }) {
  const ledger = createEmitterLedger({ mode: cfg.ledgerMode, rpc, log: (e) => emit("ledger", e) });

  function emit(event, data) {
    log({ at: new Date(now()).toISOString(), event, provider: "edari", ...data });
  }

  function edState() {
    const s = store.state;
    s.edari = s.edari || {};
    s.edari.pending = s.edari.pending || {};
    s.edari.skipped = s.edari.skipped || {};
    return s.edari;
  }

  // خط الأساس: قراءة فقط. لقطة كاملة إلزامية، ولا كتابة فوق خط أساس قائم (لا «أساس» يمحو ما ينتظر).
  function baseline(snap) {
    const prev = syncState.loadState(syncFile);
    if (prev.baselinedAt) throw new Error("خط الأساس موجود مسبقاً؛ لا كتابة فوقه");
    const r = syncState.advance(prev, snap, { now: new Date(now()).toISOString() });
    syncState.saveState(syncFile, r.state);
    emit("edari_baseline", { historical: r.historical });
    return { status: "baseline", historical: r.historical };
  }

  function wholesaleSale(c) { return c.kind === "sale" && c.channel === "wholesale"; }

  // نفس شروط accounting_emitter_claim محلياً: المنقول، وما قبل التحويل بوقت الإنشاء وبتاريخ الفاتورة.
  function decide(c, cutoverAt) {
    const d = emissionDecision(c, { activeProvider: "edari", cutoverAt });
    if (d !== "emit") return d;
    if (c.date < damascusDate(cutoverAt)) return "suppress_historical_date";
    return "emit";
  }

  // فاتورة ظهرت في الفرق: تُقيَّم مرة، وتنتظر الثبات في pending (مع نسخة من مدخلات الرسم)، أو تُستبعد نهائياً.
  function consider(id, kind, item, refused, cutoverAt, itemName) {
    const ed = edState();
    if (ed.skipped[id]) return "skipped";
    const latest = store.latestVersion(DOC_TYPE, derivedGuid("invoice", id));
    if (kind === "changed" && !latest && !ed.pending[id]) return "ignored_not_ours"; // تعديل فاتورة سابقة للأساس أو لم تُقبل
    if (!item) {
      if (refused) {
        ed.pending[id] = { reason: "refused", detail: String(refused.reason).slice(0, 120), observedAt: now() };
        emit("edari_invoice_refused", { docId: id, number: refused.number, reason: refused.reason });
        return "refused";
      }
      // لم تعد فاتورة قابلة للرسم (أُزيلت أسطرها والرأس باقٍ): النسخة المنتظرة قديمة ولا تُؤرشف ولا تُرسل أبداً
      // (Codex على 7b019dfc). تُعلَّق كما المرفوضة حتى يعيدها تعديل لاحق إلى الفرق، أو تنتهي مهلتها.
      if (ed.pending[id]) {
        ed.pending[id] = { reason: "not_printable", observedAt: now() };
        emit("edari_pending_superseded", { docId: id, reason: "not_printable" });
        return "pending_superseded";
      }
      return "not_invoice";
    }
    const c = item.canonical;
    if (!wholesaleSale(c)) { delete ed.pending[id]; return "not_wholesale_sale"; }
    // الفاتورة الأصلية (V1) فقط تمرّ بقرار التحويل؛ نسخة لاحقة لفاتورة أرشفها العامل لا تُرفض لأن الإداري
    // أعاد إنشاء أسطرها. المنقول يبقى ممنوعاً في كل حال.
    const decision = latest ? (c.migratedFromAmeen ? "suppress_migrated" : "emit") : decide(c, cutoverAt);
    if (decision !== "emit") {
      delete ed.pending[id];
      ed.skipped[id] = { decision, number: c.number, at: new Date(now()).toISOString() };
      emit("edari_invoice_suppressed", { docId: id, number: c.number, decision });
      return decision;
    }
    if (!c.posted) { ed.pending[id] = { reason: "unposted", observedAt: now() }; return "unposted"; }
    const model = toPrintModel(c, { itemName, partyPhone: item.partyAccount.phone, balance: balanceFor(item, noBalance, { requireProof: true }) });
    ed.pending[id] = { reason: null, observedAt: now(), canonical: c, model, linePrices: consistencyIssues(c).length === 0 };
    return "pending";
  }

  async function render(model, linePrices, outPath) {
    const html = template.buildInvoiceHtml(model, { linePrices });
    const fontEmbedded = /@font-face\{font-family:"Cairo"/.test(html);
    const result = await renderer.render(html, paper, outPath);
    if (cfg.requireOfficialFont && !(fontEmbedded && result.fontOk)) { const e = new Error("خط Cairo لم يُضمَّن"); e.code = "FONT"; throw e; }
    if (!(result.pages > 0)) { const e = new Error("PDF بلا صفحات"); e.code = "RENDER"; throw e; }
  }

  // فاتورة ثابتة: نسخة جديدة فقط إن اختلفت بصمتها عن آخر نسخة (كما يفعل عامل الأمين).
  async function archivePending(id, p) {
    const c = p.canonical;
    const sourceGuid = derivedGuid("invoice", id);
    const versionHash = fingerprint(c);
    const latest = store.latestVersion(DOC_TYPE, sourceGuid);
    if (latest && latest.versionHash === versionHash) return "same";
    const version = store.nextVersionNumber(DOC_TYPE, sourceGuid);
    const jobId = jobIdFor(DOC_TYPE, sourceGuid, versionHash, version);
    if (!p.linePrices) emit("line_prices_skipped", { number: c.number, reason: "total_mismatch" });
    await render(p.model, p.linePrices, store.pdfPath(jobId));
    const pdf = fs.readFileSync(store.pdfPath(jobId));
    const docKey = accountingDocKey(c);
    store.saveJob({
      jobId, docType: DOC_TYPE, sourceGuid, provider: "edari",
      edariDocId: c.docId, edariDocKey: docKey, edariCreatedAt: c.createdAt,
      number: c.number, date: c.date, typeGuid: null,
      customerGuid: c.partyId ? derivedGuid("party", c.partyId) : "", customerName: c.partyName || "",
      amount: Math.round(template.invoiceSummary(p.model).net * 1000) / 1000, currencyIso: p.model.currencyIso,
      version, versionHash, hashSchema: HASH_SCHEMA, changeKind: version > 1 ? "edited" : "new",
      previousJobId: latest ? latest.jobId : null, status: STATUS.RENDERED,
      pdfSha256: sha256(pdf), pdfBytes: pdf.length, createdAt: new Date(now()).toISOString(),
      attempts: 0, nextAttemptAt: 0, failed: false, drive: null, telegram: null, ledger: {},
    });
    emit(version > 1 ? "invoice_edited" : "invoice_detected", { jobId, number: c.number, version });
    return "created";
  }

  async function processPending() {
    const ed = edState();
    let created = 0;
    const stableMs = cfg.stableSeconds * 1000;
    for (const [id, p] of Object.entries(ed.pending)) {
      if (now() - p.observedAt > cfg.maxPendingDays * 86400_000) { delete ed.pending[id]; emit("edari_pending_expired", { docId: id, reason: p.reason }); continue; }
      if (p.reason) continue; // غير مرحّلة أو مرفوضة: تنتظر تعديلاً يعيدها إلى الفرق
      const updated = Date.parse(p.canonical.updatedAt || "");
      if (now() - p.observedAt < stableMs || (Number.isFinite(updated) && now() - updated < stableMs)) continue;
      if (p.nextAt && now() < p.nextAt) continue;
      try {
        if ((await archivePending(id, p)) === "created") created++;
        delete ed.pending[id];
      } catch (err) {
        p.attempts = (p.attempts || 0) + 1;
        p.nextAt = now() + Math.min(3600, 60 * 2 ** Math.min(p.attempts, 6)) * 1000;
        emit("detect_error", { docId: id, number: p.canonical.number, code: err && err.code, message: err && err.message });
      }
    }
    return created;
  }

  // مستند الدفتر: النسخة الأولى بمعرّف الإداري ومفتاحه المحاسبي، والنسخ اللاحقة بلاحقة :vN (الدفتر فريد لكل مستند).
  function ledgerDoc(job) {
    const suffix = job.version > 1 ? `:v${job.version}` : "";
    return { docType: DOC_TYPE, docId: `${job.edariDocId}${suffix}`, docKey: `${job.edariDocKey}${suffix}`, docDate: job.date, createdAt: job.edariCreatedAt, migrated: false, fingerprint: job.versionHash };
  }

  // قبل الأثر: مطالبة لكل مهمة لم يُطالَب لها بعد. «لا» صريحة ⇒ المهمة موقوفة لإعادة المالك وحدها.
  async function claimStage(emitter, status) {
    let blocked = 0;
    for (const job of store.jobs()) {
      if (job.provider !== "edari" || job.status !== status || job.ownerRetryOnly) continue;
      job.ledger = job.ledger || {};
      if (job.ledger[emitter]) continue;
      const doc = ledgerDoc(job);
      const r = await ledger.claim(emitter, { provider: "edari", ...doc });
      if (r.emit) {
        job.ledger[emitter] = { token: r.token, reason: r.reason, at: new Date(now()).toISOString() };
      } else {
        blocked++;
        job.failed = true;
        job.ownerRetryOnly = true;
        job.failedAt = new Date(now()).toISOString();
        job.lastError = `ledger_${emitter}:${r.reason}`.slice(0, 120);
        emit("ledger_refused", { jobId: job.jobId, number: job.number, emitter, reason: r.reason });
      }
      store.saveJob(job);
    }
    return blocked;
  }

  // بعد الأثر: تأكيد كل مطالبة وصلت مهمتها إلى الحالة المطلوبة.
  async function finishStage(emitter, doneStatuses) {
    for (const job of store.jobs()) {
      const l = job.provider === "edari" && job.ledger && job.ledger[emitter];
      if (!l || !l.token || l.finished || !doneStatuses.includes(job.status)) continue;
      l.finished = await ledger.finish(emitter, { provider: "edari", ...ledgerDoc(job) }, { token: l.token }, true);
      store.saveJob(job);
    }
  }

  async function cycle({ snap, ref = null, host = "", version = "dev" }) {
    const loaded = loadModesFile();
    const archiveRole = roleFor("archive", "edari", loaded).role;
    if (archiveRole !== "produce") return { status: "idle", modesState: loaded.state, role: archiveRole };
    const telegramOn = roleFor("telegram", "edari", loaded).role === "produce";
    const mode = effectiveMode(cfg.mode, flagPresent());
    if (mode !== cfg.mode) emit("edari_dry_run_forced", { configured: cfg.mode, flag: false });
    const archiver = createArchiver({ cfg: { ...cfg, mode }, store, ameen: null, renderer, template, paper, getDrive, edge, log, now });
    const cutoverAt = loaded.modes.domains.invoices.cutoverAt || null;
    const prev = syncState.loadState(syncFile);
    if (!prev.baselinedAt) { emit("edari_needs_baseline", {}); return { status: "needs_baseline", mode }; }
    const refRaw = ref || snap;
    let built;
    try {
      built = buildCanonicalInvoices(snap, refRaw, mapping);
    } catch (err) {
      if (err && err.code === "PRINT_UNMAPPED") { emit("edari_print_unmapped", { missing: err.missing }); return { status: "unmapped", mode }; }
      throw err;
    }
    const adv = syncState.advance(prev, snap, { now: new Date(now()).toISOString() });
    const byDoc = new Map(built.printable.map((x) => [x.canonical.docId, x]));
    const refusedByDoc = new Map(built.refused.map((x) => [String(x.docId).toLowerCase(), x]));
    const names = new Map((refRaw.items_raw || []).map((r) => [String(r.Seq).trim().toLowerCase(), String(r.Name1 || "").trim()]));
    const itemName = (id) => names.get(id);
    const outcomes = {};
    for (const [kind, ids] of [["added", adv.added], ["changed", adv.changed]]) {
      for (const raw of ids) {
        const id = String(raw).toLowerCase();
        const o = consider(id, kind, byDoc.get(id), refusedByDoc.get(id), cutoverAt, itemName);
        outcomes[o] = (outcomes[o] || 0) + 1;
      }
    }
    // فاتورة حُذفت من الإداري قبل أرشفتها: تخرج من الانتظار فلا تُرسم ولا تُرفع ولا يُرسل عنها شيء.
    for (const raw of adv.deleted) {
      const id = String(raw).toLowerCase();
      const ed = edState();
      if (ed.pending[id]) {
        delete ed.pending[id];
        emit("edari_invoice_deleted_pending", { docId: id });
        outcomes.deleted_pending = (outcomes.deleted_pending || 0) + 1;
      }
    }
    const created = await processPending();
    store.saveState();
    syncState.saveState(syncFile, adv.state); // آخر خطوة: انقطاع قبلها يعيد الفرق نفسه، والبصمة تمنع أي تكرار
    const out = { status: "ok", mode, telegram: telegramOn, detect: { added: adv.added.length, changed: adv.changed.length, created, outcomes }, upload: null, notify: null, report: null };
    if (MODES[mode].upload) {
      out.ledgerBlocked = await claimStage("archive", STATUS.RENDERED);
      out.upload = await archiver.uploadStage();
      await finishStage("archive", [STATUS.UPLOADED, STATUS.NOTIFIED]);
    }
    if (MODES[mode].notify && telegramOn && edge) {
      out.ledgerBlocked = (out.ledgerBlocked || 0) + await claimStage("telegram", STATUS.UPLOADED);
      out.notify = await archiver.notifyStage();
      await finishStage("telegram", [STATUS.NOTIFIED]);
    }
    out.report = await archiver.reportStage(host, version);
    out.driveState = archiver.driveState;
    return out;
  }

  return { cycle, baseline, derivedGuid, ledgerDoc };
}

// نسخة واحدة: منفذ محلي يحرّره النظام لحظة موت العملية (نمط عامل الأمين، بمنفذ مختلف كي لا يتصادما).
function acquireLock(port) {
  return new Promise((resolve, reject) => {
    const srv = require("net").createServer();
    srv.once("error", (err) => reject(err.code === "EADDRINUSE" ? new Error("نسخة أخرى من عامل أرشيف الإداري تعمل") : err));
    srv.listen(port, "127.0.0.1", () => resolve(srv));
  });
}

function readUserConfig(file = process.env.OZK_EDARI_ARCHIVE_CONFIG || CONFIG_FILE) {
  return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")) : {};
}

async function main(argv) {
  const arg = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const cfg = edariConfig(readUserConfig());
  const store = createStore(cfg.dataDir);
  if (argv.includes("--status")) return { mode: cfg.mode, flag: fs.existsSync(FLAG_FILE), ...store.summary({ notifyEnabled: MODES[cfg.mode].notify }), pending: Object.keys((store.state.edari || {}).pending || {}).length };
  const snapDir = arg("snap");
  if (!snapDir) throw new Error("--snap required");
  const mapping = JSON.parse(fs.readFileSync(cfg.mappingPath || path.join(__dirname, "../config/edari-odbc.mapping.json"), "utf8"));
  const noBalance = readNoBalanceParties(cfg.noBalancePartiesPath || null);
  const lock = await acquireLock(cfg.lockPort);
  const logDir = path.join(cfg.dataDir, "logs");
  fs.mkdirSync(logDir, { recursive: true });
  const log = (e) => { try { fs.appendFileSync(path.join(logDir, `edari-archive-${new Date().toISOString().slice(0, 10)}.jsonl`), `${JSON.stringify(e)}\n`); } catch { /* السجل لا يوقف العامل */ } };
  try {
    const snap = loadSnapshot(snapDir).raw;
    const { createRenderer } = require(path.join(DA, "renderer"));
    const { paperFor } = require(path.join(DA, "..", "..", "manual-a4-print", "lib", "paper"));
    const renderer = createRenderer({ browserPath: cfg.browserPath });
    const mode = effectiveMode(cfg.mode, fs.existsSync(FLAG_FILE));
    const deps = { getDrive: () => null, edge: null, rpc: null };
    if (MODES[mode].upload) {
      const { readSecret } = require(path.join(DA, "secrets"));
      const { createDrive } = require(path.join(DA, "drive"));
      let drive = null;
      deps.getDrive = () => drive || (drive = createDrive({ credentials: readSecret("google-oauth", cfg.secretDir), expectedEmail: cfg.expectedAccountEmail }));
      if (MODES[mode].notify) {
        const secret = readSecret("notify", cfg.secretDir);
        if (!secret) throw new Error("سرّ دالة الإشعار غير محفوظ (set-secret.ps1 -Name notify)");
        deps.edge = require(path.join(DA, "edge")).createEdge({ url: cfg.edgeUrl, secret, host: os.hostname() });
      }
      if (cfg.ledgerMode !== "off") deps.rpc = await require("./worker-rpc").supabaseRpcFromEnv();
    }
    const ea = createEdariArchive({ cfg, store, renderer, paper: paperFor("A4", { papers: ["A4"] }), log, mapping, noBalance, ...deps });
    try {
      if (argv.includes("--baseline")) return ea.baseline(snap);
      const ref = arg("ref") ? loadSnapshot(arg("ref")).raw : null;
      return await ea.cycle({ snap, ref, host: os.hostname(), version: "edari-phase-a" });
    } finally {
      await renderer.close().catch(() => {});
    }
  } finally {
    lock.close();
  }
}

if (require.main === module) {
  main(process.argv.slice(2)).then((r) => { console.log(JSON.stringify(r)); process.exit(0); }, (e) => { console.error(e && e.message); process.exit(1); });
}

module.exports = { DOC_TYPE, FLAG_FILE, CONFIG_FILE, EDARI_DEFAULTS, derivedGuid, edariConfig, effectiveMode, createEdariArchive, main };
