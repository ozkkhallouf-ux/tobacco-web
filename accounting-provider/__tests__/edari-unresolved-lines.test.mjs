// قائمة الأسطر غير المحسومة للمراجعة (workers/edari-unresolved-lines.js). بيانات وهمية فقط.
import "./helpers/as-of-2026.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { unresolvedLines, toMarkdown } = require("../workers/edari-unresolved-lines.js");

const T = "2026-12-12T15:00:00+03:00";
function snapshot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "edari-ul-"));
  const L = (Seq, Num, Acc, Two, Dept, Am, extra = {}) => ({ Seq, Num, Date: "2026-12-10", Acc, Two, Dept, Am, Equal: 1, Curr: "1", BillKind: 0, BillSeq: null, BillNum: null, Exp1: "", UnPosted: false, DtCreated: T, DtModified: T, ...extra });
  const raw = {
    items_raw: [{ Seq: 10, Num: "0005", Name1: "ماستر", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, SellPr1: 5, SellPr2: 0, SellPr3: 0, SellPr4: 0, SellPr5: 0, CurTot1: 1 }],
    accounts_raw: [
      { Seq: 7, Num: "13", Name1: "الصناديق", Master: 0, Acur: 0, SubCount: 1 },
      { Seq: 701, Num: "132", Name1: "صندوق", Master: 7, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 0 },
      { Seq: 4100, Num: "41", Name1: "المبيعات", Master: 0, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 0 },
      { Seq: 8201, Num: "1101", Name1: "زبون", Master: 82, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 0 },
      { Seq: 8202, Num: "1102", Name1: "زبون ثان", Master: 82, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 0 },
      { Seq: 3101, Num: "2201", Name1: "مورد", Master: 31, Acur: 0, SubCount: 0, Tot1: 0, Tot2: 0 },
    ],
    masters_raw: [{ Type: 2, Seq: 1, Num: 1, Name: "مركز" }],
    stock_by_store: [{ Mat: 10, Mst: 1, Qty: 1 }],
    ledger_raw: [
      // سند مركب بلا مقابل: زبون دائن 500 ومورد مدين 500 ⇒ اقتراح نقل دين بدليل السند.
      L(1, "900", 8201, null, false, 500, { Exp1: "تحويل" }),
      L(2, "900", 3101, null, true, 500),
      // سند بلا دليل: زبون دائن 70 مقابل صندوق 30 ومورد 40.
      L(3, "901", 8202, null, false, 70),
      L(4, "901", 701, null, true, 30),
      L(5, "901", 3101, null, true, 40),
      // قيد افتتاح.
      L(6, "800", 8201, null, true, 1000, { UnPosted: true }),
      L(7, "800", 4100, null, false, 1000, { UnPosted: true }),
    ],
    invoice_heads_raw: [],
    invoice_lines_changed: [],
  };
  const queries = {};
  for (const [k, v] of Object.entries(raw)) { fs.writeFileSync(path.join(dir, `${k}.json`), JSON.stringify(v)); queries[k] = { rows: v.length }; }
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ schema: "ozk.edari-snapshot.v1", profile: "full", startedAt: T, finishedAt: T, queries }));
  return dir;
}

test("unresolved lines: sorted by amount, voucher lines shown, suggestion only from a same-amount opposite line", async () => {
  const r = await unresolvedLines({ snapshotDir: snapshot(), openingVouchers: ["800"], now: Date.parse(T) });
  assert.equal(r.readOnly, true);
  assert.deepEqual(r.rows.map((x) => [x.voucherNo, x.amountUsd]), [["900", 500], ["901", 70]]);
  assert.equal(r.rows[0].suggestion.kind, "debt_transfer");
  assert.equal(r.rows[0].remarks, "تحويل");
  assert.equal(r.rows[1].suggestion.kind, null, "no same-amount opposite line => owner decides");
  assert.deepEqual(r.rows[1].voucher.shown.map((l) => [l.accountClass, l.amountUsd]), [["cash", 30], ["supplier", 40]]);
  assert.equal(r.opening.length, 1);
  assert.equal(r.opening[0].posted, false);
  assert.equal(r.opening[0].customerDebitUsd, 1000);
  const md = toMarkdown(r);
  assert.ok(md.includes("| 1 | زبون | 1101 | 900 |"));
  assert.ok(md.includes("قيود الافتتاح المرشّحة"));
});
