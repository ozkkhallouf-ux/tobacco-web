"use strict";
// مزوّد الأمين — وصف فقط في المرحلة 1.
//
// السلوك الإنتاجي الحالي يبقى في السكربتات القائمة كما هي، بلا أي تعديل. هذا الملف
// يسجّل أيّ سكربت يخدم أيّ مجال، فيصبح الجرد قابلاً للفحص الآلي
// (scripts/check-accounting-provider.mjs يتحقق أن كل ملف مذكور موجود).
// وكيل أحداث الفواتير يُذكر هنا بمكتبته فقط: حارس check-ameen-invoice-events.mjs يمنع أي ملف
// من ذكر اسم الوكيل نفسه ما دام غير مفعَّل من المستودع.
// نقل سكربت ليمرّ عبر واجهة المزوّد خطوة لاحقة منفصلة بموافقة المالك.

const IMPLEMENTED_BY = Object.freeze({
  "read.items": ["tools/pull-item-numbers.ps1", "tools/push-item-details.ps1", "scripts/refresh-ameen-item-snapshot.mjs"],
  "read.stock": ["tools/ameen-sync-agent.ps1", "tools/ameen-stock-query.sql", "tools/push-ameen-warehouse-stock.ps1"],
  "read.parties": ["tools/ameen-sync-agent.ps1", "tools/push-customer-currency.ps1"],
  "read.balances": ["tools/ameen-customer-balances-query.sql", "tools/push-ameen-account-balances.ps1"],
  "read.ledger": ["tools/push-customer-movements.ps1"],
  "read.invoices": [
    "tools/ameen-invoice-events-lib.ps1",
    "tools/push-customer-invoices.ps1",
    "tools/push-sales-line-items.ps1",
    "tools/push-invoice-series.ps1",
    "tools/pull-purchase-invoices-from-ameen.ps1",
    "tools/manual-a4-print/lib/search-query.sql",
    "tools/manual-a4-print/lib/lines-query.sql",
    "tools/drive-invoice-archive/lib/changed-invoices-query.sql",
    "tools/cashier-reprint/cashier-reprint-lib.ps1",
    "ozk-print-bridge/ozk-print-bridge.ps1",
  ],
  "read.receipts": ["tools/drive-invoice-archive/lib/receipts-query.sql"],
  "read.cash": ["tools/push-daily-movement.ps1", "tools/ameen-daily-summary.ps1"],
  "read.profit": ["tools/push-daily-profit.ps1", "tools/daily-profit-lib.ps1", "tools/push-item-costs.ps1"],
  "read.prices": ["tools/publish-price-sync-status.ps1", "tools/verify-prices.ps1"],
  "write.prices": ["tools/sync-approved-prices-to-ameen.ps1", "tools/apply-approved-prices-to-ameen.ps1"],
});

const ameenProviderDescriptor = Object.freeze({
  id: "ameen",
  runtime: "legacy-scripts",
  implementedBy: IMPLEMENTED_BY,
});

module.exports = { ameenProviderDescriptor };
