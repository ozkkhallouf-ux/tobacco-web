"use strict";
// مفتاح الموقع لبطاقة إداري في كل سنة مالية (مادة، زبون، مورد).
//
// خريطة الهوية المعتمدة (identity-approved.json) تربط معرّف الموقع بـSeq سنة 2026 وحدها. الرقم نفسه في 2027 بطاقة أخرى،
// فتطبيقها عليها يعطي زبوناً حدَّ غيره وكشفه، ومادةً سعر غيرها. لذلك لكل سنة بعد 2026:
//   * بطاقة لها ربط معتمد واحد لواحد (fiscal_year_links) ⇒ مفتاح الموقع القديم نفسه، فيستمر حد الائتمان والسعر والنشرة والتاريخ.
//   * غير ذلك ⇒ مفتاح جديد يحمل السنة (edari-party:2027000093)، لا يساوي أي مفتاح سابق. لا مطابقة بالاسم أو الرمز أو الرقم.
// غياب ملف الربط ⇒ خطأ، لا نشر بخريطة سنة أخرى.

const { BARE_ID_YEAR, scopedId } = require("./fiscal-year");
const { validateMap, reverse } = require("./identity-map");

const SCHEMA = "ozk.fiscal-links.v1";
const NS = Object.freeze({ item: "edari-item:", party: "edari-party:" });
const SEQ_SPAN = 1e6;
const s = (v) => String(v == null ? "" : v).trim();

function fail(code, msg) {
  const e = new Error(`year identity: ${msg}`);
  e.code = code;
  throw e;
}

function ownKey(entity, year, seq) {
  const n = Number(seq);
  if (!Number.isInteger(n) || n < 1 || n >= SEQ_SPAN) fail("YEAR_SEQ_INVALID", `bad ${entity} id ${seq}`);
  return `${NS[entity]}${year === BARE_ID_YEAR ? n : year * SEQ_SPAN + n}`;
}

// links: { schema, links: [{ entity, relation, from_year, to_year, from: [seq], to: [seq], to_code }] } من accounting_fiscal_links_approved.
function createYearIdentity({ year, identityRows, links }) {
  const base = validateMap(identityRows || []);
  if (!base.ok) fail("MAP_INVALID", "identity map is not valid");
  if (year !== BARE_ID_YEAR && (!links || links.schema !== SCHEMA || !Array.isArray(links.links))) fail("FISCAL_LINKS_MISSING", `approved links file required for ${year}`);
  const prev = new Map(), code = new Map(), usedFrom = new Set();
  for (const l of (links && links.links) || []) {
    if (!NS[l.entity] || l.relation !== "one_to_one") continue;
    const k = `${l.entity}|${l.to_year}|${s(l.to[0])}`, f = `${l.entity}|${l.from_year}|${s(l.from[0])}`;
    if (!(l.from_year < l.to_year) || l.from.length !== 1 || l.to.length !== 1 || prev.has(k) || usedFrom.has(f)) fail("FISCAL_LINKS_INVALID", `bad or repeated link ${k}`);
    usedFrom.add(f);
    prev.set(k, { year: l.from_year, seq: s(l.from[0]) });
    code.set(k, s(l.to_code));
  }
  function keyOf(entity, seq, y = year) {
    const from = prev.get(`${entity}|${y}|${s(seq)}`);
    if (from) return keyOf(entity, from.seq, from.year); // from أقدم دائماً ⇒ تنتهي
    if (y !== BARE_ID_YEAR) return ownKey(entity, y, seq);
    try { return reverse(base, entity, s(seq)); } catch (err) {
      if (err.code === "UNMAPPED" || err.code === "AMBIGUOUS_REVERSE") return ownKey(entity, y, seq);
      throw err;
    }
  }
  // معرّف داخلي بلا تكرار بين السنوات للأنظمة التي تخزّن Seq نفسه (الرقابة، التعهدات): بطاقة 2026 المرتبطة، وإلا السنة:Seq.
  function idOf(entity, seq, y = year) {
    const from = prev.get(`${entity}|${y}|${s(seq)}`);
    return from ? idOf(entity, from.seq, from.year) : scopedId(y, s(seq));
  }
  // مفتاح الإداري الأصلي بلا معرّف الأمين (موردو المشتريات): بطاقة 2026 المرتبطة، وإلا مفتاح السنة.
  function nativeKeyOf(entity, seq, y = year) {
    const from = prev.get(`${entity}|${y}|${s(seq)}`);
    return from ? nativeKeyOf(entity, from.seq, from.year) : ownKey(entity, y, seq);
  }
  // صف لكل بطاقة في اللقطة، فكل مستهلك لـreverse(mapResult, …) يأخذ المفتاح الصحيح ولا يبني مفتاحاً من Seq وحده.
  function rows({ items = [], parties = [] }) {
    const at = "1970-01-01T00:00:00Z";
    return [["item", items], ["party", parties]].flatMap(([entity, seqs]) => seqs.map((seq) => ({
      entity, ameenId: keyOf(entity, seq), edariId: s(seq), status: "approved", approvedBy: "fiscal-year-links", approvedAt: at,
      evidence: prev.has(`${entity}|${year}|${s(seq)}`) ? [{ kind: "owner_decision", ref: "fiscal_year_links" }, { kind: "fingerprint", ref: "cards at approval" }]
        : [{ kind: "code", ref: "own card" }, { kind: "fingerprint", ref: "year-scoped key" }],
    })));
  }
  // مفتاح مادة على الموقع ⇒ { seq, code } بطاقتها هذه السنة، أو null (غير مرتبطة). code = null: مفتاح السنة نفسها، ورمزه على الموقع.
  const byKey = new Map([...prev.keys()].map((k) => k.split("|")).filter(([, y]) => Number(y) === year)
    .map(([entity, , seq]) => [`${entity}|${keyOf(entity, seq).toLowerCase()}`, { seq, code: code.get(`${entity}|${year}|${seq}`) }]));
  function cardOf(entity, key) {
    const k = s(key).toLowerCase();
    const n = k.startsWith(NS[entity]) ? Number(k.slice(NS[entity].length)) - year * SEQ_SPAN : NaN;
    return byKey.get(`${entity}|${k}`) || (n > 0 && n < SEQ_SPAN && !prev.has(`${entity}|${year}|${n}`) ? { seq: String(n), code: null } : null);
  }
  return { year, keyOf, idOf, nativeKeyOf, rows, cardOf };
}

// صفوف الهوية للقطة شركة: 2026 أو alias غير مسجَّل (مختبر) كما هي، وكل سنة بعدها بمفاتيحها.
function yearIdentityRows({ identityRows, links, year, raw }) {
  if (year === null || year === BARE_ID_YEAR) return identityRows || [];
  return createYearIdentity({ year, identityRows, links }).rows({ items: (raw.items_raw || []).map((r) => r.Seq), parties: (raw.accounts_raw || []).map((r) => r.Seq) });
}

// كاتب الأسعار في سنة بعد 2026: رمز البطاقة من الربط لا من الموقع، والبطاقة المقروءة تُقبل بـSeq المرتبط وحده.
// مادة بلا بطاقة هذه السنة تُسقط من المصدر (NO_IDENTITY) فلا يُكتب سعرها على مادة أخرى تحمل رقمها القديم.
function yearPriceScope({ identity, rpc, io }) {
  if (identity.year === BARE_ID_YEAR) return { rpc, io };
  const seqByCode = new Map();
  return {
    rpc: async (name, a) => {
      const out = await rpc(name, a);
      if (name !== "accounting_edari_price_feed") return out;
      seqByCode.clear();
      return (out || []).flatMap((r) => {
        const card = cardOrNull(identity, r.item_guid);
        const code = card && (card.code || s(r.item_code));
        if (!code || seqByCode.has(code)) return [];
        seqByCode.set(code, card.seq);
        return [{ ...r, item_code: code }];
      });
    },
    io: { ...io, readCards: async (nums) => (await io.readCards(nums)).filter((c) => seqByCode.get(s(c.Num)) === s(c.Seq)) },
  };
}
const cardOrNull = (identity, guid) => (guid ? identity.cardOf("item", guid) : null);

module.exports = { SCHEMA, NS, createYearIdentity, yearIdentityRows, yearPriceScope };
