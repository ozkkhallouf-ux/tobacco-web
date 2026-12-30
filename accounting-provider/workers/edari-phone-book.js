"use strict";
// دفتر هواتف الزبائن من بطاقات الإداري لمسارات الطباعة التي تقرأ فواتيرها من الأمين بعد
// (أداة A4 اليدوية — طلب عمر 2026-12-03: «ضيف بالأداة الرقم تبع الزبون»).
//
// المصدر: File11n.Address في لقطة الإداري (accounts_raw، كما يقرؤه cardPhone في print-source).
// الربط: صفوف identity map المعتمدة وحدها (entity=party، ameenId = cu000.GUID ↔ edariId = File11n.Seq).
// زبون بلا ربط معتمد، أو ربط مدموج (أكثر من حساب أمين على حساب إداري واحد)، أو بطاقة بلا رقم ⇒ لا يُكتب
// شيء له، فيُطبع بلا سطر هاتف. لا تخمين بالاسم.
//
// نقي وقراءة فقط: لا يتصل بالإداري ولا بالأمين؛ يقرأ لقطة موجودة وملف الربط ويكتب JSON واحداً محلياً
// (فيه أرقام هواتف: يبقى على الجهاز، لا يُرفع لـGit ولا Supabase).
//
//   node workers/edari-phone-book.js --snapshot <مجلد لقطة الإداري> --identity <صفوف identity map JSON> --out <ملف JSON>

const fs = require("fs");
const path = require("path");
const { validateMap } = require("../lib/identity-map");
const { registeredYear } = require("../lib/fiscal-year");
const { yearIdentityRows } = require("../lib/year-identity");
const { cardPhone } = require("../adapters/edari-odbc/print-source");
const { readSnapshot } = require("./edari-print-preview");

const SCHEMA = "ozk.customer-phone-book.v1";

// raw: لقطة الإداري (accounts_raw). identityRows: صفوف identity map. يُرجع { schema, phones: {ameenGuid: phone}, counts }.
function buildPhoneBook(raw, identityRows, { now = new Date() } = {}) {
  const mapResult = validateMap(identityRows || []);
  if (!mapResult.ok) {
    const err = new Error("identity map is not valid; phone book refused");
    err.code = "IDENTITY_INVALID";
    throw err;
  }
  const accounts = new Map((raw.accounts_raw || []).map((r) => [String(r.Seq).trim(), r]));
  const approved = (identityRows || []).filter((r) => r.entity === "party" && r.status === "approved");
  const perEdari = new Map();
  for (const r of approved) perEdari.set(String(r.edariId).trim(), (perEdari.get(String(r.edariId).trim()) || 0) + 1);
  const phones = {};
  const counts = { approvedParties: approved.length, withPhone: 0, merged: 0, noCard: 0 };
  for (const r of approved) {
    const edariId = String(r.edariId).trim();
    if (perEdari.get(edariId) !== 1 || (r.cardinality || "one_to_one") !== "one_to_one") { counts.merged++; continue; }
    const card = accounts.get(edariId);
    if (!card) { counts.noCard++; continue; }
    const phone = cardPhone(card.Address);
    if (!phone) continue;
    phones[String(r.ameenId).trim().toLowerCase()] = phone;
    counts.withPhone++;
  }
  return { schema: SCHEMA, generatedAt: now.toISOString(), source: "edari File11n.Address", counts, phones };
}

function main(argv) {
  const arg = (k) => { const i = argv.indexOf(`--${k}`); return i >= 0 ? argv[i + 1] : null; };
  for (const need of ["snapshot", "identity", "out"]) if (!arg(need)) throw new Error(`--${need} required`);
  const identity = JSON.parse(fs.readFileSync(arg("identity"), "utf8").replace(/^﻿/, ""));
  const raw = readSnapshot(arg("snapshot"));
  const manifest = JSON.parse(fs.readFileSync(path.join(arg("snapshot"), "manifest.json"), "utf8").replace(/^\uFEFF/, ""));
  const links = arg("links") ? JSON.parse(fs.readFileSync(arg("links"), "utf8")) : null;
  const book = buildPhoneBook(raw, yearIdentityRows({ identityRows: Array.isArray(identity) ? identity : identity.rows || [], links, year: registeredYear(manifest.alias), raw }));
  const out = arg("out");
  const tmp = `${out}.tmp-${process.pid}`;
  fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(book));
  fs.renameSync(tmp, out);
  // الأعداد وحدها في المخرجات، بلا أي رقم.
  console.log(JSON.stringify({ out, ...book.counts }));
}

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (err) { console.error(err.message); process.exit(1); }
}

module.exports = { SCHEMA, buildPhoneBook };
