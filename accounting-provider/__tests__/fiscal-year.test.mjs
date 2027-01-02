import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const FY = require("../lib/fiscal-year.js");
const { createEmitterLedger } = require("../lib/emitter-ledger-client.js");
const { ledgerKey } = require("../lib/emitter-gate.js");
const EA = require("../workers/edari-archive.js");

const cfg = (over = {}) => ({ schema: FY.SCHEMA, active: 2027, years: {
  2026: { alias: "edari2026", status: "closed", mapping: "a.json" }, 2027: { alias: "edari2027", status: "active", mapping: "b.json" } }, ...over });

test("committed config: 2027 active, 2026 closed but still readable", () => {
  const c = FY.loadFiscalYears();
  assert.equal(c.active, 2027);
  assert.equal(FY.requireActiveAlias("edari2027"), 2027);
  assert.deepEqual(FY.readableYears(), [2027, 2026]);
  assert.throws(() => FY.requireActiveAlias("edari2026"), { code: "FISCAL_YEAR_NOT_ACTIVE" });
  assert.equal(FY.yearForAlias("EDARI2027"), 2027);
  assert.throws(() => FY.yearForAlias("edari2025"), { code: "FISCAL_ALIAS_UNKNOWN" });
});

test("config rules: one active year, no founding year without mapping can be active, unique aliases", () => {
  FY.validateFiscalYears(cfg());
  assert.throws(() => FY.validateFiscalYears(cfg({ active: 2026 })), { code: "FISCAL_CONFIG_INVALID" });
  const two = cfg(); two.years[2026].status = "active";
  assert.throws(() => FY.validateFiscalYears(two), { code: "FISCAL_CONFIG_INVALID" });
  const noMap = cfg(); noMap.years[2027].mapping = null;
  assert.throws(() => FY.validateFiscalYears(noMap), /mapping required/);
  const dup = cfg(); dup.years[2027].alias = "edari2026";
  assert.throws(() => FY.validateFiscalYears(dup), /used twice/);
  // 2028 يُضاف بالإعداد وحده
  const next = cfg({ active: 2028 }); next.years[2027].status = "closed"; next.years[2028] = { alias: "edari2028", status: "active", mapping: "c.json" };
  assert.equal(FY.requireActiveAlias("edari2028", FY.validateFiscalYears(next)), 2028);
});

test("2026 ids unchanged; the same Seq in 2027 is a different document", () => {
  assert.equal(FY.scopedId(2026, 5), "5");
  assert.equal(FY.scopedId(2027, 5), "2027:5");
  for (const bad of [undefined, null, "", " "]) assert.throws(() => FY.scopedId(2027, bad), { code: "FISCAL_ID_INVALID" });
  assert.throws(() => FY.scopedId("x", 5), { code: "FISCAL_YEAR_INVALID" });
  const doc = { provider: "edari", docType: "invoice", docId: "5" };
  assert.equal(ledgerKey("print_auto", doc), "print_auto|edari|invoice|5");
  assert.notEqual(ledgerKey("print_auto", { ...doc, fiscalYear: 2027 }), ledgerKey("print_auto", doc));
  assert.equal(EA.derivedGuid("invoice", "5"), EA.derivedGuid("invoice", "5", 2026));
  // قيمة مثبتة: معرّفات أرشيف 2026 المخزّنة لا تتغيّر أبداً
  assert.equal(EA.derivedGuid("invoice", "5"), "fb2ea01c-8e36-5d39-8a43-254a21a0a614");
  assert.notEqual(EA.derivedGuid("invoice", "5", 2027), EA.derivedGuid("invoice", "5"));
  assert.notEqual(EA.derivedGuid("party", "5", 2027), EA.derivedGuid("party", "5"));
});

test("ledger: invoice 5 of 2027 is claimed, begun and finished under its own id after invoice 5 of 2026", async () => {
  const seen = new Set(); const ids = [];
  const rpc = async (name, a) => {
    ids.push(a.p_doc_id);
    if (name === "accounting_emitter_claim") { const k = `${a.p_emitter}|${a.p_doc_type}|${a.p_doc_id}`; if (seen.has(k)) return { emit: false, reason: "already_emitted" }; seen.add(k); return { emit: true, reason: "emit" }; }
    return name === "accounting_emitter_begin_effect" ? { go: true } : "finished";
  };
  const doc = { provider: "edari", docType: "invoice", docId: "5" };
  const run = async (fiscalYear, d = doc) => { const l = createEmitterLedger({ mode: "enforce", rpc, fiscalYear }); const c = await l.claim("print_auto", d); await l.finish("print_auto", d, c, true); return c.emit; };
  assert.equal(await run(undefined), true);
  assert.equal(await run(2027), true);
  assert.equal(await run(2027), false, "لا طباعة ثانية للمستند نفسه");
  assert.deepEqual(ids, ["5", "5", "5", "2027:5", "2027:5", "2027:5", "2027:5"]);
  // مهمة 2026 معلّقة يكملها عامل 2027: تبقى بمعرّف 2026
  assert.equal(await run(2027, { ...doc, fiscalYear: 2026 }), false);
  await assert.rejects(createEmitterLedger({ mode: "enforce", rpc, fiscalYear: 1 }).claim("print_auto", doc), { code: "FISCAL_YEAR_INVALID" });
});

test("state files: 2026 in place, later years in their own folder", () => {
  assert.equal(FY.yearStateDir("/s", 2026), "/s");
  assert.equal(FY.yearStateDir("/s", 2027), path.join("/s", "fy2027"));
});
