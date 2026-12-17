// ============================================================================
// نواة منظومة الرقابة (OZK Control Suite) — أدوات نقية مشتركة بين المحركات الخمسة.
//
// بلا شبكة ولا DOM ولا كتابة. تعمل في المتصفح (window.ozkControlCore) وفي Node
// (الفحوص وأداة الفحص على جهاز Windows) بنمط src/price-cost-audit.js نفسه.
//
//   • canonicalJson: تسلسل حتمي (مفاتيح مرتبة، أرقام بتقريب ثابت) — أساس كل بصمة.
//   • sha256Hex: SHA-256 نقي (UTF-8) لبصمات النسخ ومفاتيح منع التكرار؛ النتيجة
//     مطابقة لـ crypto.createHash('sha256') في Node (يثبتها الفحص).
//   • أيام دمشق: Asia/Damascus = UTC+3 ثابت منذ 2022 (سوريا ألغت التوقيت الصيفي).
//   • العملات: USD وSYP فقط، ولا جمع لعملتين أبداً (sumByCurrency).
//
// التوثيق: docs/control-suite/DESIGN.md
// ============================================================================
(function () {
  "use strict";

  const DAMASCUS_OFFSET_MS = 3 * 3600 * 1000;
  const DAY_MS = 86400000;
  const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;

  const SEVERITIES = Object.freeze(["info", "low", "medium", "high", "critical"]);
  const SEVERITY_LABELS = Object.freeze({
    info: "معلومة", low: "منخفضة", medium: "متوسطة", high: "عالية", critical: "حرجة"
  });
  const CURRENCIES = Object.freeze(["USD", "SYP"]);
  const CURRENCY_LABELS = Object.freeze({ USD: "دولار", SYP: "ليرة سورية" });

  function round(value, digits = 2) {
    const n = Number(value);
    if (!Number.isFinite(n)) return 0;
    const f = Math.pow(10, digits);
    return Math.round((n + Math.sign(n) * Number.EPSILON) * f) / f;
  }

  function num(value, fallback = 0) {
    if (value === null || value === undefined || value === "") return fallback;
    const n = Number(value);
    return Number.isFinite(n) ? n : fallback;
  }

  function str(value) {
    return value === null || value === undefined ? "" : String(value).trim();
  }

  // تسلسل حتمي: المفاتيح مرتبة، الأرقام بست منازل (والأصغر من 1 بـ12 رقماً معنوياً كي لا يتلاشى سعر صرف مثل
  // 1/14000 فلا يُرى تغييره)، undefined يُحذف، -0 = 0.
  function canonicalJson(value) {
    if (value === null || value === undefined) return "null";
    if (typeof value === "number") {
      if (!Number.isFinite(value)) return "null";
      const r = Math.abs(value) < 1 ? Number(value.toPrecision(12)) : round(value, 6);
      return JSON.stringify(Object.is(r, -0) ? 0 : r);
    }
    if (typeof value === "boolean" || typeof value === "string") return JSON.stringify(value);
    if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v)).join(",")}]`;
    if (typeof value === "object") {
      const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
      return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`).join(",")}}`;
    }
    return JSON.stringify(String(value));
  }

  // ---- SHA-256 نقي ----------------------------------------------------------
  const K = new Uint32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
  ]);

  function utf8Bytes(text) {
    if (typeof TextEncoder !== "undefined") return new TextEncoder().encode(text);
    // احتياط (بيئات قديمة): ترميز UTF-8 يدوي.
    const out = [];
    for (let i = 0; i < text.length; i++) {
      let c = text.charCodeAt(i);
      if (c >= 0xd800 && c <= 0xdbff && i + 1 < text.length) {
        c = 0x10000 + ((c - 0xd800) << 10) + (text.charCodeAt(++i) - 0xdc00);
      }
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else if (c < 0x10000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
      else out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 63), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return Uint8Array.from(out);
  }

  function sha256Hex(text) {
    const msg = utf8Bytes(String(text));
    const bitLen = msg.length * 8;
    const total = ((msg.length + 9 + 63) >> 6) << 6;
    const buf = new Uint8Array(total);
    buf.set(msg);
    buf[msg.length] = 0x80;
    const view = new DataView(buf.buffer);
    view.setUint32(total - 4, bitLen >>> 0);
    view.setUint32(total - 8, Math.floor(bitLen / 0x100000000));
    const H = new Uint32Array([0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19]);
    const W = new Uint32Array(64);
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    for (let off = 0; off < total; off += 64) {
      for (let t = 0; t < 16; t++) W[t] = view.getUint32(off + t * 4);
      for (let t = 16; t < 64; t++) {
        const s0 = rotr(W[t - 15], 7) ^ rotr(W[t - 15], 18) ^ (W[t - 15] >>> 3);
        const s1 = rotr(W[t - 2], 17) ^ rotr(W[t - 2], 19) ^ (W[t - 2] >>> 10);
        W[t] = (W[t - 16] + s0 + W[t - 7] + s1) >>> 0;
      }
      let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
      for (let t = 0; t < 64; t++) {
        const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
        const ch = (e & f) ^ (~e & g);
        const t1 = (h + S1 + ch + K[t] + W[t]) >>> 0;
        const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
        const maj = (a & b) ^ (a & c) ^ (b & c);
        const t2 = (S0 + maj) >>> 0;
        h = g; g = f; f = e; e = (d + t1) >>> 0; d = c; c = b; b = a; a = (t1 + t2) >>> 0;
      }
      H[0] = (H[0] + a) >>> 0; H[1] = (H[1] + b) >>> 0; H[2] = (H[2] + c) >>> 0; H[3] = (H[3] + d) >>> 0;
      H[4] = (H[4] + e) >>> 0; H[5] = (H[5] + f) >>> 0; H[6] = (H[6] + g) >>> 0; H[7] = (H[7] + h) >>> 0;
    }
    return Array.from(H, (x) => x.toString(16).padStart(8, "0")).join("");
  }

  function fingerprint(value) {
    return sha256Hex(canonicalJson(value));
  }

  // ---- التواريخ (أيام دمشق) --------------------------------------------------
  function isDay(value) {
    return DAY_RE.test(str(value)) && !Number.isNaN(Date.parse(`${str(value)}T00:00:00Z`));
  }

  function damascusDay(value) {
    if (value === null || value === undefined || value === "") return null;
    if (isDay(value)) return str(value);
    const ms = value instanceof Date ? value.getTime() : Date.parse(str(value));
    if (!Number.isFinite(ms)) return null;
    return new Date(ms + DAMASCUS_OFFSET_MS).toISOString().slice(0, 10);
  }

  function addDays(day, n) {
    if (!isDay(day)) throw new Error(`control-core: bad day ${day}`);
    return new Date(Date.parse(`${day}T00:00:00Z`) + Math.round(n) * DAY_MS).toISOString().slice(0, 10);
  }

  // الفرق بالأيام (b − a)، موجب إن كان b بعد a.
  function daysBetween(a, b) {
    if (!isDay(a) || !isDay(b)) return null;
    return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
  }

  function weekKey(day) {
    // أسبوع يبدأ السبت (أسبوع العمل في سوريا). المفتاح = تاريخ السبت.
    const d = new Date(`${day}T00:00:00Z`);
    const back = (d.getUTCDay() + 1) % 7; // السبت = 6 ⇒ 0
    return addDays(day, -back);
  }

  function monthKey(day) {
    return str(day).slice(0, 7);
  }

  // ---- العملات --------------------------------------------------------------
  function normalizeCurrency(value) {
    const v = str(value).toUpperCase();
    if (v === "USD" || v === "$" || v === "دولار" || v === "0") return "USD";
    if (v === "SYP" || v === "ل.س" || v === "ليرة" || v === "2" || v === "SP") return "SYP";
    return null;
  }

  function sumByCurrency(rows, amountOf, currencyOf) {
    const out = { USD: 0, SYP: 0 };
    for (const r of rows || []) {
      const c = normalizeCurrency(currencyOf(r));
      if (!c) continue;
      out[c] += num(amountOf(r));
    }
    out.USD = round(out.USD, 2);
    out.SYP = round(out.SYP, 0);
    return out;
  }

  // ---- الخطورة --------------------------------------------------------------
  function severityRank(sev) {
    const i = SEVERITIES.indexOf(sev);
    return i < 0 ? 0 : i;
  }

  function bumpSeverity(sev, steps = 1) {
    const i = Math.min(SEVERITIES.length - 1, Math.max(0, severityRank(sev) + steps));
    return SEVERITIES[i];
  }

  function maxSeverity(a, b) {
    return severityRank(a) >= severityRank(b) ? a : b;
  }

  // تقدير Beta للنسب الصغيرة: (نجاح + α) / (محاولات + α + β). يعيد أيضاً حجم العينة
  // كي لا تُعرض نسبة على أنها حقيقة وهي مبنية على حالة واحدة.
  function betaRate(successes, trials, alpha = 1, beta = 1) {
    const s = Math.max(0, num(successes));
    const n = Math.max(0, num(trials));
    return { rate: round((s + alpha) / (n + alpha + beta), 4), sample: n, raw: n > 0 ? round(s / n, 4) : null };
  }

  function escapeHtml(value) {
    return str(value).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  function formatMoney(amount, currency) {
    const c = normalizeCurrency(currency) || "USD";
    const digits = c === "SYP" ? 0 : 2;
    const n = round(amount, digits);
    const text = Math.abs(n).toLocaleString("en-US", { minimumFractionDigits: digits, maximumFractionDigits: digits });
    return `${n < 0 ? "−" : ""}${text} ${c === "SYP" ? "ل.س" : "$"}`;
  }

  const api = Object.freeze({
    SEVERITIES, SEVERITY_LABELS, CURRENCIES, CURRENCY_LABELS, DAY_MS,
    round, num, str, canonicalJson, sha256Hex, fingerprint,
    isDay, damascusDay, addDays, daysBetween, weekKey, monthKey,
    normalizeCurrency, sumByCurrency,
    severityRank, bumpSeverity, maxSeverity, betaRate,
    escapeHtml, formatMoney
  });

  if (typeof window !== "undefined") window.ozkControlCore = api;
  if (typeof globalThis !== "undefined") globalThis.ozkControlCore = api;
})();
