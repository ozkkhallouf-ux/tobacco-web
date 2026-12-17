"use strict";
// سطر دفتر (File12n) من «وحدة السندات» في الإداري: ForBill = 2 وBillKind 1 (قبض R.V) أو 2 (دفع P.V).
//
// في هذه الأسطر BillSeq هو رقم السند داخل جدول السندات (يبدأ من 1)، لا رقم رأس فاتورة في File15n. التعريف السابق
// («BillSeq لا يقابل أي رأس فاتورة») ينكسر حين يبلغ ترقيم السندات أرقام رؤوس الفواتير القائمة: يصادف رقم السند
// فاتورة قديمة لطرف آخر، فتُعامل سندات القبض كأسطر فاتورة وتسقط من «آخر دفعة» ودفعات اليوم. ForBill = 1 أسطر فاتورة حقيقية لها رأس. سطر بلا ForBill (لقطة قديمة) يبقى على التعريف السابق.
//
// يقبل الشكلين: كائن المحوّل (billKind/forBill) وصف normalize (bill_kind/for_bill).

const kindOf = (e) => Number(e.billKind ?? e.bill_kind) || 0;
function forBillOf(e) {
  const v = e.forBill ?? e.for_bill;
  if (v === null || v === undefined || String(v).trim() === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

function isVoucherUnitLine(e) {
  const k = kindOf(e);
  return forBillOf(e) === 2 && (k === 1 || k === 2);
}

// سند (لا فاتورة): قيد يومية (BillKind 0)، أو سطر وحدة السندات. hasHead(seq) اختياري للتعريف القديم وحده حين
// لا يكون ForBill 1 أو 2 (لقطة قديمة بلا الحقل): BillKind 1/2 وBillSeq لا يقابل رأساً. ForBill = 1 فاتورة دائماً.
function isVoucherLine(e, hasHead = null) {
  const k = kindOf(e);
  if (k === 0) return true;
  if (isVoucherUnitLine(e)) return true;
  if (forBillOf(e) === 1) return false;
  const seq = String(e.billSeq ?? e.bill_seq ?? "").trim();
  return typeof hasHead === "function" && (k === 1 || k === 2) && !!seq && !hasHead(seq);
}

// رقم رأس الفاتورة الذي ينتمي إليه السطر، أو null (سند).
function invoiceSeqOf(e) {
  if (kindOf(e) === 0 || isVoucherUnitLine(e)) return null;
  const seq = String(e.billSeq ?? e.bill_seq ?? "").trim();
  return seq || null;
}

module.exports = { isVoucherUnitLine, isVoucherLine, invoiceSeqOf, forBillOf };
