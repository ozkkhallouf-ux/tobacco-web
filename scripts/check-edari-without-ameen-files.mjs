// الطباعة والأرشفة على الإداري لا تعتمدان على مجلدات الأمين ولا على اعتمادياتها (طلب عمر 2026-12-30، المرحلة 1).
// يبني نسخة مؤقتة من الكود بلا tools/ameen-autoprint وtools/drive-invoice-archive وبلا استعلامات الأمين في أداة A4 وبلا
// أي node_modules، ثم يحمّل كل وحدة حيّة ويرسم فاتورة. اختبارات الأمين نفسها باقية حتى قرار الحذف.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const temp = fs.mkdtempSync(path.join(os.tmpdir(), "ozk-no-ameen-"));
const LEGACY_A4 = ["ameen-source.js", "search-query.sql", "lines-query.sql", "priced-lines-query.sql"];
const DIRS = ["accounting-provider", "tools/invoice-print", "tools/document-archive", "tools/manual-a4-print", "tools/edari-read", "public/fonts/cairo", "public/icons"];
try {
  for (const rel of DIRS) {
    fs.cpSync(path.join(root, rel), path.join(temp, rel), { recursive: true, filter: (src) => !/node_modules|__tests__/.test(path.relative(root, src)) });
  }
  fs.mkdirSync(path.join(temp, "src"));
  for (const f of ["ozk-font.js", "customer-usd-money.js"]) fs.copyFileSync(path.join(root, "src", f), path.join(temp, "src", f));
  fs.copyFileSync(path.join(root, "package.json"), path.join(temp, "package.json")); // "type": "module" كما في المستودع
  for (const f of LEGACY_A4) fs.rmSync(path.join(temp, "tools/manual-a4-print/lib", f));

  const workers = fs.readdirSync(path.join(root, "accounting-provider/workers"))
    .filter((f) => /^edari-(archive|autoprint|reprint|print|daily-summary|purchase-evidence|report-publisher|voucher)/.test(f) && f.endsWith(".js"));
  assert.ok(workers.includes("edari-archive.js") && workers.includes("edari-autoprint.js"));
  const archiveLib = fs.readdirSync(path.join(temp, "tools/document-archive/lib"));
  fs.writeFileSync(path.join(temp, "load.cjs"), `
    const path = require("path");
    const files = ${JSON.stringify([
      ...workers.map((f) => `accounting-provider/workers/${f}`),
      ...archiveLib.map((f) => `tools/document-archive/lib/${f}`),
      "tools/manual-a4-print/server.js", "tools/manual-a4-print/lib/voucher-html.js", "tools/manual-a4-print/lib/edari-source.js",
    ])};
    for (const f of files) {
      try { require(path.join(__dirname, f)); } catch (err) { console.error(f + ": " + err.message.split("\\n")[0]); process.exitCode = 1; }
    }
    const { buildInvoiceHtml } = require(path.join(__dirname, "tools/invoice-print/invoice-html.js"));
    const html = buildInvoiceHtml({ number: 1, date: "", customer: "x", total: 1, discount: 0, firstPay: 0, items: [] });
    if (!/@font-face\\{font-family:"Cairo"/.test(html) || !/data:image\\/png;base64/.test(html)) { console.error("الخط أو الشعار ناقص"); process.exitCode = 1; }
    const loaded = Object.keys(require.cache).filter((f) => /ameen-autoprint|drive-invoice-archive|ameen-source/.test(f));
    if (loaded.length) { console.error("حُمِّل من الأمين: " + loaded.join(", ")); process.exitCode = 1; }
    process.exit();
  `);
  execFileSync(process.execPath, [path.join(temp, "load.cjs")], { stdio: ["ignore", "inherit", "inherit"], env: { ...process.env, AMEEN_SQL_CONNECTION_STRING: "", NODE_PATH: "" } });
  console.log(`check-edari-without-ameen-files: OK (${workers.length} عاملاً و${archiveLib.length} وحدة أرشفة وأداة A4)`);
} finally {
  fs.rmSync(temp, { recursive: true, force: true });
}
