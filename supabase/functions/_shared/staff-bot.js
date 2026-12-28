// ============================================================================
// بوت الموظفين «OZK STAFF» — منطق دالة staff-voucher-notify كاملاً، بلا Deno (fetch والبيئة تُحقن) كي يُختبر في Node.
//
// مستقل عن بوت الإدارة: توكنه ومجموعته وسرّه أسرار خاصة به (STAFF_TELEGRAM_BOT_TOKEN، STAFF_TELEGRAM_CHAT_ID،
// STAFF_BOT_SECRET)، بلا أي بديل من أسرار بوت الإدارة. تساوي التوكنين، أو معرّف غير رقمي ⇒ رفض قبل أي إرسال.
// الوجهة واحدة: محادثة المحاسب الخاصة مع البوت (قرار المالك 2026-12-22 13:36Z)، أو مجموعة خاصة.
//
// المسارات (POST):
//   العامل (الرأس x-ozk-staff-secret):
//     /sync  JSON نبضة + المعلّقات ⇒ الإعداد الفعّال وطلبات الإعادة.
//     /send  multipart مستند واحد + PDF. حجز ذرّي (الهجرة 63) ثم sendDocument مرة واحدة ثم تسجيل النتيجة.
//     /void  JSON {source_guid, reason}: سحب رسالة مستند تعدّل أو أُلغي (حذف، وإلا استبدال ملفها، وإلا وسم الوصف، وإلا تنبيه).
//   المالك (JWT بدور owner):
//     /test-connection  حالة التوكن والمجموعة بلا إرسال. ومع غياب معرّف الوجهة: المحادثات التي رآها البوت.
//     /test-send        رسالة نصية تجريبية واحدة إلى الوجهة المعتمدة.
//
// الوصف مخصّص للزبون: النوع والرقم والاسم والتاريخ والمبلغ فقط. لا رابط Drive ولا رقم قيد ولا صندوق ولا بيان ولا نسخة.
// لا chat_id من أي طلب، ولا parse_mode، ولا نص خطأ تيليغرام في السجل (رموز فقط).
// ============================================================================
import "./telegram-format.js";
import "./customer-usd-money.js";
import { MAX_PDF_BYTES, isPdfBytes, timingSafeEqualText } from "./document-archive.js";

export const DOC_LABELS = Object.freeze({ receipt: "سند قبض", payment_voucher: "سند دفع", wholesale_invoice: "فاتورة", sale_return: "مرتجع مبيعات" });
const FEMININE = new Set(["wholesale_invoice"]);
const GUID_RE = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const INSTANT_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:\d{2})$/;
const FIELDS = ["source_guid", "doc_type", "doc_no", "doc_date", "customer_name", "amount", "currency", "whole", "content_hash", "voucher_created_at"];
const TELEGRAM_TIMEOUT_MS = 60000;
const CHAT_ID_RE = /^-?\d{5,20}$/;
const GROUP_TYPES = ["group", "supergroup"];
const chatTitle = (c) => String(c.title || [c.first_name, c.last_name].filter(Boolean).join(" ") || "").slice(0, 80) + (c.type === "private" && c.username ? ` @${c.username}` : "");

class HttpError extends Error {
  constructor(status, code, extra = {}) { super(code); this.status = status; this.code = code; this.extra = extra; }
}

export function validateDoc(raw) {
  for (const k of Object.keys(raw)) if (!FIELDS.includes(k)) return { error: `field_${k.slice(0, 30)}` };
  const v = Object.fromEntries(FIELDS.map((k) => [k, String(raw[k] ?? "").trim()]));
  const amount = Number(v.amount);
  const checks = [
    ["source_guid", GUID_RE.test(v.source_guid)],
    ["doc_type", Object.hasOwn(DOC_LABELS, v.doc_type)],
    ["doc_no", /^((R|P)\.V )?\d{1,9}$/.test(v.doc_no)],
    ["doc_date", DATE_RE.test(v.doc_date)],
    ["customer_name", v.customer_name.length > 0 && v.customer_name.length <= 200],
    ["amount", v.amount !== "" && Number.isFinite(amount) && amount > 0],
    ["currency", ["USD", "SYP"].includes(v.currency)],
    ["whole", ["0", "1"].includes(v.whole)],
    ["content_hash", /^[0-9a-f]{64}$/.test(v.content_hash)],
    ["voucher_created_at", INSTANT_RE.test(v.voucher_created_at)],
  ];
  const bad = checks.find(([, ok]) => !ok);
  if (bad) return { error: bad[0] };
  return { value: { ...v, amount, whole: v.whole === "1" } };
}

// المبلغ كما يطبعه الـPDF نفسه: دولار الزبون بلا كسور (whole من العامل، بقاعدة القالب)، وغيره بمنزلتين.
export function amountText(v) {
  const text = v.whole && v.currency === "USD" ? globalThis.ozkCustomerUsdMoney.format(v.amount, "0")
    : v.amount.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  return v.currency === "USD" ? `\u2066$ ${text}\u2069` : `\u2066${text}\u2069 ل.س`;
}

export function buildCaption(v, { revision = false } = {}) {
  const f = globalThis.ozkTelegramFormat;
  const R = "\u200F";
  const label = DOC_LABELS[v.doc_type];
  const fem = FEMININE.has(v.doc_type);
  const lines = [
    `${revision ? "✏️" : "📄"} ${label}${revision ? (fem ? " معدّلة" : " معدّل") : ""} رقم \u2066${v.doc_no}\u2069`,
    `الزبون: ${f.name(v.customer_name)}`,
    `التاريخ: \u2066${v.doc_date}\u2069`,
    `المبلغ: ${amountText(v)}`,
  ];
  if (revision) lines.push(`تحل محل ${fem ? "الفاتورة السابقة" : v.doc_type === "sale_return" ? "المرتجع السابق" : "السند السابق"} بالرقم نفسه.`);
  lines.push("OZK TOBACCO");
  return lines.map((l) => R + l).join("\n");
}

export function buildVoidCaption(r, reason = "cancelled") {
  if (reason === "edited") return `\u200F⛔ نسخة قديمة قبل التعديل: ${DOC_LABELS[r.doc_type]} رقم \u2066${r.doc_no}\u2069 — لا تحوّل هذه الرسالة. النسخة المعدّلة تصل برسالة مستقلة.`;
  return `\u200F⛔ ${DOC_LABELS[r.doc_type]} رقم \u2066${r.doc_no}\u2069 ${FEMININE.has(r.doc_type) ? "ملغاة" : "ملغى"} — لا تحوّل هذا الملف.`;
}

export function buildVoidNotice(r, reason, outcome) {
  const f = globalThis.ozkTelegramFormat;
  const doc = `${DOC_LABELS[r.doc_type]} رقم \u2066${r.doc_no}\u2069 — ${f.name(r.customer_name)}`;
  const lines = [`⛔ ${reason === "cancelled" ? "أُلغي" : "تعدّل"}: ${doc}`];
  if (outcome === "unverifiable") lines.push("تعذّر حذف نسخته القديمة من المحادثة: لا تحوّلها.");
  lines.push(reason === "cancelled" ? "إن كنت قد حوّلته إلى الزبون فأبلغه بالإلغاء." : "إن كنت قد حوّلت النسخة القديمة فأرسل للزبون المعدّلة.");
  return lines.map((l) => `\u200F${l}`).join("\n");
}

// «سند قبض RV 255 - اسم الزبون - 26-12-2026.pdf»: مسافات عادية، بلا محارف اتجاه غير مرئية ولا رموز يرفضها نظام ملفات.
// الاسم يصل إلى تيليغرام كما هو؛ تغيّره عند المشاركة من Android يقع داخل التطبيق (docs/ai/topics/staff-bot.md).
// النسخة المعدّلة تحمل لاحقة بوقت إرسالها (دمشق): الأسماء المتطابقة في محادثة واحدة تجعل تيليغرام Android يفتح أو يشارك الملف
// القديم المحفوظ على الهاتف بدل الجديد (حادثة 7337، 2026-12-28). اليوم يُذكر حين يختلف عن تاريخ المستند.
const damascus = new Intl.DateTimeFormat("en-GB", { timeZone: "Asia/Damascus", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function revisionTag(v, at) {
  const p = Object.fromEntries(damascus.formatToParts(at).map((x) => [x.type, x.value]));
  const day = `${p.year}-${p.month}-${p.day}` === v.doc_date ? "" : `${p.day}-${p.month} `;
  return ` - ${FEMININE.has(v.doc_type) ? "معدّلة" : "معدّل"} ${day}${p.hour}.${p.minute}`;
}

export function fileName(v, { revision = false, at = Date.now() } = {}) {
  const clean = (t) => t.replace(/[\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, "").replace(/[\\/:*?"<>|\s\u0000-\u001f\u007f]+/g, " ").trim();
  const customer = [...clean(v.customer_name)].slice(0, 60).join("").trim();
  const date = v.doc_date.split("-").reverse().join("-");
  return `${DOC_LABELS[v.doc_type]} ${v.doc_no.replace(".V ", "V ")} - ${customer} - ${date}${revision ? revisionTag(v, at) : ""}.pdf`;
}

export function createStaffBot({ env, fetchImpl, log = () => {}, now = () => Date.now(), sleep = (ms) => new Promise((r) => setTimeout(r, ms)) }) {
  const supa = env("SUPABASE_URL") || "";
  const service = env("SUPABASE_SERVICE_ROLE_KEY") || "";

  // لا بديل من أسرار بوت الإدارة: غياب أي قيمة = رفض.
  function config({ needChat = true } = {}) {
    const token = String(env("STAFF_TELEGRAM_BOT_TOKEN") || "").trim();
    const chat = String(env("STAFF_TELEGRAM_CHAT_ID") || "").trim();
    if (!/^\d{5,15}:[A-Za-z0-9_-]{30,60}$/.test(token)) throw new HttpError(503, "staff_token_missing");
    const owner = String(env("TELEGRAM_BOT_TOKEN") || "").trim();
    if (owner && owner.split(":")[0] === token.split(":")[0]) throw new HttpError(503, "staff_token_is_owner_bot");
    if (needChat && !chat) throw new HttpError(503, "staff_chat_missing");
    if (chat && !CHAT_ID_RE.test(chat)) throw new HttpError(503, "staff_chat_invalid");
    return { token, chat };
  }

  async function rpc(name, args) {
    const res = await fetchImpl(`${supa}/rest/v1/rpc/${name}`, {
      method: "POST",
      headers: { apikey: service, Authorization: `Bearer ${service}`, "Content-Type": "application/json", "Accept-Profile": "public", "Content-Profile": "public" },
      body: JSON.stringify(args),
    });
    if (!res.ok) throw new HttpError(502, res.status === 404 ? "migration_63_missing" : `rpc_${name}_${res.status}`);
    return res.status === 204 ? null : res.json();
  }

  // ok | rejected (تيليغرام رفض صراحةً: لم يُنفَّذ) | unknown (انقطاع أو ردّ غير مقروء: قد يكون نُفّذ).
  async function telegram(token, method, body) {
    let res;
    try {
      const init = body instanceof FormData ? { body } : { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) };
      res = await fetchImpl(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", ...init, signal: AbortSignal.timeout(TELEGRAM_TIMEOUT_MS) });
    } catch {
      return { outcome: "unknown", error: `${method}_network` };
    }
    const data = await res.json().catch(() => null);
    if (data && data.ok === true) return { outcome: "ok", result: data.result };
    if (data && data.ok === false) return { outcome: "rejected", ...classify(method, res.status, data) };
    return { outcome: "unknown", error: `${method}_${res.status}_unreadable` };
  }

  // نص تيليغرام يُستعمل للتصنيف وحده ولا يخرج من هنا.
  function classify(method, status, data) {
    const d = String(data.description || "").toLowerCase();
    const p = data.parameters || {};
    if (p.migrate_to_chat_id) return { error: "chat_migrated", migratedTo: String(p.migrate_to_chat_id) };
    if (status === 429) return { error: "rate_limited", retryAfter: Math.min(Math.max(Number(p.retry_after) || 30, 1), 3600) };
    if (status === 401 || status === 404) return { error: "bad_token" };
    if (status === 403) return { error: "bot_not_in_group" };
    if (d.includes("chat not found")) return { error: "chat_not_found" };
    if (d.includes("message to delete not found") || d.includes("message to edit not found")) return { error: "message_gone" };
    if (d.includes("message is not modified")) return { error: "not_modified" };
    return { error: `${method}_${status}` };
  }

  // التسجيل يُعاد 3 مرات؛ فشله الكامل يترك الحجز sending فيصير unknown بعد المهلة: لا إرسال ثانٍ في كل الأحوال.
  async function record(name, args) {
    for (let i = 1; i <= 3; i++) {
      try { return await rpc(name, args); } catch (err) {
        if (i === 3) { log(`${name} not recorded: ${err.code}`); return null; }
        await sleep(400 * i);
      }
    }
    return null;
  }

  async function handleSend(req) {
    const form = await req.formData().catch(() => null);
    if (!form) throw new HttpError(400, "form");
    const raw = {};
    let file = null;
    for (const [k, v] of form.entries()) { if (typeof v === "string") raw[k] = v; else if (k === "file") file = v; }
    const checked = validateDoc(raw);
    if (checked.error) throw new HttpError(400, checked.error);
    const v = checked.value;
    if (!file || file.size <= 0 || file.size > MAX_PDF_BYTES) throw new HttpError(400, "file");
    const bytes = new Uint8Array(await file.arrayBuffer());
    if (!isPdfBytes(bytes)) throw new HttpError(400, "file_type");
    const { token, chat } = config(); // قبل الحجز: إعداد ناقص لا يترك حجزاً بلا محاولة

    const { whole, ...doc } = v; // eslint-disable-line no-unused-vars
    const claim = await rpc("staff_bot_claim", { p: doc });
    if (claim.status !== "claimed") return { status: claim.status, message_id: claim.message_id ?? null };

    const out = new FormData();
    out.append("chat_id", chat);
    const revision = claim.revision === true;
    out.append("caption", buildCaption(v, { revision }));
    out.append("document", new Blob([bytes], { type: "application/pdf" }), fileName(v, { revision, at: now() }));
    const sent = await telegram(token, "sendDocument", out);
    const finish = (outcome, messageId, error) => record("staff_bot_finish", { p_id: claim.id, p_token: claim.token, p_outcome: outcome, p_message_id: messageId, p_error: error });
    if (sent.outcome === "rejected") {
      await finish("failed", null, sent.error);
      return { status: "failed", error: sent.error, retry_after: sent.retryAfter ?? null };
    }
    const messageId = sent.outcome === "ok" && sent.result ? Number(sent.result.message_id) : NaN;
    if (!Number.isInteger(messageId)) {
      await finish("unknown", null, sent.error || "no_message_id");
      return { status: "unknown" };
    }
    await finish("sent", messageId, null);
    return { status: "sent", message_id: messageId };
  }

  // رسالة لا تقبل الحذف (أقدم من 48 ساعة): يُستبدل ملفها نفسه بملف نصي قصير فلا يبقى PDF خاطئ يُحوَّل، وإلا وصفها وحده.
  async function neutralize(token, chat, r, reason) {
    const caption = buildVoidCaption(r, reason);
    const form = new FormData();
    form.append("chat_id", chat);
    form.append("message_id", String(r.message_id));
    form.append("media", JSON.stringify({ type: "document", media: "attach://notice", caption }));
    form.append("notice", new Blob([`\ufeff${caption}\n`], { type: "text/plain" }), `لا تحوّل - ${DOC_LABELS[r.doc_type]} ${r.doc_no.replace(".V ", "V ")}.txt`);
    const swap = await telegram(token, "editMessageMedia", form);
    if (swap.outcome !== "rejected" || ["message_gone", "rate_limited"].includes(swap.error)) return swap;
    const mark = await telegram(token, "editMessageCaption", { chat_id: chat, message_id: r.message_id, caption });
    return mark.outcome === "ok" || mark.error === "not_modified" ? { outcome: "ok", fileKept: true } : mark;
  }

  async function handleVoid(req) {
    const b = await req.json().catch(() => null);
    if (!b || !GUID_RE.test(String(b.source_guid)) || !["edited", "cancelled"].includes(b.reason)) throw new HttpError(400, "void_request");
    const { token, chat } = config();
    const r = await rpc("staff_bot_void_begin", { p_source_guid: b.source_guid, p_reason: b.reason });
    if (r.status !== "ready") return { status: r.status };
    let state = "unverifiable"; // بلا message_id (نتيجة إرسال مجهولة): لا رسالة معروفة تُحذف ⇒ تنبيه
    let error = null;
    let transient = null;
    if (r.message_id) {
      const del = await telegram(token, "deleteMessage", { chat_id: chat, message_id: r.message_id });
      if (del.outcome === "ok" || del.error === "message_gone") state = "deleted";
      else if (del.outcome === "unknown" || ["rate_limited", "bad_token", "bot_not_in_group", "chat_not_found", "chat_migrated"].includes(del.error)) transient = del;
      else {
        const mark = await neutralize(token, chat, r, b.reason);
        if (mark.outcome === "ok") { state = "marked"; error = mark.fileKept ? "file_kept" : null; }
        else if (mark.error === "message_gone") state = "deleted";
        else if (mark.outcome === "unknown" || mark.error === "rate_limited") transient = mark;
        else error = mark.error;
      }
    }
    if (transient) {
      await record("staff_bot_void_finish", { p_id: r.id, p_token: r.token, p_state: "failed", p_error: transient.error });
      return { status: "failed", error: transient.error, retry_after: transient.retryAfter ?? null };
    }
    const done = await record("staff_bot_void_finish", { p_id: r.id, p_token: r.token, p_state: state, p_error: error });
    if (!done || !done.ok) return { status: "failed", error: "void_not_recorded" };
    if (done.notice) {
      const n = await telegram(token, "sendMessage", { chat_id: chat, text: buildVoidNotice(r, b.reason, state) });
      if (n.outcome !== "ok") await record("staff_bot_log", { p_event: "notice_failed", p_delivery: r.id, p_detail: n.error || "" });
    }
    return { status: "voided", state };
  }

  async function handleSync(req) {
    const b = await req.json().catch(() => null);
    if (!b || typeof b !== "object") throw new HttpError(400, "sync_request");
    const { token } = config(); // إعداد ناقص يظهر للعامل قبل أي مستند
    void token;
    return { status: "ok", settings: await rpc("staff_bot_sync", { p: b }) };
  }

  async function requireOwner(req) {
    const auth = req.headers.get("authorization") || "";
    if (!auth.startsWith("Bearer ")) throw new HttpError(401, "unauthorized");
    const res = await fetchImpl(`${supa}/auth/v1/user`, { headers: { apikey: service, Authorization: auth } });
    if (!res.ok) throw new HttpError(401, "unauthorized");
    const user = await res.json();
    // app_metadata وحده: user_metadata يعدّله المستخدم بنفسه.
    if (!user || !user.id || String((user.app_metadata || {}).role || "").toLowerCase() !== "owner") throw new HttpError(403, "owner_only");
  }

  async function handleTestConnection() {
    const { token, chat } = config({ needChat: false });
    const me = await telegram(token, "getMe");
    if (me.outcome !== "ok") return { status: "failed", step: "bot", error: me.error };
    const bot = `@${me.result.username}`;
    if (!chat) {
      // مرة الإعداد الأولى: المحادثات التي وصل منها حدث، كي لا يضع أحد التوكن في رابط متصفح.
      const up = await telegram(token, "getUpdates", { timeout: 0, allowed_updates: ["message", "my_chat_member"] });
      const chats = new Map();
      for (const u of up.outcome === "ok" && Array.isArray(up.result) ? up.result : []) {
        const c = ((u.message || u.my_chat_member) || {}).chat;
        if (c && (c.type === "private" || GROUP_TYPES.includes(c.type))) chats.set(String(c.id), { id: String(c.id), kind: c.type === "private" ? "private" : "group", title: chatTitle(c) });
      }
      return { status: "needs_chat", bot, chats: [...chats.values()] };
    }
    const info = await telegram(token, "getChat", { chat_id: chat });
    if (info.outcome !== "ok") return { status: "failed", step: "chat", bot, error: info.error, migrated_to: info.migratedTo ?? null };
    // المحادثة الخاصة: البوت يحذف رسائله فيها بلا صلاحية، فلا عضوية تُفحص.
    if (info.result.type === "private") return { status: "ok", bot, kind: "private", chat: chatTitle(info.result), can_delete: true, protected_content: info.result.has_protected_content === true };
    if (!GROUP_TYPES.includes(info.result.type)) return { status: "failed", step: "chat", bot, error: "bad_chat_type" };
    const member = await telegram(token, "getChatMember", { chat_id: chat, user_id: me.result.id });
    const m = member.outcome === "ok" ? member.result : {};
    return {
      status: "ok", bot, kind: "group", chat: chatTitle(info.result), private_group: !info.result.username,
      can_delete: m.status === "administrator" && m.can_delete_messages === true, protected_content: info.result.has_protected_content === true,
    };
  }

  async function handleTestSend() {
    const { token, chat } = config();
    const r = await telegram(token, "sendMessage", { chat_id: chat, text: "\u200F✅ رسالة تجريبية من بوت الموظفين OZK STAFF. لا تحتاج أي إجراء." });
    await record("staff_bot_log", { p_event: r.outcome === "ok" ? "test_ok" : "test_failed", p_delivery: null, p_detail: r.error || null });
    return r.outcome === "ok" ? { status: "ok" } : { status: "failed", error: r.error };
  }

  const WORKER = { sync: handleSync, send: handleSend, void: handleVoid };
  const OWNER = { "test-connection": handleTestConnection, "test-send": handleTestSend };

  return async function handle(req) {
    try {
      if (req.method !== "POST") throw new HttpError(405, "method");
      const route = new URL(req.url).pathname.split("/").filter(Boolean).pop();
      let body;
      if (Object.hasOwn(WORKER, route)) {
        const secret = String(env("STAFF_BOT_SECRET") || "");
        if (secret.length < 32 || !timingSafeEqualText(req.headers.get("x-ozk-staff-secret"), secret)) throw new HttpError(401, "unauthorized");
        body = await WORKER[route](req);
      } else if (Object.hasOwn(OWNER, route)) {
        await requireOwner(req);
        body = await OWNER[route](req);
      } else throw new HttpError(404, "route");
      return { status: 200, body: { ok: true, ...body } };
    } catch (err) {
      const known = err instanceof HttpError;
      log(`staff-voucher-notify: ${known ? err.code : "internal"}`);
      return { status: known ? err.status : 500, body: { ok: false, error: known ? err.code : "internal" } };
    }
  };
}
