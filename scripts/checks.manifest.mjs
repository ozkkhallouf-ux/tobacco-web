// ============================================================================
// قائمة الفحوص التي تشكّل بوابة `npm run check` — مصدر الحقيقة الوحيد.
//
// لماذا وُجد هذا الملف: كانت السلسلة سطراً واحداً بطول 1736 حرفاً في
// package.json يربط 34 عامل «&&». فكل PR يضيف فحصاً يحرّر السطر نفسه، فيتصادم
// مع كل PR آخر. وقع ذلك ثلاث مرات متتالية خلال ساعتين على PR #158 وحده (تحرّك
// main عبر #155 ثم #156)، ومرة قبلها على #154. والأسوأ أن التعارض يمنع
// تشغيل `check` و`validate` أصلاً — GitHub لا يحسب merge-ref لفرع متعارض —
// فتصادم سطر واحد يُسكت إشارة CI كلها.
//
// الترتيب: check.mjs أولاً دائماً (يتحقق من وجود الملفات المطلوبة، ففشله
// المبكر أرخص)، ثم البقية أبجدياً. الأبجدية مقصودة: تجعل الإضافات تقع في
// مواضع متفرقة فيندمجها git تلقائياً. وهي لا تُلغي التعارض تماماً — لو أضاف
// PRان اسمين متجاورين لظلّ ممكناً — لكنها تُنزله من «حتمي» إلى «نادر». هذا
// وصف الهدف بدقة، ولا نَعِد git بسحر لا يملكه.
//
// أُثبت أمان تغيير الترتيب قبل اعتماده (2026-08-31): شُغّلت الـ37 بالترتيب
// القديم ثم بالأبجدي على نفس الشجرة بعد npm ci، والنتيجة 37/37 نجاح في
// الحالتين — فلا اعتماد خفي بين الفحوص.
// ============================================================================
export const CHECKS = [
  // يبقى الأول دائماً — يفرضه scripts/check-checks-manifest.mjs
  'check.mjs',
  'check-account-class-tree.mjs',
  'check-alert-on-automation-failure.mjs',
  'check-amanat-price-bulletin-isolation.mjs',
  'check-amanat-warehouse-page.mjs',
  'check-ameen-autoprint-regression.mjs',
  'check-ameen-invoice-events-p1.mjs',
  'check-ameen-invoice-events.mjs',
  'check-ameen-read-connection-preference.mjs',
  'check-ameen-read-gateway.mjs',
  'check-ameen-read-worker-registration.mjs',
  'check-assistant-authorization.mjs',
  'check-assistant-read-only.mjs',
  'check-assistant-routing.mjs',
  'check-auto-confirm-removal.mjs',
  'check-bulletin-classification-ui.mjs',
  'check-bulletin-classification.mjs',
  'check-bulletin-visibility-ui.mjs',
  'check-bulletin-visibility.mjs',
  'check-business-audit-item-identity.mjs',
  'check-cashier-reprint.mjs',
  'check-checks-manifest.mjs',
  'check-codex-review-gate-logic.mjs',
  'check-collection-priority.mjs',
  'check-command-center.mjs',
  'check-cost-data-owner-only.mjs',
  'check-credit-limit-identity.mjs',
  'check-cron-job-health-classifier.mjs',
  'check-customer-intelligence-view.mjs',
  'check-customer-intelligence-wiring.mjs',
  'check-customer-intelligence.mjs',
  'check-customer-invoice-identity.mjs',
  'check-customer-payment-rule.mjs',
  'check-daily-profit-recompute.mjs',
  'check-daily-pull-not-silently-stuck.mjs',
  'check-daily-report-once-per-date.mjs',
  'check-daily-sales-chart.mjs',
  'check-decision-pipeline-safety.mjs',
  'check-decision-scoring.mjs',
  'check-docker-dev-port-binding.mjs',
  'check-document-archive-ui.mjs',
  'check-document-filenames.mjs',
  'check-drive-invoice-archive.mjs',
  'check-error-monitoring.mjs',
  'check-evening-supplier-purchases.mjs',
  'check-expense-entries-pipeline.mjs',
  'check-expense-entries-security.mjs',
  'check-health-check-logic.mjs',
  'check-icloud-archive-console-silence.mjs',
  'check-inventory-excluded-stores.mjs',
  'check-inventory-recon-cost-fallbacks.mjs',
  'check-inventory-report-name-wrap.mjs',
  'check-inventory-report-page-packing.mjs',
  'check-inventory-report-phone-pdf.mjs',
  'check-inventory-report-print-pages.mjs',
  'check-invoice-a4-pagination.mjs',
  'check-invoice-brand-isolation.mjs',
  'check-invoice-discount-not-receipt.mjs',
  'check-invoice-document-integrity.mjs',
  'check-invoice-input-unit.mjs',
  'check-invoice-ledger-binding.mjs',
  'check-invoice-master-template.mjs',
  'check-invoice-quantity-render.mjs',
  'check-invoice-sync-cadence.mjs',
  'check-invoice-web-one-page.mjs',
  'check-item-cost-matching.mjs',
  'check-item-guid-migrations.mjs',
  'check-item-guid-preservation.mjs',
  'check-item-snapshot-freshness.mjs',
  'check-item-snapshot-generation-race.mjs',
  'check-item-snapshot-pipeline.mjs',
  'check-item-snapshot-registration.mjs',
  'check-item-snapshot-security.mjs',
  'check-keyboard-shortcut-routes.mjs',
  'check-live-invoices.mjs',
  'check-local-site-server.mjs',
  'check-mac-archive-bridge.mjs',
  'check-manual-a4-print.mjs',
  'check-master-item-coverage-dedup.mjs',
  'check-migration-drift-guard.mjs',
  'check-movement-line-kinds.mjs',
  'check-new-duplicate-guid-guard.mjs',
  'check-overdue-report-print-path.mjs',
  'check-owner-authorization-behavior.mjs',
  'check-ozk-official-font.mjs',
  'check-payment-out-not-invoice.mjs',
  'check-portable-pdf-official-font.mjs',
  'check-post-deploy-smoke-console-gate.mjs',
  'check-powershell-51-encoding.mjs',
  'check-price-bulletin-export-integrity.mjs',
  'check-price-bulletin-first-page-content.mjs',
  'check-price-bulletin-group-packing.mjs',
  'check-price-bulletin-group-placement.mjs',
  'check-price-bulletin-item-coverage.mjs',
  'check-price-bulletin-layout.mjs',
  'check-price-bulletin-markup-rows.mjs',
  'check-price-bulletin-print-content.mjs',
  'check-price-bulletin-print-ux.mjs',
  'check-price-cost-audit-ui.mjs',
  'check-price-cost-audit.mjs',
  'check-price-guid-conflict-guard.mjs',
  'check-price-sync-health.mjs',
  'check-price-sync-heartbeats-security.mjs',
  'check-price-sync-monitor.mjs',
  'check-price-sync-status-ui.mjs',
  'check-price-sync-status.mjs',
  'check-project-task-alert-policy.mjs',
  'check-project-task-monitors.mjs',
  'check-purchase-recommendation.mjs',
  'check-push-expense-entries-dryrun-safety.mjs',
  'check-receivables-account-currency.mjs',
  'check-receivables-last-activity.mjs',
  'check-receivables-print-layout.mjs',
  'check-replace-path-item-guid.mjs',
  'check-run-checks-shard.mjs',
  'check-sales-invoice-pdf-bidi.mjs',
  'check-sales-invoice-print-grace.mjs',
  'check-sales-line-items-pipeline.mjs',
  'check-sales-line-items-registration.mjs',
  'check-sales-line-items-security.mjs',
  'check-sales-price-requests.mjs',
  'check-sales-return-ledger.mjs',
  'check-sales-return-master-invoice.mjs',
  'check-service-worker-update-cycle.mjs',
  'check-smart-inventory-bulk-recount.mjs',
  'check-smart-inventory.mjs',
  'check-startup-connection-notice.mjs',
  'check-stock-alert-priority.mjs',
  'check-stock-qty-net-calc.mjs',
  'check-supabase-auth-probe.mjs',
  'check-supabase-ops-environment.mjs',
  'check-telegram-delivery-observability.mjs',
  'check-telegram-format.mjs',
  'check-telegram-grok-ask.mjs',
  'check-warehouse-stock-prune.mjs',
  'check-web-push-delivery.mjs',
  'check-web-push-session-detach.mjs',
  'check-windows-deploy-gate.mjs',
  'check-windows-release-app-token.mjs',
  'check-windows-release-resume.mjs',
];

// ----------------------------------------------------------------------------
// فحوص موجودة على القرص وخارج هذه البوابة عمداً. كل استثناء يحتاج سبباً.
// يفرض الحارس أن كل ملف check*.mjs إمّا هنا أو في CHECKS — فلا يتكرر عطل
// «فحص موجود ولا يعمل ولا أحد يدري».
// ----------------------------------------------------------------------------
export const EXCLUDED = {
  'check-business-metrics.mjs':  'يعمل في .github/workflows/business-os-foundation.yml',
  'check-business-snapshot.mjs': 'يعمل في .github/workflows/business-os-foundation.yml',
  // طبقة المسارات الحرجة تشغّل متصفحاً عبر عشرات الصفحات؛ والبوابة تعمل ثلاث
  // مرات على كل PR (check.yml وdecision-engine-check.yml وpages.yml). لها
  // وظيفة مستقلة `critical-journeys` في check.yml، فتُشغَّل مرة واحدة وتُرفع
  // آثارها عند الفشل. تشغيلها يدوياً: npm run check:critical
  'check-critical-journeys.mjs': 'يعمل في وظيفة critical-journeys داخل .github/workflows/check.yml',
  'check-executive-team.mjs':    'يعمل في .github/workflows/business-os-foundation.yml',
};
