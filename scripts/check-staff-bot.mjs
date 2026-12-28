#!/usr/bin/env node
// بوت الموظفين «OZK STAFF»: ١) حراسات ثابتة للعزل عن بوت الإدارة ٢) منطق الدالة ببيئة وfetch وهميين
// ٣) الهجرة المقترحة 63 وتراجعها على Postgres مؤقت معزول (initdb، مقبس محلي). بلا شبكة ولا بيانات حقيقية ولا إرسال.
import { readFileSync, mkdtempSync, mkdirSync, rmSync, existsSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import assert from "node:assert/strict";
import { createStaffBot, buildCaption, fileName, validateDoc } from "../supabase/functions/_shared/staff-bot.js";

const results = [];
let failed = 0;
async function test(name, fn) {
  try { await fn(); results.push(`  ✅ ${name}`); } catch (e) { failed += 1; results.push(`  ❌ ${name}\n     ${e && e.message}`); }
}
const read = (p) => readFileSync(p, "utf8");
const apply63 = read("supabase/proposed/63-staff-telegram-bot.sql");
const rollback63 = read("supabase/proposed/63-staff-telegram-bot-rollback.sql");
const shared = read("supabase/functions/_shared/staff-bot.js");
const code = (t) => t.replace(/^\s*(\/\/|--).*$/gm, "");

// ── ١) العزل ─────────────────────────────────────────────────────────────────
await test("العزل: لا جدول ولا سر ولا دالة لبوت الإدارة، ولا توكن في الكود", () => {
  assert.doesNotMatch(code(apply63), /document_archive|telegram_outbox|bot_config|notify_telegram/);
  assert.doesNotMatch(code(shared), /document_archive|owner_chat_id|bot_config|telegram_outbox/);
  assert.equal([...code(shared).matchAll(/env\("TELEGRAM_BOT_TOKEN"\)/g)].length, 1, "يُقرأ مرة واحدة: للرفض عند التساوي");
  assert.doesNotMatch(read("src/staff-bot-panel.js"), /api\.telegram\.org|BOT_TOKEN/);
  for (const t of [shared, apply63, read("src/staff-bot-panel.js"), read("supabase/functions/staff-voucher-notify/index.ts")]) assert.doesNotMatch(t, /\d{8,12}:[A-Za-z0-9_-]{30,}/);
  assert.match(read("supabase/config.toml"), /\[functions\.staff-voucher-notify\]\s*\nverify_jwt = false/);
});

// ── ٢) الدالة ────────────────────────────────────────────────────────────────
const TOKEN = `7000000001:${"S".repeat(35)}`;
const OWNER_TOKEN = `6000000001:${"O".repeat(35)}`;
const SECRET = "k".repeat(40);
const DOC = { source_guid: "11111111-1111-1111-1111-111111111111", doc_type: "receipt", doc_no: "R.V 11", doc_date: "2026-12-22", customer_name: "محل تجريبي", amount: "250", currency: "USD", whole: "1", content_hash: "a".repeat(64), voucher_created_at: "2026-12-22T09:10:00Z" };

function edge(over = {}, tg = {}) {
  const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "svc", STAFF_TELEGRAM_BOT_TOKEN: TOKEN, STAFF_TELEGRAM_CHAT_ID: "-1001234567890", STAFF_BOT_SECRET: SECRET, TELEGRAM_BOT_TOKEN: OWNER_TOKEN, ...over };
  const s = { tg: [], rpc: [], logs: [], claim: { status: "claimed", id: "d1", token: "t1", revision: false }, voidBegin: { status: "ready", id: "d1", token: "v1", message_id: 55, doc_type: "receipt", doc_no: "R.V 11", customer_name: "محل تجريبي" }, voidFinish: { ok: true, notice: false }, role: "owner" };
  const json = (status, b) => new Response(JSON.stringify(b), { status });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    if (u.hostname === "api.telegram.org") {
      const method = u.pathname.split("/").pop();
      const body = init.body instanceof FormData ? Object.fromEntries(init.body.entries()) : JSON.parse(init.body);
      s.tg.push({ method, token: u.pathname.split("/")[1].slice(3), body, form: init.body });
      const r = tg[method] || { ok: true, result: { message_id: 900 + s.tg.length } };
      if (r === "network") throw new TypeError("fetch failed");
      if (r === "garbage") return new Response("<html>", { status: 502 });
      return json(r.ok ? 200 : r.error_code, r);
    }
    if (u.pathname === "/auth/v1/user") return s.role ? json(200, { id: "u1", app_metadata: { role: s.role }, user_metadata: { role: "owner" } }) : json(401, {});
    const name = u.pathname.split("/").pop();
    s.rpc.push([name, JSON.parse(init.body)]);
    return json(200, { staff_bot_claim: s.claim, staff_bot_finish: true, staff_bot_void_begin: s.voidBegin, staff_bot_void_finish: s.voidFinish, staff_bot_sync: { enabled: true } }[name] ?? null);
  };
  const handle = createStaffBot({ env: (k) => env[k], fetchImpl, log: (m) => s.logs.push(m), sleep: async () => {} });
  const post = (route, body, headers = { "x-ozk-staff-secret": SECRET }) => handle(new Request(`https://x.supabase.co/functions/v1/staff-voucher-notify/${route}`, { method: "POST", headers, body }));
  const send = (o = {}, pdf = "%PDF-1.7 " + "x".repeat(2000) + "\n%%EOF\n") => { const f = new FormData(); for (const [k, v] of Object.entries({ ...DOC, ...o })) f.append(k, v); f.append("file", new Blob([pdf], { type: "application/pdf" }), "x.pdf"); return post("send", f); };
  return { s, post, send };
}
const bare = (t) => t.replace(/[\u200f\u2066-\u2069]/g, "");

await test("الإرسال: مستند واحد إلى الوجهة المعتمدة بتوكن الموظفين، ووصف للزبون فقط", async () => {
  const { s, send } = edge();
  const r = await send();
  assert.deepEqual(r, { status: 200, body: { ok: true, status: "sent", message_id: 901 } });
  assert.equal(s.tg.length, 1);
  assert.deepEqual([s.tg[0].method, s.tg[0].token, s.tg[0].body.chat_id], ["sendDocument", TOKEN, "-1001234567890"]);
  assert.equal(bare(s.tg[0].body.caption), "📄 سند قبض رقم R.V 11\nالزبون: محل تجريبي\nالتاريخ: 2026-12-22\nالمبلغ: $ 250\nOZK TOBACCO");
  assert.equal(s.tg[0].body.document.name, "سند قبض RV 11 - محل تجريبي - 22-12-2026.pdf");
  assert.deepEqual(s.rpc.map((x) => x[0]), ["staff_bot_claim", "staff_bot_finish"]);
});
await test("اسم الملف: صيغة موحّدة للأنواع الأربعة، ويصل صريحاً بـUTF-8 في طلب sendDocument", async () => {
  const name = (o) => fileName({ ...DOC, doc_date: "2026-12-26", ...o });
  assert.equal(name({ doc_type: "wholesale_invoice", doc_no: "7001" }), "فاتورة 7001 - محل تجريبي - 26-12-2026.pdf");
  assert.equal(name({ doc_no: "R.V 255" }), "سند قبض RV 255 - محل تجريبي - 26-12-2026.pdf");
  assert.equal(name({ doc_no: "12001" }), "سند قبض 12001 - محل تجريبي - 26-12-2026.pdf");
  assert.equal(name({ doc_type: "payment_voucher", doc_no: "P.V 9" }), "سند دفع PV 9 - محل تجريبي - 26-12-2026.pdf");
  assert.equal(name({ doc_type: "sale_return", doc_no: "14" }), "مرتجع مبيعات 14 - محل تجريبي - 26-12-2026.pdf");
  assert.equal(name({ customer_name: "\u200fمحل\u00a0 تجريبي/فرع: \u2066٢\u2069\t" }), "سند قبض RV 11 - محل تجريبي فرع ٢ - 26-12-2026.pdf");
  assert.equal(name({ customer_name: "م".repeat(200) }), `سند قبض RV 11 - ${"م".repeat(60)} - 26-12-2026.pdf`);
  const { s, send } = edge();
  await send();
  const raw = await new Response(s.tg[0].form).text(); // بايتات الطلب كما تخرج إلى تيليغرام
  assert.ok(raw.includes('name="document"; filename="سند قبض RV 11 - محل تجريبي - 22-12-2026.pdf"'));
});
await test("محادثة المحاسب الخاصة: الإرسال والسحب إليها وحدها", async () => {
  const e = edge({ STAFF_TELEGRAM_CHAT_ID: "987654321" });
  assert.equal((await e.send()).body.status, "sent");
  assert.equal((await e.post("void", JSON.stringify({ source_guid: DOC.source_guid, reason: "edited" }))).body.state, "deleted");
  assert.deepEqual(e.s.tg.map((x) => [x.method, String(x.body.chat_id)]), [["sendDocument", "987654321"], ["deleteMessage", "987654321"]]);
});
await test("المبالغ والعملات: دولار بكسور، ليرة، ونسخة معدّلة", () => {
  const cap = (o, x) => bare(buildCaption(validateDoc({ ...DOC, ...o }).value, x));
  assert.match(cap({ amount: "1234.5", whole: "0" }), /المبلغ: \$ 1,234\.50/);
  assert.match(cap({ amount: "1500000", currency: "SYP", whole: "0", doc_type: "payment_voucher", doc_no: "P.V 6" }), /سند دفع رقم P\.V 6[\s\S]*المبلغ: 1,500,000\.00 ل\.س/);
  const rev = { revision: true };
  assert.match(cap({ doc_type: "wholesale_invoice", doc_no: "7001" }, rev), /^✏️ فاتورة معدّلة رقم 7001\n[\s\S]*تحل محل الفاتورة السابقة بالرقم نفسه/);
  assert.match(cap({ doc_type: "sale_return", doc_no: "14" }, rev), /^✏️ مرتجع مبيعات معدّل رقم 14\n[\s\S]*تحل محل المرتجع السابق/);
  assert.match(cap({}, rev), /^✏️ سند قبض معدّل رقم R\.V 11\n[\s\S]*تحل محل السند السابق/);
  assert.match(cap({ doc_type: "payment_voucher", doc_no: "P.V 6" }, rev), /^✏️ سند دفع معدّل رقم P\.V 6\n/);
});
await test("حادثة 7337: كل نسخة معدّلة باسم ملف مختلف (كاش الهاتف)، والصيغة المعتمدة والبايتات كما هي", async () => {
  const inv = { ...DOC, doc_type: "wholesale_invoice", doc_no: "7337", doc_date: "2026-12-28" };
  const base = "فاتورة 7337 - محل تجريبي - 28-12-2026";
  const at = (t, o = {}) => fileName({ ...inv, ...o }, { revision: true, at: Date.parse(t) });
  assert.equal(fileName(inv), `${base}.pdf`);
  assert.equal(at("2026-12-28T09:04:22Z"), `${base} - معدّلة 12.04.pdf`);
  assert.equal(at("2026-12-28T10:40:22Z"), `${base} - معدّلة 13.40.pdf`);
  assert.equal(at("2026-12-29T10:40:22Z"), `${base} - معدّلة 29-12 13.40.pdf`);
  assert.equal(at("2026-12-28T21:30:00Z"), `${base} - معدّلة 29-12 00.30.pdf`, "يوم دمشق لا UTC");
  assert.match(at("2026-12-28T10:40:22Z", { doc_type: "receipt", doc_no: "R.V 255" }), /^سند قبض RV 255 - .* - معدّل 13\.40\.pdf$/);
  assert.match(at("2026-12-28T10:40:22Z", { doc_type: "sale_return", doc_no: "14" }), /^مرتجع مبيعات 14 - .* - معدّل 13\.40\.pdf$/);
  const e = edge();
  e.s.claim.revision = true;
  const pdf = "%PDF-1.7 " + "y".repeat(3000) + "\n%%EOF\n";
  await e.send({ doc_type: "wholesale_invoice", doc_no: "7337", doc_date: "2026-12-28" }, pdf);
  const { document, caption } = e.s.tg[0].body;
  assert.match(document.name, /^فاتورة 7337 - محل تجريبي - 28-12-2026 - معدّلة (\d\d-\d\d )?\d\d\.\d\d\.pdf$/);
  assert.equal(await document.text(), pdf);
  assert.match(bare(caption), /فاتورة معدّلة رقم 7337/);
});
await test("حقل زائد أو ناقص أو chat_id أو نوع غير مسموح أو ملف غير PDF ⇒ رفض بلا حجز ولا إرسال", async () => {
  for (const [o, pdf] of [[{ chat_id: "-1" }], [{ box: "x" }], [{ doc_type: "purchase_invoice" }], [{ doc_type: "daily_summary" }], [{ currency: "EUR" }], [{ amount: "0" }], [{}, "hello"]]) {
    const { s, send } = edge();
    assert.equal((await send(o, pdf)).status, 400);
    assert.deepEqual([s.tg.length, s.rpc.length], [0, 0]);
  }
});
await test("إعداد خاطئ ⇒ رفض قبل الحجز: توكن الإدارة، معرّف غير رقمي، غياب أي سر (بلا بديل)", async () => {
  for (const [o, code_] of [[{ STAFF_TELEGRAM_BOT_TOKEN: OWNER_TOKEN }, "staff_token_is_owner_bot"], [{ STAFF_TELEGRAM_CHAT_ID: "@someone" }, "staff_chat_invalid"], [{ STAFF_TELEGRAM_CHAT_ID: "" }, "staff_chat_missing"], [{ STAFF_TELEGRAM_BOT_TOKEN: "" }, "staff_token_missing"]]) {
    const { s, send } = edge(o);
    const r = await send();
    assert.deepEqual([r.status, r.body.error, s.tg.length, s.rpc.length], [503, code_, 0, 0]);
  }
});
await test("بلا سر صحيح لا يعمل أي مسار للعامل، ومسارا المالك لدور owner في app_metadata وحده", async () => {
  const e = edge();
  for (const route of ["sync", "send", "void"]) assert.equal((await e.post(route, "{}", { "x-ozk-staff-secret": "k".repeat(39) })).status, 401);
  assert.equal((await edge({ STAFF_BOT_SECRET: "" }).post("sync", "{}", { "x-ozk-staff-secret": "" })).status, 401);
  assert.equal((await e.post("test-send", null, {})).status, 401);
  e.s.role = "employee";
  assert.equal((await e.post("test-send", null, { authorization: "Bearer j" })).status, 403);
  assert.equal(e.s.tg.length, 0);
  e.s.role = "owner";
  assert.equal((await e.post("test-send", null, { authorization: "Bearer j" })).body.status, "ok");
  assert.equal(e.s.tg.length, 1);
});
await test("النتائج: رفض صريح ⇒ failed، انقطاع أو ردّ مشوّه ⇒ unknown، مكرر ⇒ بلا إرسال؛ ولا توكن في السجل أو الرد", async () => {
  const cases = [[{ ok: false, error_code: 429, description: `Too Many ${TOKEN}`, parameters: { retry_after: 7 } }, "failed", "failed"], ["network", "unknown", "unknown"], ["garbage", "unknown", "unknown"]];
  for (const [tg, status, outcome] of cases) {
    const { s, send } = edge({}, { sendDocument: tg });
    const r = await send();
    assert.equal(r.body.status, status);
    assert.equal(s.rpc.at(-1)[1].p_outcome, outcome);
    assert.doesNotMatch(JSON.stringify([r, s.logs, s.rpc]), new RegExp(TOKEN));
  }
  const d = edge(); d.s.claim = { status: "sent", message_id: 5 };
  assert.equal((await d.send()).body.status, "sent");
  assert.equal(d.s.tg.length, 0);
});
await test("السحب: حذف؛ وإلا وسم «لا تحوّل»؛ وإلا تنبيه المجموعة؛ والانقطاع يُعاد", async () => {
  const run = async (tg, notice = false, begin = {}, reason = "cancelled") => {
    const e = edge({}, tg); e.s.voidFinish.notice = notice; Object.assign(e.s.voidBegin, begin);
    const r = await e.post("void", JSON.stringify({ source_guid: DOC.source_guid, reason }));
    run.finish = (e.s.rpc.find((x) => x[0] === "staff_bot_void_finish") || [])[1];
    return [r.body.status, r.body.state, e.s.tg.map((x) => x.method), e.s.tg.at(-1) && e.s.tg.at(-1).body];
  };
  const no = { ok: false, error_code: 400, description: "Bad Request: message can't be deleted" };
  assert.deepEqual((await run({})).slice(0, 3), ["voided", "deleted", ["deleteMessage"]]);
  const swapped = await run({ deleteMessage: no });
  assert.deepEqual(swapped.slice(0, 3), ["voided", "marked", ["deleteMessage", "editMessageMedia"]]);
  const media = JSON.parse(swapped[3].media);
  assert.deepEqual([media.type, media.media, swapped[3].message_id, swapped[3].notice.name], ["document", "attach://notice", "55", "لا تحوّل - سند قبض RV 11.txt"]);
  assert.match(media.caption, /ملغى — لا تحوّل هذا الملف/);
  assert.match(await swapped[3].notice.text(), /لا تحوّل/);
  assert.equal(run.finish.p_error, null);
  const old = await run({ deleteMessage: no }, false, {}, "edited");
  assert.match(JSON.parse(old[3].media).caption, /نسخة قديمة قبل التعديل[\s\S]*لا تحوّل/);
  const marked = await run({ deleteMessage: no, editMessageMedia: no });
  assert.deepEqual(marked.slice(0, 3), ["voided", "marked", ["deleteMessage", "editMessageMedia", "editMessageCaption"]]);
  assert.match(marked[3].caption, /ملغى — لا تحوّل هذا الملف/);
  assert.equal(run.finish.p_error, "file_kept");
  assert.equal((await run({ deleteMessage: no, editMessageMedia: "network" }))[0], "failed");
  const un = await run({ deleteMessage: no, editMessageMedia: no, editMessageCaption: { ...no, description: "Bad Request" } }, true);
  assert.deepEqual(un.slice(0, 3), ["voided", "unverifiable", ["deleteMessage", "editMessageMedia", "editMessageCaption", "sendMessage"]]);
  assert.match(un[3].text, /أُلغي[\s\S]*لا تحوّلها/);
  assert.deepEqual((await run({}, true, { message_id: null })).slice(0, 3), ["voided", "unverifiable", ["sendMessage"]]);
  assert.equal((await run({ deleteMessage: "network" }))[0], "failed");
});
await test("اختبار الاتصال: لا يرسل شيئاً، ويعرض المحادثات قبل ضبط المعرّف", async () => {
  const me = { ok: true, result: { id: 7, username: "ozk_staff_bot" } };
  const a = edge({ STAFF_TELEGRAM_CHAT_ID: "" }, { getMe: me, getUpdates: { ok: true, result: [{ my_chat_member: { chat: { id: -1009, type: "supergroup", title: "موظفون" } } }, { message: { chat: { id: 987654321, type: "private", first_name: "محاسب", last_name: "تجريبي", username: "acc_test" } } }, { message: { chat: { id: -7, type: "channel", title: "قناة" } } }] } });
  assert.deepEqual((await a.post("test-connection", null, { authorization: "Bearer j" })).body, { ok: true, status: "needs_chat", bot: "@ozk_staff_bot", chats: [{ id: "-1009", kind: "group", title: "موظفون" }, { id: "987654321", kind: "private", title: "محاسب تجريبي @acc_test" }] });
  const b = edge({}, { getMe: me, getChat: { ok: true, result: { type: "supergroup", title: "موظفون" } }, getChatMember: { ok: true, result: { status: "administrator", can_delete_messages: true } } });
  const r = (await b.post("test-connection", null, { authorization: "Bearer j" })).body;
  assert.deepEqual([r.status, r.can_delete, r.private_group], ["ok", true, true]);
  const p = edge({ STAFF_TELEGRAM_CHAT_ID: "987654321" }, { getMe: me, getChat: { ok: true, result: { type: "private", first_name: "محاسب" } } });
  assert.deepEqual((await p.post("test-connection", null, { authorization: "Bearer j" })).body, { ok: true, status: "ok", bot: "@ozk_staff_bot", kind: "private", chat: "محاسب", can_delete: true, protected_content: false });
  const ch = edge({}, { getMe: me, getChat: { ok: true, result: { type: "channel", title: "قناة" } } });
  assert.equal((await ch.post("test-connection", null, { authorization: "Bearer j" })).body.error, "bad_chat_type");
  assert.ok(![...a.s.tg, ...b.s.tg, ...p.s.tg].some((x) => /^send/.test(x.method)));
});

// ── ٣) الهجرة 63 ─────────────────────────────────────────────────────────────
const dirs = ["/usr/lib/postgresql", "/opt/homebrew/opt", "/usr/local/opt"].filter(existsSync)
  .flatMap((r) => readdirSync(r).sort().reverse().map((n) => path.join(r, n, "bin"))).concat((process.env.PATH || "").split(path.delimiter).filter(Boolean));
const pgBin = dirs.find((d) => ["initdb", "pg_ctl", "psql", "postgres"].every((b) => existsSync(path.join(d, b))));
const isRoot = typeof process.getuid === "function" && process.getuid() === 0;
if (!pgBin || isRoot) {
  const why = pgBin ? "initdb لا يعمل كـroot" : "Postgres غير موجود";
  if (process.env.CI) { results.push(`  ❌ ${why}`); failed += 1; } else results.push(`  ⚠️ ${why} — تُخطّيت فحوص الهجرة`);
} else await dbTests();

async function dbTests() {
  const work = mkdtempSync("/tmp/staffbot-");
  const data = path.join(work, "data"), sock = path.join(work, "sock");
  const port = String(55000 + Math.floor(Math.random() * 5000));
  const env = { ...process.env, LC_ALL: "C", LANG: "C" };
  const run = (b, args) => spawnSync(path.join(pgBin, b), args, { encoding: "utf8", env });
  let n = 0, started = false;
  const sql = (text) => {
    const file = path.join(work, `q${++n}.sql`);
    writeFileSync(file, text);
    const out = run("psql", ["-h", sock, "-p", port, "-U", "postgres", "-d", "postgres", "-X", "-q", "-At", "-v", "ON_ERROR_STOP=1", "-f", file]);
    if (out.status !== 0) throw new Error(out.stderr.trim());
    return out.stdout.trim();
  };
  const as = (role, text, owner) => sql(`\\o /dev/null\nset role ${role}; select set_config('test.owner', '${owner ? "1" : ""}', false);\n\\o\n${text}`);
  const svc = (text) => JSON.parse(as("service_role", text));
  const doc = (o = {}) => ({ source_guid: DOC.source_guid, doc_type: "receipt", doc_no: "R.V 11", doc_date: "2026-12-22", customer_name: "محل تجريبي", amount: 250, currency: "USD", content_hash: "a".repeat(64), voucher_created_at: new Date(Date.now() + 1000).toISOString(), ...o });
  const claim = (o) => svc(`select public.staff_bot_claim($j$${JSON.stringify(doc(o))}$j$::jsonb);`);
  const finish = (c, outcome, id = "null") => as("service_role", `select public.staff_bot_finish('${c.id}', '${c.token}', '${outcome}', ${id}, 'e');`);
  const begin = (reason) => svc(`select public.staff_bot_void_begin('${DOC.source_guid}', '${reason}');`);
  const vfinish = (v, st) => svc(`select public.staff_bot_void_finish('${v.id}', '${v.token}', '${st}', null);`);
  const set = (...f) => as("authenticated", `select public.staff_bot_set(${f.join(",")});`, true);
  const status = () => JSON.parse(as("authenticated", "select public.staff_bot_status();", true));
  const clear = () => sql("delete from public.staff_bot_events; delete from public.staff_bot_deliveries;");
  try {
    mkdirSync(sock);
    let r = run("initdb", ["-D", data, "-A", "trust", "-U", "postgres", "-E", "UTF8", "--locale=C", "--no-sync"]);
    assert.equal(r.status, 0, r.stderr);
    r = run("pg_ctl", ["-D", data, "-l", path.join(work, "log"), "-w", "-o", `-k ${sock} -c listen_addresses= -p ${port} -F -c timezone=UTC`, "start"]);
    assert.equal(r.status, 0, r.stderr);
    started = true;
    sql(`create role anon nologin; create role authenticated nologin; create role service_role nologin bypassrls;
      grant usage on schema public to anon, authenticated, service_role;
      create schema auth; grant usage on schema auth to authenticated;
      create function auth.uid() returns uuid language sql stable as $$ select null::uuid $$;
      create function public.is_owner() returns boolean language sql stable as $$ select current_setting('test.owner', true) = '1' $$;`);
    await test("63 تُطبَّق كاملة، مطفأة، ولا تُطبَّق مرتين", () => {
      sql(apply63);
      const s = status();
      assert.deepEqual(["enabled", "receipts_enabled", "payments_enabled", "invoices_enabled", "returns_enabled"].map((k) => s.settings[k]), Array(5).fill(false));
      assert.throws(() => sql(apply63), /already applied/);
    });
    await test("الصلاحيات: غير المالك لا يقرأ ولا يغيّر، والمتصفح لا يحجز", () => {
      for (const q of ["select public.staff_bot_status()", "select public.staff_bot_set(true,true,true,true,true)", `select public.staff_bot_retry('${DOC.source_guid}')`]) {
        assert.throws(() => as("authenticated", `${q};`), /owner only/);
        assert.throws(() => as("anon", `${q};`), /permission denied/);
      }
      assert.throws(() => as("authenticated", "select public.staff_bot_claim('{}'::jsonb);", true), /permission denied/);
      assert.equal(as("authenticated", "select count(*) from public.staff_bot_settings;"), "0");
      assert.throws(() => as("authenticated", "update public.staff_bot_settings set enabled = true;", true), /permission denied/);
    });
    await test("مطفأ ⇒ disabled؛ وما قبل التفعيل ⇒ before_activation لكل نوع على حدة", () => {
      assert.equal(claim().status, "disabled");
      set(true, true, false, false, false);
      assert.equal(claim({ doc_type: "payment_voucher" }).status, "disabled");
      assert.equal(claim({ voucher_created_at: "2026-12-01T00:00:00Z" }).status, "before_activation");
      set(true, true, true, true, true);
      assert.equal(claim({ voucher_created_at: "2026-12-01T00:00:00Z" }).status, "before_activation");
      assert.equal(claim({ doc_type: "purchase_invoice" }).status, "disabled");
    });
    await test("المستند نفسه مرة واحدة؛ حجزان متزامنان ⇒ واحد؛ الفاشل يُعاد", () => {
      const c = claim();
      assert.equal(c.status, "claimed");
      assert.equal(claim().status, "in_progress");
      finish(c, "failed");
      const c2 = claim();
      assert.deepEqual([c2.status, c2.id], ["claimed", c.id]);
      finish(c2, "sent", 900);
      assert.deepEqual([claim().status, claim().message_id], ["sent", 900]);
      assert.equal(status().sent_today, 1);
    });
    await test("تعديل: لا إرسال جديد قبل سحب القديم، ثم نسخة معدّلة مهما كان وقت الإنشاء", () => {
      const edited = { content_hash: "b".repeat(64), amount: 300, voucher_created_at: "2026-12-01T00:00:00Z" };
      assert.equal(claim(edited).status, "must_void");
      const v = begin("edited");
      assert.deepEqual([v.status, v.message_id, begin("edited").status], ["ready", 900, "busy"]);
      assert.equal(claim(edited).status, "must_void");
      assert.deepEqual(vfinish(v, "deleted"), { ok: true, notice: false });
      const c = claim(edited);
      assert.deepEqual([c.status, c.revision], ["claimed", true]);
      finish(c, "sent", 901);
      const x = begin("cancelled");
      assert.equal(vfinish(x, "failed").notice, false);
      assert.deepEqual(vfinish(begin("cancelled"), "marked"), { ok: true, notice: true });
      assert.equal(begin("cancelled").status, "none");
    });
    await test("الردّ الضائع: unknown بعد المهلة، بلا إعادة إلا بطلب المالك؛ والردّ المتأخر يحسمه", () => {
      clear();
      const c = claim();
      sql("update public.staff_bot_deliveries set claimed_at = now() - interval '10 minutes' where state = 'sending';");
      assert.equal(claim().status, "unknown");
      assert.equal(status().failed.length, 1);
      assert.equal(as("authenticated", `select public.staff_bot_retry('${c.id}');`, true), "t");
      assert.deepEqual(svc("select public.staff_bot_sync('{\"host\":\"h\",\"pending\":[],\"pending_count\":0}'::jsonb);").retry, [DOC.source_guid]);
      const c2 = claim();
      assert.equal(c2.status, "claimed");
      assert.equal(finish(c, "sent", 1), "f", "توكن قديم لا يكتب");
      finish(c2, "unknown");
      assert.equal(finish(c2, "sent", 902), "f");
    });
    await test("التراجع: يرفض وهو مفعّل أو ومعه سجل، ثم يحذف كل شيء بإذن صريح", () => {
      assert.throws(() => sql(rollback63));
      set(false, false, false, false, false);
      assert.throws(() => sql(rollback63));
      sql(`set ozk.staff_bot_drop_log='yes';\n${rollback63}`);
      assert.equal(sql("select count(*) from pg_class where relname like 'staff_bot%'"), "0");
      assert.equal(sql("select count(*) from pg_proc where proname like 'staff_bot%'"), "0");
    });
  } catch (e) { failed += 1; results.push(`  ❌ Postgres: ${e.message}`); } finally {
    if (started) run("pg_ctl", ["-D", data, "-m", "immediate", "stop"]);
    rmSync(work, { recursive: true, force: true });
  }
}

console.log("check-staff-bot:");
console.log(results.join("\n"));
if (failed) { console.error(`check-staff-bot: فشل ${failed}`); process.exit(1); }
console.log("check-staff-bot: OK");
