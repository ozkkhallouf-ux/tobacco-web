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
function saveState(file, state) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(state));
  fs.renameSync(tmp, file);
}

// raw = لقطة خام كاملة (invoice_heads_raw + invoice_fingerprint + lines_watermark).
function advance(state, raw, { now = new Date().toISOString() } = {}) {
  const next = fingerprints(raw);
  const prev = new Map(Object.entries(state.fingerprints || {}));
  const mark = watermark(raw) || state.cursor;
  const newState = { version: 1, baselinedAt: state.baselinedAt || now, cursor: mark, fingerprints: Object.fromEntries(next) };
  if (!state.baselinedAt) {
    return { baseline: true, added: [], changed: [], deleted: [], historical: next.size, state: newState };
  }
  return { baseline: false, ...diffFingerprints(prev, next), historical: 0, state: newState };
}

module.exports = { EMPTY, loadState, saveState, advance };
