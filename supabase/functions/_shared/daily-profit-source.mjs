// ============================================================================
// مصدر تقرير الربح اليومي (inventory_reports:ameen_daily_profit) — منطق نقي بلا شبكة.
//
// لماذا: منذ 10/12/2026 تُسجَّل الحركات في الإداري والأمين مجمّد (قرار المالك). وكيل الأمين ما زال
// يكتب لكل يوم تقريراً «مكتملاً» بمبيعات 0 وربح 0، فيعرضه البوت والمساعد رقماً حقيقياً وهو فارغ.
// وحين يُحوَّل مجال reports_profit إلى الإداري يحمل التقرير نفسه المبيعات والربح معاً، بينما قرّر المالك
// فصل اعتماد المبيعات عن اعتماد الربح (12/12/2026)، فلا يتأخر أحدهما بسبب الآخر.
//
// القواعد:
//   • تقرير بتاريخ التجميد أو بعده بلا علامة الإداري (provider أو source = "edari") ⇒ "frozen":
//     لا مبيعات ولا ربح؛ يُقال «غير متاح» مع المصدر وتاريخ التجميد، لا صفر.
//   • تقرير الإداري قبل اعتماد ربحه (EDARI_PROFIT_APPROVED = false) ⇒ "sales_only":
//     المبيعات تُعرض، والكلفة والربح «قيد المراجعة» بلا أي رقم.
//   • غير ذلك ⇒ "full" كما كان.
// اعتماد الربح = تغيير EDARI_PROFIT_APPROVED إلى true في PR بموافقة المالك ثم نشر الدالتين، لا مفتاح خفي.
// المستهلكون: telegram-webhook (ربح اليوم، حالة النظام) وfinancial-assistant (أداة الأرباح والملخص).
// الحارس: scripts/check-daily-profit-source.mjs.
// ============================================================================

export const AMEEN_FROZEN_SINCE = "2026-12-10";
export const EDARI_PROFIT_APPROVED = false;

export function profitProvider(summary) {
  const s = summary || {};
  const v = s.provider || (String(s.source || "").toLowerCase() === "edari" ? "edari" : "");
  return String(v || "").toLowerCase();
}

export function profitDisplayState(summary, reportDate, approved = EDARI_PROFIT_APPROVED) {
  const day = String(reportDate || (summary && summary.report_date) || "").slice(0, 10);
  const edari = profitProvider(summary) === "edari";
  if (!edari && day && day >= AMEEN_FROZEN_SINCE) return "frozen";
  if (edari && !approved) return "sales_only";
  return "full";
}

function shortDate(iso) {
  const p = String(iso || "").slice(0, 10).split("-");
  return p.length === 3 ? `${Number(p[2])}/${Number(p[1])}/${p[0]}` : String(iso || "");
}

export function frozenProfitText(reportDate) {
  return `غير متاح لتاريخ ${shortDate(reportDate)} (ليس صفراً): تقرير الأمين، والأمين مجمّد منذ ${shortDate(AMEEN_FROZEN_SINCE)} والحركات تُسجَّل في الإداري.`;
}

export const PROFIT_PENDING_TEXT = "الكلفة والربح من الإداري قيد المراجعة المحاسبية، ولا يُعرض رقم لهما قبل اعتماد المالك.";
