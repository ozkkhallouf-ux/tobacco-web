"use strict";
// قراءة أوضاع المجالات من ملف محلي على جهاز Windows، لعمّال الطباعة والأرشفة والمزامنة.
//
// لماذا ملف محلي لا استعلام Supabase في كل دورة: مسار الطباعة يجب ألا يتوقف لأن
// الشبكة انقطعت. عامل مستقل (لاحقاً، بموافقة) ينسخ الأوضاع من Supabase إلى الملف.
//
// المكان: C:\ProgramData\OZK-TOBACCO\AccountingProvider\modes.json (كتابة للمدير/SYSTEM فقط).
//
// القاعدة غير المتماثلة عمداً:
//   * عامل الأمين: ملف غائب = سلوك اليوم تماماً (produce). ملف تالف = produce مع تحذير؛
//     لا يُطفأ عمل الأمين القائم بسبب ملف. يصبح idle فقط بملف صالح يقول ذلك صراحة.
//   * عامل الإداري: ملف غائب أو تالف = idle (fail closed). لا يعمل إلا بملف صالح.

const fs = require("fs");
const path = require("path");
const { validateModes, workerRole, BUSINESS_DOMAINS } = require("./domain-modes");

const DEFAULT_PATH = path.join(process.env.ProgramData || "C:\\ProgramData", "OZK-TOBACCO", "AccountingProvider", "modes.json");

function loadModes(filePath = DEFAULT_PATH, edariAccess = null, readFile = fs.readFileSync) {
  let text;
  try {
    text = readFile(filePath, "utf8");
  } catch (err) {
    if (err && err.code === "ENOENT") return { state: "missing", modes: null };
    return { state: "unreadable", modes: null, error: String(err && err.message) };
  }
  try {
    return { state: "ok", modes: validateModes(JSON.parse(String(text).replace(/^\uFEFF/, "")), edariAccess) };
  } catch (err) {
    return { state: "invalid", modes: null, error: String((err && (err.code || err.message)) || err) };
  }
}

// يرجع { role: produce|shadow|idle, source, warning }
function roleFor(domain, providerId, loaded) {
  if (!BUSINESS_DOMAINS[domain]) throw new Error(`unknown domain ${domain}`);
  if (loaded.state === "ok") return { role: workerRole(loaded.modes, domain, providerId), source: "file" };
  if (providerId === "ameen") {
    return { role: "produce", source: "default", warning: loaded.state === "missing" ? null : `modes file ${loaded.state}: ${loaded.error || ""}; Ameen keeps today's behavior` };
  }
  return { role: "idle", source: "default", warning: `modes file ${loaded.state}; ${providerId} stays idle` };
}

module.exports = { DEFAULT_PATH, loadModes, roleFor };
