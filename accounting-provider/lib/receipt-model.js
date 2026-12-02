"use strict";
// من الفاتورة الموحّدة إلى إيصال الكاشير 80mm بالشكل الذي يرسمه
// ozk-print-bridge/OzkReceiptRenderer.psm1 (Invoke-OzkReceiptDrawing) — نفس حقول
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
function clock(createdAt) {
  const m = ZONED.exec(String(createdAt || ""));
  if (!m) throw receiptError("createdAt with an explicit offset required (time printed on the receipt)");
  const h = Number(m[4]);
  return `${h % 12 === 0 ? 12 : h % 12}:${m[5]} ${h < 12 ? "AM" : "PM"}`;
}

// balance: { found, previous, current } بعملة الفاتورة.
function toReceiptModel(canonical, { itemName, partyName = null, balance = null } = {}) {
  if (!canonical || canonical.schema !== "ozk.canonical-invoice.v1") throw receiptError("canonical invoice v1 required");
  if (canonical.kind !== "sale") throw receiptError(`kind ${canonical.kind} is not a cashier receipt`);
  if (typeof itemName !== "function") throw receiptError("itemName resolver required");
  const number = Number(canonical.number);
  if (!Number.isInteger(number)) throw receiptError("integer invoice number required");
  const [y, mo, d] = canonical.date.split("-").map(Number);
  let totalQuantity = 0;
  const Lines = canonical.lines.map((l) => {
    const name = String(itemName(l.itemId) || "").trim();
    if (!name) throw receiptError(`no name for item ${l.itemId}`);
    totalQuantity += l.qty;
    return { Name: name, Quantity: l.qty, UnitPrice: l.price, Total: l.qty * l.price - l.discount + l.extra };
  });
  const found = !!(balance && balance.found === true && Number.isFinite(balance.current) && Number.isFinite(balance.previous));
  return {
    ...MERCHANT,
    InvoiceNumber: number,
    Date: `${y}/${mo}/${d}`,
    Time: clock(canonical.createdAt),
    CustomerName: String(partyName ?? canonical.partyName ?? "").trim() || "-",
    Description: "-",
    Lines,
    GrossTotal: canonical.total,
    Discount: canonical.discount,
    TotalExtra: canonical.extra,
    NetTotal: canonical.total - canonical.discount + canonical.extra,
    Payment: canonical.paid,
    PreviousBalance: found ? balance.previous : 0,
    CurrentBalance: found ? balance.current : 0,
    ItemCount: Lines.length,
    TotalQuantity: totalQuantity,
    CurrencyIso: String(canonical.currency || "").trim().toUpperCase(),
    BalanceFound: found,
  };
}

module.exports = { MERCHANT, toReceiptModel };
