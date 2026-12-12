// تعارض المنافذ بين أدوات OZK2026. حادثة 2026-12-12: قفل الأرشيف كان على 47617 نفسه الذي يستمع
// عليه مستمع A4 البعيد؛ لما صار المستمع يعمل بحساب LOCAL SERVICE رفض Windows حجز المنفذ من حساب
// LOQ (EACCES) فتوقف الأرشيف. كل منفذ افتراضي لأدوات OZK2026 يجب أن يكون مختلفاً.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const root = path.join(dir, "..", "..");
const { DEFAULTS } = require(path.join(dir, "lib", "config.js"));

const src = (rel) => fs.readFileSync(path.join(root, rel), "utf8");
const pick = (rel, re) => {
  const m = src(rel).match(re);
  assert.ok(m, `port not found in ${rel}`);
  return Number(m[1]);
};

test("drive archive lock port is 47619", () => {
  assert.equal(DEFAULTS.lockPort, 47619);
});

test("OZK2026 tool default ports are distinct", () => {
  const ports = {
    "ameen-autoprint singleInstancePort": pick("tools/ameen-autoprint/config.js", /singleInstancePort:\s*(\d+)/),
    "manual-a4-print local server": pick("tools/manual-a4-print/server.js", /^\s*port:\s*(\d+),/m),
    "manual-a4-print edari remote listener": pick("tools/manual-a4-print/server.js", /Number\(s\.port\)\s*\|\|\s*(\d+)/),
    "edari-archive lockPort": pick("accounting-provider/workers/edari-archive.js", /lockPort:\s*(\d+)/),
    "drive-invoice-archive lockPort": DEFAULTS.lockPort,
  };
  const seen = new Map();
  for (const [name, port] of Object.entries(ports)) {
    assert.ok(Number.isInteger(port) && port > 0, `${name}: ${port}`);
    assert.ok(!seen.has(port), `${name} reuses port ${port} of ${seen.get(port)}`);
    seen.set(port, name);
  }
  assert.equal(seen.size, 5);
});
