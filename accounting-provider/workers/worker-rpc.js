"use strict";
// عميل Supabase RPC بحساب عامل المحاسبة المسجّل (accounting_provider_workers)، لعمّال الإداري المُصدِرة
// (إعادة الطباعة والأرشفة). نفس طريقة edari-price-live.js: تسجيل دخول بالبريد وكلمة السر من البيئة، ثم
// /rest/v1/rpc بالترويستين Content-Profile/Accept-Profile = public. لا مفاتيح في هذا الملف.
// لا يُستدعى إلا حين يُضبط دفتر المُصدِرات (ledgerMode ≠ off) صراحةً؛ الاختبارات تحقن rpc وهمياً.

// مهلة اختيارية لكل طلب (حادثة أرشفة 18/12: اتصال بلا مهلة يُبقي الدورة معلّقة ويمسك قفلها). عامل الأرشيف
// يمرّرها؛ بلاها (0) السلوك السابق كما هو للعمّال الآخرين. انتهاؤها خطأ عادي: مطالبة الدفتر تفشل مغلقة (لا أثر
// بلا مطالبة)، وتأكيد لم يصل يُعاد في الدورة التالية.
const RPC_TIMEOUT_MS = 60_000;

async function supabaseRpcFromEnv(env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 0) {
  const limit = () => (timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {});
  const url = String(env.SUPABASE_URL || "https://dyxbirfpxeocqffnfdeb.supabase.co").replace(/\/$/, "");
  const key = env.TOBACCO_SUPABASE_PUBLIC_KEY, email = env.ACCOUNTING_WORKER_EMAIL, password = env.ACCOUNTING_WORKER_PASSWORD;
  if (!key || !email || !password) throw new Error("missing worker identity (TOBACCO_SUPABASE_PUBLIC_KEY / ACCOUNTING_WORKER_EMAIL / ACCOUNTING_WORKER_PASSWORD)");
  const auth = await fetchImpl(`${url}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: key, "content-type": "application/json" }, body: JSON.stringify({ email, password }), ...limit() });
  if (!auth.ok) throw new Error(`worker sign-in failed: HTTP ${auth.status}`);
  const { access_token: jwt } = await auth.json();
  return async (name, args) => {
    const r = await fetchImpl(`${url}/rest/v1/rpc/${name}`, { method: "POST", headers: { apikey: key, authorization: `Bearer ${jwt}`, "content-type": "application/json", "content-profile": "public", "accept-profile": "public" }, body: JSON.stringify(args || {}), ...limit() });
    const text = await r.text();
    if (!r.ok) throw new Error(`${name}: HTTP ${r.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
}

// Node's fetch reports every network failure as "fetch failed" and keeps the real reason (ECONNRESET,
// UND_ERR_SOCKET, ETIMEDOUT, ENOTFOUND…) in error.cause. Print it so a failed cycle says what broke.
function describeError(e) {
  const msg = e && e.message ? e.message : String(e);
  const c = e && e.cause;
  if (!c) return msg;
  const code = c.code || c.name || "";
  const detail = c.message && c.message !== msg ? c.message : "";
  return `${msg} (cause: ${[code, detail].filter(Boolean).join(" ")})`;
}

module.exports = { supabaseRpcFromEnv, RPC_TIMEOUT_MS, describeError };
