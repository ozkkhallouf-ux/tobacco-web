// ============================================================================
// نصوص تقارير البوت المالية من بيانات الإداري — منطق نقي بلا شبكة (يُختبر في Node).
//
// لماذا (طلب عمر 2026-12-22): الإداري المصدر المحاسبي الوحيد. كانت أوامر البوت تقرأ جداول متوقفة
// (daily_sales_summary منذ 30/05/2026، وsales_line_items من الأمين المجمّد)، وتعرض معادل الدولار بلصيقة SYP
// لصناديق الليرة، وتحكم على الحداثة بوقت آخر نشر مع أن ناشر الإداري ينشر عند التغيّر فقط.
//
// القواعد:
//   • الحداثة = آخر مزامنة ناجحة للمجال (accounting_provider_status، provider=edari، connection=ok). بيانات قديمة ⇒
//     «غير متاح» مع وقتها، لا رقم ولا صفر، ولا رجوع إلى أي مصدر آخر.
//   • رصيد الزبون بعملة حسابه كما هو في الإداري (balanceAccountCcy لحساب الليرة)، بلا أي ضرب بسعر صرف.
//   • صندوق الليرة من box.native (ليرة)؛ أرقام الصندوق العليا معادل بالدولار.
// الحارس: scripts/check-telegram-edari-reports.mjs. النسخة المقابلة للتقارير المجدولة في SQL: الهجرة المقترحة 64.
// ============================================================================

export const MAX_SYNC_AGE_MINUTES = 30;
const DAMASCUS_OFFSET_MS = 3 * 3600000;

const num = (v) => (v === null || v === undefined || v === "" || !Number.isFinite(Number(v)) ? null : Number(v));
const usd2 = (n) => `${n.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: 2 })} $`;
const wholeUsd = (n) => {
  const t = Math.trunc(Math.round(n * 1e6) / 1e6);
  return `${(t === 0 ? 0 : t).toLocaleString("en-US")} $`;
};
const syp0 = (n) => {
  const r = Math.round(n);
  return `${(r === 0 ? 0 : r).toLocaleString("en-US")} ل.س`;
};

export function fmtSyp(v) {
  const n = num(v);
  return n === null ? "—" : syp0(n);
}

// ── الحداثة ──────────────────────────────────────────────────────────────────
export function syncState(rows, domain, now = Date.now()) {
  const row = (Array.isArray(rows) ? rows : []).find((r) => r && r.domain === domain && (r.provider ?? "edari") === "edari");
  const at = row ? Date.parse(String(row.last_sync_at ?? "")) : NaN;
  const ageMinutes = Number.isFinite(at) ? Math.max(0, Math.floor((now - at) / 60000)) : Infinity;
  return { at: Number.isFinite(at) ? at : null, ageMinutes, fresh: !!row && row.connection === "ok" && ageMinutes <= MAX_SYNC_AGE_MINUTES };
}

export function damascusTime(ms) {
  return ms === null || ms === undefined ? "غير معروفة" : new Date(ms + DAMASCUS_OFFSET_MS).toISOString().slice(0, 16).replace("T", " ");
}

export function unavailableText(state) {
  return `⚠️ غير متاح: بيانات الإداري غير محدّثة (آخر مزامنة ناجحة ${damascusTime(state.at)} بتوقيت دمشق).`;
}

export function sourceLine(state) {
  return `📅 المصدر: الإداري — آخر مزامنة ${damascusTime(state.at)}`;
}

// ── الذمم ────────────────────────────────────────────────────────────────────
export function isSypAccount(c) {
  return !!c && c.accountCurrencyIsBase === false;
}

export function isCustomer(c) {
  const cls = String(c?.accountClass ?? "").trim();
  return cls ? cls === "customer" : c?.isSupplier !== true;
}

// الرصيد بعملة الحساب، مقرَّباً إلى أصغر وحدة (سنت/ليرة). حساب ليرة بلا رصيد ليرة ⇒ null لا معادل الدولار.
export function nativeBalance(c) {
  const n = num(isSypAccount(c) ? c.balanceAccountCcy : c?.balance);
  if (n === null) return null;
  const r = isSypAccount(c) ? Math.round(n) : Math.round(n * 100) / 100;
  return r === 0 ? 0 : r;
}

// قائمة الديون: الدولار بلا كسور (قاعدة 19/12)، إلا ما دون الدولار فبسنتاته كي لا يظهر دين حقيقي «0 $».
export function debtText(c) {
  const b = nativeBalance(c);
  if (b === null) return "—";
  if (isSypAccount(c)) return syp0(b);
  return Math.abs(b) < 1 ? usd2(b) : wholeUsd(b);
}

export function sypBalanceLine(c) {
  const b = nativeBalance(c);
  if (b === null) return "غير متاح بالليرة من الإداري ⚠️";
  if (b > 0) return `${syp0(b)} — عليه (مدين) 🔴`;
  if (b < 0) return `${syp0(-b)} — له (دائن) 🟢`;
  return "صفر ✅";
}

// حسابات المبيع النقدي العامة ليست ديوناً (قرار المالك 2026-12-22). بالمعرّف لا بالاسم، والقائمة نفسها في
// src/customer-intelligence.js والهجرة المقترحة 64.
export const GENERIC_CASH_ACCOUNT_GUIDS = Object.freeze([
  "d470d1c2-bc09-4f30-a2a0-f81bea488b70", // زبون دولار
  "2c7f511b-1cf7-4245-9b9c-973a0cb8c79d", // زبون سوري
  "c59375d7-488d-4f19-8f8f-26cf0da85356", // زبون نقدي
  "63102e1d-7063-4dcf-abad-37e4f94eb37f" // بسطة
]);

export function isGenericCashAccount(c) {
  return GENERIC_CASH_ACCOUNT_GUIDS.includes(String(c?.customerGuid ?? "").toLowerCase());
}

// المدينون: زبائن فقط، رصيد عملة الحساب موجب، بلا الحسابات النقدية العامة. لا عتبة أخرى: لا يسقط دين حقيقي.
export function debtorSummary(items) {
  const debtors = (Array.isArray(items) ? items : []).filter((c) => isCustomer(c) && !isGenericCashAccount(c) && (nativeBalance(c) ?? 0) > 0);
  const byNative = (a, b) => nativeBalance(b) - nativeBalance(a);
  const usd = debtors.filter((c) => !isSypAccount(c)).sort(byNative);
  const syp = debtors.filter(isSypAccount).sort(byNative);
  const sum = (list) => list.reduce((s, c) => s + nativeBalance(c), 0);
  return { usd, syp, usdTotal: sum(usd), sypTotal: sum(syp) };
}

export function debtsText(items, state, top = 10) {
  const d = debtorSummary(items);
  if (!d.usd.length && !d.syp.length) return `✅ ما في ديون — كل الزبائن مسدّدين.\n\n${sourceLine(state)}`;
  const list = (rows) => rows.slice(0, top).map((c, i) => `${i + 1}. ${c.name ?? c.key}: ${debtText(c)}`).join("\n");
  let msg = `💰 الديون — ${d.usd.length + d.syp.length} زبون مدين\n`;
  if (d.usd.length) msg += `\n💵 حسابات الدولار: ${d.usd.length} — الإجمالي ${wholeUsd(d.usdTotal)}\n${list(d.usd)}\n`;
  if (d.syp.length) msg += `\n🇸🇾 حسابات الليرة: ${d.syp.length} — الإجمالي ${syp0(d.sypTotal)}\n${list(d.syp)}\n`;
  return `${msg}\n${sourceLine(state)}`;
}

// ── الدفعات والصناديق ────────────────────────────────────────────────────────
export function paymentAmountText(p) {
  const amount = num(p?.amount ?? p?.paid);
  if (p?.currency === "SYP" && num(p.amountOriginal) !== null) {
    return `${syp0(Number(p.amountOriginal))}${amount === null ? "" : ` (${usd2(amount)})`}`;
  }
  return amount === null ? "—" : wholeUsd(amount);
}

export function cashboxText(box) {
  const name = box?.name || box?.code || "صندوق";
  const moved = (num(box?.transferIn) ?? 0) !== 0 || (num(box?.transferOut) ?? 0) !== 0;
  if (box?.currency === "SYP") {
    const v = ["opening", "incoming", "outgoing", "closing"].map((k) => num(box.native?.[k]));
    if (v.includes(null)) return `${name}\n• ⚠️ رصيد الليرة غير متاح من الإداري`;
    const note = moved ? " (مع المناقلات)" : "";
    return `${name}\n• بداية اليوم: ${syp0(v[0])}\n• الوارد${note}: ${syp0(v[1])}\n• الصادر${note}: ${syp0(v[2])}\n• نهاية الصندوق: ${syp0(v[3])}`;
  }
  const v = ["opening", "externalIncoming", "externalOutgoing", "closing"].map((k) => num(box?.[k]));
  if (v.includes(null)) return `${name}\n• ⚠️ رصيد الصندوق غير متاح من الإداري`;
  const lines = [`• بداية اليوم: ${usd2(v[0])}`, `• الوارد من العمل: ${usd2(v[1])}`];
  if ((num(box.transferIn) ?? 0) !== 0) lines.push(`• مناقلات داخلة: ${usd2(Number(box.transferIn))}`);
  lines.push(`• الصادر للعمل: ${usd2(v[2])}`);
  if ((num(box.transferOut) ?? 0) !== 0) lines.push(`• مناقلات خارجة: ${usd2(Number(box.transferOut))}`);
  lines.push(`• نهاية الصندوق: ${usd2(v[3])}`);
  return `${name}\n${lines.join("\n")}`;
}

// ── المبيعات ─────────────────────────────────────────────────────────────────
export function salesText(summary, today, state) {
  if (!state.fresh) return `📊 مبيعات اليوم\n${unavailableText(state)}`;
  if (!summary || summary.provider !== "edari" || summary.report_date !== today || num(summary.net_sales) === null) {
    return `📊 مبيعات اليوم (${today})\n⚠️ لم يصل تقرير اليوم من الإداري بعد.`;
  }
  let msg = `📊 مبيعات اليوم (${today})\nصافي المبيعات: ${usd2(num(summary.net_sales))}`;
  if (num(summary.sales_bill_count) !== null) msg += `\nالفواتير: ${summary.sales_bill_count}`;
  if (num(summary.discounts)) msg += `\nالحسومات: ${usd2(num(summary.discounts))}`;
  if (num(summary.returns)) msg += `\nالمرتجعات: ${usd2(num(summary.returns))}`;
  return `${msg}\n\n${sourceLine(state)}`;
}

// آخر تقرير لكل يوم من الإداري، الأقدم أولاً. تقارير الأمين تُسقط.
export function dailySalesSeries(rows, days = 30) {
  const byDay = new Map();
  for (const r of Array.isArray(rows) ? rows : []) {
    const s = r?.summary;
    if (!s || s.provider !== "edari" || num(s.net_sales) === null || !/^\d{4}-\d\d-\d\d$/.test(String(s.report_date))) continue;
    const prev = byDay.get(s.report_date);
    if (!prev || String(r.created_at) > prev.at) byDay.set(s.report_date, { at: String(r.created_at), day: s.report_date, value: num(s.net_sales) });
  }
  return [...byDay.values()].sort((a, b) => (a.day < b.day ? -1 : 1)).slice(-days).map(({ day, value }) => ({ day, value }));
}

const qty = (n) => n.toLocaleString("en-US", { maximumFractionDigits: 2 });

// كميات اليوم حسب القناة. تفصيل كل مادة لليوم غير منشور من الإداري، فلا يُخترع.
export function quantitiesText(payload, today, state) {
  if (!state.fresh) return `📦 كميات اليوم\n${unavailableText(state)}`;
  const rows = payload?.provider === "edari" && Array.isArray(payload.sales) ? payload.sales : null;
  if (!rows) return `📦 كميات اليوم (${today})\n⚠️ لم يصل تقرير اليوم من الإداري بعد.`;
  const sales = rows.filter((r) => String(r.billType ?? "").startsWith("sale:") && num(r.units) !== null);
  if (!sales.length) return `📦 لا توجد مبيعات مسجّلة في الإداري اليوم (${today}).\n\n${sourceLine(state)}`;
  const totals = new Map();
  for (const r of sales) totals.set(r.unit || "وحدة", (totals.get(r.unit || "وحدة") ?? 0) + Number(r.units));
  const total = [...totals].sort((a, b) => b[1] - a[1]).map(([u, q]) => `${qty(q)} ${u}`).join(" + ");
  const lines = sales.map((r) => `• ${r.label ?? r.billType}: ${qty(Number(r.units))} ${r.unit || "وحدة"}`);
  return `📦 كميات مبيعات اليوم (${today})\nالإجمالي: ${total}\n${lines.join("\n")}\n\n${sourceLine(state)}`;
}

export function itemSalesText(item, summary, state) {
  const factor = num(item.unit2Factor) ?? 0;
  const show = (v) => {
    const n = num(v) ?? 0;
    return factor > 0 ? `${qty(n / factor)} ${item.unit2Name || "كرتونة"}` : `${qty(n)} ${item.unit1Name || "وحدة"}`;
  };
  let msg = `📦 حركة مبيع: ${item.name}\nمن ${summary?.fromDate ?? "—"} إلى ${summary?.toDate ?? "—"}\n\n`;
  msg += `• المبيع: ${show(item.saleQty)} في ${num(item.saleInvoiceCount) ?? 0} فاتورة\n`;
  if (num(item.returnQty)) msg += `• المرتجع: ${show(item.returnQty)} في ${num(item.returnInvoiceCount) ?? 0} فاتورة\n`;
  msg += `• الصافي: ${show((num(item.saleQty) ?? 0) - (num(item.returnQty) ?? 0))}\n`;
  return `${msg}\n${sourceLine(state)}`;
}

// ── مزامنة الأسعار مع الإداري وحالة النظام ─────────────────────────────────────
export function priceSyncText(worker, pending, now = Date.now()) {
  const at = Date.parse(String(worker?.last_seen_at ?? ""));
  const age = Number.isFinite(at) ? Math.floor((now - at) / 60000) : Infinity;
  const failed = pending.filter((r) => r.status !== "pending" && r.status !== "synced").length;
  const waiting = pending.filter((r) => r.status === "pending").length;
  const ok = age <= 10 && failed === 0;
  const seen = `آخر اتصال للعامل: ${damascusTime(Number.isFinite(at) ? at : null)}`;
  if (ok && waiting === 0) return { ok, text: `✅ أسعار الموقع والإداري متزامنة\nلا يوجد سعر بانتظار الكتابة.\n${seen}` };
  const parts = [];
  if (age > 10) parts.push("عامل مزامنة الأسعار لا يستجيب");
  if (failed) parts.push(`${failed} سعر فشلت كتابته`);
  if (waiting) parts.push(`${waiting} سعر بانتظار الكتابة`);
  return { ok, text: `${ok ? "🟡" : "⚠️"} مزامنة الأسعار مع الإداري\n${parts.map((p) => `• ${p}`).join("\n")}\n${seen}` };
}

export const STATUS_DOMAINS = [
  ["stock", "المخزون"], ["receivables", "أرصدة الزبائن وحركاتهم"], ["invoices", "الفواتير"],
  ["supabase_sync", "الدفعات والصناديق"], ["reports_profit", "المبيعات والمصاريف"]
];

export function systemStatusText(rows, price, now = Date.now()) {
  const states = STATUS_DOMAINS.map(([d, label]) => ({ label, s: syncState(rows, d, now) }));
  const bad = states.filter((x) => !x.s.fresh).length + (price.ok ? 0 : 1);
  const lines = states.map(({ label, s }) => `${s.fresh ? "🟢" : "🔴"} ${label}: آخر مزامنة ${damascusTime(s.at)}`);
  lines.push(`${price.ok ? "🟢" : "🔴"} كتابة الأسعار على الإداري`);
  return `🩺 حالة النظام (الإداري)\n${bad ? `⚠️ ${bad} بند يحتاج متابعة` : "✅ كل الأنظمة تعمل بشكل طبيعي"}\n\n${lines.join("\n")}`;
}
