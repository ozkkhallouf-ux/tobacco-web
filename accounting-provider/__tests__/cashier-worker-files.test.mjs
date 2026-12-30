// قائمة ملفات عامل إعادة طباعة الكاشير على جهاز المحاسب = كل ما يحمّله العامل فعلاً. ملف ناقص يوقف الطباعة هناك وحدها.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const require = createRequire(import.meta.url);

test("edari-worker-files.json يغطي كل ما يحتاجه edari-reprint-remote.js", () => {
  const seen = new Set();
  const walk = (file) => {
    if (seen.has(file)) return;
    seen.add(file);
    if (file.endsWith(".js")) for (const m of fs.readFileSync(file, "utf8").matchAll(/require\(["'](\.[^"']+)["']\)/g)) walk(require.resolve(path.resolve(path.dirname(file), m[1])));
  };
  walk(path.join(root, "accounting-provider/workers/edari-reprint-remote.js"));
  const config = fs.readdirSync(path.join(root, "accounting-provider/config")).filter((f) => /^(fiscal-years|edari\.constants|edari-odbc\.mapping.*)\.json$/.test(f)).map((f) => `accounting-provider/config/${f}`);
  const want = [...new Set([...[...seen].map((f) => path.relative(root, f).split(path.sep).join("/")), ...config])].sort();
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(root, "tools/cashier-reprint/edari-worker-files.json"), "utf8")).files, want);
});
