"use strict";
// اقتراح ربط هوية الزبائن: معرّف الأمين (customerGuid) ↔ حساب الإداري (Seq) — اقتراح فقط، لا اعتماد.
//
// المفتاح: رقم الحساب في دليل الحسابات. الإداري ورث أرقام حسابات الأمين نفسها، والأمين يرفع
// الرقم في تقرير الأرصدة (accountCode من ac000.Code). الاسم لا يربط أبداً: يُعرض فقط للمراجعة.
//
// الحالات الناتجة لكل زبون أمين:
//   verified  ← رقم مطابق وحيد + رصيد مطابق (ضمن السماح): دليلان من نوعين (code + balance_match).
//               لا يصير approved إلا بتوقيع المالك (approvedBy/approvedAt) في identity-map.
//   proposed  ← رقم مطابق ورصيد مختلف: دليل واحد؛ يحتاج مراجعة.
//   unmatched ← لا رقم عند الأمين، أو لا حساب إداري بالرقم.
//   conflict  ← الرقم مكرر عند أحد الطرفين: لا ربط إطلاقاً.

const { MONEY_TOLERANCE } = require("./comparator");

const s = (v) => String(v == null ? "" : v).trim();
const num = (v) => { const n = Number(v); return Number.isFinite(n) ? n : null; };

function groupBy(list, keyFn) {
  const m = new Map();
  for (const x of list) {
    const k = keyFn(x);
    if (!k) continue;
    if (!m.has(k)) m.set(k, []);
    m.get(k).push(x);
  }
  return m;
}

// ameenRows: صفوف تقرير ameen_customer_balances { customerGuid, accountCode, name, balance }
// edariRows: ناتج normalize.balances { account_id, code, name, balance }
function proposePartyIdentity(ameenRows, edariRows, { tolerance = MONEY_TOLERANCE } = {}) {
  const ameen = (ameenRows || []).filter((r) => s(r.customerGuid));
  const edari = edariRows || [];
  const ameenByCode = groupBy(ameen, (r) => s(r.accountCode));
  const edariByCode = groupBy(edari, (r) => s(r.code));
  const rows = [];
  const report = { verified: 0, proposed: 0, unmatched: 0, conflict: 0, edariUnclaimed: [], details: [] };
  const claimed = new Set();

  for (const a of ameen) {
    const code = s(a.accountCode);
    const base = { customerGuid: s(a.customerGuid), accountCode: code, ameenName: s(a.name) };
    if (!code) { report.unmatched++; report.details.push({ ...base, status: "unmatched", reason: "NO_AMEEN_CODE" }); continue; }
    const sameAmeen = ameenByCode.get(code) || [];
    const hits = edariByCode.get(code) || [];
    if (sameAmeen.length > 1 || hits.length > 1) {
      report.conflict++;
      report.details.push({ ...base, status: "conflict", reason: sameAmeen.length > 1 ? "DUPLICATE_AMEEN_CODE" : "DUPLICATE_EDARI_CODE" });
      continue;
    }
    if (hits.length === 0) { report.unmatched++; report.details.push({ ...base, status: "unmatched", reason: "NO_EDARI_ACCOUNT" }); continue; }
    const e = hits[0];
    claimed.add(s(e.account_id));
    const ab = num(a.balance), eb = num(e.balance);
    const balanceMatch = ab !== null && eb !== null && Math.abs(ab - eb) <= tolerance;
    const evidence = [{ kind: "code", ref: `ac000.Code=${code} = edari account Num=${code}` }];
    if (balanceMatch) evidence.push({ kind: "balance_match", ref: `ameen ${ab} = edari ${eb}` });
    evidence.push({ kind: "name", ref: `${s(a.name)} | ${s(e.name)}` });
    const status = balanceMatch ? "verified" : "proposed";
    report[status]++;
    rows.push({ entity: "party", ameenId: base.customerGuid, edariId: s(e.account_id), status, cardinality: "one_to_one", evidence });
    report.details.push({ ...base, status, edariAccountId: s(e.account_id), edariName: s(e.name), ameenBalance: ab, edariBalance: eb, nameDiffers: s(a.name) !== s(e.name) });
  }
  // حسابات إداري برصيد غير صفري لم يطالب بها أي زبون أمين (قد تكون موردين أو مصاريف): للمراجعة فقط.
  report.edariUnclaimed = edari.filter((e) => !claimed.has(s(e.account_id)) && Math.abs(num(e.balance) || 0) > tolerance).map((e) => ({ accountId: s(e.account_id), code: s(e.code), name: s(e.name), balance: num(e.balance) }));
  return { rows, report };
}

module.exports = { proposePartyIdentity };
