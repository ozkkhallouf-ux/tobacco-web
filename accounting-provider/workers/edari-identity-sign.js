"use strict";
// ملف ربط هوية مرشّح موقَّع من الاقتراح + أدلة إعادة التحقق على الجهاز — ملفات فقط، لا تحميل في الإنتاج.
//
//   node accounting-provider/workers/edari-identity-sign.js \
//     --item-proposal <item-proposal.json> --party-proposal <party-proposal.json> \
//     --items-evidence <items-evidence.csv> --parties-evidence <parties-evidence.csv> \
//     --exclude-item-codes 13006 [--owner-links <owner-links.csv>] --approved-by <اسم> --approved-at <ISO> --out <مجلد>
//
//   owner-links.csv: accountCode,edariAccountId,evidenceRef,note — زبائن تغيّر رمزهم، بقرار المالك وحده.
//
// أدلة إعادة التحقق (CSV من مطابقة الجهاز): يُضمّ منها دليل مستقل إلى صف الاقتراح المطابق حرفياً فقط:
//   مادة verdict=confirmed_by_evidence وevUnit=true وevPrice=equal ⇒ fingerprint (الوحدة الأولى والسعر الأول).
//     المخزون لا يدخل في الهوية (قرار المالك: اختلاف المخزون ليس اختلاف هوية).
//   زبون verdict=confirmed_by_evidence وcutoffClass=exact|within_0.01 ورصيد غير صفري ⇒ balance_match عند القطع؛
//     مطابقة الرصيد في صف الاقتراح (لقطة، وقد تكون صفراً = صفر) لا تُعتمد.
// ما سوى ذلك (رصيد صفري على الطرفين، فرق رصيد، فرق مخزون فقط) لا يمنح دليلاً، فيبقى الصف محجوزاً بسببه.
// الناتج: identity-candidate.json (صفوف approved) وheld.csv وsummary.json.

const fs = require("fs");
const path = require("path");
const { signIdentityRows } = require("../lib/identity-signing");

const s = (v) => String(v == null ? "" : v).trim();

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k)) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  for (const need of ["item-proposal", "party-proposal", "items-evidence", "parties-evidence", "approved-by", "approved-at", "out"]) if (!out[need]) throw new Error(`--${need} required`);
  if (!Number.isFinite(Date.parse(out["approved-at"]))) throw new Error("--approved-at must be ISO");
  return out;
}

// CSV بسيط مع الاقتباس المزدوج (ملفات الجهاز، UTF-8 مع BOM).
function parseCsv(text) {
  const rows = [];
  let row = [], cell = "", q = false;
  const t = text.replace(/^﻿/, "");
  for (let i = 0; i < t.length; i++) {
    const c = t[i];
    if (q) {
      if (c === '"' && t[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') q = false; else cell += c;
    } else if (c === '"') q = true;
    else if (c === ",") { row.push(cell); cell = ""; } else if (c === "\n" || c === "\r") {
      if (c === "\r" && t[i + 1] === "\n") i++;
      row.push(cell); cell = "";
      if (row.length > 1 || row[0] !== "") rows.push(row);
      row = [];
    } else cell += c;
  }
  if (cell !== "" || row.length) { row.push(cell); rows.push(row); }
  const [head, ...body] = rows;
  return body.map((r) => Object.fromEntries(head.map((h, i) => [s(h), r[i] == null ? "" : r[i]])));
}

// ربط زبون بتغيّر رمزه بين البرنامجين (owner-links): لا يظهر في الاقتراح لأن الاقتراح يطابق بالرمز. يُضاف بقرار
// المالك الصريح فقط، ومعه دليل مستقل موثّق من سجل الفواتير والدفعات (fingerprint)، فيحمل الصف دليلين:
// fingerprint + owner_decision. رمز أمين غير موجود في تقرير الاقتراح يرفض الملف كله (لا تخمين للمعرّف)،
// وأي تعارض مع صف قائم (المصدر أو الهدف نفسه) يحجز الصفين معاً في التوقيع.
function ownerLinkRows(partyProposal, ownerLinks, approvedAt) {
  const guidByCode = new Map((partyProposal.report.details || []).map((d) => [s(d.accountCode), s(d.customerGuid)]));
  return ownerLinks.map((l) => {
    const code = s(l.accountCode), edariId = s(l.edariAccountId), ref = s(l.evidenceRef);
    if (!code || !edariId || !ref) throw new Error(`owner link needs accountCode, edariAccountId and evidenceRef: ${JSON.stringify(l)}`);
    const guid = guidByCode.get(code);
    if (!guid) throw new Error(`owner link: Ameen account ${code} is not in the party proposal report`);
    return { entity: "party", ameenId: guid, edariId, status: "proposed", cardinality: "one_to_one", evidence: [
      { kind: "fingerprint", ref: `invoices/payments: ${ref}` },
      { kind: "owner_decision", ref: `owner approved ${code} -> ${edariId} on ${approvedAt}${s(l.note) ? `: ${s(l.note)}` : ""}` },
    ] };
  });
}

function buildCandidate({ itemProposal, partyProposal, itemsEvidence, partiesEvidence, excludeItemCodes = [], ownerLinks = [], approvedBy, approvedAt }) {
  const itemCodeByGuid = new Map((itemProposal.report.details || []).map((d) => [s(d.itemGuid).toLowerCase(), s(d.itemCode)]));
  const extra = [];
  const itemRow = new Map(itemProposal.rows.map((r) => [`${itemCodeByGuid.get(s(r.ameenId).toLowerCase())}|${s(r.edariId)}`, r]));
  for (const e of itemsEvidence) {
    // evPrice في ملف الجهاز: "equal" (السعر الأول متساوٍ) أو "true"؛ "close" أو غيره لا يُعدّ دليلاً.
    if (e.verdict !== "confirmed_by_evidence" || e.evUnit !== "true" || !["true", "equal"].includes(e.evPrice)) continue;
    const r = itemRow.get(`${s(e.itemCode)}|${s(e.edariItemId)}`);
    if (r) extra.push({ entity: "item", ameenId: r.ameenId, edariId: r.edariId, kind: "fingerprint", ref: `re-verified: unit1 ${s(e.ameenUnit1)} = ${s(e.edariUnit1)}; price1 ${s(e.ameenPrice1)} = ${s(e.edariSellPr1)}` });
  }
  // الزبائن: رصيد اللقطة في الاقتراح يُستبدل بمطابقة القطع المعاد التحقق منها، ورصيد صفري على الطرفين لا يُعدّ
  // دليلاً (كالمخزون الصفري): حساب غير نشط برصيد صفر يطابق أي حساب صفري آخر.
  const partyRow = new Map(partyProposal.rows.map((r) => [`${s((partyProposal.report.details.find((d) => s(d.customerGuid).toLowerCase() === s(r.ameenId).toLowerCase()) || {}).accountCode)}|${s(r.edariId)}`, r]));
  const partyRows = [...partyProposal.rows.map((r) => ({ ...r, evidence: (r.evidence || []).filter((x) => x.kind !== "balance_match") })), ...ownerLinkRows(partyProposal, ownerLinks, approvedAt)];
  for (const e of partiesEvidence) {
    // مطابقة الرصيد: لقطتا الطرفين في الوقت نفسه (evBalSnapshot = equal | rounding) أو القطع (exact | within_0.01).
    if (e.verdict !== "confirmed_by_evidence") continue;
    const snap = ["equal", "rounding"].includes(s(e.evBalSnapshot)), cut = ["exact", "within_0.01"].includes(s(e.cutoffClass));
    if (!(snap || cut) || !(Math.abs(Number(e.ameenBalance)) > 0.01)) continue;
    const r = partyRow.get(`${s(e.accountCode)}|${s(e.edariAccountId)}`);
    if (r) extra.push({ entity: "party", ameenId: r.ameenId, edariId: r.edariId, kind: "balance_match", ref: `re-verified: snapshot ${s(e.evBalSnapshot) || "-"}, cut-off ${s(e.cutoffClass) || "-"}; ameen ${s(e.ameenBalance)} / edari ${s(e.edariBalance)}` });
  }
  // نطاق الموافقة المبدئية: المادة لا تُوقَّع إلا إن أُعيد التحقق منها (confirmed_by_evidence)، ولو حمل صف الاقتراح دليلين.
  const reverified = new Set(itemsEvidence.filter((e) => e.verdict === "confirmed_by_evidence").map((e) => `${s(e.itemCode)}|${s(e.edariItemId)}`));
  const notReverified = [];
  const itemRows = itemProposal.rows.filter((r) => {
    if (r.status !== "proposed" && r.status !== "verified") return true;
    if (reverified.has(`${itemCodeByGuid.get(s(r.ameenId).toLowerCase())}|${s(r.edariId)}`)) return true;
    notReverified.push({ entity: "item", ameenId: r.ameenId, edariId: r.edariId, reason: "NOT_REVERIFIED", kinds: [] });
    return false;
  });
  const res = signIdentityRows({
    rows: [...itemRows, ...partyRows],
    extraEvidence: extra,
    excluded: excludeItemCodes.map((c) => ({ entity: "item", ameenCode: c })),
    codeOf: (r) => (r.entity === "item" ? itemCodeByGuid.get(s(r.ameenId).toLowerCase()) || "" : ""),
    approvedBy, approvedAt,
  });
  return { ...res, held: [...notReverified, ...res.held] };
}

function main(argv) {
  const a = args(argv);
  const j = (f) => JSON.parse(fs.readFileSync(f, "utf8").replace(/^﻿/, ""));
  const res = buildCandidate({
    itemProposal: j(a["item-proposal"]), partyProposal: j(a["party-proposal"]),
    itemsEvidence: parseCsv(fs.readFileSync(a["items-evidence"], "utf8")), partiesEvidence: parseCsv(fs.readFileSync(a["parties-evidence"], "utf8")),
    excludeItemCodes: s(a["exclude-item-codes"]).split(",").map(s).filter(Boolean),
    ownerLinks: a["owner-links"] ? parseCsv(fs.readFileSync(a["owner-links"], "utf8")) : [],
    approvedBy: a["approved-by"], approvedAt: a["approved-at"],
  });
  const count = (list, entity) => list.filter((r) => r.entity === entity).length;
  const reasons = {};
  for (const h of res.held) reasons[`${h.entity}:${h.reason}`] = (reasons[`${h.entity}:${h.reason}`] || 0) + 1;
  const summary = {
    schema: "ozk.edari-identity-candidate.v1", ok: res.ok, errors: res.errors.slice(0, 20),
    signed: { item: count(res.rows, "item"), party: count(res.rows, "party") }, held: reasons,
    note: "candidate only: not loaded anywhere; production use needs the owner's final verification sign-off",
  };
  fs.mkdirSync(a.out, { recursive: true });
  fs.writeFileSync(path.join(a.out, "identity-candidate.json"), JSON.stringify({ rows: res.rows }, null, 2));
  fs.writeFileSync(path.join(a.out, "held.csv"), "﻿entity,ameenId,edariId,reason,kinds\n" + res.held.map((h) => [h.entity, h.ameenId, h.edariId, h.reason, h.kinds.join("+")].join(",")).join("\n") + "\n");
  fs.writeFileSync(path.join(a.out, "summary.json"), JSON.stringify(summary, null, 2));
  process.stdout.write(JSON.stringify(summary) + "\n");
}

module.exports = { buildCandidate, parseCsv };

if (require.main === module) {
  try { main(process.argv.slice(2)); } catch (err) { process.stderr.write(`edari-identity-sign: ${err.message}\n`); process.exit(1); }
}
