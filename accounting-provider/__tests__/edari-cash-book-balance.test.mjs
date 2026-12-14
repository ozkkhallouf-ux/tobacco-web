// أرصدة الصناديق والدفعات وفواتير اليوم في الملخص اليومي من الإداري (تصحيح 2026-12-13).
// بيانات وهمية بشكل لقطة الناشر الخام، تعيد الحالات المثبتة على OZK2026 بقراءة فقط:
//   * 136: بطاقة الحساب تحمل Bal = −13,454 (افتتاحي مدين)، فالرصيد الرسمي 400 لا −13,054.
//   * 131 «الصندوق»: قيود إعداد بلا تاريخ تُصفّره؛ إسقاطها كان يُظهر 455.02.
//   * 134 بالليرة: الرصيد بالليرة = CTot1 − CTot2 (سطر الدولار بالسعر الأساسي 15,500)، ومعادله بسعر اليوم.
//   * سند قبض من وحدة السندات (BillKind 1 بلا رأس فاتورة) دفعة زبون، وسطر فاتورة شراء (له رأس) ليس دفعة.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const N = require("../adapters/edari-odbc/normalize.js");
const { createEdariOdbcAdapter } = require("../adapters/edari-odbc/adapter.js");
const { buildEdariDailyMovement } = require("../adapters/edari-odbc/daily-movement.js");
const mappingFile = require("../config/edari-odbc.mapping.json");

const D = (d) => `${d}T00:00:00+03:00`;
const UNDATED = "1899-12-30T00:00:00+02:00";
const DAY = "2026-12-13";
const SYP = 1 / 15500; // السعر الأساسي (صف File17n بلا تاريخ)
const T = "2026-12-13T10:00:00+03:00";
const line = (o) => ({ Equal: 1, Curr: 0, BillKind: 0, UnPosted: false, DtCreated: T, ...o });

const RAW = {
  accounts_raw: [
    { Seq: 7, Num: "13", Name1: "الأموال الجاهزة", Master: 0, SubCount: 3, Bal: -13554, Tot1: 1, Tot2: 1 },
    { Seq: 19, Num: "131", Name1: "الصندوق", Master: 7, Acur: 0, SubCount: 0, Bal: 0, Tot1: 455.023179, Tot2: 455.023192 },
    { Seq: 88, Num: "136", Name1: "صندوق مبيعات المركز $", Master: 7, Acur: 0, SubCount: 0, Bal: -13454, Tot1: 13856, Tot2: 13456, FixDate: D("2026-12-12") },
    { Seq: 90, Num: "134", Name1: "صندوق مبيعات المركز ل.س", Master: 7, Acur: 2, SubCount: 0, Bal: -100, Tot1: 602, Tot2: 200, CBal: -1550000, CTot1: 9331000, CTot2: 3100000 },
    { Seq: 82, Num: "1211", Name1: "زبائن دولار", Master: 0, SubCount: 1 },
    { Seq: 83, Num: "1212", Name1: "زبائن سوري", Master: 0, SubCount: 2 },
    { Seq: 86, Num: "1212014", Name1: "زبون ليرة", Master: 83, Acur: 2, SubCount: 0 },
    { Seq: 1205, Num: "1212005", Name1: "زبون سوري", Master: 83, Acur: 2, SubCount: 0 },
    { Seq: 97, Num: "1211039", Name1: "زبون دولار", Master: 82, Acur: 0, SubCount: 0 },
    { Seq: 129, Num: "129", Name1: "وسيط مؤقت – استيراد بضاعة", Master: 0, Acur: 0, SubCount: 0 },
  ],
  ledger_raw: [
    // 136: قبل اليوم دائن 13,454؛ اليوم فاتورتا كاش (72 و230)، ومناقلة واردة 100 من 134، وصادرة 2 إلى 134.
    line({ Seq: 1, Num: "11100", Date: D("2026-12-10"), Acc: 88, Two: 129, Dept: false, Am: 13454, UnPosted: true }),
    line({ Seq: 2, Num: "11480", Date: D(DAY), Acc: 88, Two: 0, Dept: true, Am: 72, BillKind: 4, BillSeq: 5003 }),
    line({ Seq: 3, Num: "11481", Date: D(DAY), Acc: 88, Two: 0, Dept: true, Am: 230, BillKind: 4, BillSeq: 5004 }),
    line({ Seq: 4, Num: "11487", Date: D(DAY), Acc: 88, Two: 90, Dept: true, Am: 100, BillKind: 2, BillSeq: 16, BillNum: 2, UnPosted: true }),
    line({ Seq: 5, Num: "11487", Date: D(DAY), Acc: 90, Two: 88, Dept: false, Am: 1550000, Equal: SYP, Curr: 2, BillKind: 2, BillSeq: 16, BillNum: 2, UnPosted: true }),
    line({ Seq: 6, Num: "11485", Date: D(DAY), Acc: 88, Two: 90, Dept: false, Am: 2, UnPosted: true }),
    line({ Seq: 7, Num: "11485", Date: D(DAY), Acc: 90, Two: 88, Dept: true, Am: 31000, Equal: SYP, Curr: 2, UnPosted: true }),
    // 131: قيدا إعداد بلا تاريخ يقابلهما قيد مؤرَّخ ⇒ صفر.
    line({ Seq: 8, Num: "2", Date: UNDATED, Acc: 19, Two: 129, Dept: false, Am: 227.182780492, BillKind: 3, BillSeq: 1 }),
    line({ Seq: 9, Num: "3", Date: UNDATED, Acc: 19, Two: 129, Dept: false, Am: 227.840411515, BillKind: 3, BillSeq: 2 }),
    line({ Seq: 10, Num: "4", Date: D("2026-01-01"), Acc: 19, Two: 129, Dept: true, Am: 455.023179, BillKind: 6, BillSeq: 3 }),
    // 134 بالليرة: سطر بالدولار (200$ = 3,100,000 ل.س بالسعر الأساسي) وسطر بالليرة قبل اليوم.
    line({ Seq: 11, Num: "10960", Date: D("2026-12-10"), Acc: 90, Two: 129, Dept: true, Am: 200, UnPosted: true }),
    line({ Seq: 12, Num: "11200", Date: D("2026-12-11"), Acc: 90, Two: 129, Dept: false, Am: 1550000, Equal: SYP, Curr: 2, UnPosted: true }),
    // سند قبض من وحدة السندات (BillKind 1، BillSeq 28 لا يقابل رأس فاتورة): زبون ليرة تدفع 4,650,000 ل.س إلى 134.
    line({ Seq: 13, Num: "11488", Date: D(DAY), Acc: 90, Two: 86, Dept: true, Am: 4650000, Equal: SYP, Curr: 2, BillKind: 1, BillSeq: 28, BillNum: 152 }),
    line({ Seq: 14, Num: "11488", Date: D(DAY), Acc: 86, Two: 90, Dept: false, Am: 4650000, Equal: SYP, Curr: 2, BillKind: 1, BillSeq: 28, BillNum: 152, Exp1: "دفعة نقدية" }),
    // سطر فاتورة شراء (BillKind 1 ورأسها 3222 موجود) دائن على زبون: ليس دفعة.
    line({ Seq: 15, Num: "1631", Date: D(DAY), Acc: 97, Two: 129, Dept: false, Am: 50, BillKind: 1, BillSeq: 3222, BillNum: 151 }),
  ],
  currency_rates: [
    { Seq: 2, Curr: 2, Date: null, Equal: SYP },
    { Seq: 3, Curr: 2, Date: D("2026-12-12"), Equal: 1 / 15675 },
    { Seq: 5, Curr: 2, Date: D(DAY), Equal: 1 / 15700 },
  ],
  items_raw: [
    { Seq: 1, Num: "1", Name1: "تي اس فضي", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 },
    { Seq: 2, Num: "2", Name1: "معسل", Unt1: "كروز", Unt2: "شرحة", UFactor2: 12 },
  ],
  invoice_heads_raw: [
    { Seq: 5001, Num: 7255, Kind: 4, Book: 0, Date: D(DAY), Two: 1205, curr: 2, Equa: 6.38e-5, DisCnt: 1833.5, Discnt2: 0, Total: 476833.5, UnPosted: false, remarks: "" },
    { Seq: 5002, Num: 7206, Kind: 4, Book: 1, Date: D(DAY), Two: 97, curr: 0, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 2900, UnPosted: false, remarks: "" },
    { Seq: 5005, Num: 7275, Kind: 4, Book: 0, Date: D(DAY), Two: 1205, curr: 2, Equa: 6.38e-5, DisCnt: 0, Discnt2: 0, Total: 90000, UnPosted: true, remarks: "" },
    { Seq: 3222, Num: 151, Kind: 1, Book: 0, Date: D(DAY), Two: 97, curr: 0, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 50, UnPosted: false, remarks: "" },
  ],
  invoice_lines_changed: [
    { Seq: 1, BillSeq: 5001, Kind: 4, Book: 0, Mat: 1, Mst: 1, Quant: 1, OBonus: 0, Price: 83077.5, OUnt: 0, OCurAvrg: 5, DtCreated: T, Version: 1 },
    { Seq: 2, BillSeq: 5001, Kind: 4, Book: 0, Mat: 1, Mst: 1, Quant: 2, OBonus: 0, Price: 100320, OUnt: 0, OCurAvrg: 5, DtCreated: T, Version: 1 },
    { Seq: 3, BillSeq: 5001, Kind: 4, Book: 0, Mat: 2, Mst: 1, Quant: 2, OBonus: 0, Price: 96558, OUnt: 0, OCurAvrg: 5, DtCreated: T, Version: 1 },
    { Seq: 4, BillSeq: 5002, Kind: 4, Book: 1, Mat: 1, Mst: 1, Quant: 500, OBonus: 0, Price: 5.8, OUnt: 1, OCurAvrg: 5, DtCreated: T, Version: 1 },
    { Seq: 5, BillSeq: 5005, Kind: 4, Book: 0, Mat: 1, Mst: 1, Quant: 1, OBonus: 0, Price: 90000, OUnt: 0, OCurAvrg: 5, DtCreated: T, Version: 1 },
    { Seq: 6, BillSeq: 3222, Kind: 1, Book: 0, Mat: 1, Mst: 1, Quant: 10, OBonus: 0, Price: 5, OUnt: 0, OCurAvrg: 5, DtCreated: T, Version: 1 },
  ],
};

const MAPPING = {
  books: mappingFile.books,
  print: mappingFile.print,
  ledgerIncludesUnposted: true,
  dailyMovement: {
    cashboxGroups: [{ key: "usd", label: "صناديق الدولار", codes: ["136"] }, { key: "syp", label: "صناديق السوري", codes: ["134"] }],
    liquidityExcludedCodes: [],
    ignoredCashCodes: ["131"],
  },
};
const adapter = (raw = RAW) => createEdariOdbcAdapter({ runQuery: N.runQueryFromRaw(structuredClone(raw)), mapping: MAPPING });

test("cash box balance = Edari official balance: card opening (−Bal) and undated lines count", async () => {
  const m = await adapter().getCashMovement(DAY);
  const b136 = m.cashboxes.find((b) => b.code === "136");
  assert.deepEqual([b136.cardOpening, b136.opening, b136.incoming, b136.outgoing, b136.closing], [13454, 0, 402, 2, 400]);
  assert.deepEqual(b136.bookCheck, { bookBalance: 400, diff: 0, laterEntries: 0 });
  const b131 = m.cashboxes.find((b) => b.code === "131");
  assert.equal(Math.round(b131.closing * 100) / 100 + 0, 0, "قيود الإعداد بلا تاريخ تُصفّر 131 كما في الإداري");
  assert.equal(b131.bookCheck.diff, 0);
});

test("SYP box: balance in SYP = CTot1 − CTot2 (other-currency lines at the base SYP rate), checked against the card", async () => {
  const m = await adapter().getCashMovement(DAY);
  const b = m.cashboxes.find((x) => x.code === "134");
  assert.deepEqual([b.opening, b.incoming, b.outgoing, b.closing], [200, 302, 100, 402]);
  assert.equal(b.bookCheck.diff, 0);
  assert.deepEqual(
    { o: b.native.opening, i: b.native.incoming, out: b.native.outgoing, c: b.native.closing, base: b.native.baseSypPerUsd },
    { o: 3100000, i: 4681000, out: 1550000, c: 6231000, base: 15500 },
  );
  assert.deepEqual(b.native.bookCheck, { bookBalance: 6231000, diff: 0 });
});

test("a card that disagrees with the lines is reported, not hidden", async () => {
  const raw = structuredClone(RAW);
  raw.accounts_raw.find((a) => a.Seq === 88).Tot1 = 14000;
  const p = await buildEdariDailyMovement({ adapter: adapter(raw), mapping: MAPPING, date: DAY });
  assert.deepEqual(p.bookMismatches, [{ code: "136", field: "usd", diff: -144, bookBalance: 544 }]);
});

test("receipts: voucher-module receipt (BillKind 1, no invoice head) is a customer payment; a purchase invoice line is not", async () => {
  const { items } = await adapter().getReceiptsChangedSince(null);
  assert.deepEqual(items.map((r) => [r.voucherNo, r.partyName, r.cashboxName, r.amount]), [["11488", "زبون ليرة", "صندوق مبيعات المركز ل.س", 4650000]]);
});

test("daily movement from Edari: true balances, SYP at the approved rate, liquidity counts each box once", async () => {
  const p = await buildEdariDailyMovement({ adapter: adapter(), mapping: MAPPING, date: DAY, generatedAt: new Date("2026-12-13T14:28:00Z") });
  assert.deepEqual(p.cashboxes.map((b) => [b.code, b.closing]), [["136", 400], ["134", 402]], "131 صفر بلا حركة ⇒ خارج «صناديق أخرى»");
  assert.equal(p.unlistedCodes, undefined);
  const syp = p.cashboxes.find((b) => b.code === "134");
  assert.deepEqual(syp.native, { currency: "SYP", opening: 3100000, incoming: 4681000, outgoing: 1550000, closing: 6231000 });
  assert.deepEqual(syp.valuation, { basis: "syp_at_rate", sypPerUsd: 15700, rateFrom: DAY, closingUsd: 396.88, openingUsd: 197.45 });
  assert.equal(syp.bookBalanceNative, 6231000);
  assert.deepEqual(p.liquidity.sypRate, { sypPerUsd: 15700, from: DAY, source: "Edari File17n" });
  assert.equal(p.liquidity.closing, 802, "القيمة الدفترية كما كانت");
  assert.equal(p.liquidity.closingAtRate, 796.88, "400 + 6,231,000 ÷ 15,700");
  assert.equal(p.cashboxGroups.reduce((a, g) => a + g.closingAtRate, 0), p.liquidity.closingAtRate);
  assert.deepEqual(p.bookMismatches, []);
});

test("daily movement from Edari: payments in their own currency and box; Arabic invoice-type labels; base units; today's invoices per customer", async () => {
  const p = await buildEdariDailyMovement({ adapter: adapter(), mapping: MAPPING, date: DAY });
  assert.deepEqual(p.payments, [{ customer: "زبون ليرة", amount: 300, number: "11488", notes: "دفعة نقدية", currency: "SYP", amountOriginal: 4650000, box: "134" }]);
  assert.deepEqual(p.paymentSummary, { count: 1, totalUsd: 300 });
  assert.deepEqual(p.sales, [
    { billType: "sale:retail", billClass: 1, label: "مبيعات المفرق (مبيعات المركز)", unit: "كرتونة", units: 0.06, bills: 1 },
    { billType: "sale:retail", billClass: 1, label: "مبيعات المفرق (مبيعات المركز)", unit: "شرحة", units: 0.167, bills: 1 },
    { billType: "sale:wholesale", billClass: 1, label: "مبيعات الجملة", unit: "كرتونة", units: 10, bills: 1 },
  ]);
  assert.deepEqual(p.salesBaseUnits.map((g) => [g.billType, g.unit, g.qty]), [["sale:retail", "كروز", 5], ["sale:wholesale", "كروز", 500]]);
  assert.deepEqual(p.invoices.map((i) => [i.number, i.label, i.customer, i.currency, i.total, i.totalUsd]), [
    ["7255", "مبيعات المفرق (مبيعات المركز)", "زبون سوري", "SYP", 475000, 30.31],
    ["7206", "مبيعات الجملة", "زبون دولار", "USD", 2900, 2900],
  ], "غير المرحّلة 7275 وفاتورة الشراء خارج القائمة");
  assert.deepEqual(p.invoices[0].units, [{ unit: "كرتونة", units: 0.06 }, { unit: "شرحة", units: 0.167 }]);
  assert.deepEqual(p.invoices[1].baseUnits, [{ unit: "كروز", qty: 500 }]);
});

test("no approved SYP rate for the day ⇒ SYP box stays at its book USD value (no guessed rate)", async () => {
  const raw = structuredClone(RAW);
  raw.currency_rates = [{ Seq: 2, Curr: 2, Date: null, Equal: SYP }, { Seq: 5, Curr: 2, Date: D(DAY), Equal: 1 / 15700 }, { Seq: 6, Curr: 2, Date: D(DAY), Equal: 1 / 15800 }];
  const p = await buildEdariDailyMovement({ adapter: adapter(raw), mapping: MAPPING, date: DAY });
  const syp = p.cashboxes.find((b) => b.code === "134");
  assert.equal(syp.valuation.basis, "book_usd");
  assert.equal(syp.native.closing, 6231000, "الرصيد بالليرة لا يحتاج سعر اليوم");
  assert.equal(p.liquidity.sypRate, null);
  assert.equal(p.liquidity.closingAtRate, 802);
});
