#!/usr/bin/env node
// بوت المستودعات «OZK STOCK»: ١) العزل عن البوتين الآخرين والقراءة فقط ٢) البحث والوحدات وتحليل المناقلة ٣) الدالة بشبكة وهمية.
// بلا شبكة ولا إرسال. الكميات كلها مصطنعة.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { searchItems, parseTransfer, parseHeader, parseReceiptHeader, parseReceipt, formatQty, splitQuantity, toBase, suggestTransfers } from "../supabase/functions/_shared/stock-bot-text.js";
import { applyPending, draftFrom, pendingList, transferCard } from "../supabase/functions/_shared/stock-bot-transfers.js";
import { createStockBot, freshness, negativeStockMessages } from "../supabase/functions/_shared/stock-bot.js";

let failed = 0;
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed += 1; } catch (e) { failed += 1; console.log(`  ❌ ${name}\n     ${e && e.message}`); }
}
const read = (p) => readFileSync(p, "utf8");
const plain = (t) => t.replace(/[\u200E\u200F\u2066-\u2069]/gu, "");

const M = "دوما الأساسي", V = "دوما الاحتياطي", C = "مركز";
const RAW = [
  ["0000", "ماستر طويل ورق", "كروز", "كرتونة", 50, { [M]: 100, [V]: 4400, [C]: -171 }],
  ["0001", "ماستر طويل ورق ازرق", "كروز", "كرتونة", 50, {}],
  ["0002", "ماستر كوين أبيض", "كروز", "كرتونة", 50, { [V]: 100 }],
  ["0007", "ماستر كوين أزرق", "كروز", "كرتونة", 50, { [V]: 100 }],
  ["1110", "غلواز كوين أصفر", "كروز", "كرتونة", 50, { [V]: 60 }],
  ["1111", "غلواز كوين أحمر", "كروز", "كرتونة", 50, { [V]: 500, [C]: 12 }],
  ["25000", "معسل مزايا تفاحتين بحريني كروز", "كروز", "كرتونة", 12, { [V]: 120 }],
  ["25006", "معسل مزايا تفاحتين بحريني كف", "كف", "كرتونة", 24, { [V]: 48 }],
  ["22003", "أوريس منغا", "كروز", "كرتونة", 50, { [M]: 75 }],
  ["19001", "اوسكار طويل", "كروز", "كرتونة", 50, { [V]: 50 }],
  ["19002", "اوسكار سليم فضي", "كروز", "كرتونة", 50, { [V]: 150 }],
  ["26001", "معسل العراب بحريني كروز", "كروز", "كرتونة", 1, { [V]: 30 }],
  ["1004", "مالبورو أحمر كرتون", "كروز", "كروز", 50, { [V]: 200 }],
  ["963001", "قداحات", "قطعة", "قطعة", 1, { [V]: 40 }],
  ["30021", "فحم الزعيم 54 قطعة", "علبة", "كرتونة", 10, { [V]: 40 }],
];
const ITEMS = RAW.map(([code, name, unit1, unit2, factor, stores], i) => ({ id: `edari-item:${i + 1}`, code, name, unit1, unit2, factor, stores }));
const codes = (r) => r.items.map((i) => i.code).sort();
const by = (c) => ITEMS.find((i) => i.code === c);

await test("العزل: بلا أسرار البوتين الآخرين للإرسال، والكتابة في جدول المناقلات وحده، وبلا مصدر أمين", () => {
  const code = read("supabase/functions/_shared/stock-bot.js").replace(/^\s*\/\/.*$/gm, "");
  assert.doesNotMatch(code, /bot_config|telegram_outbox|staff_bot_|document_archive_|notify_telegram|ameen_warehouse_stock_reports|\/rpc\//);
  assert.doesNotMatch(code, /"(DELETE|PUT)"/);
  assert.equal([...code.matchAll(/rest\([^)]*\{ method/g)].length, 1, "كاتب واحد في Supabase");
  assert.match(code, /const write = .*rest\(`\$\{TRANSFERS\}\?/);
  assert.equal([...code.matchAll(/method: "POST"/g)].length, 1, "POST الوحيد إلى تيليغرام");
  assert.match(code, /summary->>provider=eq\.edari/);
  assert.match(read("supabase/config.toml"), /\[functions\.stock-bot\]\s*\nverify_jwt = false/);
});

await test("البحث: أمثلة المالك", () => {
  assert.deepEqual([searchItems(ITEMS, "ماستر طويل").status, codes(searchItems(ITEMS, "ماستر طويل"))], ["choose", ["0000", "0001"]]);
  assert.deepEqual([searchItems(ITEMS, "شو موجود أوسكار؟").status, codes(searchItems(ITEMS, "شو موجود أوسكار؟"))], ["choose", ["19001", "19002"]]);
  const r = searchItems(ITEMS, "قديش عنا غلواز كوين أحمر بالاحتياطي؟");
  assert.deepEqual([r.status, codes(r), r.warehouse], ["one", ["1111"], "reserve"]);
  // خطأ إملائي يطابق مادة واحدة: يُعرض خياراً ولا يُعتمد.
  const s = searchItems(ITEMS, "موريس مانغا");
  assert.deepEqual([s.status, codes(s)], ["suggest", ["22003"]]);
});

await test("البحث: كود وأرقام هندية وأل التعريف وتهجئة متداولة واسم كامل", () => {
  assert.deepEqual(codes(searchItems(ITEMS, "١١١٠")), ["1110"]);
  assert.equal(searchItems(ITEMS, "111").status, "none");
  assert.deepEqual(codes(searchItems(ITEMS, "جلواز الكوين اصفر")), ["1110"]);
  assert.deepEqual([searchItems(ITEMS, "ماستر طويل ورق").status, codes(searchItems(ITEMS, "ماستر طويل ورق"))], ["one", ["0000"]]);
  assert.equal(searchItems(ITEMS, "صباح الخير").status, "none");
  assert.equal(searchItems(ITEMS, "شو في بالمركز").status, "empty");
});

await test("الوحدات: المعامل من البطاقة وحدها", () => {
  assert.equal(plain(formatQty(by("0000"), 4329)), "86 كرتونة و29 كروز");
  assert.equal(plain(formatQty(by("25000"), 25)), "2 كرتونة و1 كروز");
  assert.equal(plain(formatQty(by("0000"), -171)), "سالب (3 كرتونة و21 كروز)");
  assert.equal(plain(formatQty(by("26001"), 30)), "30 كروز");
  assert.equal(plain(formatQty(by("1004"), 200)), "4 كرتونة");
  const q = (c, t) => toBase(by(c), splitQuantity(`س ${t}`).pairs);
  assert.deepEqual(q("0000", "كرتونة و25 كروزاً"), { qty: 75 });
  assert.deepEqual(q("25000", "كرتونة و5 كروز"), { qty: 17 });
  assert.deepEqual(q("0000", "كرتونتين"), { qty: 100 });
  assert.deepEqual(q("0000", "2 كرتونة ونص"), { qty: 125 });
  assert.deepEqual(q("0000", "1.5 كرتونة"), { qty: 75 });
  assert.deepEqual(q("0000", "نص كروز"), { error: "fraction" });
  assert.deepEqual(q("26001", "1 كرتونة"), { error: "factor_missing" });
  assert.deepEqual(q("963001", "1 كرتونة"), { error: "no_big_unit" });
  assert.deepEqual(q("25006", "3 كروز"), { error: "unit_not_on_item" });
  assert.deepEqual(q("0000", "0 كرتونة"), { error: "zero" });
});

await test("المناقلة: الاتجاه صريح دائماً", () => {
  for (const h of ["احتياطي إلى مركز", "من الاحتياطي للمركز", "للمركز من الاحتياطي", "مناقلة من دوما الاحتياطي الى المركز"]) assert.deepEqual(parseHeader(h), { from: "reserve", to: "center" }, h);
  assert.deepEqual(parseHeader("المستودع الرئيسي إلى الاحتياطي"), { from: "main", to: "reserve" });
  for (const h of ["احتياطي مركز", "احتياطي إلى احتياطي", "وصلت البضاعة من الاحتياطي إلى المركز امبارح", "ماستر طويل"]) assert.equal(parseHeader(h), null, h);
});

await test("المناقلة: أسطر مختلطة، غموض، نقص رصيد، تكرار، ملاحظة", () => {
  const t = parseTransfer(ITEMS, "احتياطي إلى مركز\nماستر طويل 3 كراتين\nغلواز كوين أصفر 1 كرتونة\nغلواز كوين أحمر كرتونة و25 كروزاً\n٣ كراتين معسل مزايا تفاحتين بحريني كروز\nمالبورو أحمر كرتون 5 كرتونة\nفحم الزعيم 54 قطعة 2 كرتونة\nغلواز كوين أصفر 5 كروز\nماستر كوين أبيض 5\nبضاعة مجهولة 1 كرتونة\nملاحظة: مستعجل");
  assert.deepEqual(t.lines.map((l) => [l.status, l.qty]), [["choose", null], ["ok", 50], ["ok", 75], ["ok", 36], ["ok", 250], ["ok", 20], ["duplicate", 5], ["no_quantity", null], ["not_found", null]]);
  assert.deepEqual(codes({ items: t.lines[0].options }), ["0000", "0001"]);
  assert.equal(t.lines[4].short, true);
  assert.equal(t.lines[1].short, false);
  assert.deepEqual([t.from, t.to, t.notes, t.ready], ["reserve", "center", ["مستعجل"], false]);
  assert.equal(parseTransfer(ITEMS, "احتياطي إلى مركز\nغلواز كوين أصفر 1 كرتونة").ready, true);
  assert.equal(parseTransfer(ITEMS, "غلواز كوين أصفر 1 كرتونة"), null);
});

// ── الدالة ───────────────────────────────────────────────────────────────────
const NOW = Date.parse("2026-12-22T12:00:00Z");
const TOKEN = `7100000001:${"K".repeat(35)}`;
const SECRET = "w".repeat(40);
const CHAT = -1001234567890;
const CRON = "c".repeat(64);
// جدول المناقلات بدلالات PostgREST المستعملة: تكرار الرسالة ⇒ []، وPATCH مشروط بـrev.
function transfersTable(db, p, init) {
  const body = init.body && JSON.parse(init.body);
  if (init.method === "POST") {
    assert.match(init.headers.Prefer, /resolution=ignore-duplicates/);
    if (db.some((t) => t.source_message_id === body.source_message_id)) return [201, []];
    db.push({ id: db.length + 1, kind: "transfer", from_key: null, supplier: null, status: "draft", events: [], rev: 0, created_at: "2026-12-22T11:00:00Z", ...body });
    return [201, [db.at(-1)]];
  }
  const eq = (t, k) => !p.has(k) || p.get(k) === `eq.${t[k]}`;
  const inStatus = (t) => !p.has("status") || p.get("status").slice(4, -1).split(",").includes(t.status);
  const rows = db.filter((t) => eq(t, "id") && eq(t, "rev") && inStatus(t));
  if (init.method === "PATCH") { assert.ok(p.has("id") && p.has("rev")); for (const t of rows) Object.assign(t, body); }
  return [200, structuredClone(rows)];
}
function edge({ env: over = {}, status = { connection: "ok", last_sync_at: "2026-12-22T11:59:20Z" }, rest = 200, role = "owner", report = true, cronToken = CRON, db = [], dbStatus = 200, items = ITEMS, storeNames } = {}) {
  const env = { SUPABASE_URL: "https://x.supabase.co", SUPABASE_SERVICE_ROLE_KEY: "svc", STOCK_TELEGRAM_BOT_TOKEN: TOKEN, STOCK_TELEGRAM_CHAT_ID: String(CHAT), STOCK_WEBHOOK_SECRET: SECRET, TELEGRAM_BOT_TOKEN: `600:${"O".repeat(35)}`, ...over };
  const s = { sent: [], logs: [], calls: 0, db };
  const json = (c, b) => new Response(JSON.stringify(b), { status: c });
  const fetchImpl = async (url, init = {}) => {
    const u = new URL(url);
    s.calls += 1;
    if (u.hostname === "api.telegram.org") { s.sent.push({ method: u.pathname.split("/").pop(), ...JSON.parse(init.body) }); return json(200, { ok: true, result: { message_id: 1 } }); }
    if (u.pathname === "/auth/v1/user") return json(200, { id: "u", app_metadata: { role } });
    if (u.pathname.endsWith("/stock_bot_transfers")) return dbStatus === 200 ? json(...transfersTable(db, u.searchParams, init)) : json(dbStatus, {});
    assert.equal(init.method, undefined, "ما عدا المناقلات قراءة فقط");
    if (u.pathname.endsWith("app_secrets")) return json(200, cronToken ? [{ value: cronToken }] : []);
    if (rest !== 200) return json(rest, {});
    const q = decodeURIComponent(u.search);
    if (u.pathname.endsWith("accounting_provider_status")) return json(200, [status]);
    // كما في الإنتاج: صلاحية القراءة لهذه الجداول وحدها، وغيرها 403.
    if (!u.pathname.endsWith("/inventory_reports")) return json(403, {});
    assert.match(q, /summary->>provider=eq\.edari/);
    if (!report) return json(200, []);
    return json(200, [{ storeNames, items: q.includes("item_details") ? items.map((i) => ({ itemGuid: i.id, num: i.code, name: i.name, unit2Factor: i.factor, stores: Object.entries(i.stores).map(([name, qty]) => ({ name, qty })) })) : ITEMS.map((i) => ({ itemGuid: i.id, unit1Name: i.unit1, unit2Name: i.unit2 })) }]);
  };
  const handle = createStockBot({ env: (k) => env[k], fetchImpl, log: (m) => s.logs.push(m), now: () => NOW });
  const post = (route, body, headers = { "x-telegram-bot-api-secret-token": SECRET }) => handle(new Request(`https://x.supabase.co/functions/v1/stock-bot/${route}`, { method: "POST", headers, body: JSON.stringify(body) }));
  const say = (text, m = {}) => post("telegram", { message: { message_id: 7, chat: { id: CHAT }, from: { id: 5 }, text, ...m } });
  const press = (data, id = 5) => post("telegram", { callback_query: { id: "c", data, from: { id, first_name: `موظف${id}` }, message: { message_id: 90, chat: { id: CHAT } } } });
  const buttons = () => s.sent.filter((x) => x.reply_markup).at(-1).reply_markup.inline_keyboard.flat();
  const tap = (label, id) => press(buttons().find((b) => b.text.includes(label)).callback_data, id);
  return { s, post, say, press, buttons, tap };
}
const last = (e) => plain(e.s.sent.at(-1)?.text || "");

await test("الدالة: سر خاطئ أو محادثة أخرى أو توكن مشترك ⇒ لا إرسال ولا قراءة", async () => {
  const a = edge();
  assert.equal((await a.post("telegram", {}, { "x-telegram-bot-api-secret-token": "x" })).status, 401);
  assert.equal((await a.say("ماستر طويل", { chat: { id: 5 } })).body.status, "ignored");
  assert.equal(a.s.calls, 0);
  for (const k of ["TELEGRAM_BOT_TOKEN", "STAFF_TELEGRAM_BOT_TOKEN"]) assert.equal((await edge({ env: { [k]: TOKEN } }).say("ماستر")).body.error, "stock_token_is_other_bot");
  assert.equal((await edge({ env: { STOCK_TELEGRAM_CHAT_ID: "12345" } }).say("ماستر")).body.error, "stock_chat_not_group");
});

await test("الدالة: تفاصيل مادة بكل المستودعات، والرصيد السالب ظاهر", async () => {
  const e = edge();
  await e.say("ماستر طويل ورق", { is_topic_message: true, message_thread_id: 33 });
  const t = last(e);
  for (const x of ["ماستر طويل ورق", "0000", "الكرتونة = 50 كروز", "الرئيسي: 2 كرتونة", "الاحتياطي: 88 كرتونة", "المركز: سالب (3 كرتونة و21 كروز) ⚠️", "الإجمالي: 86 كرتونة و29 كروز = 4,329 كروز", "رصيد سالب", "🟢 مطابق للإداري حتى 2026-12-22 14:59"]) assert.ok(t.includes(x), `${x}\n${t}`);
  assert.equal(e.s.sent[0].message_thread_id, 33);
  assert.equal(e.s.sent[0].parse_mode, undefined);
});

await test("الدالة: غموض ⇒ أزرار، والزر يعرض المادة", async () => {
  const e = edge();
  await e.say("ماستر طويل");
  const kb = e.s.sent[0].reply_markup.inline_keyboard.flat();
  assert.equal(kb.length, 2);
  assert.ok(kb.every((b) => Buffer.byteLength(b.callback_data) <= 64));
  await e.post("telegram", { callback_query: { id: "c", data: kb[1].callback_data, message: { message_id: 8, chat: { id: CHAT } } } });
  assert.ok(last(e).includes("0001"));
  await e.say("موريس مانغا");
  assert.ok(last(e).includes("هل تقصد؟"));
});

await test("الحداثة: تأخر أو خطأ أو وقت مجهول لا يظهر مباشراً، والعطل بلا كمية", async () => {
  const text = async (o) => { const e = edge(o); await e.say("1111"); return last(e); };
  assert.match(await text({ status: { connection: "ok", last_sync_at: "2026-12-22T11:20:00Z" } }), /🔴 ليست كمية مباشرة.*قبل 40 دقيقة/);
  assert.match(await text({ status: { connection: "error", last_sync_at: "2026-12-22T11:59:20Z" } }), /🔴 ليست كمية مباشرة/);
  assert.match(await text({ status: { connection: "ok", last_sync_at: null } }), /غير معروف/);
  assert.equal(freshness({ connection: "ok", last_sync_at: "2026-12-23T00:00:00Z" }, NOW).live, false);
  for (const o of [{ rest: 500 }, { report: false }]) { const t = await text(o); assert.match(t, /تعذّر الوصول/); assert.doesNotMatch(t, /كرتونة|كروز/); }
});

await test("المجموعة: لا يتدخل في حديث الموظفين، والقسم يُحترم", async () => {
  const e = edge({ env: { STOCK_QUERY_THREAD_ID: "33" } });
  await e.say("ماستر طويل", { is_topic_message: true, message_thread_id: 44 });
  await e.say("تمام", { is_topic_message: true, message_thread_id: 33, reply_to_message: { from: { id: 9 } } });
  await e.say("ماستر", { from: { id: 1, is_bot: true }, is_topic_message: true, message_thread_id: 33 });
  assert.equal(e.s.sent.length, 0);
  // قسم أنشأه البوت: كل رسالة فيه «رد» على رسالة الإنشاء، وليست رداً على البوت.
  const created = { from: { id: 7100000001 }, forum_topic_created: { name: "x" } };
  await e.say("1111", { is_topic_message: true, message_thread_id: 44, reply_to_message: created });
  assert.equal(e.s.sent.length, 0);
  await e.say("1111", { is_topic_message: true, message_thread_id: 33, reply_to_message: created });
  await e.say("1111", { is_topic_message: true, message_thread_id: 44, reply_to_message: { from: { id: 7100000001 } } });
  assert.equal(e.s.sent.length, 2);
  await e.say("/start@ozk_stock_bot");
  assert.equal(e.s.sent.at(-1).reply_markup.inline_keyboard.length, 3);
});

await test("الرصيد السالب: مصدر واحد كافٍ وحده يُقترح، والباقي يُعرض بلا تخمين", () => {
  const item = (id, stores) => ({ id, code: id, name: `مادة ${id}`, unit1: "كروز", unit2: "كرتونة", factor: 50, stores });
  const r = suggestTransfers([
    item("a", { [M]: 10, [V]: 500, [C]: -171 }), item("b", { [M]: 200, [V]: 200, [C]: -50 }), item("c", { [M]: 60, [V]: 60, [C]: -100 }),
    item("d", { [V]: -20, [C]: 20 }), item("e", { [M]: 100, [V]: -80, [C]: -30 }), item("f", { [M]: 5, [C]: 0 }), item("g", { [C]: -5 }),
  ]);
  assert.deepEqual(r.routes.map((x) => [x.from, x.to, x.rows.map((y) => [y.item.id, y.qty])]), [["reserve", "center", [["a", 171]]], ["center", "reserve", [["d", 20]]], ["main", "reserve", [["e", 80]]]]);
  assert.deepEqual(r.choose.map((x) => [x.item.id, x.sources.map((y) => y.key)]), [["b", ["main", "reserve"]]]);
  assert.deepEqual(r.uncovered.map((x) => [x.item.id, x.to, x.qty]), [["c", "center", 100], ["e", "center", 30], ["g", "center", 5]]);
  // كل كتلة مسار مقروءة كرسالة مناقلة، بالكميات نفسها.
  const block = plain(negativeStockMessages(ITEMS, { fr: { live: true, at: NOW }, now: NOW })[0]).split("\n\n")[1];
  const t = parseTransfer(ITEMS, block);
  assert.deepEqual([t.from, t.to, t.ready, t.lines.map((l) => [l.item.code, l.qty])], ["reserve", "center", true, [["0000", 171]]]);
  const many = negativeStockMessages(Array.from({ length: 300 }, (_, i) => item(String(i), { [V]: 900, [C]: -171 })), { fr: { live: true, at: NOW }, now: NOW });
  assert.ok(many.length > 1 && many.every((x) => x.length <= 4096));
  assert.equal(many.join("\n").match(/مادة \d+/g).length, 300);
  assert.match(plain(negativeStockMessages([item("f", { [M]: 5 })], { fr: { live: true, at: NOW }, now: NOW })[0]), /لا يوجد رصيد سالب/);
});

await test("الاقتراح المسائي: رمز الجدولة، القسم، وبيانات غير مباشرة بلا كميات", async () => {
  const run = async (o, token = CRON) => { const e = edge(o); const r = await e.post("negative-stock", {}, { "x-ozk-stock-token": token }); return { e, r }; };
  for (const [o, token] of [[{}, "x"], [{}, SECRET], [{ cronToken: "" }, ""]]) {
    const { e, r } = await run(o, token);
    assert.deepEqual([r.status, e.s.sent.length], [401, 0]);
  }
  const { e, r } = await run({ env: { STOCK_TRANSFERS_THREAD_ID: "44" } });
  assert.deepEqual([r.body.status, r.body.sent, e.s.sent[0].message_thread_id, e.s.sent[0].chat_id], ["ok", 1, 44, String(CHAT)]);
  assert.ok(last(e).includes("🔄 الاحتياطي إلى المركز\nماستر طويل ورق 3 كرتونة و21 كروز"), last(e));
  for (const o of [{ status: { connection: "ok", last_sync_at: "2026-12-22T11:20:00Z" } }, { rest: 500 }]) {
    const x = await run(o);
    assert.match(last(x.e), /لم يُرسل اقتراح المناقلات اليوم/);
    assert.doesNotMatch(last(x.e), /كرتونة|كروز/);
  }
});

const MSG = "احتياطي إلى مركز\nغلواز كوين أحمر 2 كرتونة\nماستر كوين أبيض كرتونة و5 كروز";
await test("المناقلة: مسودة ← تأكيد ← سُجّلت ← تراجع، وكل ضغطة باسم صاحبها", async () => {
  const e = edge();
  await e.say(MSG, { from: { id: 5, first_name: "سامر" } });
  const t = e.s.db[0];
  assert.deepEqual([t.status, t.from_key, t.to_key, t.sender_name, t.lines.map((l) => [l.code, l.qty])], ["draft", "reserve", "center", "سامر", [["1111", 100], ["0002", 55]]]);
  for (const x of ["مناقلة رقم 1", "مسودة", "الاحتياطي إلى المركز", "1. غلواز كوين أحمر: 2 كرتونة", "2. ماستر كوين أبيض: 1 كرتونة و5 كروز", "المرسل: سامر"]) assert.ok(last(e).includes(x), `${x}\n${last(e)}`);
  await e.tap("تأكيد", 6);
  assert.equal(t.status, "pending");
  assert.deepEqual([e.s.sent.at(-1).method, e.s.sent.at(-1).message_id], ["editMessageText", 90]);
  await e.say("المعلّقة", { message_id: 8 });
  assert.match(last(e), /لم تُسجَّل في الإداري بعد: 1/);
  await e.tap("مناقلة 1");
  await e.tap("سُجّلت", 9);
  assert.equal(t.status, "recorded");
  assert.match(last(e), /سجّلها في الإداري: موظف9/);
  assert.deepEqual(e.buttons().map((b) => b.text), ["↩️ تراجع، لم تُسجَّل"]);
  await e.tap("تراجع", 9);
  assert.deepEqual([t.status, t.rev, t.events.map((x) => [x.action, x.by_id])], ["pending", 3, [["ok", 6], ["done", 9], ["undo", 9]]]);
  await e.tap("إلغاء", 5);
  assert.equal(t.status, "cancelled");
  assert.deepEqual(e.s.sent.at(-1).reply_markup.inline_keyboard, []);
});

await test("المناقلة: مادة غامضة تُختار بزر، ولا تأكيد قبل اكتمالها", async () => {
  const e = edge();
  await e.say("احتياطي إلى مركز\nماستر كوين 2 كرتونة\nغلواز كوين أحمر 1 كرتونة");
  const t = e.s.db[0];
  assert.ok(!e.buttons().some((b) => b.text.includes("تأكيد")));
  await e.press("t:ok:1:0");
  assert.equal(t.status, "draft");
  await e.tap("ماستر كوين أزرق");
  assert.deepEqual([t.lines[0].code, t.lines[0].qty, t.lines[0].options], ["0007", 100, undefined]);
  await e.tap("تأكيد");
  assert.equal(t.status, "pending");
});

await test("المناقلة: زر قديم أو ضغطة مزدوجة أو رسالة مكررة لا تغيّر شيئاً", async () => {
  const e = edge();
  await e.say(MSG); await e.say(MSG);
  assert.deepEqual([e.s.db.length, e.s.sent.length], [1, 1]);
  await Promise.all([e.press("t:ok:1:0"), e.press("t:no:1:0")]);
  assert.deepEqual([e.s.db[0].rev, e.s.db[0].events.length], [1, 1]);
  assert.ok(e.s.sent.some((x) => x.show_alert && /تغيّر هذا السجل/.test(x.text)));
  const before = JSON.stringify(e.s.db);
  for (const d of ["t:done:1:0", "t:ok:1:1", "t:constructor:1:1", "t:pick:1:1:0:0", "t:ok:99:0", "t:ok:1:x"]) await e.press(d);
  assert.equal(JSON.stringify(e.s.db), before);
});

await test("المناقلة: سطر لا يُفهم ⇒ لا حفظ مع السبب، ونقص الرصيد تنبيه لا منع، والعطل لا يُدّعى فيه تسجيل", async () => {
  const e = edge();
  await e.say("احتياطي إلى مركز\nغلواز كوين أحمر\nبضاعة مجهولة 1 كرتونة\nالرئيسي إلى المركز\nمعسل العراب بحريني كروز 1 كرتونة");
  assert.equal(e.s.db.length, 0);
  for (const x of ["لم تُسجَّل", "بلا كمية", "لم أجد هذه المادة", "مسار ثانٍ", "معامل الكرتونة غير معرّف"]) assert.ok(last(e).includes(x), `${x}\n${last(e)}`);
  await e.say("احتياطي إلى مركز غلواز كوين أحمر 2 كرتونة");
  assert.match(last(e), /لم تُسجَّل/);
  await e.say("احتياطي إلى مركز\nغلواز كوين أصفر 5 كرتونة", { message_id: 20 });
  assert.match(last(e), /5 كرتونة ⚠️ المتوفر 1 كرتونة و10 كروز/);
  for (const o of [{ dbStatus: 500 }, { rest: 500 }]) { const x = edge(o); await x.say(MSG); assert.match(last(x), /تعذّر/); assert.doesNotMatch(last(x), /مناقلة رقم/); }
  const x = edge({ dbStatus: 500 });
  await x.press("t:ok:1:0"); assert.match(last(x), /تعذّر الحفظ/);
  await x.say("المعلقة"); assert.match(last(x), /تعذّرت قراءة/);
});

await test("المساء: المعلّقة تُذكَّر أولاً وتُخصم من الاقتراح", async () => {
  const line = { ...by("0000"), stores: undefined, qty: 171, available: 4400, short: false };
  const t = (over) => ({ id: 3, status: "pending", from_key: "reserve", to_key: "center", lines: [line], notes: null, events: [], rev: 1, sender_name: "سامر", created_at: "2026-12-22T09:00:00Z", ...over });
  const e = edge({ db: [t()] });
  const r = await e.post("negative-stock", {}, { "x-ozk-stock-token": CRON });
  assert.deepEqual([r.body.sent, e.s.sent.length], [2, 2]);
  assert.match(plain(e.s.sent[0].text), /بعد: 1[\s\S]*مناقلة 3/);
  assert.match(last(e), /لا يوجد رصيد سالب/);
  const neg = (open) => applyPending([by("0000")], open)[0].stores;
  assert.deepEqual(neg([t({ status: "draft" })]), by("0000").stores);
  assert.deepEqual(neg([t({ lines: [{ ...line, qty: 1000 }] })]), { [M]: 100, [V]: 4229, [C]: 0 });
  assert.equal(by("0000").stores[C], -171);
  const bad = edge({ dbStatus: 500 });
  await bad.post("negative-stock", {}, { "x-ozk-stock-token": CRON });
  assert.match(plain(bad.s.sent[0].text), /تعذّرت قراءة/);
  assert.match(last(bad), /ماستر طويل ورق/);
});

await test("المناقلة: أطول بطاقة وقائمة ضمن حد تيليغرام", () => {
  const long = Array.from({ length: 26 }, (_, i) => ({ id: `edari-item:${i}`, code: String(5000 + i), name: `${"معسل مزايا تفاحتين بحريني طويل ".repeat(3)}${5000 + i}`, unit1: "كروز", unit2: "كرتونة", factor: 50, stores: { [V]: 149, [C]: 0 } }));
  const text = (n) => `احتياطي إلى مركز\n${long.slice(0, n).map((i) => `${i.code} 99999 كرتونة و49 كروز`).join("\n")}`;
  assert.match(draftFrom(long, text(26)).problems[0], /أكثر من 25/);
  const { row } = draftFrom(long, text(25));
  const t = { id: 999999, rev: 99, status: "pending", events: Array(9).fill({ action: "ok", by: "س".repeat(90), at: "2026-12-22T09:00:00Z" }), sender_name: "س".repeat(90), created_at: "2026-12-22T09:00:00Z", ...row, notes: "م".repeat(900) };
  const size = transferCard(t, () => "2026-12-22 12:00").text.join("\n").length;
  assert.ok(size < 3900, String(size));
  assert.ok(pendingList(Array(200).fill(t), () => "2026-12-22 12:00").text.join("\n").length < 3900);
});

await test("الاستلام: الشركة والمستودع صريحان، ومن مستودع لنا هو مناقلة", () => {
  for (const [h, to, supplier] of [
    ["استلام من شركة النخلة إلى الرئيسي", "main", "شركة النخلة"], ["استلام بضاعة من الشرق الأوسط - على المستودع الاحتياطي", "reserve", "الشرق الأوسط"],
    ["استلمنا بالمركز من أبو أحمد", "center", "أبو أحمد"], ["استلام من مركز النور إلى دوما الأساسي", "main", "مركز النور"],
  ]) assert.deepEqual(parseReceiptHeader(h), { to, supplier }, h);
  for (const [h, error] of [["استلام من شركة النخلة", "warehouse"], ["استلام إلى الرئيسي", "supplier"], ["استلام من الاحتياطي", "warehouse"], ["استلام من الاحتياطي إلى المركز", "internal"], ["استلام من النخلة إلى الرئيسي إلى المركز", "warehouse"]]) assert.deepEqual(parseReceiptHeader(h), { error }, h);
  for (const h of ["الاحتياطي إلى المركز", "ماستر طويل", "وصلت البضاعة إلى الرئيسي", ""]) assert.equal(parseReceiptHeader(h), null, h);
  const r = parseReceipt(ITEMS, "استلام من النخلة إلى الرئيسي\nغلواز كوين أصفر 100 كرتونة\nفاتورة رقم 4455\nملاحظة: ناقص كرتونة");
  assert.deepEqual([r.ready, r.lines.map((l) => [l.qty, l.short]), r.notes], [true, [[5000, undefined]], ["فاتورة رقم 4455", "ناقص كرتونة"]]);
});

const RECEIPT = "استلام من شركة النخلة إلى المركز\nماستر كوين 2 كرتونة\nغلواز كوين أحمر 99 كرتونة\nفاتورة 4455";
await test("الاستلام: مسودة ← اختيار المادة ← تأكيد ← سُجّل، بلا مقارنة برصيد، وفي قائمة المعلّقة", async () => {
  const e = edge();
  await e.say(RECEIPT);
  const t = e.s.db[0];
  assert.deepEqual([t.kind, t.from_key, t.to_key, t.supplier, t.notes], ["receipt", null, "center", "شركة النخلة", "فاتورة 4455"]);
  await e.tap("ماستر كوين أزرق");
  assert.deepEqual(t.lines.map((l) => [l.code, l.qty]), [["0007", 100], ["1111", 4950]]);
  for (const x of ["📥 استلام رقم 1", "من شركة النخلة إلى المركز", "ملاحظة: فاتورة 4455"]) assert.ok(last(e).includes(x), `${x}\n${last(e)}`);
  assert.doesNotMatch(last(e), /المتوفر/);
  await e.tap("تأكيد");
  await e.say("المعلقة", { message_id: 8 });
  assert.match(last(e), /استلام 1: من شركة النخلة إلى المركز/);
  await e.tap("استلام 1");
  await e.tap("سُجّلت", 9);
  assert.equal(t.status, "recorded");
});

await test("الاستلام: رسالة ناقصة لا تُحفظ مع السبب، وحديث الموظفين لا يُقاطع", async () => {
  const e = edge();
  await e.say("استلمنا البضاعة\nشكراً للجميع");
  assert.equal(e.s.sent.length, 0);
  for (const [text, why] of [["استلام من النخلة\nغلواز كوين أحمر 1 كرتونة", /بلا مستودع/], ["استلام إلى المركز\nغلواز كوين أحمر 1 كرتونة", /بلا اسم الشركة/], ["استلام من الاحتياطي إلى المركز\nغلواز كوين أحمر 1 كرتونة", /هذه مناقلة/],
    ["استلام من النخلة إلى المركز\nغلواز كوين أحمر 1 كرتونة\nاستلام من النور إلى الرئيسي", /مسار ثانٍ/], ["استلام من النخلة إلى المركز غلواز كوين أحمر 1 كرتونة", /لم تُسجَّل/]]) {
    await e.say(text);
    assert.match(last(e), why, text);
  }
  assert.equal(e.s.db.length, 0);
});

await test("المساء: استلام معلّق يفسّر السالب في مستودعه وحده", () => {
  const line = { ...by("0000"), stores: undefined, qty: 100 };
  const neg = (to_key) => applyPending([by("0000")], [{ kind: "receipt", status: "pending", from_key: null, to_key, lines: [line] }])[0].stores;
  assert.deepEqual(neg("center"), { [M]: 100, [V]: 4400, [C]: -71 });
  assert.deepEqual(neg("main"), by("0000").stores);
});

const M27 = "مستودع المركز", V27 = "مستودع الإحتياطي";
const ITEMS27 = ITEMS.map((i) => ({ ...i, stores: Object.fromEntries(Object.entries(i.stores).filter(([n]) => n !== M).map(([n, q]) => [n === V ? V27 : M27, q])) }));
await test("شركة 2027: أسماء المستودعات الجديدة تُقرأ بكمياتها، و«الرئيسي» غير الموجود لا يظهر ولا تُقبل مناقلته", async () => {
  const e = edge({ items: ITEMS27, storeNames: [V27, M27] });
  await e.say("ماستر طويل ورق");
  for (const x of ["الاحتياطي: 88 كرتونة", "المركز: سالب (3 كرتونة و21 كروز)", "الإجمالي: 84 كرتونة و29 كروز"]) assert.ok(last(e).includes(x), `${x}\n${last(e)}`);
  assert.doesNotMatch(last(e), /الرئيسي|مستودع ال/);
  await e.say("قديش غلواز كوين أحمر بالاحتياطي");
  assert.match(last(e), /👉 الاحتياطي: 10 كرتونة/);
  await e.say("فحم الزعيم 54 قطعة");
  assert.match(last(e), /المركز: 0/, "مستودع قائم بلا كمية يظهر صفراً");
  for (const head of ["الرئيسي إلى المركز", "استلام من شركة النخلة إلى الرئيسي"]) {
    await e.say(`${head}\nغلواز كوين أحمر 1 كرتونة`);
    assert.match(last(e), /«الرئيسي» غير موجود/, head);
  }
  assert.equal(e.s.db.length, 0);
  await e.say("مستودع الاحتياطي إلى مستودع المركز\nغلواز كوين أحمر 1 كرتونة");
  assert.deepEqual([e.s.db[0].from_key, e.s.db[0].to_key, e.s.db[0].lines[0].available], ["reserve", "center", 500]);
  await e.post("negative-stock", {}, { "x-ozk-stock-token": CRON });
  assert.match(last(e), /الاحتياطي إلى المركز[\s\S]*ماستر طويل ورق/);
});

await test("الهجرة 67: نوع الحركة على الجدول نفسه بلا صلاحية جديدة، والتراجع يرفض حذف استلامات", () => {
  const up = read("supabase/proposed/67-stock-bot-receipts.sql");
  assert.doesNotMatch(up, /^(grant|drop|delete|update|insert) /gm);
  assert.match(up, /kind = 'receipt' and from_key is null and supplier is not null/);
  assert.match(read("supabase/proposed/67-stock-bot-receipts-rollback.sql"), /raise exception 'migration 67 rollback: table has receipts'/);
});

await test("الهجرة 66: جدول واحد مغلق، والتراجع يرفض حذف مناقلات", () => {
  const up = read("supabase/proposed/66-stock-bot-transfers.sql");
  assert.match(up, /enable row level security/);
  assert.match(up, /revoke all on table public\.stock_bot_transfers from public, anon, authenticated, service_role/);
  assert.deepEqual([...up.matchAll(/^grant .*$/gm)].map((m) => m[0]), ["grant select, insert, update on table public.stock_bot_transfers to service_role;"]);
  assert.match(read("supabase/proposed/66-stock-bot-transfers-rollback.sql"), /raise exception 'migration 66 rollback: table has transfers'/);
});

await test("الهجرة 65: مقترحة، يومية 18:00 دمشق، بلا رمز مكتوب، والتراجع يحذف ما أنشأته وحده", () => {
  const up = read("supabase/proposed/65-stock-bot-evening-suggestion.sql");
  const down = read("supabase/proposed/65-stock-bot-evening-suggestion-rollback.sql");
  assert.match(up, /cron\.schedule\('stock-bot-negative-stock', '0 15 \* \* \*'/);
  assert.match(up, /revoke all on function public\.dispatch_stock_bot_negative_stock\(\) from public, anon, authenticated/);
  assert.match(up, /functions\/v1\/stock-bot\/negative-stock/);
  assert.doesNotMatch(up, /[0-9a-f]{32,}/i);
  assert.deepEqual([...up.matchAll(/insert into (\S+)/g)].map((m) => m[1]), ["public.app_secrets"]);
  assert.deepEqual([...down.matchAll(/^(?:drop|delete|select) .*$/gm)].length, 3);
});

await test("المالك: ضبط الـwebhook بدوره وحده", async () => {
  const auth = { authorization: "Bearer jwt" };
  assert.equal((await edge().post("set-webhook", {}, {})).status, 401);
  assert.equal((await edge({ role: "staff" }).post("set-webhook", {}, auth)).status, 403);
  const e = edge();
  assert.equal((await e.post("set-webhook", {}, auth)).body.status, "ok");
  assert.deepEqual([e.s.sent[0].url, e.s.sent[0].secret_token], ["https://x.supabase.co/functions/v1/stock-bot/telegram", SECRET]);
});

console.log(`check-stock-bot: ${passed} نجح، ${failed} فشل`);
process.exit(failed ? 1 : 0);
