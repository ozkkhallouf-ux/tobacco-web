"use strict";
// عميل دفتر المُصدِرات (accounting_emitter_claim ← begin_effect ← finish) للعمّال.
//
// الأوضاع (من إعداد العامل، الافتراضي off):
//   off      : لا اتصال إطلاقاً، والسلوك مطابق لليوم حرفياً (emit دائماً).
//   observe  : يطالب ويؤكد ويسجّل القرار، لكنه لا يمنع أي أثر أبداً. لقياس الأثر قبل الإنفاذ.
//   enforce  : يمنع الأثر عند أي «لا» صريحة من الدفتر (already_emitted، in_progress،
//              in_doubt، منقول، قبل cutover، مفتاح محاسبي متعارض...). in_doubt تحديداً =
//              مطالبة قديمة بلا تأكيد: لا إعادة تلقائية، المصالحة بدليل (accounting_emitter_reconcile).
// في enforce، تعذّر الوصول إلى الدفتر لا يوقف الطباعة: يبقى منع التكرار المحلي القائم
// (printedGuids) هو الحارس، ويُسجَّل التعذّر. إيقاف الطباعة بسبب الشبكة أسوأ من تكرار
// نادر يمنعه الحارس المحلي أصلاً على الجهاز نفسه.
//
// rpc(name, args) يُحقن (Supabase REST بحساب المالك)؛ لا مفاتيح في هذا الملف.

const crypto = require("crypto");
const { BARE_ID_YEAR, scopedId } = require("./fiscal-year");

const MODES = Object.freeze(["off", "observe", "enforce"]);

// doc = { provider, docType, docId, docKey, docDate (YYYY-MM-DD), createdAt (ISO أو null), migrated, fingerprint }
// docKey: الهوية المحاسبية المشتركة بين الأمين والإداري (accountingDocKey في canonical-invoice.js).
// معرّف المستند في الدفتر: 2026 كما هو، وكل سنة بعدها مسبوقة برقمها (القيد UNIQUE بلا عمود سنة)، ومثله المفتاح المحاسبي.
const ledgerDocId = (doc) => scopedId(doc.fiscalYear === undefined ? BARE_ID_YEAR : doc.fiscalYear, doc.docId);

function claimArgs(emitter, doc, token) {
  return {
    p_emitter: emitter, p_provider: doc.provider, p_doc_type: doc.docType, p_doc_id: ledgerDocId(doc),
    p_doc_key: doc.docKey == null ? null : scopedId(doc.fiscalYear === undefined ? BARE_ID_YEAR : doc.fiscalYear, doc.docKey), p_doc_date: doc.docDate || null,
    p_created_at: doc.createdAt || null, p_migrated: doc.migrated === false ? false : null,
    p_token: token, p_fingerprint: doc.fingerprint || null,
  };
}

// م4 (هجرة 43): مطالبة وبدء أثر في استدعاء واحد. غياب الدالة أو رفض الحارس لمسارها ⇒ يعود للطلبين المعتادين ولا يعاود المحاولة.
const MERGED_UNAVAILABLE = /HTTP 404|PGRST202|Could not find the function|accounting_worker_not_allowed/;

function createEmitterLedger({ mode = "off", rpc, log = () => {}, mergedClaim = false, fiscalYear = BARE_ID_YEAR } = {}) {
  if (!MODES.includes(mode)) throw new Error(`emitter ledger mode must be one of ${MODES}`);
  if (mode !== "off" && typeof rpc !== "function") throw new Error("rpc required unless mode is off");
  let merged = Boolean(mergedClaim);

  async function claim(emitter, given) {
    if (mode === "off") return { emit: true, reason: "ledger_off", token: null };
    const doc = { fiscalYear, ...given };
    ledgerDocId(doc); // معرّف أو سنة غير صالحين خطأ برمجي: يُرمى هنا، لا يُبتلع كأن الدفتر غير متاح
    const token = `${emitter}-${crypto.randomUUID()}`;
    try {
      if (merged) {
        let m = null;
        try { m = await rpc("accounting_emitter_claim_begin", claimArgs(emitter, doc, token)); }
        catch (err) {
          // الدالة غير مطبّقة بعد (أو الحارس لا يعرف مسارها): لم يحدث شيء في الدفتر ⇒ المسار القديم نفسه.
          if (!MERGED_UNAVAILABLE.test(String(err && err.message))) throw err;
          merged = false;
          log({ event: "claim_begin_unavailable", mode, emitter, error: String(err && err.message).slice(0, 200) });
        }
        if (merged) return interpretMerged(m, { mode, emitter, doc, token });
      }
      const r = await rpc("accounting_emitter_claim", claimArgs(emitter, doc, token));
      const reason = r && r.reason;
      const ledgerSaysEmit = !!(r && r.emit);
      log({ event: "claim", mode, emitter, docId: doc.docId, reason, ledgerSaysEmit });
      if (!ledgerSaysEmit) {
        if (mode === "observe") return { emit: true, reason: `observe:${reason}`, token: null };
        // «لا» صريحة من الدفتر تمنع دائماً، مهما كان السبب (لا قائمة سماح ضمنية لأسباب جديدة).
        return { emit: false, reason: reason || "ledger_refused", token: null };
      }
      // إعلان بدء الأثر مباشرة قبل تنفيذه (accounting_emitter_begin_effect): يعيد فحص الوضع،
      // فمجال أُطفئ (إيقاف طارئ) أو مزوّد تغيّر أو مطالبة تقادمت ⇒ لا أثر. والتأكيد بعده فقط.
      const b = await rpc("accounting_emitter_begin_effect", { p_emitter: emitter, p_provider: doc.provider, p_doc_type: doc.docType, p_doc_id: ledgerDocId(doc), p_token: token });
      const go = !!(b && b.go);
      log({ event: "begin_effect", mode, emitter, docId: doc.docId, reason: b && b.reason, go });
      if (mode === "observe") return { emit: true, reason: `observe:${go ? reason : b && b.reason}`, token: go ? token : null };
      if (go) return { emit: true, reason, token };
      return { emit: false, reason: (b && b.reason) || "begin_refused", token: null };
    } catch (err) {
      log({ event: "claim_error", mode, emitter, docId: doc.docId, error: String(err && err.message) });
      return { emit: true, reason: "ledger_unreachable", token: null };
    }
  }

  // نفس قرارات المسار ذي الطلبين حرفياً، من ردّ واحد {emit, reason, claim, begin}.
  function interpretMerged(m, { mode, emitter, doc, token }) {
    const c = (m && m.claim) || {};
    const ledgerSaysEmit = !!c.emit;
    const reason = c.reason;
    log({ event: "claim", mode, emitter, docId: doc.docId, reason, ledgerSaysEmit, merged: true });
    if (!ledgerSaysEmit) {
      if (mode === "observe") return { emit: true, reason: `observe:${reason}`, token: null };
      return { emit: false, reason: reason || "ledger_refused", token: null };
    }
    const b = m.begin || {};
    const go = !!b.go && !!m.emit;
    log({ event: "begin_effect", mode, emitter, docId: doc.docId, reason: b.reason, go, merged: true });
    if (mode === "observe") return { emit: true, reason: `observe:${go ? reason : b.reason}`, token: go ? token : null };
    if (go) return { emit: true, reason, token };
    return { emit: false, reason: b.reason || "begin_refused", token: null };
  }

  async function finish(emitter, given, claimResult, success) {
    if (mode === "off" || !claimResult || !claimResult.token) return "skipped";
    const doc = { fiscalYear, ...given };
    try {
      const r = await rpc("accounting_emitter_finish", { p_emitter: emitter, p_provider: doc.provider, p_doc_type: doc.docType, p_doc_id: ledgerDocId(doc), p_token: claimResult.token, p_success: !!success });
      log({ event: "finish", mode, emitter, docId: doc.docId, success: !!success, result: r });
      return r;
    } catch (err) {
      log({ event: "finish_error", mode, emitter, docId: doc.docId, error: String(err && err.message) });
      return "error";
    }
  }

  return { mode, claim, finish };
}

module.exports = { MODES, claimArgs, createEmitterLedger };
