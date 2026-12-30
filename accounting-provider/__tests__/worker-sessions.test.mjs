// 30/12: كل عملية قصيرة تسجّل الدخول وتخرج بلا تسجيل خروج ⇒ 789 ألف جلسة. هذه الاختبارات تثبّت أن كل دخول يُغلق،
// وأن الإغلاق لا يمسّ جلسات أخرى ولا نتيجة الدورة، وأن دورة أرشيف خاملة لا تسجّل الدخول.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const W = require("../workers/worker-rpc.js");
const env = () => ({ SUPABASE_URL: "https://db.test/", TOBACCO_SUPABASE_PUBLIC_KEY: "pk", ACCOUNTING_WORKER_EMAIL: "w@example.invalid", ACCOUNTING_WORKER_PASSWORD: "x" });

function server({ logout = async () => ({ ok: true, status: 204 }) } = {}) {
  const s = { logins: 0, calls: [], logouts: [] };
  s.fetch = async (url, init) => {
    if (url.includes("/auth/v1/token")) return { ok: true, json: async () => ({ access_token: `jwt${++s.logins}` }) };
    if (url.includes("/auth/v1/logout")) { s.logouts.push({ url, auth: init.headers.authorization, method: init.method, limited: Boolean(init.signal) }); return logout(); }
    s.calls.push({ url, auth: init.headers.authorization });
    return { ok: true, status: 200, text: async () => "{}" };
  };
  return s;
}

test("the process ends every session it opened, and only its own (scope=local)", async () => {
  const s = server();
  const a = await W.supabaseRpcFromEnv(env(), s.fetch);
  await W.supabaseRpcFromEnv(env(), s.fetch);
  await a("x", {});
  assert.equal(await W.thenEndSessions(Promise.resolve("result")), "result");
  assert.deepEqual(s.logouts.map((l) => l.auth).sort(), ["Bearer jwt1", "Bearer jwt2"]);
  for (const l of s.logouts) assert.deepEqual([l.url, l.method, l.limited], ["https://db.test/auth/v1/logout?scope=local", "POST", true]);
  await W.endWorkerSessions();
  assert.equal(s.logouts.length, 2, "never twice");
});

test("a failed cycle still ends its session and keeps its own error; a failed logout changes nothing", async () => {
  const s = server({ logout: async () => { throw new TypeError("fetch failed"); } });
  await W.supabaseRpcFromEnv(env(), s.fetch);
  await assert.rejects(W.thenEndSessions(Promise.reject(new Error("cycle broke"))), /cycle broke/);
  assert.equal(s.logouts.length, 1);
  await W.supabaseRpcFromEnv(env(), s.fetch);
  assert.equal(await W.thenEndSessions(Promise.resolve(7)), 7);
});

test("price and report workers share the client, without its network retry waits", async () => {
  for (const f of ["edari-price-live.js", "edari-report-publisher.js"]) {
    const M = require(`../workers/${f}`);
    const s = server();
    await M.supabaseRpcFromEnv(env(), s.fetch);
    await W.endWorkerSessions();
    assert.equal(s.logouts.length, 1, f);
    let tries = 0;
    const down = new TypeError("fetch failed", { cause: Object.assign(new Error("x"), { code: "ENOTFOUND", syscall: "getaddrinfo" }) });
    await assert.rejects(M.supabaseRpcFromEnv(env(), async () => { tries++; throw down; }), /fetch failed/);
    assert.equal(tries, 1, f);
  }
});

test("resident workers reuse one session and close it when it is replaced", async () => {
  for (const f of ["edari-price-live.js", "edari-autoprint.js"]) {
    const { createResidentRpc } = require(`../workers/${f}`);
    let t = 0, n = 0; const closed = [];
    const signIn = async () => { const id = ++n; const r = async () => { if (id === 2) throw new Error("x: HTTP 401 expired"); return id; }; r.signOut = async () => { closed.push(id); }; return r; };
    const provider = createResidentRpc({ env: env(), signIn, now: () => t, maxAgeMs: 1000 });
    const rpc = await provider();
    assert.equal(await rpc("a"), 1); assert.equal(await rpc("a"), 1);
    assert.deepEqual([n, closed], [1, []], f);
    t = 2000; // انتهى العمر: دخول ثانٍ يُرفض بـ401 فثالث
    assert.equal(await rpc("a"), 3);
    assert.deepEqual([n, closed], [3, [1, 2]], f);
  }
});

test("every worker entry point that can sign in ends its sessions", () => {
  const dir = new URL("../workers/", import.meta.url);
  for (const f of fs.readdirSync(dir)) {
    const src = fs.readFileSync(new URL(f, dir), "utf8");
    if (f !== "worker-rpc.js") assert.doesNotMatch(src, /grant_type=password/, `${f}: sign-in lives in worker-rpc.js`);
    if (!/supabaseRpcFromEnv|createResidentRpc/.test(src) || f === "worker-rpc.js") continue;
    assert.doesNotMatch(src, /^ {2}(main|serve)\([^\n]*\)\.then\(/m, `${f}: entry point without thenEndSessions`);
    assert.match(src, /thenEndSessions\(/, f);
  }
});
