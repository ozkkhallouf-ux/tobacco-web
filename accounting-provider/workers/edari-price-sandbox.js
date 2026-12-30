"use strict";
// تجربة كتابة الأسعار المعتمدة على نسخة الإداري المعزولة — المسار الكامل نفسه الذي سيعمل على الحي:
// price-write-runner (الخطة، الفرق، حد الدفعة، القفل، التحقق بإعادة القراءة) + هدف الإداري (price-target)
// + tools/edari-write/edari-price-write.ps1 (معاملة واحدة، expectedOld، تراجع). لا شيء هنا يصل الحي:
// السكربت يرفض أي مسار ليس نسخة sandbox تحت C:\OZK-MIG، وهذا الملف لا يعرف غير مسار --sandbox.
//
//   node accounting-provider/workers/edari-price-sandbox.js --sandbox <C:\OZK-MIG\...\sandbox...\edari2026>
//        --site <site-prices.json> --report <out.json> [--apply] [--max 400]
//
// site-prices.json: [{ code, guid, name, u1, u2, f }] — أسعار الموقع المعتمدة (sale_price للكروز، unit2_price
// للكرتونة). الربط رمز الموقع = رقم المادة في الإداري. وضع المجالات والقفل والربط هنا للتجربة فقط
// (approvedBy = "sandbox-harness")، ولا يُكتب منها شيء في Supabase.

const { activeMappingFile } = require("../lib/fiscal-year");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const modesLib = require("../lib/domain-modes");
const { validateMap } = require("../lib/identity-map");
const { runPriceWrite } = require("../lib/price-write-runner");
const { createEdariPriceTarget, screenEntry } = require("../adapters/edari-odbc/price-target");

const SCRIPT = path.join(__dirname, "..", "..", "tools", "edari-write", "edari-price-write.ps1");

function ps(args) {
  const r = spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", SCRIPT, ...args], { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
  if (r.error) throw r.error;
  return r;
}

function createSandboxIo(sandbox, { apply, maxBatch }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "edari-price-"));
  return {
    async readCards(nums) {
      const f = path.join(tmp, "nums.json");
      fs.writeFileSync(f, JSON.stringify(nums.map(String)));
      const r = ps(["-SandboxDataPath", sandbox, "-ReadNumsFile", f]);
      if (r.status !== 0) throw new Error(`read failed: ${r.stderr || r.stdout}`);
      const parsed = JSON.parse(r.stdout.trim() || "[]");
      return Array.isArray(parsed) ? parsed : [parsed];
    },
    async writeCards(plan) {
      const f = path.join(tmp, "plan.json");
      const rep = path.join(tmp, "report.json");
      fs.writeFileSync(f, JSON.stringify(plan));
      const args = ["-SandboxDataPath", sandbox, "-PlanFile", f, "-ReportPath", rep, "-MaxBatch", String(maxBatch)];
      if (apply) args.push("-Apply");
      ps(args);
      return fs.existsSync(rep) ? JSON.parse(fs.readFileSync(rep, "utf8").replace(/^\uFEFF/, "")) : { status: "no_report" };
    },
  };
}

function memoryLease() {
  let held = null, fence = 0;
  return {
    async acquire(_d, _h, token) { if (held) return { granted: false, reason: "held" }; held = token; return { granted: true, fence: ++fence }; },
    async assertValid() {}, async beginBatch() { return "sandbox"; }, async finishBatch(_r, _t, status) { return status; },
    async release() { held = null; },
  };
}

async function main(argv) {
  const arg = (k, d = null) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : d; };
  const sandbox = arg("sandbox");
  if (!/^C:\\OZK-MIG\\.*\\sandbox/i.test(String(sandbox || ""))) throw new Error("--sandbox must be a sandbox copy under C:\\OZK-MIG");
  const apply = argv.includes("--apply");
  const maxBatch = Number(arg("max", 200));
  const allSite = JSON.parse(fs.readFileSync(arg("site"), "utf8"));
  const mapping = JSON.parse(fs.readFileSync(activeMappingFile(), "utf8"));
  const io = createSandboxIo(sandbox, { apply, maxBatch });
  const cards = new Map((await io.readCards(allSite.map((r) => r.code))).map((c) => [String(c.Num).trim(), c]));
  const screened = [];
  const site = allSite.filter((r) => {
    const reason = screenEntry(cards.get(String(r.code)), { unit1: r.u1, unit2: r.u2 }, { currency: mapping.priceCurrency });
    if (reason) screened.push({ code: r.code, name: r.name, reason, site: { u1: r.u1, u2: r.u2, f: r.f }, edariFactor: cards.get(String(r.code)) ? cards.get(String(r.code)).UFactor2 : null });
    return !reason;
  });
  const rows = site.map((r) => ({ item_guid: r.guid, item_name: r.name, sale_price: r.u1, unit2_price: r.u2, retail_carton_usd: 0 }));
  const mapResult = validateMap(site.map((r) => ({
    entity: "item", ameenId: r.guid, edariId: r.code, status: "approved",
    evidence: [{ kind: "code", ref: "site item_code = Edari File13n.Num" }, { kind: "fingerprint", ref: "name + unit compared in phase N" }],
    approvedBy: "sandbox-harness", approvedAt: new Date().toISOString(),
  })));
  if (!mapResult.ok) throw new Error(`identity map: ${mapResult.errors.slice(0, 5).join("; ")}`);
  const m = modesLib.defaultModes();
  m.domains.prices_write = { primary: "edari", shadow: null, cutoverAt: new Date().toISOString(), approvedBy: "sandbox-harness", approvedAt: new Date().toISOString() };
  const modes = modesLib.validateModes(m, { read: { verified: true, method: "sandbox-only", evidence: "phase N" }, write: { verified: true, method: "sandbox-only", evidence: "phase N" } });
  const target = createEdariPriceTarget({ io, mapping });
  const report = await runPriceWrite({ modes, target, lease: memoryLease(), rows, mapResult, token: `sandbox-${Date.now()}`, apply, maxBatch });
  report.screened = screened;
  const out = arg("report");
  if (out) fs.writeFileSync(out, JSON.stringify(report, null, 1));
  return { status: report.status, planned: report.planned, toWrite: report.toWrite, written: report.written, skipped: report.skipped.length, screened: screened.length, screenedByReason: screened.reduce((m, x) => ((m[x.reason] = (m[x.reason] || 0) + 1), m), {}), mismatches: report.mismatches.length, error: report.error || null };
}

if (require.main === module) {
  main(process.argv.slice(2)).then((s) => console.log(JSON.stringify(s)), (e) => { console.error(e.message); process.exit(2); });
}
module.exports = { main };
