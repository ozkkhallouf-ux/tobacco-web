"use strict";
// عميل Supabase RPC بحساب عامل المحاسبة المسجّل (accounting_provider_workers)، لعمّال الإداري المُصدِرة
// (إعادة الطباعة والأرشفة). نفس طريقة edari-price-live.js: تسجيل دخول بالبريد وكلمة السر من البيئة، ثم
// /rest/v1/rpc بالترويستين Content-Profile/Accept-Profile = public. لا مفاتيح في هذا الملف.
// لا يُستدعى إلا حين يُضبط دفتر المُصدِرات (ledgerMode ≠ off) صراحةً؛ الاختبارات تحقن rpc وهمياً.

// مهلة اختيارية لكل طلب (حادثة أرشفة 18/12: اتصال بلا مهلة يُبقي الدورة معلّقة ويمسك قفلها). عامل الأرشيف
// يمرّرها؛ بلاها (0) السلوك السابق كما هو للعمّال الآخرين. انتهاؤها خطأ عادي: مطالبة الدفتر تفشل مغلقة (لا أثر
// بلا مطالبة)، وتأكيد لم يصل يُعاد في الدورة التالية.
const RPC_TIMEOUT_MS = 60_000;

// Retry for short network drops (OZK2026, 19/12 18:07Z: an automatic NordVPN reconnect cut the link for ~40 s and
// the control cycle failed with "fetch failed" while Supabase answered every request it received).
// - Only network failures are retried: fetch threw with no HTTP answer. HTTP errors, timeouts and aborts are not.
// - Connect-phase failures (the request never left the machine) are retried for every call.
// - Other network failures (the request may have reached the server) are retried only when re-sending the same body
//   is harmless: control_ingest_batch kinds are keyed upserts / dedupe inserts in one transaction each, and the next
//   cycle re-sends them anyway. sales_pass is excluded: "start" opens a new pass and "finish" closes it once.
const RETRY_DELAYS_MS = [2_000, 5_000, 10_000, 20_000, 30_000];
const CONNECT_PHASE_CODES = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "ENETUNREACH", "EHOSTUNREACH", "ENETDOWN", "UND_ERR_CONNECT_TIMEOUT"]);

function networkCause(e) {
  if (!e || e.name !== "TypeError" || !e.cause) return null;
  return e.cause;
}

function isConnectPhase(cause) {
  if (!cause) return false;
  if (CONNECT_PHASE_CODES.has(cause.code)) return true;
  return cause.syscall === "connect" || cause.syscall === "getaddrinfo";
}

function sameBodyIsSafe(name, args) {
  return name === "control_ingest_batch" && Boolean(args) && args.p_kind !== "sales_pass";
}

async function withNetworkRetry(send, { mayResend = false, delays = RETRY_DELAYS_MS, sleep, onRetry } = {}) {
  const wait = sleep || ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
  for (let attempt = 0; ; attempt++) {
    try {
      return await send();
    } catch (e) {
      const cause = networkCause(e);
      const retryable = cause && (isConnectPhase(cause) || mayResend);
      if (!retryable || attempt >= delays.length) throw e;
      if (onRetry) onRetry(attempt + 1, e);
      await wait(delays[attempt]);
    }
  }
}

// كل تسجيل دخول بكلمة السر يفتح صفاً في auth.sessions لا يُغلق وحده. عمّال الدقيقة الواحدة كانوا يخرجون بلا تسجيل خروج
// فتراكم 789 ألف جلسة (30/12). كل جلسة تُفتح هنا تُسجَّل، وتُنهى بـscope=local (هذه الجلسة وحدها) قبل خروج العملية.
// الإنهاء لا يرمي ولا يطبع: فشله يترك صفاً واحداً كما كان الحال قبله، ولا يغيّر نتيجة الدورة.
const SIGN_OUT_TIMEOUT_MS = 5_000;
const openSessions = new Set();

async function endWorkerSessions() {
  await Promise.all([...openSessions].map((end) => end()));
}

// يُلفّ به main في نقطة الدخول: النتيجة أو الخطأ كما هما، بعد إنهاء الجلسات المفتوحة.
function thenEndSessions(work) {
  return Promise.resolve(work).finally(endWorkerSessions);
}

function workerIdentity(env = process.env) {
  const url = String(env.SUPABASE_URL || "https://dyxbirfpxeocqffnfdeb.supabase.co").replace(/\/$/, "");
  const key = env.TOBACCO_SUPABASE_PUBLIC_KEY, email = env.ACCOUNTING_WORKER_EMAIL, password = env.ACCOUNTING_WORKER_PASSWORD;
  if (!key || !email || !password) throw new Error("missing worker identity (TOBACCO_SUPABASE_PUBLIC_KEY / ACCOUNTING_WORKER_EMAIL / ACCOUNTING_WORKER_PASSWORD)");
  return { url, key, email, password };
}

// rpc.signOut() ينهي جلسة هذا العميل (للعامل المقيم حين يستبدلها).
async function supabaseRpcFromEnv(env = process.env, fetchImpl = globalThis.fetch, timeoutMs = 0, retry = {}) {
  const limit = () => (timeoutMs > 0 ? { signal: AbortSignal.timeout(timeoutMs) } : {});
  const { url, key, email, password } = workerIdentity(env);
  const onRetry = retry.onRetry || ((n, e) => console.error(`worker-rpc: network retry ${n}: ${describeError(e)}`));
  const opts = { delays: retry.delays, sleep: retry.sleep, onRetry };
  // Sign-in only issues a token: re-sending it is harmless.
  const auth = await withNetworkRetry(() => fetchImpl(`${url}/auth/v1/token?grant_type=password`, { method: "POST", headers: { apikey: key, "content-type": "application/json" }, body: JSON.stringify({ email, password }), ...limit() }), { ...opts, mayResend: true });
  if (!auth.ok) throw new Error(`worker sign-in failed: HTTP ${auth.status}`);
  const { access_token: jwt } = await auth.json();
  const signOut = async () => {
    if (!openSessions.delete(signOut)) return;
    try {
      await fetchImpl(`${url}/auth/v1/logout?scope=local`, { method: "POST", headers: { apikey: key, authorization: `Bearer ${jwt}` }, signal: AbortSignal.timeout(SIGN_OUT_TIMEOUT_MS) });
    } catch { /* أفضل جهد */ }
  };
  openSessions.add(signOut);
  const rpc = async (name, args) => {
    const body = JSON.stringify(args || {});
    const r = await withNetworkRetry(() => fetchImpl(`${url}/rest/v1/rpc/${name}`, { method: "POST", headers: { apikey: key, authorization: `Bearer ${jwt}`, "content-type": "application/json", "content-profile": "public", "accept-profile": "public" }, body, ...limit() }), { ...opts, mayResend: sameBodyIsSafe(name, args) });
    const text = await r.text();
    if (!r.ok) throw new Error(`${name}: HTTP ${r.status} ${text.slice(0, 300)}`);
    return text ? JSON.parse(text) : null;
  };
  rpc.signOut = signOut;
  return rpc;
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

module.exports = { supabaseRpcFromEnv, workerIdentity, endWorkerSessions, thenEndSessions, RPC_TIMEOUT_MS, describeError, withNetworkRetry, isConnectPhase, sameBodyIsSafe, RETRY_DELAYS_MS };
