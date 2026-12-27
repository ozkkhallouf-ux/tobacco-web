#!/usr/bin/env node
// السطر المدموج في النشرة («فاخر نكهات») يأخذ سعر النكهات ووحدتها، لا سعر عبوة خاصة سبقتها أبجدياً.
// يشغّل دالة الموقع الفعلية من src/app.js مع المحرك المشترك، على بيانات وهمية.
import "../src/bulletin-layout.js";
import { readFileSync } from "node:fs";
import vm from "node:vm";
import assert from "node:assert/strict";

const app = readFileSync("src/app.js", "utf8").replace(/\r\n/g, "\n");
const functionSource = (name) => {
  const start = app.indexOf(`function ${name}(`);
  assert.ok(start >= 0, `الدالة ${name} غير موجودة في src/app.js`);
  return app.slice(start, app.indexOf("\n}\n", start) + 2);
};
const context = vm.createContext({
  window: { ozkBulletinLayout: globalThis.ozkBulletinLayout },
  normalizeItemName: (value) => String(value).replace(/[أإآ]/g, "ا").replace(/ة/g, "ه"),
  isWazariPriceItem: () => false,
  mergeBulletinNamedGroups: (items) => items,
  itemUnit1Name: (item) => item.unit1Name,
  itemUnit2Name: (item) => item.unit2Name,
  itemUnit2Factor: (item) => item.factor,
  itemUnit2Price: (item) => item.unit2Price,
  itemRetailPrice: (item) => item.retail
});
vm.runInContext(["isGeneralShishaPriceItem", "shishaPriceLabel", "consolidateGeneralPriceItems"].map(functionSource).join("\n"), context);

const row = (name, price, factor, qty, unit1Name = "كروز") =>
  ({ key: name, name, groupName: "معسل", unit1Name, unit2Name: "شرحة", unit2Price: price, retail: price, factor, qty });
const flavours = [row("معسل فاخر عنب", 100, 12, 3), row("معسل فاخر علكة", 100, 12, 5), row("معسل الفاخر نعنع", 100, 12, 20)];
const special = [row("معسل الفاخر 1 كيلو", 130, 6, 50), row("معسل الفاخر ربع", 130, 20, 90, "علبة")];
const available = [...special, ...flavours];
const full = available.filter((item) => item.qty >= item.factor);
const line = (items, mode, pool) => {
  const lines = context.consolidateGeneralPriceItems(items, mode, pool);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].name, "فاخر نكهات");
  return lines[0];
};

const retail = line(available, "mufrak");
assert.deepEqual([retail.retail, retail.factor, retail.unit1Name], [100, 12, "كروز"], "المفرق: سعر النكهات على 12 كروز");
assert.deepEqual([...retail.sourceKeys], available.map((item) => item.key), "كل مواد المجموعة تبقى مرتبطة بالسطر");

// الجملة: نكهة واحدة لها شرحة كاملة مقابل عبوتين خاصتين؛ الغالب يُعدّ من كل المتوفر.
assert.equal(line(full, "jumla", available).unit2Price, 100);
assert.equal(line(special, "jumla", available).unit2Price, 130, "لا نكهة بشرحة كاملة: سعر صنف مؤهَّل فعلاً");

// سعر شرحة واحد للكل: الوحدة الغالبة تمنع مضاعفة سعر الكروز.
const samePrice = available.map((item) => ({ ...item, retail: 100 }));
assert.equal(line(samePrice, "mufrak").factor, 12);

// بلا أي سعر: السطر يبقى ظاهراً في صفحة التسعير كي يُسعَّر.
assert.equal(line(available.map((item) => ({ ...item, retail: 0 })), "mufrak").sourceKeys.length, 5);

console.log("check-price-bulletin-merged-line: passed (السطر المدموج بسعر النكهات ووحدتها في الجملة والمفرق).");
