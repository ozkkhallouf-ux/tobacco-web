import "jsr:@supabase/functions-js/edge-runtime.d.ts";
import { GROK_URL, buildGrokRequestBody, parseGrokOutput } from "./grok-ask.mjs";
import { profitDisplayState, frozenProfitText, PROFIT_PENDING_TEXT } from "../_shared/daily-profit-source.mjs";
import "../_shared/customer-usd-money.js";
import {
  cashboxText, damascusTime, dailySalesSeries, debtorSummary, debtsText, debtText, isCustomer, isSypAccount, itemSalesText, paymentAmountText,
  priceSyncText, quantitiesText, salesText, sourceLine, sypBalanceLine, syncState, systemStatusText, unavailableText,
} from "./edari-reports.mjs";

const SUPA_URL = Deno.env.get("SUPABASE_URL") ?? "";
const SERVICE_KEY = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY") ?? "";
const TZ_OFFSET_HOURS = 3; // Asia/Damascus (UTC+3)
const PROFILE = "public"; // PostgREST default schema here is "api"; our tables live in public

// ============================================================
// أنواع صفوف JSON (بدل any)
// صفوف Supabase REST بتتغيّر أعمدتها حسب `select` بكل استعلام، فالحقول
// كلها اختيارية والفهرس المفتوح بيستوعب أي عمود إضافي بدون فقدان الأمان
// النوعي على الأعمدة المعروفة.
// ============================================================
type Row = {
  item_name?: string;
  item_key?: string;
  sale_price?: number;
  unit1_name?: string;
  unit1_price?: number;
  unit2_name?: string;
  unit2_price?: number;
  unit2_factor?: number;
  stock_qty?: number;
  _priceVariants?: number[];
  created_at?: string;
  sale_date?: string;
  source?: string;
  bill_type?: string;
  qty?: number;
  unit_price?: number;
  line_total?: number;
  total_sales?: number;
  [column: string]: unknown;
};

// الحدّ الأدنى من بنية تحديث تيليغرام يلي بيستعملها هالبوت فعلياً
type TgUser = { id?: number };
type TgChat = { id: number };
type TgMessage = {
  message_id?: number;
  chat?: TgChat;
  from?: TgUser;
  text?: string;
  voice?: { file_id?: string };
};
type TgCallbackQuery = { id?: string; data?: string; from?: TgUser; message?: TgMessage };
type TelegramUpdate = {
  callback_query?: TgCallbackQuery;
  message?: TgMessage;
  edited_message?: TgMessage;
};

const WELCOME = `أهلاً 👋 أنا مساعدك الشخصي.

💳 أرصدة الزبائن:
• رصيد حسن عباس
• كشف حساب حسن عباس

📦 اللائحة والمخزون:
• سعر <اسم المادة>
• فحص الأسعار
• حالة النظام
• شو ناقص
• الديون
• مبيعات اليوم
• ربح اليوم
• دفعات اليوم
• حركة الصندوق
• رسم المبيعات

🤖 اسأل أي سؤال عن العمل:
• اسأل مين أكثر زبون مديون؟
• أو اكتب سؤالك مباشرة بدون "اسأل" — أي رسالة ما بتنعرف كأمر أو تذكير بترد عليها بالذكاء الاصطناعي تلقائياً
• أو ابعت رسالة صوتية — بتتفرّغ لنص بعدين بينفهم نفس الرسالة المكتوبة

⚙️ إعدادات:
• حد التنبيه 30

🔔 التذكيرات:
• ذكّرني دقّ لأبو أحمد الساعة 5 العصر
• ذكّرني بعد 20 دقيقة احكي مع المورّد

اكتب "القائمة" أو /menu للأزرار السريعة 👇`;

const MENU_KEYBOARD = {
  inline_keyboard: [
    [{ text: "📊 مبيعات اليوم", callback_data: "sales" }, { text: "🧮 ربح اليوم", callback_data: "profit" }],
    [{ text: "💵 دفعات وصناديق اليوم", callback_data: "daily_cash" }],
    [{ text: "⚠️ شو ناقص", callback_data: "low" }],
    [{ text: "💰 الديون", callback_data: "debts" }, { text: "📈 رسم المبيعات", callback_data: "chart" }],
    [{ text: "🔄 فحص الأسعار", callback_data: "price_sync" }],
    [{ text: "🩺 حالة النظام", callback_data: "system_status" }],
    [{ text: "❓ مساعدة", callback_data: "help" }],
  ],
};

let lastDiag: Record<string, unknown> = {};
let cachedSecrets: { token: string; webhook_secret: string } | null = null;
async function getSecrets() {
  if (cachedSecrets) return cachedSecrets;
  // أولاً: أسرار Edge Function (Deno.env) إن ضُبطت — ثم fallback لجدول app_secrets
  const envTok = Deno.env.get("TELEGRAM_BOT_TOKEN");
  const envSec = Deno.env.get("TELEGRAM_WEBHOOK_SECRET");
  if (envTok && envSec) {
    cachedSecrets = { token: envTok, webhook_secret: envSec };
    return cachedSecrets;
  }
  const res = await fetch(`${SUPA_URL}/rest/v1/app_secrets?select=name,value`, {
    headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Accept-Profile": PROFILE },
  });
  const rows = await res.json().catch(() => null) as Array<{ name: string; value: string }> | null;
  const map: Record<string, string> = {};
  if (Array.isArray(rows)) for (const r of rows) map[r.name] = r.value;
  lastDiag = { status: res.status, rows: Array.isArray(rows) ? rows.length : typeof rows };
  if (map.telegram_bot_token && map.telegram_webhook_secret) {
    cachedSecrets = { token: map.telegram_bot_token, webhook_secret: map.telegram_webhook_secret };
    return cachedSecrets;
  }
  throw new Error("secrets_load_failed");
}

async function restGet(path: string) {
  const res = await fetch(`${SUPA_URL}/rest/v1/${path}`, { headers: { apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Accept-Profile": PROFILE } });
  if (!res.ok) throw new Error(`rest_get_failed_${res.status}`);
  return res.json();
}
async function restPost(path: string, body: unknown, prefer?: string) {
  const headers: Record<string, string> = { "Content-Type": "application/json", apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Profile": PROFILE };
  if (prefer) headers["Prefer"] = prefer;
  return fetch(`${SUPA_URL}/rest/v1/${path}`, { method: "POST", headers, body: JSON.stringify(body) });
}
async function restPatch(path: string, body: unknown) {
  const headers: Record<string, string> = { "Content-Type": "application/json", apikey: SERVICE_KEY, Authorization: `Bearer ${SERVICE_KEY}`, "Content-Profile": PROFILE, Prefer: "return=minimal" };
  return fetch(`${SUPA_URL}/rest/v1/${path}`, { method: "PATCH", headers, body: JSON.stringify(body) });
}
async function tg(method: string, payload: unknown) {
  const { token } = await getSecrets();
  await fetch(`https://api.telegram.org/bot${token}/${method}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
}
async function getOwner(): Promise<number | null> {
  const rows = await restGet(`bot_config?key=eq.owner_chat_id&select=value`);
  // فشل الاستعلام ≠ "لا يوجد مالك" — نرمي خطأ كي لا يُفتح البوت لمرسل عشوائي (fail-closed)
  if (!Array.isArray(rows)) throw new Error("owner_lookup_failed");
  if (rows.length) return Number(rows[0].value);
  return null; // لا يوجد مالك فعلاً — أول محادثة تُسجَّل مالكاً (bootstrap)
}
async function setOwner(chatId: number) {
  await restPost(`bot_config`, { key: "owner_chat_id", value: String(chatId) }, "resolution=merge-duplicates");
}

function normalizeDigits(s: string) {
  const map: Record<string, string> = { "٠":"0","١":"1","٢":"2","٣":"3","٤":"4","٥":"5","٦":"6","٧":"7","٨":"8","٩":"9","۰":"0","۱":"1","۲":"2","۳":"3","۴":"4","۵":"5","۶":"6","۷":"7","۸":"8","۹":"9" };
  return s.replace(/[٠-٩۰-۹]/g, (d) => map[d] || d);
}
function localNow() { return new Date(Date.now() + TZ_OFFSET_HOURS * 3600000); }
function localToUtc(d: Date) { return new Date(d.getTime() - TZ_OFFSET_HOURS * 3600000); }
function localDateIso() { return localNow().toISOString().slice(0, 10); }

// ============================================================
// استعلامات الزبائن: رصيد / كشف حساب
// ============================================================
function normalizeArabic(s: string): string {
  return normalizeDigits(s)
    .replace(/[ً-ْٰـ]/g, "") // تشكيل + تطويل
    .replace(/[أإآٱ]/g, "ا")
    .replace(/ى/g, "ي")
    .replace(/ة/g, "ه")
    .replace(/[؟?!.،,:;"'\/\\-]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}
const LEAD_FILLERS = ["الزبون", "الزبونه", "العميل", "العميله", "حساب", "تبع", "عند", "ل", "لل", "الى", "إلى", "عن", "مال"];
const TAIL_FILLERS = ["لي", "الي", "يظهره", "اظهره", "ارسله", "ابعته", "لو", "سمحت", "فضلك", "من", "رجاء", "بليز", "الان", "هلق", "هلا"];
function cleanCustomerName(raw: string): string {
  let words = raw.split(" ").filter(Boolean);
  while (words.length && LEAD_FILLERS.includes(words[0])) words.shift();
  while (words.length && TAIL_FILLERS.includes(words[words.length - 1])) words.pop();
  return words.join(" ").trim();
}
function extractCustomerQuery(text: string): { kind: "balance" | "statement"; name: string } | null {
  const t = normalizeArabic(text);
  // كشف حساب أولاً (أكثر تحديداً)
  let m = t.match(/(?:كشف\s+حساب|كشف|حركه\s+حساب|حركات\s+حساب|حركات)\s+(.+)$/);
  if (m && /كشف|حرك/.test(t)) {
    const name = cleanCustomerName(m[1]);
    if (name.length >= 2) return { kind: "statement", name };
  }
  // رصيد
  m = t.match(/رصيد\s+(.+)$/);
  if (m) {
    const name = cleanCustomerName(m[1]);
    if (name.length >= 2) return { kind: "balance", name };
  }
  return null;
}

type CustomerEntry = {
  key?: string; name?: string; balance?: number; creditLimit?: number; remainingLimit?: number;
  lastPaymentDate?: string;
  accountCurrencyIsBase?: boolean; balanceAccountCcy?: number | null; accountClass?: string; isSupplier?: boolean;
  recentPayments?: { date?: string; amount?: number; notes?: string }[];
  recentMovements?: { date?: string; debit?: number; credit?: number; notes?: string }[];
};

type DailyPayment = { customer?: string; amount?: number; paid?: number; notes?: string; number?: number; currency?: string; amountOriginal?: number | null };
type DailyCashbox = {
  code?: string; name?: string; currency?: string; rateToUsd?: number;
  opening?: number; incoming?: number; outgoing?: number; closing?: number;
  externalIncoming?: number; externalOutgoing?: number; transferIn?: number; transferOut?: number;
  entries?: number;
  native?: { opening?: number; incoming?: number; outgoing?: number; closing?: number } | null;
};
type DailyMovementPayload = {
  provider?: string; sales?: Row[];
  date?: string; generatedAt?: string;
  payments?: DailyPayment[];
  usdPayments?: DailyPayment[];
  paymentSummary?: { count?: number; totalUsd?: number };
  cashboxes?: DailyCashbox[];
};

type SyncState = { at: number | null; ageMinutes: number; fresh: boolean };
type SyncRow = { domain?: string; connection?: string; last_sync_at?: string };

// آخر مزامنة ناجحة لكل مجال من الإداري. تعذّر القراءة ⇒ [] ⇒ كل مجال «غير محدّث»، لا رجوع لمصدر آخر.
async function loadSyncRows(): Promise<SyncRow[]> {
  const rows = await restGet(`accounting_provider_status?provider=eq.edari&select=domain,provider,connection,last_sync_at`);
  return Array.isArray(rows) ? rows : [];
}

async function loadSync(domain: string): Promise<SyncState> {
  return syncState(await loadSyncRows(), domain);
}

async function loadDailyMovementReport(date = localDateIso()): Promise<{ payload: DailyMovementPayload; reportDate: string } | null> {
  const rows = await restGet(`daily_movement_reports?report_date=eq.${encodeURIComponent(date)}&payload->>provider=eq.edari&order=created_at.desc&limit=1&select=payload,report_date,created_at`);
  if (!Array.isArray(rows) || !rows.length) return null;
  return {
    payload: (rows[0].payload ?? {}) as DailyMovementPayload,
    reportDate: String(rows[0].report_date ?? date),
  };
}

async function loadBalancesReport(): Promise<{ items: CustomerEntry[]; sync: SyncState } | null> {
  const [rows, sync] = await Promise.all([
    restGet(`inventory_reports?source=eq.ameen_customer_balances&summary->>provider=eq.edari&order=created_at.desc&limit=1&select=items`),
    loadSync("receivables"),
  ]);
  if (!Array.isArray(rows) || !rows.length) return null;
  return { items: Array.isArray(rows[0].items) ? rows[0].items as CustomerEntry[] : [], sync };
}

async function loadDailyProfit(): Promise<Row | null> {
  const rows = await restGet(`inventory_reports?source=eq.ameen_daily_profit&summary->>provider=eq.edari&order=created_at.desc&limit=1&select=summary,created_at`);
  return Array.isArray(rows) && rows[0]?.summary ? rows[0].summary as Row : null;
}

function fuzzyScore(q: string, qTokens: string[], name: string, extra: string): number {
  const nName = normalizeArabic(name);
  const n = normalizeArabic(`${name} ${extra}`);
  if (!n) return 0;
  if (n === q || nName === q) return 4;
  if (nName.startsWith(q)) return 3;
  if (n.includes(q)) return 2;
  if (qTokens.length > 1 && qTokens.every((t) => n.includes(t))) return 1;
  return 0;
}

function matchCustomers(items: CustomerEntry[], query: string): CustomerEntry[] {
  const q = normalizeArabic(query);
  const qTokens = q.split(" ").filter(Boolean);
  const scored: { score: number; c: CustomerEntry }[] = [];
  for (const c of items) {
    const score = fuzzyScore(q, qTokens, c.name ?? "", c.key ?? "");
    if (score > 0) scored.push({ score, c });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.map((s) => s.c);
}

function fmtNum(x: unknown): string {
  const n = Number(x);
  if (!isFinite(n)) return "—";
  return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
}
// مبالغ بالدولار كما تصل من الإداري — لا تحويل، فقط تنسيق.
function fmtUSD(amount: unknown): string {
  const n = Number(amount);
  if (!isFinite(n)) return "—";
  return `${n.toLocaleString("en-US", { maximumFractionDigits: 2 })} $`;
}
// مبالغ الزبائن بالدولار بلا كسور (طلب عمر 2026-12-19): حذف باتجاه الصفر، بلا «.00»، بفواصل الآلاف، وما دون الدولار
// صفر. المصدر الوحيد _shared/customer-usd-money.js (نسخة src/customer-usd-money.js بايتاً ببايت). لا يُستعمل للأسعار
// ولا المبيعات والأرباح ولا الموردين ولا حسابات الليرة (تبقى على fmtUSD).
// deno-lint-ignore no-explicit-any
const customerUsd = (globalThis as any).ozkCustomerUsdMoney as { format(v: unknown, f?: string): string; truncate(v: unknown): number | null };
function fmtCustomerUSD(amount: unknown): string {
  const n = Number(amount);
  if (!isFinite(n)) return "—";
  return `${customerUsd.format(n, "0")} $`;
}
// زبون بالدولار؟ حساب الليرة (accountCurrencyIsBase === false) والمورد يبقيان على fmtUSD كما كانا.
function customerUsdApplies(c: { accountCurrencyIsBase?: boolean; accountClass?: string; isSupplier?: boolean } | null | undefined): boolean {
  if (!c) return true;
  if (c.accountCurrencyIsBase === false) return false;
  const cls = String(c.accountClass ?? "").trim();
  if (cls) return cls === "customer";
  return c.isSupplier !== true;
}
function fmtPartyUSD(c: Parameters<typeof customerUsdApplies>[0], amount: unknown): string {
  return customerUsdApplies(c) ? fmtCustomerUSD(amount) : fmtUSD(amount);
}
function fmtDate(s?: string): string {
  if (!s) return "—";
  return String(s).slice(0, 10);
}
function balanceLine(balance: number | undefined, c?: Parameters<typeof customerUsdApplies>[0]): string {
  const b = Number(balance ?? 0);
  // زبون بالدولار: ما دون الدولار الواحد صفر (قاعدة «بلا كسور»).
  if (customerUsdApplies(c) && customerUsd.truncate(b) === 0) return "صفر ✅";
  if (b > 0) return `${fmtPartyUSD(c, b)} — عليه (مدين) 🔴`;
  if (b < 0) return `${fmtPartyUSD(c, Math.abs(b))} — له (دائن) 🟢`;
  return "صفر ✅";
}

// حساب الليرة برصيده بالليرة كما هو في الإداري؛ غيره كما كان.
function accountBalanceLine(c: CustomerEntry): string {
  return isSypAccount(c) ? sypBalanceLine(c) : balanceLine(c.balance, c);
}
// دفعات وحركات حساب الليرة تصل من الناشر بمعادلها بالدولار وحده، فتُذكر صراحة «ما يعادل».
function movementAmount(c: CustomerEntry, amount: unknown): string {
  return `${isSypAccount(c) ? "ما يعادل " : ""}${fmtPartyUSD(c, amount)}`;
}

function buildBalanceReply(c: CustomerEntry, sync: SyncState): string {
  if (!sync.fresh) return `💳 رصيد: ${c.name ?? c.key}\n${unavailableText(sync)}`;
  let msg = `💳 رصيد: ${c.name ?? c.key}\n`;
  msg += `الرصيد: ${accountBalanceLine(c)}\n`;
  if (Number(c.creditLimit ?? 0) > 0) {
    msg += `حد الائتمان: ${fmtPartyUSD(c, c.creditLimit)}\n`;
    msg += `المتبقي من الحد: ${fmtPartyUSD(c, c.remainingLimit)}\n`;
  }
  const lastPay = c.recentPayments?.[0];
  if (lastPay) msg += `آخر دفعة: ${movementAmount(c, lastPay.amount)} بتاريخ ${fmtDate(lastPay.date)}\n`;
  msg += `\n${sourceLine(sync)}`;
  return msg;
}

function buildStatementReply(c: CustomerEntry, sync: SyncState): string {
  if (!sync.fresh) return `📋 كشف حساب: ${c.name ?? c.key}\n${unavailableText(sync)}`;
  let msg = `📋 كشف حساب: ${c.name ?? c.key}\n`;
  msg += `الرصيد الحالي: ${accountBalanceLine(c)}\n`;
  const movs = (c.recentMovements ?? []).slice(0, 10);
  if (movs.length) {
    msg += `\n🔄 آخر الحركات:\n`;
    for (const m of movs) {
      const debit = Number(m.debit ?? 0);
      const credit = Number(m.credit ?? 0);
      let line = `• ${fmtDate(m.date)} — `;
      if (debit > 0) line += `مدين ${movementAmount(c, debit)}`;
      else if (credit > 0) line += `دائن ${movementAmount(c, credit)}`;
      else line += `0`;
      if (m.notes) line += ` (${String(m.notes).slice(0, 40)})`;
      msg += line + "\n";
    }
  } else {
    msg += `\nلا توجد حركات حديثة مسجّلة.\n`;
  }
  const pays = (c.recentPayments ?? []).slice(0, 5);
  if (pays.length) {
    msg += `\n💵 آخر الدفعات:\n`;
    for (const p of pays) {
      msg += `• ${fmtDate(p.date)} — ${movementAmount(c, p.amount)}${p.notes ? ` (${String(p.notes).slice(0, 40)})` : ""}\n`;
    }
  }
  msg += `\n${sourceLine(sync)}`;
  return msg;
}

async function handleCustomerQuery(chatId: number, kind: "balance" | "statement", name: string): Promise<void> {
  const report = await loadBalancesReport();
  if (!report || !report.items.length) {
    await tg("sendMessage", { chat_id: chatId, text: "ما في بيانات أرصدة من الإداري حالياً 😕" });
    return;
  }
  const matches = matchCustomers(report.items, name);
  if (!matches.length) {
    await tg("sendMessage", { chat_id: chatId, text: `ما لقيت زبون باسم «${name}» 🔍\nجرّب جزء من الاسم، مثلاً الاسم الأول أو اسم المنطقة.` });
    return;
  }
  if (matches.length === 1) {
    const c = matches[0];
    const text = kind === "balance" ? buildBalanceReply(c, report.sync) : buildStatementReply(c, report.sync);
    await tg("sendMessage", { chat_id: chatId, text });
    return;
  }
  if (kind === "balance" && matches.length <= 5) {
    // عدة نتائج للرصيد: اعرضها كلها باختصار + أزرار لكشف الحساب
    let msg = `🔍 لقيت ${matches.length} زبائن مطابقين:\n\n`;
    if (report.sync.fresh) for (const c of matches) msg += `• ${c.name ?? c.key}: ${accountBalanceLine(c)}\n`;
    msg += `\n${report.sync.fresh ? sourceLine(report.sync) : unavailableText(report.sync)}`;
    await tg("sendMessage", { chat_id: chatId, text: msg });
    return;
  }
  if (matches.length > 5) {
    let msg = `في ${matches.length} زبون مطابق لـ«${name}» — حدّد أكثر 🙏\nأقرب النتائج:\n`;
    for (const c of matches.slice(0, 5)) msg += `• ${c.name ?? c.key}\n`;
    await tg("sendMessage", { chat_id: chatId, text: msg });
    return;
  }
  // كشف حساب مع 2-5 نتائج: أزرار اختيار مباشرة (callback_data محدودة بـ64 بايت)
  const kb = matches.slice(0, 5).map((c) => [{
    text: String(c.name ?? c.key ?? "?").slice(0, 40),
    callback_data: "s|" + String(c.name ?? c.key ?? "").slice(0, 28),
  }]);
  await tg("sendMessage", {
    chat_id: chatId,
    text: `لقيت ${matches.length} زبائن مطابقين — اختار مين بدك كشفه 👇`,
    reply_markup: { inline_keyboard: kb },
  });
}

// ============================================================
// كشف حساب كملف — «كشف حساب <اسم> PDF» أو «... ملف»
//
// محاولتان سابقتان لتوليد PDF حقيقي بنص عربي فشلتا (تشكيل يدوي بجدول
// Unicode Presentation Forms، ثم الاعتماد على تخطيط fontkit الداخلي)
// — pdf-lib لا يدعم تشكيل الحروف العربية أصلاً، فطلعت النتيجة مشوّشة
// بالحالتين. الحل الحقيقي يحتاج محرك تشكيل كامل (HarfBuzz) وهذا تعقيد
// أكبر بكثير بدون طريقة للمعاينة البصرية هنا. بالاتفاق مع المستخدم:
// نُرسل ملف نصي (.txt) عادي بدلاً من PDF — مضمون 100% لأنه نص خام
// بدون أي رسم حروف يدوي، ونفس محتوى «كشف حساب» النصي العادي بالضبط.
// ============================================================
async function sendTextDocument(chatId: number, content: string, filename: string, caption: string): Promise<void> {
  const { token } = await getSecrets();
  const form = new FormData();
  form.append("chat_id", String(chatId));
  form.append("caption", caption);
  form.append("document", new Blob([content], { type: "text/plain; charset=utf-8" }), filename);
  await fetch(`https://api.telegram.org/bot${token}/sendDocument`, { method: "POST", body: form });
}

async function handleStatementFileCommand(chatId: number, name: string): Promise<void> {
  const report = await loadBalancesReport();
  if (!report || !report.items.length) {
    await tg("sendMessage", { chat_id: chatId, text: "ما في بيانات أرصدة من الإداري حالياً 😕" });
    return;
  }
  const matches = matchCustomers(report.items, name);
  if (!matches.length) {
    await tg("sendMessage", { chat_id: chatId, text: `ما لقيت زبون باسم «${name}» 🔍\nجرّب جزء من الاسم.` });
    return;
  }
  if (matches.length > 1) {
    let msg = `في ${matches.length} زبون مطابق لـ«${name}» — حدّد أكثر 🙏\nأقرب النتائج:\n`;
    for (const m of matches.slice(0, 5)) msg += `• ${m.name ?? m.key}\n`;
    await tg("sendMessage", { chat_id: chatId, text: msg });
    return;
  }
  try {
    const c = matches[0];
    const content = buildStatementReply(c, report.sync);
    await sendTextDocument(
      chatId,
      content,
      `kashf-hisab-${Date.now()}.txt`,
      `كشف حساب: ${c.name ?? c.key}`,
    );
  } catch (e) {
    await tg("sendMessage", {
      chat_id: chatId,
      text: `صار خطأ وأنا عم سوّي الملف 😕\n(${String(e).slice(0, 150)})\nجرّب «كشف حساب» بدون ملف لحتى تشوف البيانات نصياً.`,
    });
  }
}

// يفحص وجود كلمة "PDF" أو "ملف" بآخر الرسالة، ويشيلها من النص قبل باقي التحليل
function stripPdfTrigger(raw: string): { wantPdf: boolean; text: string } {
  const m = raw.match(/\s+(pdf|ملف)\s*$/i);
  if (m) return { wantPdf: true, text: raw.slice(0, m.index).trim() };
  return { wantPdf: false, text: raw };
}

// ============================================================
// أوامر الاستعلام: مبيعات / نواقص / ديون / سعر / حد التنبيه
// ============================================================
async function getThreshold(): Promise<number> {
  try {
    const rows = await restGet(`bot_config?key=eq.low_stock_threshold&select=value`);
    if (Array.isArray(rows) && rows.length) {
      const n = Number(rows[0].value);
      if (isFinite(n) && n > 0) return n;
    }
  } catch { /* نستخدم الافتراضي */ }
  return 50;
}

async function sendMenu(chatId: number) {
  await tg("sendMessage", {
    chat_id: chatId,
    text: `شو حابب تشوف؟ 👇

وفيك تكتب مباشرة:
• رصيد <اسم الزبون>
• كشف حساب <اسم الزبون>
• سعر <اسم المادة>
• فحص الأسعار
• حالة النظام
• حد التنبيه <رقم>
• اسأل <أي سؤال عن العمل>`,
    reply_markup: MENU_KEYBOARD,
  });
}

async function handleSales(chatId: number) {
  const [summary, sync] = await Promise.all([loadDailyProfit(), loadSync("reports_profit")]);
  await tg("sendMessage", { chat_id: chatId, text: salesText(summary, localDateIso(), sync) });
}

// يحوّل كمية المخزون (بالوحدة الأولى) إلى نص بالوحدة الثانية (الكرتونة) إن أمكن
function stockInCartons(r: Row): string {
  const qty = Number(r.stock_qty ?? 0);
  const factor = Number(r.unit2_factor ?? 0);
  const unit2 = r.unit2_name || "كرتونة";
  if (factor > 0) {
    const cartons = qty / factor;
    return `${fmtNum(cartons)} ${unit2}`;
  }
  // ما في عامل تحويل معروف — نعرض الكمية الأصلية مع اسم وحدتها
  const unit1 = r.unit1_name || "وحدة";
  return `${fmtNum(qty)} ${unit1}`;
}

// بعض المواد مسجّلة بصفّين بـapproved_price_items لنفس الاسم فعلياً، بفرق
// همزة بس («أحمر» مقابل «احمر») — ناتج إدخال مكرّر. نجمعهم تلقائياً
// (بالمخزون والسعر) تحت نتيجة وحدة بدل ما نعرضهم كأنهم مادتين مختلفتين.
function mergeDuplicateStockRows(rows: Row[]): Row[] {
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const key = normalizeArabic(r.item_name ?? r.item_key ?? "");
    if (!key) continue;
    let group = groups.get(key);
    if (!group) { group = []; groups.set(key, group); }
    group.push(r);
  }
  const merged: Row[] = [];
  for (const group of groups.values()) {
    if (group.length === 1) { merged.push(group[0]); continue; }
    const base = group[0];
    const stock_qty = group.reduce((sum, r) => sum + Number(r.stock_qty ?? 0), 0);
    const salePrices = [...new Set(group.map((r) => r.sale_price).filter((p): p is number => p != null))];
    const unit2Prices = [...new Set(group.map((r) => r.unit2_price).filter((p): p is number => p != null))];
    merged.push({
      ...base,
      stock_qty,
      sale_price: salePrices.length === 1 ? salePrices[0] : base.sale_price,
      unit2_price: unit2Prices.length === 1 ? unit2Prices[0] : base.unit2_price,
      _priceVariants: salePrices.length > 1 ? salePrices : undefined,
    });
  }
  return merged;
}

async function handleLowStock(chatId: number) {
  const sync = await loadSync("stock");
  if (!sync.fresh) {
    await tg("sendMessage", { chat_id: chatId, text: `⚠️ المواد الناقصة\n${unavailableText(sync)}` });
    return;
  }
  const thr = await getThreshold();
  const rawRows = await restGet(`approved_price_items?select=item_name,item_key,stock_qty,unit1_name,unit2_name,unit2_factor&stock_qty=lte.${thr}&order=stock_qty.asc&limit=1000`);
  const rows = Array.isArray(rawRows) ? mergeDuplicateStockRows(rawRows) : rawRows;
  if (!Array.isArray(rows) || !rows.length) {
    await tg("sendMessage", { chat_id: chatId, text: `✅ ولا مادة تحت حد التنبيه (${thr}) — المخزون تمام.` });
    return;
  }
  const out = rows.filter((r: Row) => Number(r.stock_qty ?? 0) <= 0);
  const low = rows.filter((r: Row) => Number(r.stock_qty ?? 0) > 0);

  await tg("sendMessage", {
    chat_id: chatId,
    text: `⚠️ المواد الناقصة (حد التنبيه: ${thr})\nنافد: ${out.length} — تحت الحد: ${low.length}`,
  });

  // نرسل القائمة كاملة، مقسّمة على عدة رسائل لتفادي حد طول رسالة تيليغرام
  const CHUNK = 25;
  const sendChunked = async (label: string, items: Row[], lineFn: (r: Row) => string) => {
    for (let i = 0; i < items.length; i += CHUNK) {
      const part = items.slice(i, i + CHUNK);
      const header = i === 0 ? `${label} (${items.length}):` : `${label} — تابع (${i + 1}-${Math.min(i + CHUNK, items.length)}):`;
      const lines = part.map(lineFn).join("\n");
      await tg("sendMessage", { chat_id: chatId, text: `${header}\n${lines}` });
    }
  };
  if (out.length) await sendChunked("⛔ نافد", out, (r) => `• ${r.item_name ?? r.item_key}`);
  if (low.length) await sendChunked("🔻 تحت الحد", low, (r) => `• ${r.item_name ?? r.item_key} — باقي ${stockInCartons(r)}`);
}

async function handleDebts(chatId: number) {
  const report = await loadBalancesReport();
  if (!report || !report.items.length) {
    await tg("sendMessage", { chat_id: chatId, text: "ما في بيانات أرصدة من الإداري حالياً 😕" });
    return;
  }
  await tg("sendMessage", { chat_id: chatId, text: report.sync.fresh ? debtsText(report.items, report.sync) : `💰 الديون\n${unavailableText(report.sync)}` });
}

async function handleDailyCash(chatId: number) {
  const [report, sync] = await Promise.all([loadDailyMovementReport(), loadSync("supabase_sync")]);
  if (!sync.fresh) {
    await tg("sendMessage", { chat_id: chatId, text: `💵 دفعات وحركة الصناديق\n${unavailableText(sync)}` });
    return;
  }
  if (!report) {
    await tg("sendMessage", { chat_id: chatId, text: "ما وصل تقرير دفعات وصناديق اليوم من الإداري بعد 😕" });
    return;
  }

  const payments: DailyPayment[] = Array.isArray(report.payload.payments) ? report.payload.payments : [];
  const cashboxes = Array.isArray(report.payload.cashboxes) ? report.payload.cashboxes : [];
  const paymentTotal = payments.reduce((sum, p) => sum + Number(p.amount ?? p.paid ?? 0), 0);
  await tg("sendMessage", {
    chat_id: chatId,
    text: `💵 دفعات وحركة الصناديق — ${report.reportDate}\nدفعات الزبائن: ${payments.length} — الإجمالي ${fmtCustomerUSD(paymentTotal)}\n${sourceLine(sync)}`,
  });

  if (payments.length) {
    const chunkSize = 20;
    for (let i = 0; i < payments.length; i += chunkSize) {
      const part = payments.slice(i, i + chunkSize);
      const chunkNo = Math.floor(i / chunkSize) + 1;
      const chunkCount = Math.ceil(payments.length / chunkSize);
      let msg = `👥 تفاصيل دفعات الزبائن (${chunkNo}/${chunkCount})\n\n`;
      for (const payment of part) {
        const note = String(payment.notes ?? "").trim();
        msg += `• ${payment.customer ?? "غير محدد"} — ${paymentAmountText(payment)}`;
        if (note) msg += ` (${note.slice(0, 60)})`;
        msg += "\n";
      }
      await tg("sendMessage", { chat_id: chatId, text: msg.trim() });
    }
  } else {
    await tg("sendMessage", { chat_id: chatId, text: "👥 لا توجد دفعات زبائن مسجلة اليوم." });
  }

  if (!cashboxes.length) {
    await tg("sendMessage", { chat_id: chatId, text: "⚠️ تقرير الإداري لليوم لا يحتوي تفاصيل الصناديق." });
    return;
  }
  await tg("sendMessage", { chat_id: chatId, text: `🏦 حركة الصناديق — ${report.reportDate}\n\n${cashboxes.map(cashboxText).join("\n\n")}` });
}

async function handlePriceQuery(chatId: number, name: string) {
  const rawRows = await restGet(`approved_price_items?select=item_name,item_key,sale_price,unit1_name,unit1_price,unit2_name,unit2_price,stock_qty&limit=1000`);
  if (!Array.isArray(rawRows) || !rawRows.length) {
    await tg("sendMessage", { chat_id: chatId, text: "ما قدرت جيب لائحة الأسعار حالياً 😕" });
    return;
  }
  const rows = mergeDuplicateStockRows(rawRows);
  const q = normalizeArabic(name);
  const qTokens = q.split(" ").filter(Boolean);
  const scored: { score: number; r: Row }[] = [];
  for (const r of rows) {
    const score = fuzzyScore(q, qTokens, r.item_name ?? "", r.item_key ?? "");
    if (score > 0) scored.push({ score, r });
  }
  scored.sort((a, b) => b.score - a.score);
  if (!scored.length) {
    await tg("sendMessage", { chat_id: chatId, text: `ما لقيت مادة باسم «${name}» 🔍\nجرّب جزء من الاسم.` });
    return;
  }
  if (scored.length > 5) {
    let msg = `في ${scored.length} مادة مطابقة لـ«${name}» — حدّد أكثر 🙏\nأقرب النتائج:\n`;
    for (const s of scored.slice(0, 5)) msg += `• ${s.r.item_name ?? s.r.item_key}\n`;
    await tg("sendMessage", { chat_id: chatId, text: msg });
    return;
  }
  const stockSync = await loadSync("stock");
  let msg = "";
  for (const s of scored) {
    const r = s.r;
    msg += `💵 ${r.item_name ?? r.item_key}\n`;
    if (r.sale_price != null) msg += `السعر: ${fmtUSD(r.sale_price)}\n`;
    if (r._priceVariants) msg += `⚠️ مسجّلة بسعرين مختلفين (نسختين مكرّرتين لنفس المادة): ${r._priceVariants.map(fmtNum).join(" و ")}\n`;
    if (r.unit1_price != null && r.unit1_name) msg += `${r.unit1_name}: ${fmtUSD(r.unit1_price)}\n`;
    if (r.unit2_price != null && r.unit2_name) msg += `${r.unit2_name}: ${fmtUSD(r.unit2_price)}\n`;
    if (r.stock_qty != null) msg += `المخزون: ${fmtNum(r.stock_qty)}${stockSync.fresh ? "" : ` (قديم، آخر مزامنة ${damascusTime(stockSync.at)})`}\n`;
    msg += "\n";
  }
  await tg("sendMessage", { chat_id: chatId, text: msg.trim() });
}

async function loadPriceSync(): Promise<{ ok: boolean; text: string }> {
  const [worker, pending] = await Promise.all([
    restGet(`edari_price_sync_worker?select=last_seen_at&limit=1`),
    restGet(`edari_price_sync_queue?status=neq.synced&select=status&limit=1000`),
  ]);
  return priceSyncText(Array.isArray(worker) ? worker[0] : null, Array.isArray(pending) ? pending : []);
}

async function handlePriceSyncStatus(chatId: number) {
  await tg("sendMessage", { chat_id: chatId, text: (await loadPriceSync()).text });
}

async function handleSystemStatus(chatId: number) {
  const [rows, price] = await Promise.all([loadSyncRows(), loadPriceSync()]);
  await tg("sendMessage", { chat_id: chatId, text: systemStatusText(rows, price) });
}

// ============================================================
// حركة مبيع مادة — تقرير مبيعات الأصناف من الإداري (30 يوماً)
// ============================================================
async function handleItemMovement(chatId: number, name: string) {
  const [rows, sync] = await Promise.all([
    restGet(`inventory_reports?source=eq.ameen_item_sales&order=created_at.desc&limit=1&select=summary,items`),
    loadSync("stock"),
  ]);
  const report = Array.isArray(rows) ? rows[0] : null;
  const yesterday = new Date(localNow().getTime() - 86400000).toISOString().slice(0, 10);
  // تقرير بلا يوم قريب ليس من ناشر الإداري الحالي: لا يُعرض كحركة حالية.
  if (!sync.fresh || !report || String(report.summary?.toDate ?? "") < yesterday) {
    await tg("sendMessage", { chat_id: chatId, text: `📦 حركة مبيع المواد\n${sync.fresh ? "⚠️ لم يصل تقرير مبيعات الأصناف من الإداري." : unavailableText(sync)}` });
    return;
  }
  const q = normalizeArabic(name);
  const qTokens = q.split(" ").filter(Boolean);
  const items = (Array.isArray(report.items) ? report.items : []) as { name?: string }[];
  const best = items.map((r) => ({ r, score: fuzzyScore(q, qTokens, r.name ?? "", "") })).filter((s) => s.score > 0).sort((a, b) => b.score - a.score)[0];
  await tg("sendMessage", { chat_id: chatId, text: best ? itemSalesText(best.r, report.summary, sync) : `ما لقيت مبيعات لمادة «${name}» بآخر 30 يوم 🔍` });
}

async function handleProfitToday(chatId: number) {
  const [s, sync] = await Promise.all([loadDailyProfit(), loadSync("reports_profit")]);
  if (!sync.fresh) {
    await tg("sendMessage", { chat_id: chatId, text: `🧮 ربح اليوم\n${unavailableText(sync)}` });
    return;
  }
  if (!s) {
    await tg("sendMessage", { chat_id: chatId, text: "ما في تقرير ربح من الإداري بعد 😕" });
    return;
  }
  const today = localNow().toISOString().slice(0, 10);
  if (String(s.report_date ?? "") !== today) {
    await tg("sendMessage", { chat_id: chatId, text: `⚠️ لم يصل تقرير اليوم من الإداري؛ آخر تقرير بتاريخ ${fmtDate(String(s.report_date ?? ""))}.\nما رح أعرضه كربح اليوم حتى ما أعطيك رقم مضلل.` });
    return;
  }
  // الأمين المجمّد بعد 10/12: «غير متاح» لا صفر. الإداري قبل اعتماد ربحه: المبيعات وحدها.
  const profitState = profitDisplayState(s, String(s.report_date ?? ""));
  if (profitState === "frozen") {
    await tg("sendMessage", { chat_id: chatId, text: `⚠️ ربح اليوم ${frozenProfitText(String(s.report_date ?? ""))}` });
    return;
  }
  if (profitState === "sales_only") {
    let pending = `🧮 مبيعات اليوم من الإداري — ${fmtDate(String(s.report_date ?? ""))}\n\n`;
    pending += `• إجمالي المبيعات: ${fmtUSD(s.sales_gross)}\n`;
    pending += `• الحسومات: ${fmtUSD(s.discounts)} | المرتجعات: ${fmtUSD(s.returns)}\n`;
    pending += `• صافي المبيعات: ${fmtUSD(s.net_sales)}\n`;
    pending += `الفواتير: ${fmtNum(s.sales_bill_count)} بيع`;
    if (Number(s.return_bill_count ?? 0) > 0) pending += ` + ${fmtNum(s.return_bill_count)} مرتجع`;
    pending += `\n\n⏳ ${PROFIT_PENDING_TEXT}`;
    pending += `\n${sourceLine(sync)}`;
    await tg("sendMessage", { chat_id: chatId, text: pending });
    return;
  }
  let msg = `🧮 تقرير ربح اليوم — ${fmtDate(String(s.report_date ?? ""))}\n\n`;
  msg += `1️⃣ إجمالي المبيعات: ${fmtUSD(s.sales_gross)}\n`;
  msg += `2️⃣ تكلفة البضاعة المباعة: ${fmtUSD(s.sales_cost)}\n`;
  msg += `3️⃣ ربح البضاعة قبل التعديلات: ${fmtUSD(s.product_margin_before_adjustments)}\n`;
  msg += `4️⃣ الحسومات: ${fmtUSD(s.discounts)}\n`;
  msg += `5️⃣ المرتجعات: ${fmtUSD(s.returns)}`;
  if (Number(s.returns_cost ?? 0) > 0) msg += ` (تكلفتها المرجعة ${fmtUSD(s.returns_cost)})`;
  msg += `\n6️⃣ مصاريف اليوم: ${fmtUSD(s.expenses)}\n`;
  msg += `7️⃣ صافي الربح الحقيقي: ${fmtUSD(s.net_profit)}\n\n`;
  msg += `الفواتير: ${fmtNum(s.sales_bill_count)} بيع`;
  if (Number(s.return_bill_count ?? 0) > 0) msg += ` + ${fmtNum(s.return_bill_count)} مرتجع`;
  msg += ` | المصاريف: ${fmtNum(s.expense_entry_count)} حركة`;
  if (Number(s.sales_extras ?? 0) !== 0) msg += `\n➕ إضافات الفواتير الداخلة بالحساب: ${fmtUSD(s.sales_extras)}`;
  if (Number(s.missing_cost_lines ?? 0) > 0) {
    msg += `\n⚠️ ${fmtNum(s.missing_cost_lines)} سطر بلا تكلفة صحيحة؛ الصافي مؤقت حتى تُستكمل تكلفته بالإداري.`;
  } else {
    msg += `\n✅ كل أسطر اليوم لها تكلفة معروفة بالإداري.`;
  }
  msg += `\n${sourceLine(sync)}`;
  await tg("sendMessage", { chat_id: chatId, text: msg });
}

// كميات مبيعات اليوم حسب القناة (جملة/مفرق) من حركة الإداري اليومية.
async function handleCartonsToday(chatId: number): Promise<void> {
  const [report, sync] = await Promise.all([loadDailyMovementReport(), loadSync("supabase_sync")]);
  await tg("sendMessage", { chat_id: chatId, text: quantitiesText(report?.payload, localDateIso(), sync) });
}

// ============================================================
// رسم بياني نصي لاتجاه المبيعات — «رسم المبيعات»
// (لا صورة فعلية — عرض نصي بسيط بالخانات + قائمة أرقام، أضمن وأبسط
// من محاولة رسم صورة حقيقية بهذه البيئة)
// ============================================================
function buildSparkline(values: number[]): string {
  const chars = ["▁", "▂", "▃", "▄", "▅", "▆", "▇", "█"];
  const max = Math.max(...values, 0);
  const min = Math.min(...values, 0);
  const range = max - min || 1;
  return values.map((v) => {
    const idx = Math.round(((v - min) / range) * (chars.length - 1));
    return chars[Math.max(0, Math.min(chars.length - 1, idx))];
  }).join("");
}

async function handleSalesChart(chatId: number): Promise<void> {
  const [rows, sync] = await Promise.all([
    restGet(`inventory_reports?source=eq.ameen_daily_profit&summary->>provider=eq.edari&order=created_at.desc&limit=100&select=summary,created_at`),
    loadSync("reports_profit"),
  ]);
  const series = dailySalesSeries(rows);
  if (!series.length) {
    await tg("sendMessage", { chat_id: chatId, text: "ما في بيانات مبيعات من الإداري كفاية لعرض رسم بياني 😕" });
    return;
  }
  let msg = `📊 صافي المبيعات اليومي (آخر ${series.length} يوم)\n\n${buildSparkline(series.map((d) => d.value))}\n\n`;
  for (const d of series.slice(-10)) msg += `${d.day}: ${fmtUSD(d.value)}\n`;
  await tg("sendMessage", { chat_id: chatId, text: `${msg}\n${sync.fresh ? sourceLine(sync) : unavailableText(sync)}` });
}

// ============================================================
// سؤال حر بالذكاء الاصطناعي — «اسأل <سؤال>»
// النموذج: Grok عبر xAI (XAI_API_KEY في أسرار الدالة). السياق يُبنى هنا
// من جداول العمل ثم يُرسل نصاً فقط. الصوت لا يدخل Grok: يُفرَّغ أولاً
// بـ Whisper ثم يُعامل كرسالة نصية.
// ============================================================
// مسافة Levenshtein بسيطة — تسمح بفرق حرف واحد بين كلمتين (مفيد لأخطاء
// تفريغ الصوت الشائعة، متل "مستر" بدل "ماستر" — حرف ناقص بالنص).
function levenshtein(a: string, b: string): number {
  const m = a.length, n = b.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 0; i <= m; i++) dp[i][0] = i;
  for (let j = 0; j <= n; j++) dp[0][j] = j;
  for (let i = 1; i <= m; i++) {
    for (let j = 1; j <= n; j++) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] : 1 + Math.min(dp[i - 1][j], dp[i][j - 1], dp[i - 1][j - 1]);
    }
  }
  return dp[m][n];
}
function tokensSimilar(a: string, b: string): boolean {
  if (a === b) return true;
  if (a.length >= 3 && b.length >= 3 && (a.includes(b) || b.includes(a))) return true;
  return Math.min(a.length, b.length) >= 3 && levenshtein(a, b) <= 1;
}

// يدوّر داخل سؤال حر (نص أو مفرّغ من صوت) عن أسماء مواد مذكورة فيه، ويرجع
// أقرب المطابقات — لحتى الذكاء الاصطناعي يقدر يجاوب عن كمية/سعر مادة محدّدة
// بدل ما يقول "ما عندي بيانات تفصيلية" (كانت هاي المشكلة قبل هالإضافة).
function findMentionedItems(question: string, items: Row[]): Row[] {
  const q = normalizeArabic(question);
  const qTokens = q.split(" ").filter((t) => t.length >= 3);
  if (!qTokens.length) return [];
  const scored: { score: number; r: Row }[] = [];
  for (const r of items) {
    const name = normalizeArabic(r.item_name ?? r.item_key ?? "");
    if (!name) continue;
    const nameTokens = name.split(" ").filter((t) => t.length >= 3);
    if (!nameTokens.length) continue;
    const matched = nameTokens.filter((t) => qTokens.some((qt) => tokensSimilar(t, qt)));
    if (!matched.length) continue;
    const score = matched.length / nameTokens.length;
    if (score >= 0.5) scored.push({ score, r });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored.slice(0, 5).map((s) => s.r);
}

async function buildBusinessContext(question: string): Promise<string> {
  const lines: string[] = [];
  lines.push(`التاريخ المحلي: ${localDateIso()}`);
  lines.push("المصدر المحاسبي الوحيد: برنامج الإداري. حسابات الدولار بالدولار وحسابات وصناديق الليرة بالليرة؛ لا تحوّل بينهما ولا تجمعهما. ما كُتب «غير متاح» لا تقدّره ولا تعتبره صفراً.");
  const syncRows = await loadSyncRows().catch(() => []);

  try {
    const s = await loadDailyProfit();
    const sync = syncState(syncRows, "reports_profit");
    lines.push(salesText(s, localDateIso(), sync));
    if (s && sync.fresh && s.report_date === localDateIso()) {
      const p = s;
      const pState = profitDisplayState(p, p.report_date);
      if (pState === "full") {
        lines.push(`ربح اليوم من الإداري: تكلفة بضاعة ${fmtUSD(p.sales_cost)}، مصاريف ${fmtUSD(p.expenses)}، صافي ربح ${fmtUSD(p.net_profit)}.`);
        if (Number(p.missing_cost_lines ?? 0) > 0) lines.push(`تنبيه: ${fmtNum(p.missing_cost_lines)} سطر مبيع بلا تكلفة مكتملة؛ رقم الربح مؤقت.`);
      } else {
        lines.push(`ربح اليوم: ${PROFIT_PENDING_TEXT}`);
      }
    }
  } catch { lines.push("تعذّر جلب تقرير المبيعات والربح."); }

  try {
    const report = await loadBalancesReport();
    if (report && !report.sync.fresh) {
      lines.push(`أرصدة الزبائن: ${unavailableText(report.sync)}`);
    } else if (report && report.items.length) {
      const d = debtorSummary(report.items);
      lines.push(`أرصدة الزبائن: ${report.items.filter(isCustomer).length} زبون، ${d.usd.length} مدين بالدولار بإجمالي ${fmtUSD(d.usdTotal)}، و${d.syp.length} مدين بالليرة بإجمالي ${fmtNum(d.sypTotal)} ل.س.`);
      lines.push("أعلى المدينين:");
      [...d.usd.slice(0, 15), ...d.syp.slice(0, 10)].forEach((c: CustomerEntry, i: number) => lines.push(`${i + 1}. ${c.name ?? c.key}: ${debtText(c)}`));
    } else {
      lines.push("لا توجد بيانات أرصدة زبائن من الإداري.");
    }
  } catch { lines.push("تعذّر جلب بيانات الأرصدة."); }

  try {
    const sync = syncState(syncRows, "supabase_sync");
    const movement = sync.fresh ? await loadDailyMovementReport() : null;
    if (movement) {
      const payments: DailyPayment[] = Array.isArray(movement.payload.payments) ? movement.payload.payments : [];
      const totalPayments = payments.reduce((sum, x) => sum + Number(x.amount ?? x.paid ?? 0), 0);
      lines.push(`دفعات الزبائن اليوم (${movement.reportDate}): ${payments.length} دفعة، الإجمالي ${fmtUSD(totalPayments)}.`);
      payments.slice(0, 50).forEach((x, i) => {
        const note = String(x.notes ?? "").trim();
        lines.push(`${i + 1}. ${x.customer ?? "غير محدد"}: ${paymentAmountText(x)}${note ? ` — ${note.slice(0, 60)}` : ""}`);
      });
      const boxes = Array.isArray(movement.payload.cashboxes) ? movement.payload.cashboxes : [];
      lines.push(boxes.length ? `حركة الصناديق اليوم (كل صندوق بعملته):\n${boxes.map(cashboxText).join("\n")}` : "تقرير اليوم لا يحتوي تفاصيل الصناديق.");
    } else {
      lines.push(sync.fresh ? "لم يصل تقرير دفعات وصناديق اليوم من الإداري بعد." : `الدفعات والصناديق: ${unavailableText(sync)}`);
    }
  } catch { lines.push("تعذّر جلب تقرير دفعات وصناديق اليوم."); }

  let priceItems: Row[] = [];
  try {
    const stockSync = syncState(syncRows, "stock");
    if (!stockSync.fresh) lines.push(`تنبيه: كميات المخزون التالية قديمة (آخر مزامنة ${damascusTime(stockSync.at)})؛ اذكر ذلك إن استعملتها.`);
    const thr = await getThreshold();
    priceItems = await restGet(`approved_price_items?select=item_name,item_key,stock_qty,unit1_name,unit2_name,unit2_factor,sale_price&limit=2000`) as Row[];
    if (Array.isArray(priceItems)) {
      priceItems = mergeDuplicateStockRows(priceItems);
      const out = priceItems.filter((r: Row) => Number(r.stock_qty ?? 0) <= 0);
      const low = priceItems.filter((r: Row) => Number(r.stock_qty ?? 0) > 0 && Number(r.stock_qty ?? 0) <= thr);
      lines.push(`المخزون: ${out.length} مادة نافدة، ${low.length} مادة تحت حد التنبيه (${thr}).`);
      if (out.length) lines.push("نافد: " + out.slice(0, 10).map((r: Row) => r.item_name ?? r.item_key).join("، "));
      if (low.length) lines.push("تحت الحد: " + low.slice(0, 10).map((r: Row) => r.item_name ?? r.item_key).join("، "));
    } else {
      priceItems = [];
    }
  } catch { lines.push("تعذّر جلب بيانات المخزون."); }

  // بحث دقيق عن مواد قد تكون مذكورة بنص السؤال (خصوصاً مفيد للأسئلة الصوتية
  // يلي بيسأل فيها المالك عن كمية/سعر مادة محدّدة بالاسم)
  if (priceItems.length) {
    const mentioned = findMentionedItems(question, priceItems);
    if (mentioned.length) {
      lines.push("نتائج بحث دقيقة عن مواد وردت بالسؤال (استخدمها إذا كانت مطابقة لقصد السائل):");
      for (const r of mentioned) {
        const priceNote = r._priceVariants
          ? `، أسعار مختلفة مسجّلة (نسختين مكرّرتين لنفس المادة): ${r._priceVariants.map(fmtUSD).join(" و ")}`
          : r.sale_price != null ? `، السعر ${fmtUSD(r.sale_price)}` : "";
        lines.push(`- ${r.item_name ?? r.item_key}: المخزون ${stockInCartons(r)}${priceNote}`);
      }
    }
  }

  const todayStr = new Date().toISOString().slice(0, 10);
  try {
    const priceChanges = await restGet(`price_change_log?changed_at=gte.${todayStr}&select=item_name`);
    if (Array.isArray(priceChanges)) lines.push(`مواد تغيّر سعرها اليوم: ${priceChanges.length}.`);
  } catch { /* تجاهل */ }
  try {
    const reqs = await restGet(`customer_requests?created_at=gte.${todayStr}&select=id`);
    if (Array.isArray(reqs)) lines.push(`طلبات عملاء اليوم: ${reqs.length}.`);
  } catch { /* تجاهل */ }

  return lines.join("\n");
}

async function askGrok(question: string, context: string): Promise<string> {
  const apiKey = Deno.env.get("XAI_API_KEY");
  if (!apiKey) throw new Error("XAI_API_KEY غير مضبوط بأسرار Supabase — لازم تضيفه لحتى يشتغل سؤال الذكاء الاصطناعي");

  const instructions = `أنت مساعد ذكي لصاحب محل دخان (OZK TOBACCO) وبترد بالعربية العامية السورية المختصرة والمباشرة، بدون مقدمات طويلة.
عندك بيانات حقيقية عن حالة العمل الآن — استخدمها فقط للإجابة على سؤال المستخدم، ولا تختلق أي رقم أو اسم مش موجود بالبيانات المعطاة.
المبيعات والأرصدة ودفعات الزبائن بالدولار الأساس. أما حركة الصناديق فكل رقم معها عملته صراحةً؛ حافظ على الدولار والليرة منفصلين ولا تحوّل بينهما.
إذا بالسياق قسم "نتائج بحث دقيقة عن مواد" وفيه مادة تناسب سؤال المستخدم، استخدم رقمها بالضبط
(الكمية أو السعر) بدل ما تقول "ما عندي بيانات" — هاي بيانات حقيقية من المخزون مباشرة.
إذا السؤال بيحتاج بيانات مش متوفرة عندك بالسياق فعلاً، قول هيك بوضوح بدل ما تخمّن.
خلّي الجواب مختصر (ما يتجاوز 6 أسطر) إلا إذا السؤال بالأصل بيطلب قائمة أطول.`;

  const res = await fetch(GROK_URL, {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}`, "content-type": "application/json" },
    body: JSON.stringify(buildGrokRequestBody({
      instructions,
      input: `بيانات العمل الحالية:\n${context}\n\nسؤال المالك: ${question}`,
    })),
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`grok_${res.status}: ${errText.slice(0, 200)}`);
  }
  return parseGrokOutput(await res.json());
}

// ============================================================
// تفريغ الرسائل الصوتية (Speech-to-Text) — عبر OpenAI Whisper.
// Grok والنماذج اللغوية هنا نص فقط؛ الرسالة الصوتية تُحوَّل لنص عربي
// أولاً ثم تدخل نفس مسار الأوامر/السؤال الحر. يحتاج OPENAI_API_KEY
// بأسرار Edge Function — مستقل عن XAI_API_KEY.
// ============================================================
async function transcribeVoice(fileId: string): Promise<string> {
  const apiKey = Deno.env.get("OPENAI_API_KEY");
  if (!apiKey) throw new Error("OPENAI_API_KEY غير مضبوط بأسرار Supabase — لازم تضيفه لحتى يفهم البوت الرسائل الصوتية");

  const { token } = await getSecrets();
  const fileInfoRes = await fetch(`https://api.telegram.org/bot${token}/getFile?file_id=${fileId}`);
  const fileInfo = await fileInfoRes.json().catch(() => null) as { result?: { file_path?: string } } | null;
  const filePath = fileInfo?.result?.file_path;
  if (!filePath) throw new Error("تعذّر جلب الملف الصوتي من تيليغرام");

  const audioRes = await fetch(`https://api.telegram.org/file/bot${token}/${filePath}`);
  if (!audioRes.ok) throw new Error(`تعذّر تحميل الملف الصوتي (${audioRes.status})`);
  const audioBlob = await audioRes.blob();

  const form = new FormData();
  form.append("file", audioBlob, "voice.ogg");
  form.append("model", "whisper-1");
  form.append("language", "ar");

  const res = await fetch("https://api.openai.com/v1/audio/transcriptions", {
    method: "POST",
    headers: { Authorization: `Bearer ${apiKey}` },
    body: form,
  });
  if (!res.ok) {
    const errText = await res.text().catch(() => "");
    throw new Error(`openai_${res.status}: ${errText.slice(0, 200)}`);
  }
  const data = await res.json();
  const text = data?.text;
  if (typeof text !== "string" || !text.trim()) throw new Error("ما قدرت افهم الرسالة الصوتية");
  return text.trim();
}

async function handleAiQuestion(chatId: number, question: string): Promise<void> {
  await tg("sendMessage", { chat_id: chatId, text: "🤔 عم فكر..." });
  try {
    const context = await buildBusinessContext(question);
    const answer = await askGrok(question, context);
    await tg("sendMessage", { chat_id: chatId, text: `🤖 ${answer}` });
  } catch (e) {
    await tg("sendMessage", { chat_id: chatId, text: `صار خطأ وأنا عم فكر بالسؤال 😕\n(${String(e).slice(0, 150)})` });
  }
}

// ============================================================
// أزرار تجهيز/رفض طلبات واتساب (callback_data: order|accept|<id> أو order|reject|<id>)
// ============================================================
async function handleOrderAction(chatId: number, messageId: number, originalText: string, action: "accept" | "reject", orderId: string): Promise<void> {
  const rows = await restGet(`whatsapp_orders?id=eq.${orderId}&select=status`);
  if (!Array.isArray(rows) || !rows.length) {
    await tg("sendMessage", { chat_id: chatId, text: "ما لقيت هالطلب — يمكن انحذف 🤷" });
    return;
  }
  const current = String(rows[0].status ?? "pending");
  if (current !== "pending") {
    await tg("sendMessage", { chat_id: chatId, text: `هالطلب صار عليه إجراء مسبقاً (الحالة: ${current}) ✋` });
    return;
  }
  const newStatus = action === "accept" ? "processing" : "rejected";
  const res = await restPatch(`whatsapp_orders?id=eq.${orderId}`, {
    status: newStatus,
    processed_at: new Date().toISOString(),
    processed_by: "telegram",
  });
  if (!res.ok) { await tg("sendMessage", { chat_id: chatId, text: "صار خطأ وأنا عم حدّث الطلب 😕" }); return; }

  const label = action === "accept" ? "✅ الحالة: قيد التجهيز" : "❌ الحالة: مرفوض";
  await tg("editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text: `${originalText}\n\n${label}`,
    reply_markup: { inline_keyboard: [] },
  });
}

async function handleSetThreshold(chatId: number, n: number) {
  if (!(n >= 1 && n <= 100000)) {
    await tg("sendMessage", { chat_id: chatId, text: "الرقم لازم يكون بين 1 و 100,000 🙏" });
    return;
  }
  await restPost(`bot_config`, { key: "low_stock_threshold", value: String(n) }, "resolution=merge-duplicates");
  await tg("sendMessage", { chat_id: chatId, text: `تمام ✅ صار حد تنبيه المخزون: ${n}\nالتنبيهات التلقائية ورد «شو ناقص» رح يستخدموا هالحد.` });
}

// يعيد true إذا كانت الرسالة أمر استعلام وعُولجت
async function handleCommand(chatId: number, text: string): Promise<boolean> {
  // سؤال حر بالذكاء الاصطناعي — على النص الأصلي (بدون تطبيع) للحفاظ على صياغة السؤال
  const askMatch = text.match(/^(?:اسأل|إسأل|أسأل)\b[:\s]*(.+)$/su);
  if (askMatch && askMatch[1].trim().length >= 2) { await handleAiQuestion(chatId, askMatch[1].trim()); return true; }

  const norm = normalizeArabic(text);
  if (text === "/menu" || ["القائمه", "قائمه", "منيو", "الاوامر"].includes(norm)) { await sendMenu(chatId); return true; }
  if (text === "/sales" || /^(المبيعات|مبيعات)( اليوم)?$/.test(norm)) { await handleSales(chatId); return true; }
  if (["رسم المبيعات", "الرسم البياني", "رسم بياني", "مخطط المبيعات", "شارت المبيعات"].includes(norm)) { await handleSalesChart(chatId); return true; }
  if (text === "/low" || ["شو ناقص", "النواقص", "نواقص", "ناقص", "المخزون الناقص", "المخزون"].includes(norm)) { await handleLowStock(chatId); return true; }
  if (text === "/debts" || ["الديون", "ديون", "المديونيات"].includes(norm)) { await handleDebts(chatId); return true; }
  if (text === "/cash" || ["دفعات اليوم", "الدفعات اليوم", "الدفعات اليوميه", "حركه الصندوق", "حركه الصناديق", "صندوق اليوم", "الصندوق", "نهايه الصندوق"].includes(norm)) { await handleDailyCash(chatId); return true; }
  if (text === "/pricesync" || ["فحص الاسعار", "مزامنه الاسعار", "حاله الاسعار", "تزامن الاسعار"].includes(norm)) { await handlePriceSyncStatus(chatId); return true; }
  if (text === "/status" || ["حاله النظام", "فحص النظام", "وضع النظام", "النظام"].includes(norm)) { await handleSystemStatus(chatId); return true; }
  if (["ربح اليوم", "الربح", "شو ربحنا", "ربحنا اليوم", "صافي الربح", "قديش ربحنا", "كم ربحنا اليوم"].includes(norm)) { await handleProfitToday(chatId); return true; }
  // أي رسالة فيها ذكر "كرتونة/كراتين" — «مبيعات اليوم بالكرتونة»، «الكراتين اليوم»، إلخ
  if (norm.includes("كرتون") || norm.includes("كراتين")) { await handleCartonsToday(chatId); return true; }
  let m = norm.match(/^حد التنبيه\s+(\d+)\s*$/);
  if (m) { await handleSetThreshold(chatId, parseInt(m[1])); return true; }
  m = norm.match(/^سعر\s+(.+)$/);
  if (m) { await handlePriceQuery(chatId, m[1].trim()); return true; }
  // «حركة مادة X» / «حركة X» — لكن مش «حركة حساب X» (هاي محجوزة لكشف حساب الزبون)
  m = norm.match(/^حركه\s+(?!حساب)(?:ماده\s+)?(.+)$/);
  if (m) { await handleItemMovement(chatId, m[1].trim()); return true; }
  return false;
}

// ============================================================
// التذكيرات (المنطق الأصلي كما هو)
// ============================================================
function relativeMinutes(text: string): number | null {
  if (!/بعد/.test(text)) return null;
  if (/بعد\s*(?:نص|نصف)\s*ساع/.test(text)) return 30;
  if (/بعد\s*ربع\s*ساع/.test(text)) return 15;
  let m = text.match(/بعد\s*(\d+)\s*(?:دقيقة|دقايق|دقائق|دقيقه|دقيق|د)\b/);
  if (m) return parseInt(m[1]);
  m = text.match(/بعد\s*(\d+)\s*(?:ساعات|ساعة|ساعه|ساع)/);
  if (m) { let mins = parseInt(m[1]) * 60; if (/ونص|و\s*نص/.test(text)) mins += 30; else if (/وربع|و\s*ربع/.test(text)) mins += 15; return mins; }
  if (/بعد\s*ساع/.test(text)) { let mins = 60; if (/ونص|و\s*نص/.test(text)) mins += 30; else if (/وربع|و\s*ربع/.test(text)) mins += 15; return mins; }
  if (/بعد\s*دقيق/.test(text)) return 1;
  return null;
}
function parseClock(text: string): { hour: number; minute: number } | null {
  let m = text.match(/(\d{1,2}):(\d{2})/);
  if (m) return { hour: parseInt(m[1]), minute: parseInt(m[2]) };
  let hour: number | null = null;
  m = text.match(/(?:الساعة|الساعه|عالساعة|عالساعه|ساعة|ساعه)\s*(\d{1,2})/);
  if (m) hour = parseInt(m[1]);
  if (hour === null) {
    const p = text.match(/(\d{1,2})\s*(?:عصر|العصر|مسا|مساء|المسا|المساء|صبح|صباح|الصبح|الصباح|ظهر|الظهر|ضهر|الضهر|ليل|الليل|عشية|العشية)/)
           || text.match(/(?:عصر|العصر|مسا|مساء|المسا|المساء|صبح|صباح|الصبح|الصباح|ظهر|الظهر|ضهر|الضهر|ليل|الليل|عشية|العشية)\s*(?:الساعة\s*)?(\d{1,2})/);
    if (p) hour = parseInt(p[1]);
  }
  if (hour === null) return null;
  let minute = 0;
  if (/والنص|و\s*نص|ونص/.test(text)) minute = 30;
  else if (/والربع|و\s*ربع|وربع/.test(text)) minute = 15;
  else if (/وثلث|وتلت/.test(text)) minute = 20;
  else if (/إلا\s*ربع|الا\s*ربع/.test(text)) { minute = 45; hour = (hour + 23) % 24; }
  if (hour > 23) return null;
  return { hour, minute };
}
function parseReminder(raw: string): { ok: true; body: string; remindUtc: Date; local: Date } | { ok: false } {
  const text = normalizeDigits(raw).trim();
  const lnow = localNow();
  let body = text.replace(/^(?:ذكّرني|ذكرني|ذكرنى|فكّرني|فكرني|تذكير)\s*/u, "").replace(/^(?:بالساعة|عالساعة)\s*/u, "").trim();
  if (!body) body = text;

  const rel = relativeMinutes(text);
  if (rel !== null) { const t = new Date(lnow.getTime() + rel * 60000); return { ok: true, body, remindUtc: localToUtc(t), local: t }; }

  let dayShift = 0;
  if (/بعد\s*بكر|بعد\s*غد/.test(text)) dayShift = 2;
  else if (/بكرا|بكره|بكرة|غدا|غداً|الغد/.test(text)) dayShift = 1;
  const hadDay = /بعد\s*بكر|بعد\s*غد|بكرا|بكره|بكرة|غدا|غداً|الغد|اليوم|اليومة|اليومه/.test(text);

  let hour: number, minute: number;
  const hm = parseClock(text);
  if (hm) { hour = hm.hour; minute = hm.minute; }
  else if (/ظهر|الظهر|ضهر|الضهر/.test(text) && !/بعد\s*ال?ظهر|بعد\s*ال?ضهر/.test(text)) { hour = 12; minute = 0; }
  else return { ok: false };

  const pm = /عصر|مسا|مساء|ليل|عشي|بعد\s*ال?ظهر|بعد\s*ال?ضهر/.test(text);
  const am = /صبح|صباح|فجر|بكير/.test(text);
  const noon = /ظهر|الظهر|ضهر|الضهر/.test(text) && !/بعد\s*ال?ظهر|بعد\s*ال?ضهر/.test(text);
  if (am) { if (hour === 12) hour = 0; }
  else if (pm) { if (hour < 12) hour += 12; }
  else if (noon) { if (hour >= 1 && hour <= 5) hour += 12; }
  else if (hour >= 1 && hour <= 7) hour += 12;

  const t = new Date(Date.UTC(lnow.getUTCFullYear(), lnow.getUTCMonth(), lnow.getUTCDate() + dayShift, hour, minute, 0));
  if (!hadDay && t.getTime() <= lnow.getTime()) t.setUTCDate(t.getUTCDate() + 1);
  return { ok: true, body, remindUtc: localToUtc(t), local: t };
}
function formatWhen(local: Date, lnow: Date): string {
  const h = local.getUTCHours();
  const mm = local.getUTCMinutes();
  const ampm = h < 12 ? "ص" : "م";
  let h12 = h % 12; if (h12 === 0) h12 = 12;
  const time = `${h12}:${mm.toString().padStart(2, "0")} ${ampm}`;
  const dDay = Date.UTC(local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate());
  const nDay = Date.UTC(lnow.getUTCFullYear(), lnow.getUTCMonth(), lnow.getUTCDate());
  const diff = Math.round((dDay - nDay) / 86400000);
  let day = `${local.getUTCDate()}/${local.getUTCMonth() + 1}`;
  if (diff === 0) day = "اليوم"; else if (diff === 1) day = "بكرا"; else if (diff === 2) day = "بعد بكرا";
  return `${day} الساعة ${time}`;
}

Deno.serve(async (req) => {
  const url = new URL(req.url);

  let secrets;
  try { secrets = await getSecrets(); } catch { return new Response("err", { status: 500 }); }
  const hdr = req.headers.get("x-telegram-bot-api-secret-token");
  if (hdr !== secrets.webhook_secret) return new Response("forbidden", { status: 401 });

  // وضع التشخيص متاح فقط بعد التحقق من سر الـ webhook
  if (url.searchParams.get("debug") === "1") {
    return new Response(JSON.stringify({ ok: true, diag: lastDiag }), { headers: { "Content-Type": "application/json" } });
  }

  let update: TelegramUpdate;
  try { update = await req.json(); } catch { return new Response("ok"); }

  // ضغطات الأزرار التفاعلية (callback queries)
  const cq = update.callback_query;
  if (cq) {
    const cqChatId = cq.message?.chat?.id ?? cq.from?.id;
    let owner: number | null;
    try { owner = await getOwner(); } catch { return new Response("ok"); }
    await tg("answerCallbackQuery", { callback_query_id: cq.id });
    if (owner === null || cq.from?.id !== owner || !cqChatId) return new Response("ok");
    const data = String(cq.data ?? "");
    try {
      if (data === "sales") await handleSales(cqChatId);
      else if (data === "profit") await handleProfitToday(cqChatId);
      else if (data === "daily_cash") await handleDailyCash(cqChatId);
      else if (data === "low") await handleLowStock(cqChatId);
      else if (data === "debts") await handleDebts(cqChatId);
      else if (data === "chart") await handleSalesChart(cqChatId);
      else if (data === "price_sync") await handlePriceSyncStatus(cqChatId);
      else if (data === "system_status") await handleSystemStatus(cqChatId);
      else if (data === "help") await tg("sendMessage", { chat_id: cqChatId, text: WELCOME });
      else if (data.startsWith("b|")) await handleCustomerQuery(cqChatId, "balance", data.slice(2));
      else if (data.startsWith("s|")) await handleCustomerQuery(cqChatId, "statement", data.slice(2));
      else if (data.startsWith("order|")) {
        const parts = data.split("|"); // order|accept|<id> أو order|reject|<id>
        const action = parts[1] === "accept" ? "accept" : parts[1] === "reject" ? "reject" : null;
        const orderId = parts[2];
        const messageId = cq.message?.message_id;
        if (action && orderId && messageId) {
          await handleOrderAction(cqChatId, messageId, String(cq.message?.text ?? ""), action, orderId);
        }
      }
    } catch (e) {
      await tg("sendMessage", { chat_id: cqChatId, text: `صار خطأ 😕 جرّب كمان مرة.\n(${String(e).slice(0, 80)})` });
    }
    return new Response("ok");
  }

  const msg = update.message ?? update.edited_message;
  if (!msg || !msg.chat) return new Response("ok");
  const chatId = msg.chat.id;
  let text = (msg.text ?? "").trim();

  let owner: number | null;
  try { owner = await getOwner(); } catch { return new Response("ok"); }
  if (owner === null) { await setOwner(chatId); owner = chatId; }
  if (chatId !== owner) { await tg("sendMessage", { chat_id: chatId, text: "🔒 هذا بوت خاص." }); return new Response("ok"); }

  // رسالة صوتية (voice) أو ملاحظة فيديو دائرية بصوت (video_note بلا صوت مو مدعومة) — نفرّغها لنص أولاً
  const voiceFileId = msg.voice?.file_id;
  if (voiceFileId && !text) {
    try {
      await tg("sendMessage", { chat_id: chatId, text: "🎙️ عم افهم الرسالة الصوتية..." });
      text = await transcribeVoice(voiceFileId);
      await tg("sendMessage", { chat_id: chatId, text: `📝 سمعتك تقول: "${text}"` });
    } catch (e) {
      await tg("sendMessage", { chat_id: chatId, text: `صار خطأ وأنا عم افهم الصوت 😕\n(${String(e).slice(0, 150)})` });
      return new Response("ok");
    }
  }

  if (text === "/start" || text === "/help") {
    await tg("sendMessage", { chat_id: chatId, text: WELCOME, reply_markup: MENU_KEYBOARD });
    return new Response("ok");
  }
  if (!text) {
    await tg("sendMessage", { chat_id: chatId, text: "ابعتلي طلبك كرسالة مكتوبة 🙏\nمثال: رصيد حسن عباس\nأو اكتب: القائمة" });
    return new Response("ok");
  }

  // أوامر الاستعلام السريعة (قائمة/مبيعات/نواقص/ديون/سعر/حد التنبيه)
  try {
    if (await handleCommand(chatId, text)) return new Response("ok");
  } catch (e) {
    await tg("sendMessage", { chat_id: chatId, text: `صار خطأ وأنا عم جيب البيانات 😕 جرّب كمان مرة.\n(${String(e).slice(0, 100)})` });
    return new Response("ok");
  }

  // استعلامات الزبائن (رصيد / كشف حساب) — قبل محلّل التذكيرات
  const { wantPdf, text: textForQuery } = stripPdfTrigger(text);
  const q = extractCustomerQuery(textForQuery);
  if (q) {
    try {
      if (q.kind === "statement" && wantPdf) await handleStatementFileCommand(chatId, q.name);
      else await handleCustomerQuery(chatId, q.kind, q.name);
    }
    catch (e) { await tg("sendMessage", { chat_id: chatId, text: `صار خطأ وأنا عم جيب البيانات 😕 جرّب كمان مرة.\n(${String(e).slice(0, 100)})` }); }
    return new Response("ok");
  }

  const parsed = parseReminder(text);
  if (!parsed.ok) {
    // ما تعرّفنا عليها كأمر محدد ولا تذكير — نعتبرها سؤال حر ونمرّرها مباشرة للذكاء الاصطناعي
    // (بدون ما يحتاج المستخدم يكتب "اسأل" بالأول)
    await handleAiQuestion(chatId, text);
    return new Response("ok");
  }

  await restPost("reminders", { chat_id: chatId, body: parsed.body, remind_at: parsed.remindUtc.toISOString(), raw_message: text });
  const when = formatWhen(parsed.local, localNow());
  await tg("sendMessage", { chat_id: chatId, text: `تمام ✅ رح ذكّرك ${when}:\n${parsed.body}` });
  return new Response("ok");
});
