// دفتر حركات الزبائن من الإداري بشكل تقرير الأمين (ameen_customer_movements): بيانات وهمية فقط.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const { buildEdariMovementRows, periodStart } = require("../lib/edari-movement-rows.js");
const idmap = require("../lib/identity-map.js");

const ev = [{ kind: "code", ref: "ameen account code = edari account code" }, { kind: "balance_match", ref: "same balance at cut-off" }];
const row = (ameenId, edariId) => ({ entity: "party", ameenId, edariId, status: "approved", cardinality: "one_to_one", evidence: ev, approvedBy: "owner", approvedAt: "2026-12-02T20:00:00Z" });
const parties = [
  { partyId: "8201", code: "1101", name: "زبون أ", kind: "customer" },
  { partyId: "3101", code: "2201", name: "مورد", kind: "supplier" },
  { partyId: "8202", code: "1102", name: "زبون صفري", kind: "customer" },
];
const E = (o) => ({ billKind: 0, billSeq: null, remarks: null, voucherNo: `v${o.entryId}`, ...o });
const ledger = [
  E({ entryId: "4", accountId: "8201", date: "2026-07-01", debit: false, amountUsd: 5 }),
  // فاتورة 77: سطر مدين وسطر دائن (مدفوع) متتاليان ⇒ رصيد المستند كاملاً على السطرين.
  E({ entryId: "10", accountId: "8201", date: "2026-12-01", debit: true, amountUsd: 500, billKind: 4, billSeq: "77", voucherNo: "f77" }),
  E({ entryId: "11", accountId: "8201", date: "2026-12-01", debit: false, amountUsd: 20, billKind: 4, billSeq: "77", voucherNo: "f77" }),
  E({ entryId: "12", accountId: "8201", date: "2026-12-02", debit: false, amountUsd: 40.0004, remarks: "قبض نقدي من الزبون مع ملاحظة طويلة جداً تتجاوز سبعين حرفاً كي نتحقق من القص كما في الأمين" }),
  E({ entryId: "20", accountId: "3101", date: "2026-12-02", debit: true, amountUsd: 70 }),
];
// الرسمي = كل الأسطر المحتسبة + افتتاحي 100 لـ8201: 100 − 5 + 500 − 20 − 40 = 535.
const balances = [{ accountId: "8201", balance: 535 }, { accountId: "3101", balance: -200 }, { accountId: "8202", balance: 0 }];
const ameenParties = [
  { customerGuid: "G-A", name: "زبون أ" },
  { customerGuid: "g-s", name: "مورد" },
  { customerGuid: "g-z", name: "زبون صفري" },
];
const NOW = Date.parse("2026-12-02T12:00:00Z");
const base = () => ({ parties, balances, ledger, ameenParties, mapResult: idmap.validateMap([row("g-a", "8201"), row("g-s", "3101"), row("g-z", "8202")]), now: NOW });

test("movements: Ameen shape and keys, closes on the official Edari balance, opening derived (not zero)", () => {
  const r = buildEdariMovementRows(base());
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.equal(r.summary.periodDays, 92);
  assert.equal(r.summary.fromDate, periodStart(NOW));
  assert.equal(r.summary.fromDate, "2026-09-01");
  assert.equal(r.summary.billLinks, null, "no return-link claim for Edari yet");
  assert.equal(r.summary.lineKinds, null, "no line-kind claim for Edari yet");
  assert.equal(r.items.length, 2, "zero-balance customer without movements is skipped, like Ameen");
  const a = r.items.find((x) => x.customerGuid === "g-a");
  assert.deepEqual(Object.keys(a).sort(), ["closingBalance", "customerGuid", "movements", "name", "openingBalance", "truncated"]);
  assert.equal(a.name, "زبون أ");
  assert.equal(a.closingBalance, 535);
  assert.equal(a.openingBalance, 95, "100 opening − 5 before the period");
  assert.equal(a.truncated, false);
  assert.deepEqual(a.movements.map((m) => [m.date, m.debit, m.credit, m.balance]), [
    ["2026-12-01", 500, 0, 595], ["2026-12-01", 0, 20, 575], ["2026-12-02", 0, 40, 535],
  ]);
  const last = a.movements[a.movements.length - 1];
  assert.equal(last.balance, a.closingBalance, "the statement closes on the card balance");
  assert.deepEqual(Object.keys(a.movements[0]).sort(), ["balance", "balanceChrono", "billGuid", "credit", "date", "debit", "docNew", "docPrev", "lineKind", "notes"]);
  assert.equal(a.movements[0].billGuid, "edari:77", "same document key as the Edari customer-invoices report");
  assert.equal(last.billGuid, "", "voucher line is not an invoice");
  assert.equal(last.notes.length, 70);
  assert.equal(a.movements[0].lineKind, "");
});

test("movements: docPrev/docNew span the whole invoice when its lines are consecutive, else the line alone", () => {
  let a = buildEdariMovementRows(base()).items.find((x) => x.customerGuid === "g-a");
  for (const m of a.movements.slice(0, 2)) { assert.equal(m.docPrev, 95); assert.equal(m.docNew, 575); }
  assert.equal(a.movements[2].docPrev, 575);
  assert.equal(a.movements[2].docNew, 535);
  // سطر غريب بين سطري الفاتورة ⇒ لا تجميع.
  const split = ledger.map((e) => (e.entryId === "11" ? { ...e, date: "2026-12-02", entryId: "13" } : e));
  a = buildEdariMovementRows({ ...base(), ledger: split }).items.find((x) => x.customerGuid === "g-a");
  const inv = a.movements.filter((m) => m.billGuid === "edari:77");
  assert.deepEqual(inv.map((m) => [m.docPrev, m.docNew]), [[95, 595], [555, 535]]);
});

test("movements: truncation keeps the latest lines and re-derives the opening from the first shown", () => {
  const r = buildEdariMovementRows({ ...base(), maxPerCustomer: 2 });
  const a = r.items.find((x) => x.customerGuid === "g-a");
  assert.equal(a.truncated, true);
  assert.equal(a.movements.length, 2);
  assert.equal(a.openingBalance, 595);
  assert.equal(r.summary.maxPerCustomer, 2);
});

test("movements fail closed: unmapped, merged, missing balance, undated line, unclaimed account", () => {
  const refused = (patch, kind) => {
    const r = buildEdariMovementRows({ ...base(), ...patch });
    assert.equal(r.ok, false);
    assert.deepEqual(r.items, []);
    assert.ok(r.problems.some((p) => p.kind === kind), `${kind}: ${JSON.stringify(r.problems)}`);
  };
  refused({ mapResult: idmap.validateMap([row("g-a", "8201"), row("g-s", "3101")]) }, "UNMAPPED");
  refused({ balances: balances.filter((b) => b.accountId !== "8201") }, "EDARI_BALANCE_MISSING");
  refused({ ledger: [...ledger, E({ entryId: "30", accountId: "8201", date: null, debit: true, amountUsd: 1 })] }, "UNDATED_LEDGER_LINE");
  refused({ parties: [...parties, { partyId: "9999", code: "1199", name: "غير مربوط", kind: "customer" }], balances: [...balances, { accountId: "9999", balance: 12 }] }, "EDARI_ACCOUNT_UNCLAIMED");
  refused({ parties: [...parties, { partyId: "9998", code: "1198", name: "حركة بلا رصيد", kind: "customer" }], balances: [...balances, { accountId: "9998", balance: 0 }],
    ledger: [...ledger, E({ entryId: "31", accountId: "9998", date: "2026-12-01", debit: true, amountUsd: 3 }), E({ entryId: "32", accountId: "9998", date: "2026-12-01", debit: false, amountUsd: 3 })] }, "EDARI_ACCOUNT_UNCLAIMED");
  refused({ mapResult: { ok: false, errors: ["x"] } }, "MAP_INVALID");
  // حساب إداري واحد لطرفين أمين (many_to_one) ⇒ لا قاعدة توزيع ⇒ رفض.
  const merged = (g) => ({ ...row(g, "8201"), cardinality: "many_to_one", evidence: [...ev, { kind: "owner_decision", ref: "merged" }] });
  const mapResult = idmap.validateMap([merged("g-a"), merged("g-b"), row("g-s", "3101"), row("g-z", "8202")]);
  assert.equal(mapResult.ok, true, JSON.stringify(mapResult.errors));
  refused({ mapResult, ameenParties: [...ameenParties, { customerGuid: "g-b", name: "ب" }] }, "MERGED_TARGET");
});

test("movement rows: a voucher-unit line (ForBill 2) is never linked to the invoice its BillSeq happens to match", () => {
  const unit = E({ entryId: "13", accountId: "8201", date: "2026-12-02", debit: false, amountUsd: 10, billKind: 1, billSeq: "77", forBill: 2, voucherNo: "rv51" });
  const lg = [...ledger, unit];
  const bal = [{ accountId: "8201", balance: 525 }, { accountId: "3101", balance: -200 }, { accountId: "8202", balance: 0 }];
  const r = buildEdariMovementRows({ ...base(), ledger: lg, balances: bal });
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  const a = r.items.find((x) => x.customerGuid === "g-a");
  const m = a.movements.find((x) => x.credit === 10);
  assert.equal(m.billGuid, "");
  assert.equal(a.movements.filter((x) => x.billGuid === "edari:77").length, 2, "the invoice keeps only its own two lines");
});
