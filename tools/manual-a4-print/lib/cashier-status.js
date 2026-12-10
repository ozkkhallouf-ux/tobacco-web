"use strict";
// حالة مراقبة الطباعة التلقائية لفواتير المفرق 80mm — قراءة فقط (قسم الكاشير في الواجهة، طلب المالك 2026-12-10).
// المصدر الثابت الذي حدّده مسار الطباعة التلقائية نفسه: C:\ProgramData\OZK-TOBACCO\EdariAutoPrint\print-log.json
// ({ entries: { <docId>: { number, channel, state, attempts, firstSeenAt, printedAt, reason } } }) ووجود
// print-enabled.flag في المجلد نفسه = التشغيل مفعّل. الأداة لا تكتب في المجلد ولا تقفل الملف ولا تفعّل شيئاً.

const fs = require("fs");
const path = require("path");

const STATES = Object.freeze(["pending", "deferred", "dispatching", "printed", "in_doubt", "failed", "abandoned", "cancelled", "skipped"]);

function readCashierStatus(dir, { now = Date.now(), recent = 5 } = {}) {
  if (!dir) return { configured: false };
  const out = { configured: true, enabled: false, logFound: false, counts: {}, recent: [], lastPrintedAt: null, lastFullPassAt: null };
  try { out.enabled = fs.existsSync(path.join(dir, "print-enabled.flag")); } catch { /* غير مقروء ⇒ غير مفعّل */ }
  let doc;
  try {
    doc = JSON.parse(fs.readFileSync(path.join(dir, "print-log.json"), "utf8").replace(/^\uFEFF/, ""));
  } catch {
    return out;
  }
  out.logFound = true;
  const entries = doc && typeof doc.entries === "object" && doc.entries ? Object.values(doc.entries) : [];
  const retail = entries.filter((e) => e && e.channel === "retail");
  for (const s of STATES) out.counts[s] = 0;
  for (const e of retail) if (STATES.includes(e.state)) out.counts[e.state] += 1;
  const at = (e) => Date.parse(e.printedAt || e.firstSeenAt || "") || 0;
  out.recent = retail.slice().sort((a, b) => at(b) - at(a)).slice(0, recent)
    .map((e) => ({ number: String(e.number || ""), state: STATES.includes(e.state) ? e.state : "unknown", at: e.printedAt || e.firstSeenAt || null }));
  const printed = retail.filter((e) => e.state === "printed" && e.printedAt).map((e) => e.printedAt).sort();
  out.lastPrintedAt = printed.length ? printed[printed.length - 1] : null;
  out.lastFullPassAt = typeof doc.lastFullPassAt === "string" ? doc.lastFullPassAt : null;
  out.ageMinutes = out.lastFullPassAt ? Math.round((now - Date.parse(out.lastFullPassAt)) / 60000) : null;
  return out;
}

module.exports = { readCashierStatus, STATES };
