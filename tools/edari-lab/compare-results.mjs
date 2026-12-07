// مختبر مشغّلات الإداري — أداة المقارنة (Node، بلا أي اعتمادية ولا شبكة ولا اتصال بقاعدة).
//
// تقارن نتائج مزوّدَين (Devart ODBC = A، NexusDB ADO.NET = B) شغّلهما tools/edari-lab/Invoke-EdariLab.ps1
// على النسخة المعزولة نفسها:
//   raw      لقطتا edari-snapshot.ps1: كل جدول صفاً بصف بمفتاح (Seq افتراضياً)، بعد توحيد الأنواع
//            (أرقام، تواريخ مع حارس 1899-12-30، نصوص مقصوصة، ثنائيات base64). اختلاف النوع وحده يُعدّ فرقاً
//            ويُصنَّف «type» كي يُرى أثره، ثم تحكم المقارنة التجارية هل يغيّر شيئاً.
//   business ناتجا عامل النتائج التجارية للمختبر edari-lab-business.js (المواد، الأسعار، المخزون، الأرصدة، الفواتير،
//            بصمات المزامنة، وإن طُلب: الطباعة A4/80mm لكل فاتورة بيع).
//   write    نتائج مراحل الكتابة/التراجع لكل مزوّد (حالة، رمز خروج، صنف الخطأ، القيم بعدها).
//   perf     أزمنة وموارد لكل مزوّد: وسيط، p95، صفوف/ثانية، ذاكرة وCPU، ونسبة B إلى A.
//
//   node tools/edari-lab/compare-results.mjs raw      --a <مجلد لقطة> --b <مجلد لقطة> [--keys <json>] [--epsilon 1e-9] --out <ملف>
//   node tools/edari-lab/compare-results.mjs business --a <ملف> --b <ملف> --out <ملف>
//   node tools/edari-lab/compare-results.mjs write    --a <ملف> --b <ملف> --out <ملف>
//   node tools/edari-lab/compare-results.mjs perf     --a <ملف> --b <ملف> [--max-slowdown 1.5] --out <ملف>
// رمز الخروج: 0 تطابق تام (وفي business: نجاح كل الدوال لدى الطرفين أيضاً)، 3 غير ذلك، 1 خطأ في المدخلات.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const SENTINEL_DAY = "1899-12-30";
export const DEFAULT_KEYS = Object.freeze({
  items_raw: ["Seq"],
  accounts_raw: ["Seq"],
  masters_raw: ["Seq"],
  invoice_heads_raw: ["Seq"],
  invoice_heads_changed: ["Seq"],
  invoice_lines_changed: ["Seq"],
  ledger_raw: ["Seq"],
  stock_by_store: ["Mat", "Mst"],
  invoice_fingerprint: ["BillSeq"],
  lines_watermark: [],
});
const SAMPLE = 50;

const pad = (n, w = 2) => String(n).padStart(w, "0");
function localWallClock(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

const ISO = /^(\d{4}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}(?::\d{2})?)(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;
const MS_DATE = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/;

// قيمة تاريخ؟ تُعاد بالتوقيت المحلي الجداري (الإداري يخزّن الوقت المحلي بلا منطقة) أو null لحارس 1899-12-30.
export function normalizeDate(s) {
  const m1 = MS_DATE.exec(s);
  if (m1) {
    const wall = localWallClock(Number(m1[1]));
    return wall.startsWith(SENTINEL_DAY) && wall.endsWith("00:00:00") ? null : wall;
  }
  const m = ISO.exec(s);
  if (!m) return undefined;
  const [, day, timeRaw, frac, zone] = m;
  let time = timeRaw ? (timeRaw.length === 5 ? `${timeRaw}:00` : timeRaw) : "00:00:00";
  const fraction = frac && /[1-9]/.test(frac) ? frac.replace(/0+$/, "") : "";
  if (zone === "Z") {
    const wall = localWallClock(Date.parse(`${day}T${time}${fraction}Z`));
    return wall.startsWith(SENTINEL_DAY) && wall.endsWith("00:00:00") ? null : wall + fraction;
  }
  if (day === SENTINEL_DAY && time === "00:00:00" && !fraction) return null;
  return `${day}T${time}${fraction}`;
}

const isByteArray = (v) => Array.isArray(v) && v.length > 0 && v.every((x) => Number.isInteger(x) && x >= 0 && x <= 255);

// توحيد قيمة خلية واحدة. الأرقام تبقى أرقاماً والنصوص نصوصاً: "0005" ليس 5 (الأصفار البادئة رقم المادة).
export function normalizeValue(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? Number(v.toPrecision(15)) : String(v);
  if (typeof v === "bigint") return Number(v);
  if (typeof v === "boolean") return v;
  if (typeof v === "string") {
    const t = v.normalize("NFC").trim();
    if (t === "") return null;
    const d = normalizeDate(t);
    if (d !== undefined) return d === null ? null : { $date: d };
    return t;
  }
  if (isByteArray(v)) return { $bytes: Buffer.from(v).toString("base64") };
  if (v && v.type === "Buffer" && Array.isArray(v.data)) return { $bytes: Buffer.from(v.data).toString("base64") };
  if (Array.isArray(v)) return v.map(normalizeValue);
  if (typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) o[k] = normalizeValue(v[k]);
    return o;
  }
  return String(v);
}

export function canonical(v) {
  if (v === null || typeof v !== "object") return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
}

const kindOf = (v) => (v === null ? "null" : Array.isArray(v) ? "array" : typeof v === "object" ? (v.$date ? "date" : v.$bytes ? "bytes" : "object") : typeof v);

export function sameValue(a, b, epsilon = 1e-9) {
  if (typeof a === "number" && typeof b === "number") return Math.abs(a - b) <= epsilon * Math.max(1, Math.abs(a), Math.abs(b));
  return canonical(a) === canonical(b);
}

export function normalizeRow(row) {
  const out = {};
  for (const k of Object.keys(row || {})) out[k] = normalizeValue(row[k]);
  return out;
}

function columnsOf(rows) {
  const s = new Set();
  for (const r of rows) for (const k of Object.keys(r)) s.add(k);
  return [...s].sort();
}

// مقارنة جدول واحد: بالمفتاح إن وُجد وكان فريداً في الطرفين، وإلا مقارنة مجموعات صفوف كاملة.
export function compareTable(rowsA, rowsB, { keys = ["Seq"], epsilon = 1e-9 } = {}) {
  const A = (rowsA || []).map(normalizeRow);
  const B = (rowsB || []).map(normalizeRow);
  const colsA = columnsOf(A), colsB = columnsOf(B);
  const res = {
    rowsA: A.length, rowsB: B.length, keyColumns: keys, keyFallback: null,
    columnsOnlyA: colsA.filter((c) => !colsB.includes(c)), columnsOnlyB: colsB.filter((c) => !colsA.includes(c)),
    matched: 0, onlyA: 0, onlyB: 0, changedRows: 0, valueDiffs: 0, typeDiffs: 0, sample: [],
  };
  const push = (d) => { if (res.sample.length < SAMPLE) res.sample.push(d); };
  const keyOf = (r) => canonical(keys.map((k) => r[k] === undefined ? null : r[k]));
  const keysPresent = keys.length > 0 && keys.every((k) => colsA.includes(k) && colsB.includes(k));
  const indexBy = (rows) => {
    const m = new Map();
    for (const r of rows) { const k = keyOf(r); if (m.has(k)) return null; m.set(k, r); }
    return m;
  };
  const mA = keysPresent ? indexBy(A) : null;
  const mB = keysPresent ? indexBy(B) : null;
  if (keysPresent && mA && mB) {
    for (const [k, ra] of mA) {
      const rb = mB.get(k);
      if (!rb) { res.onlyA++; push({ key: JSON.parse(k), kind: "onlyA" }); continue; }
      let changed = false;
      for (const c of new Set([...Object.keys(ra), ...Object.keys(rb)])) {
        const va = ra[c] === undefined ? null : ra[c];
        const vb = rb[c] === undefined ? null : rb[c];
        if (sameValue(va, vb, epsilon)) continue;
        changed = true;
        const type = kindOf(va) !== kindOf(vb);
        if (type) res.typeDiffs++; else res.valueDiffs++;
        push({ key: JSON.parse(k), column: c, kind: type ? "type" : "value", a: va, b: vb });
      }
      if (changed) res.changedRows++; else res.matched++;
    }
    for (const k of mB.keys()) if (!mA.has(k)) { res.onlyB++; push({ key: JSON.parse(k), kind: "onlyB" }); }
  } else {
    res.keyFallback = keys.length === 0 ? "no key: whole-row multiset" : !keysPresent ? "key column missing: whole-row multiset" : "duplicate keys: whole-row multiset";
    const count = (rows) => { const m = new Map(); for (const r of rows) { const k = canonical(r); m.set(k, (m.get(k) || 0) + 1); } return m; };
    const cA = count(A), cB = count(B);
    for (const [k, n] of cA) {
      const m = cB.get(k) || 0;
      res.matched += Math.min(n, m);
      if (n > m) { res.onlyA += n - m; push({ row: JSON.parse(k), kind: "onlyA", count: n - m }); }
    }
    for (const [k, n] of cB) {
      const m = cA.get(k) || 0;
      if (n > m) { res.onlyB += n - m; push({ row: JSON.parse(k), kind: "onlyB", count: n - m }); }
    }
  }
  res.ok = res.rowsA === res.rowsB && res.onlyA === 0 && res.onlyB === 0 && res.changedRows === 0
    && res.columnsOnlyA.length === 0 && res.columnsOnlyB.length === 0;
  return res;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^﻿/, ""));
}

export function loadSnapshotRows(dir) {
  const manifest = readJson(path.join(dir, "manifest.json"));
  if (manifest.schema !== "ozk.edari-snapshot.v1") throw new Error(`${dir}: not an edari snapshot`);
  const tables = {};
  for (const name of Object.keys(manifest.queries || {})) {
    if (!/^[a-z_]{1,40}$/.test(name)) throw new Error(`${dir}: bad query name ${name}`);
    tables[name] = readJson(path.join(dir, `${name}.json`));
  }
  return { manifest, tables };
}

export function compareRawSnapshots(snapA, snapB, { keys = {}, epsilon = 1e-9 } = {}) {
  const names = [...new Set([...Object.keys(snapA.tables), ...Object.keys(snapB.tables)])].sort();
  const tables = {};
  for (const n of names) {
    if (!(n in snapA.tables) || !(n in snapB.tables)) {
      tables[n] = { ok: false, missingIn: !(n in snapA.tables) ? "A" : "B" };
      continue;
    }
    const k = keys[n] || DEFAULT_KEYS[n] || ["Seq"];
    tables[n] = compareTable(snapA.tables[n], snapB.tables[n], { keys: k, epsilon });
  }
  const counts = Object.fromEntries(Object.entries(tables).map(([n, t]) => [n, { a: t.rowsA ?? null, b: t.rowsB ?? null, ok: t.ok }]));
  return { schema: "ozk.edari-lab.raw-parity.v1", ok: Object.values(tables).every((t) => t.ok), counts, tables };
}

// ---- النتائج التجارية ---------------------------------------------------------------------------
// الأرقام تُقرَّب إلى 12 رقماً معنوياً (ضجيج double/decimal)، والمصفوفات تُقارَن مجموعاتٍ بلا ترتيب.
// طوابع وقت التوليد (generatedAt/syncedAt = ساعة الجهاز لحظة البناء، لا بيانات الإداري) لا تُقارَن.
export const VOLATILE_KEYS = Object.freeze(["generatedAt", "syncedAt"]);
export function canonicalBusiness(v) {
  if (v === null || v === undefined) return null;
  if (typeof v === "number") return Number.isFinite(v) ? Number(v.toPrecision(12)) : String(v);
  if (Array.isArray(v)) return v.map(canonicalBusiness).sort((x, y) => (canonical(x) < canonical(y) ? -1 : canonical(x) > canonical(y) ? 1 : 0));
  if (typeof v === "object") {
    const o = {};
    for (const k of Object.keys(v).sort()) if (!VOLATILE_KEYS.includes(k)) o[k] = canonicalBusiness(v[k]);
    return o;
  }
  return v;
}

function deepDiff(a, b, at, out) {
  if (out.length >= SAMPLE) return;
  if (canonical(a) === canonical(b)) return;
  if (Array.isArray(a) && Array.isArray(b)) {
    const count = (arr) => { const m = new Map(); for (const x of arr) { const k = canonical(x); m.set(k, (m.get(k) || 0) + 1); } return m; };
    const cA = count(a), cB = count(b);
    for (const [k, n] of cA) if ((cB.get(k) || 0) < n && out.length < SAMPLE) out.push({ at, kind: "onlyA", value: JSON.parse(k) });
    for (const [k, n] of cB) if ((cA.get(k) || 0) < n && out.length < SAMPLE) out.push({ at, kind: "onlyB", value: JSON.parse(k) });
    if (a.length !== b.length && out.length < SAMPLE) out.push({ at, kind: "length", a: a.length, b: b.length });
    return;
  }
  if (a && b && typeof a === "object" && typeof b === "object" && !Array.isArray(a) && !Array.isArray(b)) {
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) deepDiff(a[k] ?? null, b[k] ?? null, `${at}.${k}`, out);
    return;
  }
  out.push({ at, kind: "value", a, b });
}

export function compareBusiness(viewA, viewB) {
  const sections = {};
  const section = (name, ra, rb) => {
    const diffs = [];
    deepDiff(canonicalBusiness(ra ?? null), canonicalBusiness(rb ?? null), name, diffs);
    sections[name] = { okA: !!(ra && ra.ok), okB: !!(rb && rb.ok), equal: diffs.length === 0, diffs };
  };
  const A = viewA.business || {}, B = viewB.business || {};
  for (const name of [...new Set([...Object.keys(A), ...Object.keys(B)])].sort()) section(name, A[name], B[name]);
  if (viewA.producer || viewB.producer) section("producer", viewA.producer, viewB.producer);
  // الطباعة: الفاتورة الموحّدة، بصمة ورقة A4، حقول إيصال 80mm، والمرفوض/المكتوم — لكل فاتورة بيع.
  if (viewA.print || viewB.print) section("print", viewA.print, viewB.print);
  // تطابق فشلين ليس نجاحاً: الدالة يجب أن تنجح في الطرفين وتعطي النتيجة نفسها.
  const failedBoth = Object.entries(sections).filter(([, s]) => !s.okA && !s.okB).map(([n]) => n);
  const ok = Object.values(sections).every((s) => s.equal);
  const allSucceeded = failedBoth.length === 0 && Object.values(sections).every((s) => s.okA && s.okB);
  return {
    schema: "ozk.edari-lab.business-parity.v1",
    ignoredKeys: VOLATILE_KEYS,
    ok,
    allSucceeded,
    // اجتياز المختبر = تطابق **و**نجاح كل دالة لدى الطرفين؛ فشلٌ متطابق للتشخيص فقط لا يُجتاز به.
    passed: ok && allSucceeded,
    failedBoth,
    sections,
  };
}

// ---- الكتابة والتراجع ---------------------------------------------------------------------------
// المقارن يتجاهل الزمن والهدف والطوابع؛ يقارن حالة كل مرحلة ورمز الخروج وصنف الخطأ والتحقق والقيم بعدها.
export function writeOutcomeShape(steps) {
  return (steps || []).map((s) => ({
    step: s.step, status: s.status ?? null, exitCode: s.exitCode ?? null, errorClass: s.errorClass ?? null,
    allVerified: s.allVerified ?? null, expectedHeld: s.expectedHeld ?? null,
    valuesAfter: canonicalBusiness(s.valuesAfter ?? null),
  }));
}

export function compareWriteOutcomes(a, b) {
  const A = writeOutcomeShape(a.steps), B = writeOutcomeShape(b.steps);
  const diffs = [];
  deepDiff(A, B, "steps", diffs);
  const expectedOk = (steps) => steps.every((s) => s.expectedHeld === true);
  return {
    schema: "ozk.edari-lab.write-parity.v1",
    ok: diffs.length === 0 && expectedOk(A) && expectedOk(B),
    identical: diffs.length === 0, expectedHeldA: expectedOk(A), expectedHeldB: expectedOk(B), diffs,
  };
}

// ---- الأداء ---------------------------------------------------------------------------------------
export function percentile(values, p) {
  const v = values.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!v.length) return null;
  const i = Math.min(v.length - 1, Math.max(0, Math.ceil((p / 100) * v.length) - 1));
  return v[i];
}

export function summarizePerf(perf) {
  const runs = perf.runs || [];
  const per = {};
  for (const r of runs) {
    for (const [q, m] of Object.entries(r.queries || {})) {
      (per[q] ||= { ms: [], rows: m.rows });
      per[q].ms.push(m.ms);
    }
  }
  const queries = {};
  for (const [q, v] of Object.entries(per)) {
    const med = percentile(v.ms, 50);
    queries[q] = { rows: v.rows, medianMs: med, p95Ms: percentile(v.ms, 95), rowsPerSec: med ? Math.round((v.rows / med) * 1000) : null };
  }
  const pick = (k) => runs.map((r) => r[k]).filter((x) => Number.isFinite(x));
  return {
    runs: runs.length, failures: runs.filter((r) => r.exitCode !== 0).length,
    wallMedianMs: percentile(pick("wallMs"), 50), wallP95Ms: percentile(pick("wallMs"), 95),
    peakWorkingSetMBMax: pick("peakWorkingSetMB").length ? Math.max(...pick("peakWorkingSetMB")) : null,
    cpuMedianMs: percentile(pick("cpuMs"), 50), queries,
  };
}

export function comparePerf(a, b, { maxSlowdown = 1.5 } = {}) {
  const A = summarizePerf(a), B = summarizePerf(b);
  const ratio = (x, y) => (Number.isFinite(x) && Number.isFinite(y) && x > 0 ? Math.round((y / x) * 1000) / 1000 : null);
  const queries = {};
  for (const q of new Set([...Object.keys(A.queries), ...Object.keys(B.queries)])) {
    queries[q] = { a: A.queries[q] || null, b: B.queries[q] || null, ratio: ratio(A.queries[q]?.medianMs, B.queries[q]?.medianMs) };
  }
  const wallRatio = ratio(A.wallMedianMs, B.wallMedianMs);
  return {
    schema: "ozk.edari-lab.perf.v1",
    ok: A.failures === 0 && B.failures === 0 && A.runs > 0 && B.runs > 0 && (wallRatio === null || wallRatio <= maxSlowdown),
    maxSlowdown, wallRatio, memoryRatio: ratio(A.peakWorkingSetMBMax, B.peakWorkingSetMBMax), cpuRatio: ratio(A.cpuMedianMs, B.cpuMedianMs),
    a: { ...A, queries: undefined }, b: { ...B, queries: undefined }, queries,
  };
}

// ---- سطر الأوامر ------------------------------------------------------------------------------------
function parseArgs(argv) {
  const [cmd, ...rest] = argv;
  const out = { cmd };
  for (let i = 0; i < rest.length; i++) {
    const k = rest[i];
    if (!/^--[a-z-]+$/.test(k)) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = rest[++i];
  }
  if (!["raw", "business", "write", "perf"].includes(cmd)) throw new Error("command must be raw, business, write or perf");
  for (const need of ["a", "b", "out"]) if (!out[need]) throw new Error(`--${need} required`);
  return out;
}

export function runCli(argv) {
  const a = parseArgs(argv);
  let result;
  if (a.cmd === "raw") {
    const keys = a.keys ? readJson(a.keys) : {};
    const epsilon = a.epsilon ? Number(a.epsilon) : 1e-9;
    if (!(epsilon >= 0)) throw new Error("--epsilon must be >= 0");
    result = compareRawSnapshots(loadSnapshotRows(a.a), loadSnapshotRows(a.b), { keys, epsilon });
  } else if (a.cmd === "business") result = compareBusiness(readJson(a.a), readJson(a.b));
  else if (a.cmd === "write") result = compareWriteOutcomes(readJson(a.a), readJson(a.b));
  else result = comparePerf(readJson(a.a), readJson(a.b), { maxSlowdown: a["max-slowdown"] ? Number(a["max-slowdown"]) : 1.5 });
  fs.mkdirSync(path.dirname(path.resolve(a.out)), { recursive: true });
  fs.writeFileSync(a.out, JSON.stringify(result, null, 2), "utf8");
  return result;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const r = runCli(process.argv.slice(2));
    const passed = r.passed ?? r.ok;
    process.stdout.write(JSON.stringify({ ok: r.ok, passed, schema: r.schema }) + "\n");
    process.exit(passed ? 0 : 3);
  } catch (err) {
    process.stderr.write(`compare-results: ${err.message}\n`);
    process.exit(1);
  }
}
