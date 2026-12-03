"use strict";
// من الفاتورة الموحّدة إلى إيصال الكاشير 80mm بالشكل الذي يرسمه
// ozk-print-bridge/live-renderer/OzkReceiptRenderer.psm1 (التصميم المطبوع على الكاشير اليوم؛ المعاينة:
// workers/render-receipt-previews.ps1). الرسّام الأقدم في جذر ozk-print-bridge يلفّ إجماليات الليرة
// ذات 7 أرقام على سطرين (معاينة 6994)، فلا يُستعمل لإيصالات الإداري. نفس حقول
// Convert-SnapshotToReceipt في ozk-print-bridge.ps1، فالإيصال يخرج بالتصميم الحالي نفسه.
// نقي وبلا وصول: لا يقرأ برنامجاً ولا يطبع. الجسر القائم لا يتغيّر.

const MERCHANT = Object.freeze({
  MerchantName: "مركز أبو زياد",
  Subtitle: "لتجارة التبغ الدخان الوطني والمستورد",
  CommercialRegister: "0310109105",
  Phones: "0984000662 - 0985000771",
  CenterPhone: "0994092038",
  Address: "دوما / ساحة الغنم",
  SaleDescription: "صفة البيع من تاجر جملة الجملة إلى تاجر جملة ومفرق",
});

function receiptError(msg) {
  const e = new Error(`receipt model: ${msg}`);
  e.code = "RECEIPT_MODEL_INVALID";
  return e;
}

// وقت الإنشاء بساعة مكانه (الإزاحة المحفوظة في الطابع)، لا بمنطقة الجهاز الذي يرسم.
const ZONED = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;
// التاريخ والوقت المطبوعان معاً من لحظة الإدخال نفسها (ملاحظة عمر 2026-12-03): فاتورة تاريخها 12/1 أُدخلت
// 12/2 الساعة 1:10 بعد منتصف الليل كانت تُطبع «2026/12/1 1:10 AM» فتبدو قبل يوم كامل. تاريخ الفاتورة المحاسبي
// يبقى على A4 وفي الأرشيف؛ إيصال الكاشير يحكي متى أُدخل.
function stamp(createdAt) {
  const m = ZONED.exec(String(createdAt || ""));
  if (!m) throw receiptError("createdAt with an explicit offset required (time printed on the receipt)");
  const h = Number(m[4]);
  return { date: `${Number(m[1])}/${Number(m[2])}/${Number(m[3])}`, time: `${h % 12 === 0 ? 12 : h % 12}:${m[5]} ${h < 12 ? "AM" : "PM"}` };
}

// الكمية لكل وحدة بترتيب أول ظهور. لا تُرجع شيئاً حين تكون الوحدة واحدة أو حين يغيب اسم وحدة أي سطر
// (لا تخمين لاسم وحدة؛ يبقى سطر «الكمية:» الإجمالي كما في جسر الأمين).
const round3 = (x) => Math.round((Number(x) + Number.EPSILON) * 1000) / 1000;
function quantityByUnit(lines) {
  const by = new Map();
  for (const l of lines) {
    const unit = String(l.unit || "").trim();
    if (!unit) return null;
    by.set(unit, (by.get(unit) || 0) + Number(l.qty));
  }
  return by.size > 1 ? [...by].map(([Unit, q]) => ({ Unit, Quantity: round3(q) })) : null;
}

// balance: { found, previous, current } بعملة الفاتورة.
// قرار المالك (2026-12-02): المبالغ تُعرض بمنزلتين؛ التقريب مرة واحدة هنا على القيمة الكاملة
// (لا تقريب وسيط قبل الضرب بسعر الليرة)، فلا تظهر فروق نصف السنت (phase P). سعر الوحدة يبقى كما هو.
const round2 = (x) => Math.round((Number(x) + Number.EPSILON) * 100) / 100;

// partyPhone: هاتف بطاقة الزبون كنص (الصفر البادئ محفوظ). فارغ ⇒ لا حقل، والرسّام لا يرسم سطراً.
function toReceiptModel(canonical, { itemName, partyName = null, partyPhone = null, balance = null } = {}) {
  if (!canonical || canonical.schema !== "ozk.canonical-invoice.v1") throw receiptError("canonical invoice v1 required");
  if (canonical.kind !== "sale") throw receiptError(`kind ${canonical.kind} is not a cashier receipt`);
  if (typeof itemName !== "function") throw receiptError("itemName resolver required");
  const number = Number(canonical.number);
  if (!Number.isInteger(number)) throw receiptError("integer invoice number required");
  let totalQuantity = 0;
  const Lines = canonical.lines.map((l) => {
    const name = String(itemName(l.itemId) || "").trim();
    if (!name) throw receiptError(`no name for item ${l.itemId}`);
    totalQuantity += l.qty;
    // إيصال 80mm لا عمود وحدة فيه (والجسر لا يُلمس)، فالسطر المعروض بوحدة غير الأولى (كرتونة كاملة)
    // يحمل اسم وحدته بجانب اسم المادة، كي لا يُقرأ «5» على أنها 5 كروز.
    const shown = l.unitFactor > 1 && String(l.unit || "").trim() ? `${name} (${String(l.unit).trim()})` : name;
    return { Name: shown, Quantity: l.qty, UnitPrice: l.price, Total: round2(l.qty * l.price - l.discount + l.extra) };
  });
  const byUnit = quantityByUnit(canonical.lines);
  const when = stamp(canonical.createdAt);
  const found = !!(balance && balance.found === true && Number.isFinite(balance.current) && Number.isFinite(balance.previous));
  return {
    ...MERCHANT,
    InvoiceNumber: number,
    Date: when.date,
    Time: when.time,
    CustomerName: String(partyName ?? canonical.partyName ?? "").trim() || "-",
    ...(typeof partyPhone === "string" && partyPhone.trim() ? { CustomerPhone: partyPhone.trim() } : {}),
    Description: "-",
    Lines,
    GrossTotal: round2(canonical.total),
    Discount: round2(canonical.discount),
    TotalExtra: round2(canonical.extra),
    NetTotal: round2(canonical.total - canonical.discount + canonical.extra),
    Payment: round2(canonical.paid),
    PreviousBalance: found ? round2(balance.previous) : 0,
    CurrentBalance: found ? round2(balance.current) : 0,
    ItemCount: Lines.length,
    TotalQuantity: totalQuantity,
    ...(byUnit ? { QuantityByUnit: byUnit } : {}),
    CurrencyIso: String(canonical.currency || "").trim().toUpperCase(),
    BalanceFound: found,
  };
}

module.exports = { MERCHANT, toReceiptModel };
