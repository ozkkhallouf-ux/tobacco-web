"use strict";
// حالة المزامنة الآلية مع الإداري: cursor الأسطر + بصمة كل فاتورة.
//
// لماذا البصمة: رؤوس الفواتير في الإداري (File15n) بلا وقت إنشاء أو تعديل، والحذف لا يترك
// أثراً. فالجديد والمعدّل والمحذوف يُكتشف بمقارنة بصمة كل فاتورة مع آخر دورة.
//
// أول مزامنة = «خط أساس» فقط: تُحفظ بصمات كل الفواتير الموجودة، ولا يُعدّ أي منها جديداً،
// فلا طباعة ولا أرشفة ولا إشعار عن فاتورة تاريخية. بعدها كل دورة تُرجع added/changed/deleted،
// وقرار الإصدار النهائي يبقى لـemissionDecision (cutover، منقول من الأمين...) ولدفتر المُصدِرات.

const fs = require("fs");
const path = require("path");
const { fingerprints, diffFingerprints, watermark } = require("../adapters/edari-odbc/normalize");

const EMPTY = Object.freeze({ version: 1, baselinedAt: null, cursor: null, fingerprints: {} });

function loadState(file) {
  if (!fs.existsSync(file)) return { ...EMPTY, fingerprints: {} };
  const s = JSON.parse(fs.readFileSync(file, "utf8"));
  if (s.version !== 1 || typeof s.fingerprints !== "object") throw new Error("sync state: bad file");
  return s;
}

// كتابة ذرّية: ملف مؤقت ثم rename، فلا تبقى حالة نصف مكتوبة بعد انقطاع.
// على Windows يرفض rename الاستبدال مؤقتاً (EPERM/EACCES/EBUSY) إن كان قارئ ما يفتح الملف بلا مشاركة حذف
// (مثل أداة متابعة). إعادة محاولة قصيرة بدل سقوط الدورة بعد الورق؛ بعد ذلك يُرمى الخطأ كما كان (لا كتابة جزئية أبداً).
const RENAME_RETRY = new Set(["EPERM", "EACCES", "EBUSY"]);
function renameWithRetry(from, to, { tries = 20, waitMs = 50, renameSync = fs.renameSync } = {}) {
  for (let i = 1; ; i++) {
    try { renameSync(from, to); return i; } catch (err) {
      if (!RENAME_RETRY.has(err.code) || i >= tries) throw err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, waitMs);
    }
  }
}

// fsync قبل rename (حادثة 2026-12-31: انطفأ OZK2026 بعد rename وقبل وصول المحتوى إلى القرص، فبقيت print-log.json
// وsync-state.json بحجمهما الصحيح مملوءتين بأصفار، وتوقفت الطباعة). rename وحده يحمي من انقطاع العملية لا الكهرباء.
function writeFileDurable(file, text) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const fd = fs.openSync(tmp, "w");
  try {
    fs.writeFileSync(fd, text);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  renameWithRetry(tmp, file);
}

function saveState(file, state) {
  writeFileDurable(file, JSON.stringify(state));
}

// raw = لقطة خام. نوعان:
//   * مرور كامل (invoice_heads_raw): كل الرؤوس ⇒ جديد ومعدّل ومحذوف.
//   * مرور تزايدي (invoice_heads_changed): الفواتير التي تغيّرت أسطرها فقط ⇒ جديد ومعدّل، ولا
//     تُعدّ فاتورة محذوفة لمجرد غيابها من الدفعة. الحذف يكشفه المرور الكامل التالي (كل 5–10 دقائق).
function advance(state, raw, { now = new Date().toISOString() } = {}) {
  const full = Array.isArray(raw.invoice_heads_raw);
  const seen = fingerprints(raw);
  const prev = new Map(Object.entries(state.fingerprints || {}));
  const mark = watermark(raw) || state.cursor;
  if (!state.baselinedAt) {
    if (!full) throw new Error("sync state: the first run must be a full pass (baseline)");
    return { baseline: true, full, added: [], changed: [], deleted: [], historical: seen.size, state: { version: 1, baselinedAt: now, cursor: mark, fingerprints: Object.fromEntries(seen) } };
  }
  let merged, diff;
  if (full) {
    merged = seen;
    diff = diffFingerprints(prev, seen);
  } else {
    merged = new Map(prev);
    diff = { added: [], changed: [], deleted: [] };
    for (const [k, h] of seen) {
      if (!prev.has(k)) diff.added.push(k);
      else if (prev.get(k) !== h) diff.changed.push(k);
      merged.set(k, h);
    }
  }
  return { baseline: false, full, ...diff, historical: 0, state: { version: 1, baselinedAt: state.baselinedAt, cursor: mark, fingerprints: Object.fromEntries(merged) } };
}

module.exports = { EMPTY, loadState, saveState, writeFileDurable, renameWithRetry, advance };
