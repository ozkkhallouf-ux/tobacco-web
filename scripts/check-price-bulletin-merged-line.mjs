#!/usr/bin/env node
// السطر المدموج في النشرة («مزايا مشكل») يأخذ سعر النكهات ووحدتها، لا سعر عبوة خاصة سبقتها أبجدياً.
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
  state: {},
  itemQty: (item) => item.qty,
  hasFullSecondUnit: (item) => item.qty >= item.factor,
  itemUnit1Name: (item) => item.unit1Name,
  itemUnit2Name: (item) => item.unit2Name,
  itemUnit2Factor: (item) => item.factor,
  itemUnit2Price: (item) => item.unit2Price,
  itemRetailPrice: (item) => item.retail
});
vm.runInContext(["isGeneralShishaPriceItem", "shishaPriceLabel", "consolidateGeneralPriceItems", "generalPricingWorklistItems"].map(functionSource).join("\n"), context);

const row = (name, price, factor, qty, unit1Name = "كروز") =>
  ({ key: name, name, groupName: "معسل", unit1Name, unit2Name: "شرحة", unit2Price: price, retail: price, factor, qty });
const flavours = [row("معسل مزايا عنب", 100, 12, 3), row("معسل مزايا علكة", 100, 12, 5), row("معسل مزايا نعنع", 100, 12, 20)];
const special = [row("مزايا 1 كيلو", 130, 6, 50), row("مزايا فواكه 250 غ", 130, 20, 90, "علبة")];
const available = [...special, ...flavours];
const full = available.filter((item) => item.qty >= item.factor);
const line = (items, mode, pool) => {
  const lines = context.consolidateGeneralPriceItems(items, mode, pool);
  assert.equal(lines.length, 1);
  assert.equal(lines[0].name, "مزايا مشكل");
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

// الفاخر 1 كيلو والربع لهما سعر مستقل (قرار المالك 2026-12-27): بطاقتان باسميهما، ومفتاحاهما
// لا يصلان بطاقة «فاخر نكهات» لأن الحفظ يكتب على كل sourceKeys. تُشغَّل قائمة التسعير نفسها.
const fakher = [
  row("معسل الفاخر 1 كيلو الحرة", 130, 6, 50), row("معسل الفاخر ربع محزر", 131, 20, 90, "علبة"),
  row("معسل فاخر عنب", 100, 12, 3), row("معسل الفاخر نعنع", 100, 12, 20)
];
for (const priceMode of ["jumla", "mufrak"]) {
  context.state.priceMode = priceMode;
  context.pricingWorklistItems = () => fakher;
  const cards = new Map(context.generalPricingWorklistItems().map((item) => [item.name, item]));
  assert.deepEqual([...cards.keys()].sort(), ["فاخر نكهات", "معسل الفاخر 1 كيلو الحرة", "معسل الفاخر ربع محزر"].sort());
  assert.deepEqual([...cards.get("فاخر نكهات").sourceKeys].sort(), ["معسل الفاخر نعنع", "معسل فاخر عنب"].sort(), `${priceMode}: حفظ النكهات لا يصل العبوات الخاصة`);
  assert.equal(cards.get("فاخر نكهات").unit2Price, 100);
  for (const item of fakher.slice(0, 2)) {
    assert.equal(cards.get(item.name).unit2Price, item.unit2Price, "السعر المستقل يبقى كما هو");
    assert.equal(cards.get(item.name).sourceKeys, undefined, "بطاقة مفردة: الحفظ يكتب على صنفها وحده");
  }
}

// فيب الفاخر ليس معسلاً (طلب المالك 2027-01-02): بطاقة لكل صنف في مجموعته، ولا يصله حفظ «فاخر نكهات».
const vape = (name, price, qty) => ({ ...row(name, price, 5, qty, "قطعة"), groupName: "فيبات", unit2Name: "علبة" });
const vapes = [vape("فيب فاخر نكهة أ 40 الف سحبة", 0, 10), vape("فيب فاخر نكهة ب 40 الف سحبة", 60, 40), vape("فيب فاخر 15 الف سحبة", 0, 92)];
for (const priceMode of ["jumla", "mufrak"]) {
  context.state.priceMode = priceMode;
  context.pricingWorklistItems = () => [...vapes, ...fakher];
  const cards = new Map(context.generalPricingWorklistItems().map((item) => [item.name, item]));
  assert.deepEqual([...cards.get("فاخر نكهات").sourceKeys].sort(), ["معسل الفاخر نعنع", "معسل فاخر عنب"].sort(), `${priceMode}: حفظ النكهات لا يصل الفيبات`);
  for (const item of vapes) {
    assert.equal(cards.get(item.name)?.groupName, "فيبات", `${priceMode}: ${item.name} بطاقة مستقلة في مجموعة الفيبات`);
    assert.equal(cards.get(item.name).sourceKeys, undefined);
  }
}

console.log("check-price-bulletin-merged-line: passed (السطر المدموج بسعر النكهات ووحدتها، والفاخر 1 كيلو والربع مستقلان).");
