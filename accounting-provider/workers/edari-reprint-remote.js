"use strict";
// إعادة طباعة إيصال كاشير من الإداري على جهاز لا يعمل عليه خادم الإداري (جهاز المحاسب OZKUSER).
// يستدعيه tools/cashier-reprint/cashier-reprint-edari.ps1 حين يُضبط edari.remoteUrl في config.json.
//
//   node edari-reprint-remote.js resolve --remote-url https://<OZK2026>:47617 --remote-token-file <f> --remote-cert-file <pem>
//        --number N [--date YYYY-MM-DD] [--mapping <json>] [--no-balance-parties <json>]
//   node edari-reprint-remote.js prepare (وسائط resolve) --request-id <guid> --out <receipt.json> [--ledger off|observe|enforce]
//
// لماذا هكذا: قارئ الإداري واحد على OZK2026 بحراسه (مستمع «OZK Edari Remote A4» نفسه الذي تقرأ منه أداة A4 على
// هذا الجهاز: TLS بشهادة مثبّتة، رمز سري، allowFrom). هذا العامل يجلب لقطة by_number الخام للرقم فقط، ثم يطبّق
// قواعد إعادة الطباعة نفسها حرفياً (edari-reprint.js: فاتورة كاشير مرحّلة وحدها، لا منقول من الأمين، لا ما قبل
// التحويل، لا رصيد غير مثبت) بوقت التحويل الذي يعلنه OZK2026 من ملف أوضاعه. لا رجوع إلى الأمين أبداً: تعذّر
// الاتصال أو إيقاف المصدر هناك ⇒ رفض برسالة واضحة، ولا طباعة.
// لا يطبع ولا يتصل بطابعة: يكتب ملف الإيصال JSON فقط، والطباعة يجريها الرسّام المثبّت من أداة الكاشير.
// الخرج سطر JSON واحد بمحارف ASCII (\uXXXX للعربية) كي يقرأه Windows PowerShell 5.1 بلا تشويه ترميز.

const { BARE_ID_YEAR, readableYears } = require("../lib/fiscal-year");
const fs = require("fs");
const path = require("path");
const { otherYearHint, resolveFromRaw, prepareReceipt, publicResult, asciiJson, readJson } = require("./edari-reprint");
const { readNoBalanceParties } = require("./edari-print-preview");
const { fromByNumberSnapshot } = require("../../tools/manual-a4-print/lib/edari-source");
const remote = require("../../tools/manual-a4-print/lib/edari-remote");

const s = (v) => (v == null ? "" : String(v).trim());

function result(Status, Message, extra = {}) {
  return { Status, Message, Provider: "edari", Remote: true, ...extra };
}

// request(method, path, body) ⇒ { status, json } — remoteRequest المثبّت بالشهادة، أو بديل في الاختبار.
function createFetcher({ url, tokenFile, certFile, timeoutMs = 130_000, request = null }) {
  const raw = request || remote.remoteRequest({
    url, token: remote.readTokenFile(tokenFile), certPem: fs.readFileSync(certFile, "utf8"), timeoutMs,
  });
  // السنة: تاريخ كتبه المحاسب يحدّد شركتها، وبلا تاريخ 0 = السنة النشطة على OZK2026 (هو المرجع، لا نسخة هذا الجهاز).
  return async function fetchByNumber(number, date = "") {
    const typed = Number(s(date).slice(0, 4));
    const want = readableYears().includes(typed) ? typed : 0;
    let r;
    try {
      r = await raw("POST", "/edari/by-number", { number, year: want });
    } catch (err) {
      return { refusal: result("connection_failed", "تعذّرت القراءة من الإداري عبر جهاز OZK2026. تأكد أن OZK2026 يعمل ومتصل بالشبكة ثم أعد المحاولة. لم يُطبع شيء.", { Detail: s(err && err.message).slice(0, 120) }) };
    }
    if (r.status === 409) return { refusal: result("not_active", "مصدر الطباعة على OZK2026 ليس الإداري الآن (ملف أوضاع المزوّد). لم يُطبع شيء.") };
    if (r.status === 401 || r.status === 403) return { refusal: result("blocked", "جهاز الإداري OZK2026 رفض هذا الجهاز (العنوان أو الرمز السري). لم يُطبع شيء.") };
    if (r.status !== 200 || !r.json || r.json.schema !== remote.SCHEMA || !r.json.snapshot) {
      return { refusal: result("connection_failed", "تعذّرت القراءة من الإداري عبر جهاز OZK2026. تأكد أن OZK2026 يعمل ومتصل بالشبكة ثم أعد المحاولة. لم يُطبع شيء.", { Detail: `http ${r.status}` }) };
    }
    if (r.json.source !== "edari") return { refusal: result("not_active", "مصدر الطباعة على OZK2026 ليس الإداري الآن (ملف أوضاع المزوّد). لم يُطبع شيء.") };
    // مجال reprint على OZK2026 هو المرجع، كما في العامل المحلي (reprintProvider). غيابه (مستمع أقدم) ⇒ رفض.
    if (r.json.reprint !== "edari") return { refusal: result("not_active", "إعادة طباعة الكاشير ليست على الإداري الآن في ملف أوضاع OZK2026. لم يُطبع شيء.") };
    // مستمع أقدم لا يذكر السنة ولا يقرأ إلا 2026.
    const year = r.json.year === undefined ? BARE_ID_YEAR : r.json.year;
    if (!Number.isInteger(year) || (want && year !== want)) return { refusal: result("connection_failed", `جهاز OZK2026 لم يقرأ سنة ${want || "معروفة"} من الإداري (تحديثه مطلوب). لم يُطبع شيء.`) };
    let snap;
    try {
      snap = fromByNumberSnapshot(r.json.snapshot);
    } catch (err) {
      return { refusal: result("connection_failed", `لقطة الإداري المستلمة ناقصة (${s(err && err.message).slice(0, 80)}). لم يُطبع شيء.`) };
    }
    const noBalance = Array.isArray(r.json.noBalance) ? new Set(r.json.noBalance.map((x) => String(x))) : null;
    return { snap, year, cutoverAt: r.json.cutoverAt || null, noBalance };
  };
}

// الرسالة نفسها بصيغة جهاز المحاسب: «في الإداري» بدل «في لقطة الإداري الحديثة» (by_number يقرأ الرقم كله بلا نافذة).
function localize(r, number, date, year) {
  if (r && r.Status === "not_found") {
    const dateText = date ? ` بتاريخ ${date}` : "";
    return { ...r, Message: `لا توجد فاتورة كاشير بالرقم ${number}${dateText} في الإداري.${otherYearHint(year)}` };
  }
  return r;
}

// opts: { fetchByNumber, number, date?, mapping, noBalance?, now? } + لـprepare: { requestId, outFile, ledgerMode, rpc? }
async function remoteResolve(opts) {
  const number = Number(opts.number);
  if (!Number.isInteger(number) || number <= 0) return result("invalid_input", "أدخل رقم فاتورة صحيحاً.");
  const got = await opts.fetchByNumber(number, opts.date);
  if (got.refusal) return got.refusal;
  const r = resolveFromRaw({ ...opts, snap: got.snap, ref: got.snap, year: got.year, cutoverAt: got.cutoverAt });
  return { r: { ...localize(r, number, s(opts.date), got.year), Remote: true }, got };
}

async function runResolve(opts) {
  const out = await remoteResolve(opts);
  return out.r ? out.r : out;
}

async function runPrepare(opts) {
  const out = await remoteResolve(opts);
  if (!out.r) return out;
  if (out.r.Status !== "ok") return out.r;
  // الحسابات النقدية بلا رصيد: ملف هذا الجهاز إن وُجد، وإلا قائمة OZK2026 مع هذه القراءة.
  const noBalance = (typeof opts.noBalance === "function" ? opts.noBalance(out.got.year) : opts.noBalance) || out.got.noBalance;
  const r = await prepareReceipt({ ...opts, noBalance, resolver: () => out.r });
  return { ...r, Remote: true };
}

async function main(argv) {
  const [cmd, ...rest] = argv;
  const arg = (k, d = null) => { const i = rest.indexOf(`--${k}`); return i >= 0 ? rest[i + 1] : d; };
  if (cmd !== "resolve" && cmd !== "prepare") throw new Error("usage: edari-reprint-remote.js resolve|prepare --remote-url ... --number N");
  const url = arg("remote-url"), tokenFile = arg("remote-token-file"), certFile = arg("remote-cert-file");
  if (!url || !tokenFile || !certFile) throw new Error("--remote-url و--remote-token-file و--remote-cert-file مطلوبة");
  const opts = {
    fetchByNumber: createFetcher({ url, tokenFile, certFile, timeoutMs: Number(arg("timeout-ms", "130000")) || 130_000 }),
    number: arg("number"), date: arg("date"),
    mapping: arg("mapping") ? readJson(arg("mapping")) : null, noBalance: (year) => readNoBalanceParties(arg("no-balance-parties"), year),
  };
  if (cmd === "resolve") return publicResult(await runResolve(opts));
  return publicResult(await runPrepare({ ...opts, requestId: arg("request-id"), outFile: arg("out"), ledgerMode: arg("ledger", "off") }));
}

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (r) => { process.stdout.write(`${asciiJson(r)}\n`); process.exit(0); },
    (e) => { process.stdout.write(`${asciiJson(result("error", `خطأ في عامل إعادة طباعة الإداري عن بُعد: ${s(e && e.message).slice(0, 160)}`))}\n`); process.exit(2); },
  );
}

module.exports = { createFetcher, runResolve, runPrepare, main };
