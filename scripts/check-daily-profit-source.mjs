// ============================================================================
// حارس مصدر تقرير الربح اليومي في البوت والمساعد (قرار المالك 12/12/2026):
//  1) تقرير الأمين بتاريخ التجميد (10/12/2026) أو بعده ⇒ «غير متاح» لا صفر، ولا يدخل أي مجموع.
//  2) تقرير الإداري قبل اعتماد ربحه ⇒ المبيعات وحدها، والكلفة والربح «قيد المراجعة» بلا رقم.
//  3) اعتماد الربح ثابت في الكود (EDARI_PROFIT_APPROVED) لا مفتاح خفي، وهو false حتى موافقة المالك.
// ============================================================================
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import * as src from "../supabase/functions/_shared/daily-profit-source.mjs";
import { loadAssistant, defaultFixtures, TOKENS } from "./lib/assistant-harness.mjs";

assert.equal(src.AMEEN_FROZEN_SINCE, "2026-12-10");
assert.equal(src.EDARI_PROFIT_APPROVED, false, "ربح الإداري غير معتمد قبل موافقة المالك");

const ameenZero = { report_date: "2026-12-12", net_sales: 0, net_profit: 0, complete: true, sales_bill_count: 0 };
assert.equal(src.profitDisplayState(ameenZero, "2026-12-12"), "frozen", "صفر الأمين المجمّد لا يُعرض");
assert.equal(src.profitDisplayState(ameenZero, "2026-12-10"), "frozen", "يوم التجميد نفسه");
assert.equal(src.profitDisplayState({ report_date: "2026-12-09", net_sales: 39149 }, "2026-12-09"), "full", "ما قبل التجميد كما كان");
const edari = { report_date: "2026-12-12", source: "edari", net_sales: 900.47, net_profit: 32.5 };
assert.equal(src.profitDisplayState(edari, "2026-12-12"), "sales_only", "الإداري: المبيعات وحدها قبل الاعتماد");
assert.equal(src.profitDisplayState(edari, "2026-12-12", true), "full", "بعد الاعتماد يُعرض الربح");
assert.equal(src.profitDisplayState({ provider: "edari" }, "2026-12-12"), "sales_only");
assert.match(src.frozenProfitText("2026-12-12"), /غير متاح لتاريخ 12\/12\/2026 \(ليس صفراً\).*مجمّد منذ 10\/12\/2026/);
assert.doesNotMatch(src.PROFIT_PENDING_TEXT, /\d/, "نص الانتظار بلا أي رقم");

const bot = readFileSync("supabase/functions/telegram-webhook/index.ts", "utf8");
const assistant = readFileSync("supabase/functions/financial-assistant/index.ts", "utf8");
for (const [name, code] of [["telegram-webhook", bot], ["financial-assistant", assistant]]) {
  assert.match(code, /from "\.\.\/_shared\/daily-profit-source\.mjs"/, `${name} يستورد قاعدة المصدر`);
}
const profitToday = bot.slice(bot.indexOf("async function handleProfitToday("), bot.indexOf("async function handleCartonsToday("));
assert.match(profitToday, /profitState === "frozen"[\s\S]*return;[\s\S]*profitState === "sales_only"[\s\S]*PROFIT_PENDING_TEXT[\s\S]*return;[\s\S]*1️⃣/, "ربح اليوم: التجميد ثم المبيعات وحدها قبل العرض الكامل");
const salesOnlyBlock = profitToday.slice(profitToday.indexOf('profitState === "sales_only"'), profitToday.indexOf("let msg ="));
assert.doesNotMatch(salesOnlyBlock, /net_profit|sales_cost|gross_profit|product_margin/, "لا ربح ولا كلفة قبل الاعتماد");
assert.match(bot, /const pState = profitDisplayState\(p, p\.report_date\);/, "حالة النظام تطبّق القاعدة");

// أداة الأرباح وحدها: من تعريفها حتى تعريف الأداة التالية (DeepScan IDENTICAL_BRANCHES على الصيغة السابقة).
const toolStart = assistant.indexOf('id: "profit"');
const toolEnd = assistant.indexOf('id: "', toolStart + 1);
assert.ok(toolStart > 0 && toolEnd > toolStart, "أداة الأرباح موجودة ولها حدّ");
const tool = assistant.slice(toolStart, toolEnd);
assert.match(tool, /const usable = days\.filter\(\(d\) => stateOf\(d\) !== "frozen"\)/, "أيام الأمين المجمّد خارج المجاميع");
const salesOnlyTool = tool.slice(tool.indexOf("if (salesOnly) {"), tool.indexOf("days.splice("));
assert.ok(tool.includes("if (salesOnly) {") && tool.includes("days.splice(") && salesOnlyTool.length > 0, "فرع المبيعات وحدها داخل أداة الأرباح");
assert.doesNotMatch(salesOnlyTool, /net_profit|sales_cost|gross_profit/, "المساعد: لا ربح ولا كلفة قبل الاعتماد");
assert.match(assistant, /if \(pState === "frozen"\) return `\*\*ربح/, "ملخص المساعد يطبّق القاعدة");


// ── من طرف لطرف: المساعد بالقاعدة الحقيقية (تجهيزات الحارس مؤرّخة «اليوم»، أي بعد التجميد) ──
{
  const a = await loadAssistant({ realProfitSource: true });
  const reply = String((await a.ask(TOKENS.owner, "ما الأرباح؟")).body.reply);
  assert.match(reply, /غير متاح .*ليس صفراً/, `تقرير الأمين بعد التجميد لم يُعلن غير متاح:\n${reply}`);
  assert.doesNotMatch(reply, /10,745\.5|321\.5/, "أرقام الأمين المجمّد لم تُعرض");
}
{
  const fixtures = defaultFixtures();
  const row = fixtures["inventory_reports:ameen_daily_profit"][0];
  fixtures["inventory_reports:ameen_daily_profit"] = [{ ...row, summary: { ...row.summary, source: "edari" } }];
  const a = await loadAssistant({ realProfitSource: true, fixtures });
  const reply = String((await a.ask(TOKENS.owner, "ما الأرباح؟")).body.reply);
  assert.match(reply, /10,725\.5 USD/, `مبيعات الإداري لم تُعرض:\n${reply}`);
  assert.match(reply, /قيد المراجعة/, "الربح قيد المراجعة");
  assert.doesNotMatch(reply, /321\.5|486\.5|10,239/, "لا ربح ولا كلفة قبل الاعتماد");
}

{
  // فترة صريحة بتقريرين للإداري (10 و12) بلا 11: المبيعات وحدها مع تحذير اليوم الغائب (Codex P2 على #513).
  const fixtures = defaultFixtures();
  const row = fixtures["inventory_reports:ameen_daily_profit"][0];
  fixtures["inventory_reports:ameen_daily_profit"] = ["2026-12-10", "2026-12-12"].map((d) => ({
    ...row, report_date: d, created_at: `${d}T20:00:00Z`, summary: { ...row.summary, source: "edari" }
  }));
  const a = await loadAssistant({ realProfitSource: true, fixtures });
  const body = (await a.ask(TOKENS.owner, "ما الأرباح من 2026-12-10 إلى 2026-12-12؟")).body;
  const reply = String(body.reply);
  assert.match(reply, /قيد المراجعة/, `فرع المبيعات وحدها لم يُستعمل:\n${reply}`);
  assert.match(reply, /2026-12-11/, `اليوم الغائب لم يُذكر:\n${reply}`);
  assert.doesNotMatch(reply, /321\.5|486\.5|10,239/, "لا ربح ولا كلفة قبل الاعتماد");
}

console.log("daily profit source: OK");
