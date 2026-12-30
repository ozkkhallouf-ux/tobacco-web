"use strict";
// فواتير مبيعات الزبائن من الإداري بشكل تقرير الأمين نفسه (inventory_reports، المصدر
// ameen_customer_invoices، حمولة v2 من tools/push-customer-invoices.ps1)، ليقرأها الموقع وطبقة ذكاء
// الزبائن كما هي اليوم.
//
// مسار فك واحد: الفواتير تأتي من buildCanonicalInvoices (print-source.js) نفسها التي تبني الطباعة،
// فالوحدة والعملة والمدفوع والإضافة تُقرأ من قسم print في edari-odbc.mapping.json، وما دام أي حقل فيه
// غير مثبت يُرفض البناء كله (PRINT_UNMAPPED) بدل تخمين. المبالغ بعملة الفاتورة كما يحفظها الإداري
// (retailSypRate=false هنا).
//
// **الدولار وحده (قرار المالك 2026-12-10):** الموقع يعرض الفاتورة بالدولار ونسخة الزبون منه بالدولار بقيمها
// الأصلية. فاتورة بعملة أخرى (مفرق الليرة، العملة 2 منذ 10/12) لا تدخل التقرير إطلاقاً، وتُعدّ في
// summary.excludedNonUsd — عرضها بعلامة $ خطأ مالي على ورقة تُسلَّم للزبون.
//
// الهوية — لا تخمين ولا خلط بين زبونين:
//   • طرف له ربط معتمد واحد في identity map ⇒ customerGuid = معرّف الأمين، فيبقى ربط حدود الائتمان
//     والأرصدة على الموقع كما هو.
//   • طرف بلا ربط معتمد، أو ربطه مدموج (أكثر من حساب أمين) ⇒ customerGuid = "edari-party:<Seq>"،
//     مفتاح بمجال أسماء مستقل لا يمكن أن يساوي GUID أمين، فلا تُلصق فواتيره ببطاقة زبون آخر ولا برصيده.
//     يُعدّ في summary.unmappedParties ويُعلَّم identity="edari_only". (كان الطرف غير المربوط يوقف التقرير
//     كله؛ لكن كل زبون جديد بعد تجميد الأمين لا حساب أمين له أصلاً، فكان التقرير سيبقى موقوفاً إلى الأبد.)
//   • مادة بلا ربط معتمد ⇒ السطر يبقى باسم مادة الإداري ووحداته، itemGuid فارغ وedariItemId معبّأ. قيمة
//     الفاتورة وكمياتها لا تعتمد على معرّف الأمين.
//
// الرصيد قبل/بعد الفاتورة يأتي من دفتر الإداري نفسه (invoiceBalanceProof في print-source عبر ledger_raw)،
// لا من دفتر الأمين المجمّد: prevBalance/newBalance مع balanceProof="edari_ledger" عند الإثبات وحده.
// بلا إثبات لا رقم (balanceProof="unproven")، والموقع يُخرج النسخة بلا سطر رصيد بدل رقم لا نثق به.
//
// **المستند المرفوض لا يوقف التقرير (قرار المالك 2026-12-10):** فاتورة لا يمكن فكّها بأمان (دفتر غير مربوط،
// عملة أو سعر صرف غير صالح، ربط هوية تالف...) تُعزل وحدها: لا تدخل items ولا يُختلق لها أي رقم، وتُسجَّل في
// summary.refusedDocuments برقمها وتاريخها وطرفها وسبب رفضها، ويصير summary.complete=false فيعرض الموقع
// تحذيراً صريحاً بأن التقرير غير مكتمل. مجموعة الزبون صاحب المستند المرفوض (إن عُرف طرفه) تحمل refusedBills
// وincomplete=true، فتظهر حتى لو لم تبقَ له فاتورة سليمة. المرفوض قبل بداية النافذة لا يخصّ التقرير.
// خطأ يطال الكل (خريطة هويات غير صالحة، قسم print غير مثبت) ما زال يوقف التقرير كله.
//
// **حساب ليس زبوناً (قرار المالك 2026-12-12):** صندوق مبيعات تُسجَّل عليه فواتير نقدية ليس زبوناً، فلا
// يظهر في قائمة الزبائن ولا تُنسب فواتيره لأحد. القائمة صريحة في mapping.customerInvoices.nonCustomerParties
// (رقم Seq الطرف في الإداري + السبب + القرار)، لا تصنيف آلي بالاسم ولا بشجرة الحسابات. فواتير هذه الأطراف
// تُعدّ في summary.excludedNonCustomer ولا تدخل items، ومستندها المرفوض لا يخصّ التقرير (لا يجعله «غير مكتمل»).
// قائمة تالفة توقف التقرير كله (BAD_MAPPING) بدل أن يتسرّب صندوق إلى قائمة الزبائن.
//
// guid الفاتورة "edari:<Seq>" (مفتاح المستند الموحّد). الفاتورة المنقولة من الأمين تحمل ameenRef (رقمها القديم)
// لأن الإداري أعاد ترقيم كل المنقول.

const { buildCanonicalInvoices } = require("./print-source");
const { invoices: normalizedInvoices } = require("./normalize");
const { reverse } = require("../../lib/identity-map");

const s = (v) => String(v == null ? "" : v).trim();
const r3 = (x) => Math.round(Number(x) * 1000) / 1000;
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);

const r6 = (x) => Math.round(Number(x) * 1e6) / 1e6;

function nonCustomerParties(mapping) {
  const ci = mapping && mapping.customerInvoices;
  const list = ci && ci.nonCustomerParties;
  if (list == null) return new Set();
  const bad = (msg) => Object.assign(new Error(`customerInvoices.nonCustomerParties: ${msg}`), { code: "BAD_MAPPING" });
  if (!Array.isArray(list)) throw bad("must be an array");
  const out = new Set();
  for (const p of list) {
    const seq = s(p && p.seq);
    if (!/^\d+$/.test(seq)) throw bad("each entry needs a numeric Edari seq");
    if (!s(p.reason) || !s(p.decision)) throw bad(`seq ${seq} needs reason and decision`);
    if (out.has(seq)) throw bad(`seq ${seq} listed twice`);
    out.add(seq);
  }
  return out;
}

const PARTY_NS = "edari-party:";

// معرّف الأمين للطرف إن كان له ربط معتمد واحد، وإلا null (UNMAPPED أو ربط مدموج). أي خطأ آخر يُرمى.
function ameenPartyGuid(mapResult, seq) {
  try {
    return reverse(mapResult, "party", seq);
  } catch (err) {
    if (err.code === "UNMAPPED" || err.code === "AMBIGUOUS_REVERSE") return null;
    throw err;
  }
}

function ameenItemGuid(mapResult, itemId) {
  try {
    return reverse(mapResult, "item", itemId);
  } catch (err) {
    if (err.code === "UNMAPPED" || err.code === "AMBIGUOUS_REVERSE") return "";
    throw err;
  }
}

// snap/ref: لقطتا الإداري (الفواتير، والمرجع الكامل مع ledger_raw لإثبات الرصيد). mapping: edari-odbc.mapping.json.
// mapResult: identity-map.validateMap. itemNames: Map(ameenGuid → اسم المادة في الأمين)، اختياري.
// يرجع { ok, items, summary, problems }.
function buildEdariCustomerInvoices({ snap, ref, mapping, mapResult, fromDate, maxPerCustomer = 200, itemNames = new Map(), now = new Date() } = {}) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s(fromDate))) throw new Error("fromDate must be YYYY-MM-DD");
  if (!mapResult || !mapResult.ok) return { ok: false, items: [], summary: null, problems: [{ kind: "MAP_INVALID" }] };
  const m = { ...mapping, print: { ...(mapping && mapping.print), retailSypRate: false } };
  const nonCustomer = nonCustomerParties(m);
  const { printable, refused } = buildCanonicalInvoices(snap, ref, m);
  const itemsBySeq = new Map((ref.items_raw || []).map((r) => [s(r.Seq).toLowerCase(), r]));
  const headMeta = new Map(normalizedInvoices(snap).heads.map((h) => [s(h.doc_id), h]));
  const partyKey = s(m.print && m.print.partyKey) || "Seq";
  const accountsByKey = new Map((ref.accounts_raw || []).map((r) => [s(r[partyKey]), r]));
  // الطرف صاحب المستند المرفوض: بالمفتاح نفسه الذي تعتمده الفواتير السليمة (معرّف أمين أو edari-party)، بلا اسم.
  const refusedDocuments = [];
  const refusedByGroup = new Map();
  const isolate = ({ docId, number, code, reason, partyId, partyName }) => {
    const meta = headMeta.get(s(docId)) || {};
    const date = s(meta.date).slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(date) && date < fromDate) return;
    const account = accountsByKey.get(s(partyId != null ? partyId : meta.party_id));
    const partySeq = account ? s(account.Seq) : "";
    if (partySeq && nonCustomer.has(partySeq)) return;
    let customerGuid = "";
    if (partySeq) {
      try { customerGuid = ameenPartyGuid(mapResult, partySeq) || `${PARTY_NS}${partySeq.toLowerCase()}`; } catch { customerGuid = `${PARTY_NS}${partySeq.toLowerCase()}`; }
      const g = refusedByGroup.get(customerGuid) || { name: partyName || s(account.Name1), count: 0 };
      g.count++;
      refusedByGroup.set(customerGuid, g);
    }
    refusedDocuments.push({
      docId: s(docId), number: s(number || meta.number), date: date || null, book: s(meta.book_code) || null,
      code: s(code) || "REFUSED", reason: s(reason).slice(0, 300), partySeq: partySeq || null,
      partyName: partyName || (account ? s(account.Name1) : null), customerGuid: customerGuid || null,
    });
  };
  for (const r of refused) isolate({ docId: r.docId, number: r.number, code: r.code, reason: r.reason });

  const bills = [];
  let excludedNonUsd = 0;
  let excludedNonCustomer = 0;
  let unmappedItemLines = 0;
  const unmappedParties = new Map();
  for (const { canonical: inv, partyAccount } of printable) {
    if (inv.date < fromDate) continue;
    if (nonCustomer.has(s(partyAccount.seq))) { excludedNonCustomer++; continue; }
    if (String(inv.currency).toUpperCase() !== "USD") { excludedNonUsd++; continue; }
    let customerGuid, lines;
    try {
      customerGuid = ameenPartyGuid(mapResult, partyAccount.seq);
      if (!customerGuid) {
        customerGuid = `${PARTY_NS}${s(partyAccount.seq).toLowerCase()}`;
        const u = unmappedParties.get(customerGuid) || { edariSeq: s(partyAccount.seq), name: partyAccount.name, bills: 0 };
        u.bills++;
        unmappedParties.set(customerGuid, u);
      }
      lines = inv.lines.map((l) => {
        const itemGuid = ameenItemGuid(mapResult, l.itemId);
        if (!itemGuid) unmappedItemLines++;
        const card = itemsBySeq.get(s(l.itemId).toLowerCase()) || {};
        const unit2Fact = num(card.UFactor2);
        const baseQty = l.qty * l.unitFactor;
        return {
          itemGuid,
          ...(itemGuid ? {} : { edariItemId: s(l.itemId) }),
          material: (itemGuid && s(itemNames.get(itemGuid))) || s(card.Name1),
          qty: r3(baseQty),
          qtyUnits: unit2Fact > 0 ? r3(baseQty / unit2Fact) : r3(baseQty),
          price: l.price,
          lineTotal: r3(l.qty * l.price),
          lineTotalSource: "derived",
          unit1: s(card.Unt1),
          unit2: s(card.Unt2),
          unit2Fact,
          unit3: "",
          unit3Fact: 0,
          inputUnit: l.unitFactor > 1 ? 2 : 1,
        };
      });
    } catch (err) {
      isolate({ docId: inv.docId, number: inv.number, code: err.code || "IDENTITY", reason: err.message, partyId: partyAccount.key, partyName: partyAccount.name });
      continue;
    }
    const proof = partyAccount.atInvoice;
    const balance = proof && proof.proven && Number.isFinite(proof.previousBase) && Number.isFinite(proof.currentBase)
      ? { prevBalance: r6(proof.previousBase), newBalance: r6(proof.currentBase), balanceProof: "edari_ledger" }
      : { balanceProof: "unproven", ...(proof && proof.reason ? { balanceUnprovenReason: proof.reason } : {}) };
    bills.push({
      customerGuid, name: partyAccount.name,
      bill: {
        number: inv.number, date: inv.date, customerGuid, currency: "USD",
        currencyVal: null, guid: inv.key,
        total: r3(inv.total), discount: r3(inv.discount), payment: r3(inv.paid), isReturn: inv.kind === "sale_return", lines,
        provider: "edari",
        // هاتف بطاقة الحساب المكتوب على الفاتورة نفسها، من شركتها (print-source.cardPhone)؛ بلا رقم صالح لا حقل.
        ...(partyAccount.phone ? { customerPhone: partyAccount.phone } : {}),
        ...(inv.migratedFromAmeen ? { migratedFromAmeen: true, ameenRef: inv.ameenRef || null } : {}),
        ...balance,
      },
    });
  }

  // الأحدث أولاً، كما يرتّب استعلام الأمين (u.Date DESC).
  bills.sort((a, b) => (a.bill.date < b.bill.date ? 1 : a.bill.date > b.bill.date ? -1 : 0));
  const groups = new Map();
  for (const b of bills) {
    if (!groups.has(b.customerGuid)) {
      groups.set(b.customerGuid, {
        name: b.name, customerGuid: b.customerGuid, customerAccountGuid: "",
        identity: b.customerGuid.startsWith(PARTY_NS) ? "edari_only" : "ameen_mapped", invoices: [],
      });
    }
    groups.get(b.customerGuid).invoices.push(b.bill);
  }
  for (const [guid, r] of refusedByGroup) {
    if (!groups.has(guid)) {
      groups.set(guid, {
        name: r.name, customerGuid: guid, customerAccountGuid: "",
        identity: guid.startsWith(PARTY_NS) ? "edari_only" : "ameen_mapped", invoices: [],
      });
    }
    Object.assign(groups.get(guid), { incomplete: true, refusedBills: r.count });
  }
  const items = [...groups.values()].map((g) => {
    const truncated = g.invoices.length > maxPerCustomer;
    return { ...g, invoices: truncated ? g.invoices.slice(0, maxPerCustomer) : g.invoices, truncated };
  });
  const summary = {
    payloadVersion: 2, provider: "edari", currency: "USD", fromDate,
    // نافذة الموقع بالأيام كما في تقرير الأمين (summary.periodDays): من بداية النافذة إلى يوم التقرير.
    periodDays: Math.max(1, Math.round((Date.parse(`${s(now.toISOString()).slice(0, 10)}T00:00:00Z`) - Date.parse(`${fromDate}T00:00:00Z`)) / 86400000)),
    customers: items.length, bills: bills.length,
    excludedNonUsd, excludedNonCustomer, unmappedParties: [...unmappedParties.values()], unmappedItemLines,
    balancesProven: bills.filter((b) => b.bill.balanceProof === "edari_ledger").length,
    complete: refusedDocuments.length === 0,
    refusedCount: refusedDocuments.length,
    refusedDocuments: refusedDocuments.slice(0, 200),
    syncedAt: now.toISOString(),
  };
  // المرفوض يبقى ظاهراً في ملخص المنتِج (problems) بلا إيقاف النشر: التقرير يُنشر معلَّماً غير مكتمل.
  const problems = refusedDocuments.map((d) => ({ kind: "REFUSED", docId: d.docId, number: d.number, reason: d.reason }));
  return { ok: true, items, summary, problems };
}

module.exports = { buildEdariCustomerInvoices, nonCustomerParties, PARTY_NS };
