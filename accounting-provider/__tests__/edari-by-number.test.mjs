// لقطة الإداري الموجّهة برقم فاتورة (edari-snapshot.ps1 -Profile by_number) لأداة A4 اليدوية — بيانات وهمية فقط.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, "..", "..");
const guard = require("../adapters/edari-odbc/sql-guard.js");
const { buildCanonicalInvoices } = require("../adapters/edari-odbc/print-source.js");
const { emissionDecision } = require("../lib/canonical-invoice.js");
const mappingFile = require("../config/edari-odbc.mapping.json");
const { fromByNumberSnapshot } = require(path.join(repo, "tools/manual-a4-print/lib/edari-source.js"));

const queryDir = path.join(repo, "tools/edari-read/queries");
const snapshotPs = fs.readFileSync(path.join(repo, "tools/edari-read/edari-snapshot.ps1"), "utf8");

test("by_number: استعلامان جديدان، كل منهما SELECT واحد بمعامل رقم واحد ويجتاز حارس القراءة", () => {
  for (const name of ["invoice_heads_by_number", "invoice_lines_by_number"]) {
    const sql = fs.readFileSync(path.join(queryDir, `${name}.sql`), "utf8").trim();
    assert.doesNotThrow(() => guard.assertReadOnlySelect(sql), name);
    assert.equal((guard.stripLiterals(sql).match(/\?/g) || []).length, 1, `${name}: معامل واحد هو رقم الفاتورة`);
    assert.match(sql, /File15n WHERE Num = \?/, `${name}: البحث برقم الرأس`);
  }
  // الأسطر بالأعمدة نفسها التي يقرؤها normalize من invoice_lines_changed.
  const cols = (f) => fs.readFileSync(path.join(queryDir, f), "utf8").split(" FROM ")[0];
  assert.equal(cols("invoice_lines_by_number.sql"), cols("invoice_lines_changed.sql"));
});

test("by_number: الملف الشخصي في edari-snapshot.ps1 يقرأ الرقم وحده ويربط كل ? بـ-Number", () => {
  assert.match(snapshotPs, /ValidateSet\('full', 'incremental', 'fingerprint', 'balances', 'ledger', 'by_number', 'voucher_by_number', 'freeze', 'autoprint', 'cards', 'closing'\)/);
  assert.match(snapshotPs, /by_number\s+= @\('invoice_heads_by_number', 'invoice_lines_by_number', 'items_raw', 'accounts_raw', 'ledger_raw', 'currency_rates'\)/);
  // currency_rates بلا معامل (File17n): سعر الليرة الذي يضبطه المستخدم لفاتورة A4 بالليرة.
  assert.equal((fs.readFileSync(new URL("../../tools/edari-read/queries/currency_rates.sql", import.meta.url), "utf8").match(/\?/g) || []).length, 0);
  // File17n سجلّ مؤرَّخ: بلا عمود Date يبدو كل صف «أساسياً» فيُرفض سعر الليرة بعد أول تغيير (2026-12-12).
  assert.match(fs.readFileSync(new URL("../../tools/edari-read/queries/currency_rates.sql", import.meta.url), "utf8"), /^SELECT Seq, Curr, "Date", Equal FROM File17n\s*$/);
  // ledger_raw بلا معامل (SELECT * FROM File12n): لا يرتبط به -Number، ويثبت رصيد «الفاتورة الأصلية» عند الفاتورة.
  assert.equal((fs.readFileSync(new URL("../../tools/edari-read/queries/ledger_raw.sql", import.meta.url), "utf8").match(/\?/g) || []).length, 0);
  // voucher_by_number (سندات أداة A4): قيد واحد بالرقم + الدفتر + الحسابات، و? مربوط بـ-Number مثل by_number.
  assert.match(snapshotPs, /voucher_by_number = @\('voucher_lines_by_number', 'ledger_raw', 'accounts_raw'\)/);
  assert.match(snapshotPs, /\$numberProfile = \$Profile -in @\('by_number', 'voucher_by_number'\)/);
  // رقم القيد أو رقم السند في «وحدة السندات» (ForBill 2، BillNum = R.V/P.V) — 2026-12-13: السند 11522 = R.V 155.
  // كلا الـ? مربوطان بالرقم نفسه؛ التصنيف يأخذ رقم الوحدة للنوع المختار وحده (voucher-source.js).
  assert.equal(fs.readFileSync(new URL("../../tools/edari-read/queries/voucher_lines_by_number.sql", import.meta.url), "utf8").trim(), "SELECT * FROM File12n WHERE Num = ? OR (ForBill = 2 AND BillNum = ?)");
  assert.match(snapshotPs, /\$bind = if \(\$numberProfile\) \{ \[int\]\$Number \} else \{ \$sinceSafe \}/);
  assert.match(snapshotPs, /by_number needs -Number between 1 and 999999999/);
  assert.match(snapshotPs, /Assert-EdariReadOnlySelect -Sql \$sql/, "الحارس قبل الإرسال لم يُمسّ");
  assert.doesNotMatch(snapshotPs, /DatabaseReadOnly\s*=|BeginTransaction/);
});

const PRINT = { unitByOUnt: { 0: "unit1", 1: "unit2" }, qtyIn: "entry", partyKey: "Seq", currencyByCurr: { 1: "USD" }, amountsIn: "invoice", paidField: "none", extraField: "none", retailSypRate: false };
const SNAP = {
  invoice_heads_by_number: [
    { Seq: 1, Num: 77, Kind: 4, Book: 1, Date: "2026-12-05T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 620, UnPosted: false, remarks: "" },
    { Seq: 2, Num: 77, Kind: 4, Book: 1, Date: "2026-12-05T00:00:00+03:00", Two: 700, curr: 1, Equa: 1, DisCnt: 0, Discnt2: 0, Total: 620, UnPosted: false, remarks: "أمين مبيعات Db2 77" },
  ],
  invoice_lines_by_number: [1, 2].map((b) => ({ Seq: b, BillSeq: b, Kind: 4, Book: 1, Mat: 10, Mst: 1, Quant: 2, OBonus: 0, Price: 310, OUnt: 1, OCurAvrg: 1, DtCreated: "2026-12-05T09:00:00+03:00", DtModified: null, Version: 1 })),
  items_raw: [{ Seq: 10, Name1: "صنف", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50 }],
  accounts_raw: [{ Seq: 700, Name1: "زبون", Acur: 0, Tot1: 0, Tot2: 0 }],
};

test("by_number: اللقطة تُقرأ بأسماء normalize، والمنقولة من الأمين لا تُصدَر أبداً بعد التحويل", () => {
  const raw = fromByNumberSnapshot(SNAP);
  const { printable, refused } = buildCanonicalInvoices(raw, raw, { books: mappingFile.books, print: PRINT });
  assert.deepEqual(refused, []);
  const ctx = { activeProvider: "edari", cutoverAt: "2026-12-05T03:00:00Z" };
  const by = Object.fromEntries(printable.map((p) => [p.canonical.docId, emissionDecision(p.canonical, ctx)]));
  assert.deepEqual(by, { 1: "emit", 2: "suppress_migrated" });
  assert.throws(() => fromByNumberSnapshot({ ...SNAP, accounts_raw: undefined }), /accounts_raw missing/);
});
