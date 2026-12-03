// دفتر هواتف الزبائن لمسارات الأمين: ربط معتمد وحده، بلا تخمين، والصفر الأول محفوظ.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildPhoneBook, SCHEMA } = require("../workers/edari-phone-book.js");

const G = (n) => `${String(n).repeat(8)}-1111-4111-8111-111111111111`;
const row = (ameen, edari, o = {}) => ({ entity: "party", ameenId: G(ameen), edariId: String(edari), status: "approved", cardinality: "one_to_one", approvedBy: "omar", approvedAt: "2026-12-02T00:00:00Z", evidence: [{ kind: "owner_decision", ref: "test" }, { kind: "code", ref: "test" }], ...o });
const RAW = { accounts_raw: [
  { Seq: 360, Num: "22105886", Name1: "زبون أ", Address: "0944123456" },
  { Seq: 361, Num: "22105887", Name1: "زبون ب", Address: "" },
  { Seq: 362, Num: "22105888", Name1: "زبون ج", Address: "دوما ساحة الغنم" },
  { Seq: 363, Num: "22105889", Name1: "زبون د", Address: "0933000111" },
] };

test("phone book: approved one-to-one party with a phone only; others print without a phone line", () => {
  const rows = [row(1, 360), row(2, 361), row(3, 362), row(4, 999), row(5, 363, { status: "proposed", approvedBy: undefined, approvedAt: undefined })];
  const book = buildPhoneBook(RAW, rows, { now: new Date("2026-12-03T00:00:00Z") });
  assert.equal(book.schema, SCHEMA);
  assert.deepEqual(book.phones, { [G(1)]: "0944123456" }, "leading zero kept; empty, address text, missing card and unapproved rows skipped");
  assert.equal(book.counts.withPhone, 1);
  assert.equal(book.counts.noCard, 1);
});

test("phone book: merged target (two Ameen customers on one Edari card) gets no phone; invalid map refused", () => {
  const book = buildPhoneBook(RAW, [row(1, 360, { cardinality: "many_to_one" }), row(2, 360, { cardinality: "many_to_one" })]);
  assert.deepEqual(book.phones, {});
  assert.throws(() => buildPhoneBook(RAW, [{ entity: "party", ameenId: G(1), edariId: "360", status: "approved" }]), (e) => e.code === "IDENTITY_INVALID");
});
