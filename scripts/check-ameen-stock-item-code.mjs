// حارس: تقرير جرد وكيل الأمين يحمل رمز المادة (mt000.Code) كي تُربط هوية المادة بالإداري برمزها،
// لا بالاسم. العمود آخر عمود في الاستعلام لأن فحوص الأمانات تقرأ الأعمدة بالموضع، والوكيل يقرؤه بالاسم
// ويتركه فارغاً (لا null ولا تخمين) إن لم يحمله الاستعلام، فلا ينكسر تشغيل قديم.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const sql = readFileSync(new URL("../tools/ameen-stock-query.sql", import.meta.url), "utf8");
const selectList = sql.slice(0, sql.indexOf("from dbo.mt000 mt"));
assert.ok(selectList.length > 0, "ameen-stock-query.sql: تعذّر عزل قائمة الأعمدة قبل from dbo.mt000 mt.");
assert.match(
  selectList,
  /nullif\(ltrim\(rtrim\(cast\(mt\.Code as nvarchar\(64\)\)\)\), ''\) as item_code\s*$/,
  "ameen-stock-query.sql: item_code يجب أن يكون آخر عمود ومصدره mt.Code مقصوصاً، والفراغ null."
);
assert.match(selectList, /as unit2_factor,\s*\n/, "ameen-stock-query.sql: unit2_factor يبقى قبل item_code مباشرة (مواضع الأعمدة القائمة لا تتغير).");

const agent = readFileSync(new URL("../tools/ameen-sync-agent.ps1", import.meta.url), "utf8");
const fn = agent.match(/function Build-InventoryReport\([\s\S]*?\n}\r?\n/);
assert.ok(fn, "ameen-sync-agent.ps1: تعذّر عزل Build-InventoryReport.");
assert.match(
  fn[0],
  /itemCode = if \(\$row\.PSObject\.Properties\.Name -contains "item_code" -and \$row\.item_code\) \{ \(\[string\]\$row\.item_code\)\.Trim\(\) \} else \{ "" \}/,
  "Build-InventoryReport: itemCode يُقرأ من item_code بالاسم، ويبقى فارغاً إن غاب."
);
// المفتاح وحده يبقى هوية المادة على الموقع: الرمز معلومة إضافية لا تمسّ key ولا itemGuid.
assert.doesNotMatch(fn[0], /key = [^\n]*item_code/, "Build-InventoryReport: item_code لا يدخل في key.");
console.log("Ameen stock report carries item_code (mt000.Code) as the last column and itemCode in the payload.");
