// ============================================================================
// بوت المستودعات «OZK STOCK» — دورة تسجيل المناقلة والاستلام: مسودة ← معلّقة ← سُجّلت في الإداري (أو ملغاة). منطق نقي بلا شبكة.
//
// السجل هنا ورقة متابعة فقط: لا يغيّر أي كمية ولا يكتب في الإداري. القيد يدخله المحاسب، ثم يضغط «سُجّلت في الإداري».
// السطر المحسوم: { id, code, name, unit1, unit2, factor, qty, available, short } وqty بالوحدة الأولى.
// السطر المنتظر اختيار المادة: { raw, pairs, options: [{ id, code, name }] }.
// kind: transfer (from_key ← to_key) أو receipt (supplier ← to_key، بلا from_key).
// ============================================================================
import "./telegram-format.js";
import { WAREHOUSES, messageLines, parseHeader, parseReceipt, parseReceiptHeader, parseTransfer, resolveLine, splitQuantity, formatQty } from "./stock-bot-text.js";

const f = globalThis.ozkTelegramFormat;
const MAX_LINES = 25; // البطاقة رسالة تيليغرام واحدة (4096)
const MAX_OPTIONS = 10;
const LIST_LIMIT = 20;
const cut = (s) => f.name(s, "—", 45);
const store = (key) => WAREHOUSES.find((w) => w.key === key);
const isReceipt = (t) => t.kind === "receipt";
const noun = (t) => (isReceipt(t) ? "استلام" : "مناقلة");
const route = (t) => `${isReceipt(t) ? `من ${f.name(t.supplier, "—", 80)}` : store(t.from_key).label} إلى ${store(t.to_key).label}`;
const unresolved = (t) => t.lines.findIndex((l) => l.options);

const PROBLEM = {
  no_quantity: "بلا كمية. مثال: ماستر طويل 5 كرتونة",
  not_found: "لم أجد هذه المادة",
  factor_missing: "معامل الكرتونة غير معرّف في بطاقة المادة، اكتبها بالوحدة الأولى",
  no_big_unit: "هذه المادة ليس لها كرتونة",
  unit_not_on_item: "الوحدة لا تناسب هذه المادة",
  unit_repeated: "الوحدة مكررة في السطر",
  zero: "الكمية صفر",
  fraction: "الكمية ليست عدداً صحيحاً",
  duplicate: "المادة مكررة، اجمعها في سطر واحد",
};
export const RECEIPT_EXAMPLE = ["استلام من شركة النخلة إلى المركز", "ماستر طويل ورق 5 كرتونة"];
const HEADER_PROBLEM = {
  warehouse: "السطر الأول بلا مستودع واحد واضح، مثل الاحتياطي أو المركز.",
  supplier: "السطر الأول بلا اسم الشركة.",
  internal: "هذه مناقلة بين مستودعين، فاكتب المسار وحده في السطر الأول، مثل: الاحتياطي إلى المركز",
};

// هل الرسالة تسجيل؟ «استلمنا البضاعة» وتحتها كلام بلا أي كمية حديث بين الموظفين.
export function isRecord(text) {
  const [head, ...rest] = messageLines(text);
  if (!rest.length) return false;
  return Boolean(parseHeader(head) || (parseReceiptHeader(head) && rest.some((l) => splitQuantity(l).pairs)));
}

const resolved = (r) => ({ id: r.item.id, code: r.item.code, name: r.item.name, unit1: r.item.unit1, unit2: r.item.unit2, factor: r.item.factor, qty: r.qty, available: r.available, short: r.short });

// رسالة الموظف ⇒ { problems: [نص] } أو { row }. لا مسودة ناقصة: سطر لا يُصلحه اختيار من أزرار يرفض الرسالة كلها.
export function draftFrom(items, text) {
  const receipt = parseReceipt(items, text);
  const t = receipt || parseTransfer(items, text);
  if (!t) return null;
  if (t.error === "closed") return { problems: [`المستودع «${store(t.closed).label}» غير موجود في شركة الإداري لهذه السنة.`] };
  if (t.error) return { problems: [HEADER_PROBLEM[t.error], ...(t.error === "internal" ? [] : ["مثال:", ...RECEIPT_EXAMPLE])] };
  if (!t.lines.length) return { problems: ["لا يوجد أي مادة تحت السطر الأول."] };
  if (t.lines.length > MAX_LINES) return { problems: [`أكثر من ${MAX_LINES} مادة. قسّمها على رسالتين.`] };
  const problems = t.lines.filter((l) => l.status !== "ok" && l.status !== "choose")
    .map((l) => `• ${cut(l.raw)}: ${parseHeader(l.raw) || parseReceiptHeader(l.raw) ? "مسار ثانٍ، أرسله في رسالة منفصلة" : PROBLEM[l.status]}`);
  if (problems.length) return { problems };
  const lines = t.lines.map((l) => (l.status === "ok" ? resolved(l) : { raw: l.raw, pairs: l.pairs, options: l.options.slice(0, MAX_OPTIONS).map(({ id, code, name }) => ({ id, code, name })) }));
  return { row: { ...(receipt ? { kind: "receipt", supplier: t.supplier } : { from_key: t.from }), to_key: t.to, lines, notes: t.notes.join(" / ") || null } };
}

// اختيار المادة لسطر منتظر: { lines } أو { error }.
export function pickOption(transfer, index, option, items) {
  const line = transfer.lines[index];
  const chosen = line && line.options && line.options[option];
  if (!chosen) return { error: "هذا الاختيار لم يعد متاحاً." };
  const item = items.find((i) => i.id === chosen.id);
  if (!item) return { error: "هذه المادة لم تعد في قائمة الإداري." };
  if (transfer.lines.some((l) => l.id === item.id)) return { error: PROBLEM.duplicate };
  const r = resolveLine(item, line.pairs, isReceipt(transfer) ? null : store(transfer.from_key).store);
  if (r.status !== "ok") return { error: PROBLEM[r.status] };
  return { lines: transfer.lines.map((l, i) => (i === index ? resolved(r) : l)) };
}

// الانتقالات المسموحة وحدها. «تراجع» يعيد مناقلة عُلّمت مسجَّلة بالخطأ إلى المعلّقة كي لا تختفي.
export const ACTIONS = Object.freeze({
  ok: { from: ["draft"], to: "pending", said: "أكّدها" },
  done: { from: ["pending"], to: "recorded", said: "سجّلها في الإداري" },
  undo: { from: ["recorded"], to: "pending", said: "أعادها إلى المعلّقة" },
  no: { from: ["draft", "pending"], to: "cancelled", said: "ألغاها" },
});
export function allowed(transfer, action) {
  const a = Object.hasOwn(ACTIONS, action) ? ACTIONS[action] : null;
  return Boolean(a && a.from.includes(transfer.status) && !(action === "ok" && unresolved(transfer) >= 0));
}

const TITLE = { draft: "📝 مسودة، لم تُؤكَّد بعد", pending: "⏳ معلّقة، بانتظار الإدخال في الإداري", recorded: "✅ سُجّلت في الإداري", cancelled: "❌ ملغاة" };

export function transferCard(t, when) {
  const at = unresolved(t);
  const data = (action, ...rest) => ["t", action, t.id, t.rev, ...rest].join(":");
  const button = (text, action, ...rest) => ({ text, callback_data: data(action, ...rest) });
  const lines = t.lines.map((l, i) => (l.options
    ? `${i + 1}. ❓ ${cut(l.raw)}`
    : `${i + 1}. ${cut(l.name)}: ${formatQty(l, l.qty)}${l.short ? ` ⚠️ المتوفر ${formatQty(l, l.available)}` : ""}`));
  const keyboard = [];
  if (t.status === "draft" && at >= 0) for (const [i, o] of t.lines[at].options.entries()) keyboard.push([button(`${o.name}${o.code ? ` (${o.code})` : ""}`.slice(0, 60), "pick", at, i)]);
  if (allowed(t, "ok")) keyboard.push([button("✅ تأكيد", "ok")]);
  if (allowed(t, "done")) keyboard.push([button("✅ سُجّلت في الإداري", "done")]);
  if (allowed(t, "no")) keyboard.push([button("❌ إلغاء", "no")]);
  if (allowed(t, "undo")) keyboard.push([button("↩️ تراجع، لم تُسجَّل", "undo")]);
  return {
    text: [
      `${isReceipt(t) ? "📥" : "🔄"} ${noun(t)} رقم \u2066${t.id}\u2069`,
      TITLE[t.status],
      "",
      route(t),
      ...lines,
      ...(t.notes ? ["", `ملاحظة: ${f.name(t.notes, "—", 200)}`] : []),
      "",
      `المرسل: ${cut(t.sender_name)}، ${when(Date.parse(t.created_at))}`,
      ...t.events.slice(-4).map((e) => `${ACTIONS[e.action].said}: ${cut(e.by)}، ${when(Date.parse(e.at))}`),
      ...(t.status === "draft" && at >= 0 ? ["", `اختر المادة المقصودة في السطر ${at + 1}:`] : []),
    ],
    keyboard,
  };
}

// قائمة المعلّقة، والمسودات المنسية معها. زر لكل مناقلة يعيد إظهار بطاقتها.
export function pendingList(open, when) {
  if (!open.length) return { text: ["✅ لا يوجد شيء معلّق: كل المناقلات والاستلامات أُدخلت في الإداري."], keyboard: [] };
  const shown = open.slice(0, LIST_LIMIT);
  const row = (t) => `• ${noun(t)} \u2066${t.id}\u2069: ${route(t)}، عدد المواد ${t.lines.length}، ${cut(t.sender_name)}، ${when(Date.parse(t.created_at))}`;
  const block = (title, status) => { const list = shown.filter((t) => t.status === status); return list.length ? ["", title, ...list.map(row)] : []; };
  return {
    text: [
      `⏳ مناقلات واستلامات لم تُسجَّل في الإداري بعد: ${open.length}`,
      ...block("بانتظار المحاسب:", "pending"),
      ...block("مسودات لم يؤكّدها أحد:", "draft"),
      ...(open.length > shown.length ? ["", `و${open.length - shown.length} غيرها تظهر بعد إنهاء هذه.`] : []),
    ],
    keyboard: shown.map((t) => [{ text: `${noun(t)} ${t.id}`, callback_data: `t:view:${t.id}:0` }]),
  };
}

// المعلّقة تفسّر جزءاً من الرصيد السالب: تُخصم قبل الاقتراح كي لا تُقترح المناقلة نفسها مرة ثانية. لا تُنشئ سالباً جديداً في المصدر:
// قد تكون دخلت الإداري ولم يُضغط زرّها بعد.
export function applyPending(items, open) {
  const byId = new Map(items.map((i) => [i.id, { ...i, stores: { ...i.stores } }]));
  for (const t of open.filter((x) => x.status === "pending")) {
    const from = isReceipt(t) ? null : store(t.from_key).store;
    const to = store(t.to_key).store;
    for (const l of t.lines) {
      const s = byId.get(l.id)?.stores;
      if (!s || !(s[to] < 0)) continue;
      const covered = Math.min(-s[to], l.qty);
      s[to] += covered;
      if (from && s[from] > 0) s[from] = Math.max(0, s[from] - covered);
    }
  }
  return [...byId.values()];
}
