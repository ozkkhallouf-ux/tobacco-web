// ============================================================================
// بوت المستودعات «OZK STOCK» — منطق دالة stock-bot بلا Deno (fetch والبيئة تُحقن) كي يُختبر في Node.
//
// استعلام المخزون، واقتراح مسائي للمناقلات الناقصة (رصيد سالب)، وسجل متابعة المناقلات والاستلامات. الكتابة الوحيدة: جدول stock_bot_transfers
// (الهجرتان 66 و67). لا يغيّر أي مخزون ولا يكتب في الإداري. الشبكة: Supabase وتيليغرام.
//
// مستقل عن بوت الإدارة وOZK STAFF: أسراره STOCK_TELEGRAM_BOT_TOKEN وSTOCK_TELEGRAM_CHAT_ID وSTOCK_WEBHOOK_SECRET، بلا بديل
// من أسرارهما. تساوي التوكن مع أحدهما، أو معرّف ليس مجموعة ⇒ رفض. لا يجيب إلا داخل المجموعة المعتمدة.
//
// المصدر: تقريرا ناشر الإداري (summary.provider = "edari") في inventory_reports — ameen_item_details (كمية كل مستودع)
// وameen_sql_agent (الوحدات والمعامل). اسم المصدر تاريخي؛ تقرير بلا provider=edari لا يُقرأ. الناشر يكتب عند التغيّر فقط، فالحداثة
// من accounting_provider_status.last_sync_at لا من وقت التقرير.
// ============================================================================
import "./telegram-format.js";
import { timingSafeEqualText } from "./document-archive.js";
import { WAREHOUSES, canonicalStores, searchItems, suggestTransfers, parseReceiptHeader, findWarehouses, splitQuantity, formatQty, formatBase, formatFactor, factorMissing, totalOf } from "./stock-bot-text.js";
import { ACTIONS, RECEIPT_EXAMPLE, allowed, applyPending, draftFrom, isRecord, pendingList, pickOption, transferCard } from "./stock-bot-transfers.js";

const GROUP_ID_RE = /^-\d{5,20}$/;
const TOKEN_RE = /^\d{5,15}:[A-Za-z0-9_-]{30,60}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{32,256}$/; // المحارف التي يقبلها secret_token في setWebhook
const LIVE_MAX_MS = 10 * 60 * 1000; // دورة الناشر دقيقة؛ أكثر من 10 دقائق بلا نجاح ليست «مباشر»
const CLOCK_SKEW_MS = 2 * 60 * 1000;
const f = globalThis.ozkTelegramFormat;
const R = "\u200F";
const join = (lines) => lines.filter((l) => l != null).map((l) => (l ? R + l : "")).join("\n");

class HttpError extends Error {
  constructor(status, code) { super(code); this.status = status; this.code = code; }
}

function when(ms) {
  const p = Object.fromEntries(new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Damascus", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" })
    .formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `\u2066${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}\u2069`;
}

function ago(ms) {
  const m = Math.max(1, Math.round(ms / 60000));
  return m < 60 ? `${m} دقيقة` : m < 2880 ? `${Math.round(m / 60)} ساعة` : `${Math.round(m / 1440)} يوم`;
}

// live فقط إذا كانت آخر دورة ناجحة والوقت قريب. status = صف الإداري في accounting_provider_status لمجال stock.
export function freshness(status, now) {
  const at = Date.parse(status && status.last_sync_at);
  if (!Number.isFinite(at) || at > now + CLOCK_SKEW_MS) return { live: false, at: null };
  return { live: status.connection === "ok" && now - at <= LIVE_MAX_MS, at };
}

export function freshnessLine(fr, now) {
  if (fr.live) return `🟢 مطابق للإداري حتى ${when(fr.at)}`;
  if (fr.at == null) return "🔴 وقت آخر مزامنة مع الإداري غير معروف: لا تعتمد هذه الكمية.";
  return `🔴 ليست كمية مباشرة: المزامنة مع الإداري متأخرة. آخر تحديث ناجح ${when(fr.at)} (قبل ${ago(now - fr.at)}).`;
}

export function buildItems(details, stock, storeNames = null) {
  const units = new Map((stock || []).map((r) => [String(r.itemGuid), r]));
  return (details || []).map((d) => {
    const u = units.get(String(d.itemGuid)) || {};
    const stores = canonicalStores((d.stores || []).map((s) => {
      const q = Number(s.qty);
      if (!Number.isFinite(q)) throw new HttpError(502, "bad_quantity");
      return [s.name, q];
    }), storeNames);
    return { id: String(d.itemGuid), code: String(d.num || ""), name: String(d.name || ""), unit1: u.unit1Name || "", unit2: u.unit2Name || "", factor: Number(d.unit2Factor) || 0, stores };
  });
}

export function itemMessage(item, { fr, now, warehouse = null }) {
  const known = new Set(WAREHOUSES.map((w) => w.store));
  const row = (label, q, mark) => `${mark ? "👉 " : "• "}${label}: ${formatQty(item, q)}${q < 0 ? " ⚠️" : ""}`;
  const extra = Object.entries(item.stores).filter(([n]) => !known.has(n));
  const total = totalOf(item);
  const negative = Object.values(item.stores).some((q) => q < 0);
  const factor = formatFactor(item);
  return join([
    `📦 ${f.name(item.name)}`,
    `الكود: \u2066${item.code || "—"}\u2069${factor ? `  |  ${factor}` : ""}`,
    "",
    ...WAREHOUSES.filter((w) => Object.hasOwn(item.stores, w.store)).map((w) => row(w.label, item.stores[w.store], w.key === warehouse)),
    ...extra.map(([n, q]) => row(f.name(n), q)),
    `الإجمالي: ${formatQty(item, total)}${factor ? ` = ${formatBase(item, total)}` : ""}`,
    "",
    negative ? "⚠️ رصيد سالب: توجد حركة (مناقلة أو إدخال) غير مسجّلة في الإداري." : null,
    factorMissing(item) ? "⚠️ معامل الكرتونة غير معرّف في بطاقة المادة، فالكمية بالوحدة الأولى فقط." : null,
    freshnessLine(fr, now),
  ]);
}

// رسائل الاقتراح المسائي. كل كتلة مسار بصيغة رسالة المناقلة نفسها («من ← إلى» ثم أسطر المواد). تُقسَّم قبل حد تيليغرام (4096).
export function negativeStockMessages(items, { fr, now, limit = 3500 }) {
  const label = (key) => WAREHOUSES.find((w) => w.key === key).label;
  const { routes, choose, uncovered } = suggestTransfers(items);
  const count = routes.reduce((n, r) => n + r.rows.length, 0) + choose.length + uncovered.length;
  if (!count) return [join(["✅ لا يوجد رصيد سالب في أي مستودع.", freshnessLine(fr, now)])];
  const has = (list) => list.map((x) => `${label(x.key)} ${x.text}`).join("، ");
  const withText = (r) => r.sources.map((x) => ({ ...x, text: formatQty(r.item, x.qty) }));
  const row = (r) => `${f.name(r.item.name)} ${formatQty(r.item, r.qty)}`;
  const blocks = [
    ...routes.map((r) => [`🔄 ${label(r.from)} إلى ${label(r.to)}`, r.rows.map(row)]),
    ["❓ أكثر من مستودع يكفي، حدّدوا المصدر:", choose.map((r) => `${row(r)} إلى ${label(r.to)} (المتوفر: ${has(withText(r))})`)],
    ["⚠️ لا مستودع يغطي النقص وحده، راجعوا إدخال بضاعة غير مسجّل:", uncovered.map((r) => `${row(r)} في ${label(r.to)} (${r.sources.length ? `المتوفر: ${has(withText(r))}` : "لا رصيد في غيره"})`)],
  ].filter(([, rows]) => rows.length);
  const pages = [[
    `📋 اقتراح مناقلات: ${count} رصيد سالب`,
    "الأغلب أن المناقلة تمت ولم تُسجَّل. الكمية هي أقل ما يصفّر السالب؛ سجّلوا في الإداري الكمية التي نُقلت فعلاً.",
    freshnessLine(fr, now),
  ]];
  for (const [title, rows] of blocks) {
    pages.at(-1).push("", title);
    for (const r of rows) {
      if (join([...pages.at(-1), r]).length > limit) pages.push([`${title} (تتمة)`]);
      pages.at(-1).push(r);
    }
  }
  return pages.map(join);
}

const HELP = join([
  "📦 بوت المستودعات OZK STOCK",
  "",
  "اكتب اسم المادة كما تقوله عادة، أو كودها:",
  "• ماستر طويل",
  "• شو موجود أوسكار؟",
  "• قديش عنا غلواز كوين أحمر بالاحتياطي؟",
  "",
  "إن وُجدت أكثر من مادة تظهر أزرار لتختار منها.",
  "",
  "لتسجيل مناقلة، اكتب المسار في السطر الأول وكل مادة في سطر:",
  "الاحتياطي إلى المركز",
  "ماستر طويل ورق 5 كرتونة",
  "غلواز كوين أحمر 1 كرتونة و10 كروز",
  "",
  "لتسجيل بضاعة وصلت من شركة:",
  ...RECEIPT_EXAMPLE,
  "",
  "ثم اضغط «تأكيد». لرؤية ما لم يُدخل بعد في الإداري اكتب: المعلقة",
]);
const MENU = { inline_keyboard: [[{ text: "🔎 استعلام المخزون", callback_data: "ask" }], [{ text: "⏳ المعلّقة، لم تُدخل في الإداري", callback_data: "pending" }], [{ text: "ℹ️ طريقة الاستخدام", callback_data: "help" }]] };

export function createStockBot({ env, fetchImpl, log = () => {}, now = () => Date.now() }) {
  const get = (k) => String(env(k) || "").trim();
  const supa = get("SUPABASE_URL");
  const service = get("SUPABASE_SERVICE_ROLE_KEY");

  function config({ needChat = true } = {}) {
    const token = get("STOCK_TELEGRAM_BOT_TOKEN");
    const chat = get("STOCK_TELEGRAM_CHAT_ID");
    const secret = get("STOCK_WEBHOOK_SECRET");
    if (!TOKEN_RE.test(token)) throw new HttpError(503, "stock_token_missing");
    // معرّف البوت هو ما قبل «:»؛ مشاركة بوت واحد تستبدل الـwebhook القائم وتوقف البوت الآخر.
    for (const other of ["TELEGRAM_BOT_TOKEN", "STAFF_TELEGRAM_BOT_TOKEN"]) {
      if (get(other).split(":")[0] === token.split(":")[0]) throw new HttpError(503, "stock_token_is_other_bot");
    }
    if (!SECRET_RE.test(secret)) throw new HttpError(503, "stock_secret_missing");
    if (needChat && !chat) throw new HttpError(503, "stock_chat_missing");
    if (chat && !GROUP_ID_RE.test(chat)) throw new HttpError(503, "stock_chat_not_group");
    return { token, chat, secret, botId: Number(token.split(":")[0]) };
  }

  async function rest(path, init = {}) {
    const res = await fetchImpl(`${supa}/rest/v1/${path}`, { ...init, headers: { apikey: service, Authorization: `Bearer ${service}`, "Accept-Profile": "public", ...init.headers }, signal: AbortSignal.timeout(15000) });
    if (!res.ok) throw new HttpError(502, `rest_${res.status}`);
    return res.json();
  }

  async function telegram(token, method, body) {
    let data = null;
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}), signal: AbortSignal.timeout(20000) });
      data = await res.json();
    } catch { /* يُسجَّل أدناه بلا نص الخطأ: قد يحوي التوكن */ }
    if (!data || data.ok !== true) log(`stock-bot: ${method} ${(data && data.error_code) || "network"}`);
    return data || { ok: false };
  }

  // accounting_provider_modes محجوب عن service_role عمداً. لا حاجة إليه: لو عاد المجال إلى الأمين يتوقف ناشر الإداري فتتقادم last_sync_at.
  async function loadStock() {
    const latest = (source) => rest(`inventory_reports?select=items,storeNames:summary->storeNames&source=eq.${source}&summary->>provider=eq.edari&order=created_at.desc&limit=1`);
    const [details, stock, status] = await Promise.all([
      latest("ameen_item_details"), latest("ameen_sql_agent"),
      rest("accounting_provider_status?select=connection,last_sync_at&domain=eq.stock&provider=eq.edari"),
    ]);
    if (!details[0] || !stock[0]) throw new HttpError(502, "report_missing");
    return { items: buildItems(details[0].items, stock[0].items, details[0].storeNames), fr: freshness(status[0], now()) };
  }

  // الرد في الموضوع نفسه (Topic) الذي وصلت منه الرسالة.
  const target = (m) => ({ chat_id: m.chat.id, ...(m.is_topic_message && m.message_thread_id ? { message_thread_id: m.message_thread_id } : {}) });
  const reply = (cfg, m, text, extra = {}) => telegram(cfg.token, "sendMessage", { ...target(m), text, ...extra });

  async function withStock(cfg, m, fn) {
    let data;
    try { data = await loadStock(); } catch (err) {
      log(`stock-bot: load ${err instanceof HttpError ? err.code : "network"}`);
      return reply(cfg, m, join(["🔴 تعذّر الوصول إلى بيانات المخزون الآن، فلا أستطيع إعطاء كمية. حاول بعد دقائق."]));
    }
    return fn(data);
  }

  function answerQuery(cfg, m, text) {
    return withStock(cfg, m, ({ items, fr }) => {
      const r = searchItems(items, text);
      const quote = { reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } };
      if (r.status === "empty") return reply(cfg, m, join(["اكتب اسم المادة أو كودها، مثل: ماستر طويل"]), quote);
      if (r.status === "none") return reply(cfg, m, join([`لم أجد مادة باسم ${f.name(text, "—", 60)}. جرّب كلمة واحدة من الاسم، أو الكود.`]), quote);
      if (r.status === "one") return reply(cfg, m, itemMessage(r.items[0], { fr, now: now(), warehouse: r.warehouse }), quote);
      const wh = WAREHOUSES.find((w) => w.key === r.warehouse);
      const rows = r.items.map((i) => `• ${f.name(i.name)}: ${formatQty(i, wh ? i.stores[wh.store] || 0 : totalOf(i))}`);
      return reply(cfg, m, join([
        r.status === "suggest" ? "لم أجد الاسم كما كُتب. هل تقصد؟" : `وجدت أكثر من مادة (${wh ? `الكمية في ${wh.label}` : "الكمية الإجمالية"}):`,
        ...(r.status === "suggest" ? [] : rows),
        r.more ? `و${r.more} مادة أخرى: اكتب اسماً أدق.` : null,
        "",
        "اختر المادة للتفاصيل:",
        r.status === "suggest" ? null : freshnessLine(fr, now()),
      ]), { ...quote, reply_markup: { inline_keyboard: r.items.map((i) => [{ text: `${i.name}${i.code ? ` (${i.code})` : ""}`.slice(0, 60), callback_data: `i:${i.id}`.slice(0, 64) }]) } });
    });
  }

  // ── المناقلات والاستلامات ──
  const TRANSFERS = "stock_bot_transfers";
  const write = (method, query, body, prefer = "return=representation") => rest(`${TRANSFERS}?${query}`, { method, body: JSON.stringify(body), headers: { "Content-Type": "application/json", "Content-Profile": "public", Prefer: prefer } });
  const loadTransfer = async (id) => (await rest(`${TRANSFERS}?select=*&id=eq.${id}`))[0];
  const openTransfers = () => rest(`${TRANSFERS}?select=*&status=in.(draft,pending)&order=id.asc`);
  const person = (u) => [u.first_name, u.last_name].filter(Boolean).join(" ") || u.username || String(u.id);
  const card = (t) => { const c = transferCard(t, when); return { text: join(c.text), reply_markup: { inline_keyboard: c.keyboard } }; };

  function createTransfer(cfg, m, text) {
    const quote = { reply_parameters: { message_id: m.message_id, allow_sending_without_reply: true } };
    return withStock(cfg, m, async ({ items, fr }) => {
      const draft = draftFrom(items, text);
      if (draft.problems) return reply(cfg, m, join(["⚠️ لم تُسجَّل الرسالة. صحّح ما يلي وأرسلها كاملة من جديد:", "", ...draft.problems]), quote);
      let created;
      try {
        // الرسالة نفسها مرتين (إعادة من تيليغرام) ⇒ صف واحد وبطاقة واحدة.
        created = await write("POST", "on_conflict=chat_id,source_message_id", { ...draft.row, chat_id: m.chat.id, source_message_id: m.message_id, sender_id: m.from.id, sender_name: person(m.from) }, "return=representation,resolution=ignore-duplicates");
      } catch (err) {
        log(`stock-bot: transfer-insert ${err instanceof HttpError ? err.code : "network"}`);
        return reply(cfg, m, join(["🔴 تعذّر الحفظ الآن، فلم تُسجَّل الرسالة. أرسلها من جديد بعد دقائق."]), quote);
      }
      if (!created[0]) return null;
      const c = card(created[0]);
      return reply(cfg, m, fr.live ? c.text : `${c.text}\n\n${join([freshnessLine(fr, now())])}`, { ...quote, reply_markup: c.reply_markup });
    });
  }

  async function listPending(cfg, m) {
    let p;
    try { p = pendingList(await openTransfers(), when); } catch (err) {
      log(`stock-bot: pending ${err instanceof HttpError ? err.code : "network"}`);
      return reply(cfg, m, join(["🔴 تعذّرت قراءة المعلّقة الآن. حاول بعد دقائق."]));
    }
    return reply(cfg, m, join(p.text), { reply_markup: { inline_keyboard: p.keyboard } });
  }

  async function planChange(t, action, line, option, user) {
    if (action === "pick" && t.status === "draft" && line != null) {
      const r = pickOption(t, Number(line), Number(option), (await loadStock()).items);
      return r.error ? r : { change: { lines: r.lines } };
    }
    if (!allowed(t, action)) return {};
    return { change: { status: ACTIONS[action].to, events: [...t.events, { action, by: person(user), by_id: user.id, at: new Date(now()).toISOString() }] } };
  }

  // تعذّر تعديل البطاقة ⇒ بطاقة جديدة، كي لا تبقى حالة قديمة هي الظاهرة. «not modified» تعني أنها صحيحة أصلاً.
  async function refreshCard(cfg, m, c) {
    const edited = await telegram(cfg.token, "editMessageText", { chat_id: m.chat.id, message_id: m.message_id, ...c });
    if (edited.ok || /not modified/iu.test(edited.description || "")) return edited;
    return reply(cfg, m, c.text, { reply_markup: c.reply_markup });
  }

  // t:<action>:<id>:<rev>[:<line>:<option>]. التعديل مشروط بـrev، فزر قديم أو ضغطة ثانية لا تغيّر شيئاً وتُحدَّث البطاقة إلى حالتها الفعلية.
  async function onTransfer(cfg, q) {
    const answer = (text) => telegram(cfg.token, "answerCallbackQuery", { callback_query_id: q.id, ...(text ? { text, show_alert: true } : {}) });
    const parts = /^t:([a-z]+):(\d{1,15}):(\d{1,9})(?::(\d{1,2}):(\d{1,2}))?$/u.exec(q.data);
    if (!parts) return answer();
    const [, action, id, rev, line, option] = parts;
    try {
      const t = await loadTransfer(id);
      if (!t) return answer("هذا السجل غير موجود.");
      if (action === "view") { await answer(); return reply(cfg, q.message, card(t).text, { reply_markup: card(t).reply_markup }); }
      const { change, error } = t.rev === Number(rev) ? await planChange(t, action, line, option, q.from) : {};
      if (error) return answer(error);
      const [saved] = change ? await write("PATCH", `id=eq.${id}&rev=eq.${rev}`, { ...change, rev: t.rev + 1, updated_at: new Date(now()).toISOString() }) : [];
      await answer(saved ? "" : "تغيّر هذا السجل قبل ضغطتك. راجع حالته الآن.");
      return refreshCard(cfg, q.message, card(saved || (await loadTransfer(id))));
    } catch (err) {
      log(`stock-bot: transfer ${err instanceof HttpError ? err.code : "network"}`);
      return answer("تعذّر الحفظ الآن. حاول بعد دقائق.");
    }
  }

  async function onCallback(cfg, q) {
    if (String(q.data || "").startsWith("t:")) return onTransfer(cfg, q);
    await telegram(cfg.token, "answerCallbackQuery", { callback_query_id: q.id });
    const m = q.message;
    if (q.data === "pending") return listPending(cfg, m);
    if (q.data === "help") return reply(cfg, m, HELP);
    if (q.data === "ask") return reply(cfg, m, join(["اكتب اسم المادة أو كودها رداً على هذه الرسالة:"]), { reply_markup: { force_reply: true, input_field_placeholder: "مثال: ماستر طويل" } });
    if (!String(q.data || "").startsWith("i:")) return null;
    return withStock(cfg, m, ({ items, fr }) => {
      const item = items.find((i) => i.id === q.data.slice(2));
      return reply(cfg, m, item ? itemMessage(item, { fr, now: now() }) : join(["هذه المادة لم تعد في قائمة الإداري. ابحث عنها من جديد."]));
    });
  }

  function isForBot(cfg, m) {
    // STOCK_QUERY_THREAD_ID (اختياري): قسم «استعلام المخزون». حين يُضبط لا يجيب البوت في بقية الأقسام إلا رداً على رسالته.
    const thread = get("STOCK_QUERY_THREAD_ID");
    // داخل Topic أنشأه البوت تحمل كل رسالة reply_to_message لرسالة إنشاء القسم، وليست رداً عليه.
    const parent = m.reply_to_message;
    const toBot = Boolean(parent && !parent.forum_topic_created && parent.from && parent.from.id === cfg.botId);
    if (thread && !toBot && String((m.is_topic_message && m.message_thread_id) || "") !== thread) return false;
    return !parent || parent.forum_topic_created || toBot; // الرد على زميل حديث بين الموظفين
  }

  async function onMessage(cfg, m) {
    const text = String(m.text || "").trim();
    if (!text || text.length > 2000 || !m.from || m.from.is_bot) return null;
    const command = /^\/([a-z]+)(?:@\w+)?$/iu.exec(text);
    if (command || text === "القائمة") {
      return !command || ["start", "menu", "help"].includes(command[1].toLowerCase()) ? reply(cfg, m, HELP, { reply_markup: MENU }) : null;
    }
    if (text.includes("\n")) return isRecord(text) ? createTransfer(cfg, m, text) : null;
    if (/^(?:(?:المناقلات|الاستلامات) )?المعل[ّ]?ق[ةه]$/u.test(text)) return listPending(cfg, m);
    if (text.length > 120 || !isForBot(cfg, m)) return null;
    // مناقلة مكتوبة في سطر واحد: لا تُخمَّن حدودها، ولا تُعامل كاستعلام.
    if (new Set(findWarehouses(text).found.map((w) => w.key)).size === 2 && splitQuantity(text).pairs) {
      return reply(cfg, m, join(["لم تُسجَّل. لتسجيل مناقلة اكتب المسار في السطر الأول وكل مادة في سطر:", "الاحتياطي إلى المركز", "ماستر طويل ورق 5 كرتونة"]));
    }
    if (parseReceiptHeader(text)) return reply(cfg, m, join(["لم تُسجَّل. لتسجيل استلام اكتب الشركة والمستودع في السطر الأول وكل مادة في سطر:", ...RECEIPT_EXAMPLE]));
    return answerQuery(cfg, m, text);
  }

  async function handleTelegram(req) {
    const cfg = config();
    if (!timingSafeEqualText(req.headers.get("x-telegram-bot-api-secret-token"), cfg.secret)) throw new HttpError(401, "unauthorized");
    const u = await req.json().catch(() => null);
    const m = u && (u.message || (u.callback_query && u.callback_query.message));
    // خارج المجموعة المعتمدة: صمت تام، بلا رد يكشف وجود البوت.
    if (!m || !m.chat || String(m.chat.id) !== cfg.chat) return { status: "ignored" };
    // 200 دائماً بعد التحقق: خطأ هنا كان سيجعل تيليغرام يعيد الرسالة نفسها ويكرر الرد.
    try { await (u.callback_query ? onCallback(cfg, u.callback_query) : onMessage(cfg, u.message)); } catch (err) { log(`stock-bot: update ${err instanceof HttpError ? err.code : "internal"}`); }
    return { status: "ok" };
  }

  // تستدعيه pg_cron مساءً (الهجرة 65) برمز app_secrets.stock_bot_cron_token. كمية غير مباشرة لا يُبنى عليها اقتراح.
  async function handleNegativeStock(req) {
    const cfg = config();
    const [row] = await rest("app_secrets?select=value&name=eq.stock_bot_cron_token");
    const expected = String((row && row.value) || "");
    if (!SECRET_RE.test(expected) || !timingSafeEqualText(req.headers.get("x-ozk-stock-token"), expected)) throw new HttpError(401, "unauthorized");
    // تعذّر قراءة المعلّقة لا يحجب الاقتراح، ويُقال صراحة.
    let open = [];
    const out = [];
    try {
      open = await openTransfers();
      const p = pendingList(open, when);
      if (open.length) out.push({ text: join(p.text), reply_markup: { inline_keyboard: p.keyboard } });
    } catch (err) {
      log(`stock-bot: pending ${err instanceof HttpError ? err.code : "network"}`);
      out.push({ text: join(["🔴 تعذّرت قراءة المناقلات والاستلامات المعلّقة، وقد يتكرر بعضها في الاقتراح التالي."]) });
    }
    let messages;
    try {
      const { items, fr } = await loadStock();
      messages = fr.live ? negativeStockMessages(applyPending(items, open), { fr, now: now() }) : [join(["📋 لم يُرسل اقتراح المناقلات اليوم.", freshnessLine(fr, now())])];
    } catch (err) {
      log(`stock-bot: negative-stock ${err instanceof HttpError ? err.code : "network"}`);
      messages = [join(["🔴 لم يُرسل اقتراح المناقلات اليوم: تعذّر الوصول إلى بيانات المخزون."])];
    }
    const thread = Number(get("STOCK_TRANSFERS_THREAD_ID")); // اختياري: قسم «المناقلات»
    out.push(...messages.map((text) => ({ text })));
    for (const [i, message] of out.entries()) {
      const r = await telegram(cfg.token, "sendMessage", { chat_id: cfg.chat, ...(thread ? { message_thread_id: thread } : {}), ...message });
      if (!r.ok) return { status: "failed", sent: i };
    }
    return { status: "ok", sent: out.length };
  }

  async function requireOwner(req) {
    const auth = req.headers.get("authorization") || "";
    if (!auth.startsWith("Bearer ")) throw new HttpError(401, "unauthorized");
    const res = await fetchImpl(`${supa}/auth/v1/user`, { headers: { apikey: service, Authorization: auth } });
    if (!res.ok) throw new HttpError(401, "unauthorized");
    const user = await res.json();
    if (!user || !user.id || String((user.app_metadata || {}).role || "").toLowerCase() !== "owner") throw new HttpError(403, "owner_only");
  }

  async function handleSetWebhook() {
    const cfg = config();
    const r = await telegram(cfg.token, "setWebhook", { url: `${supa}/functions/v1/stock-bot/telegram`, secret_token: cfg.secret, allowed_updates: ["message", "callback_query"], drop_pending_updates: true });
    return { status: r.ok ? "ok" : "failed" };
  }

  return async function handle(req) {
    try {
      if (req.method !== "POST") throw new HttpError(405, "method");
      const route = new URL(req.url).pathname.split("/").filter(Boolean).pop();
      let body;
      if (route === "telegram") body = await handleTelegram(req);
      else if (route === "negative-stock") body = await handleNegativeStock(req);
      else if (route === "set-webhook") { await requireOwner(req); body = await handleSetWebhook(); } else throw new HttpError(404, "route");
      return { status: 200, body: { ok: true, ...body } };
    } catch (err) {
      const known = err instanceof HttpError;
      log(`stock-bot: ${known ? err.code : "internal"}`);
      return { status: known ? err.status : 500, body: { ok: false, error: known ? err.code : "internal" } };
    }
  };
}
