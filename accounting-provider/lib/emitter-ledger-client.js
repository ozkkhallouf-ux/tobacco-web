"use strict";
// عميل دفتر المُصدِرات (accounting_emitter_claim / accounting_emitter_finish) للعمّال.
//
// الأوضاع (من إعداد العامل، الافتراضي off):
//   off      : لا اتصال إطلاقاً، والسلوك مطابق لليوم حرفياً (emit دائماً).
//   observe  : يطالب ويؤكد ويسجّل القرار، لكنه لا يمنع أي أثر أبداً. لقياس الأثر قبل الإنفاذ.
//   enforce  : يمنع الأثر إن قال الدفتر already_emitted / in_progress / مزوّد غير نشط.
// في enforce، تعذّر الوصول إلى الدفتر لا يوقف الطباعة: يبقى منع التكرار المحلي القائم
// (printedGuids) هو الحارس، ويُسجَّل التعذّر. إيقاف الطباعة بسبب الشبكة أسوأ من تكرار
// نادر يمنعه الحارس المحلي أصلاً على الجهاز نفسه.
//
// rpc(name, args) يُحقن (Supabase REST بحساب المالك)؛ لا مفاتيح في هذا الملف.

const crypto = require("crypto");

const MODES = Object.freeze(["off", "observe", "enforce"]);
const BLOCKING = new Set(["already_emitted", "in_progress", "suppress_inactive_provider", "emitter_off"]);

function createEmitterLedger({ mode = "off", rpc, log = () => {} } = {}) {
  if (!MODES.includes(mode)) throw new Error(`emitter ledger mode must be one of ${MODES}`);
  if (mode !== "off" && typeof rpc !== "function") throw new Error("rpc required unless mode is off");

  async function claim(emitter, doc) {
    if (mode === "off") return { emit: true, reason: "ledger_off", token: null };
    const token = `${emitter}-${crypto.randomUUID()}`;
    try {
      const r = await rpc("accounting_emitter_claim", { p_emitter: emitter, p_provider: doc.provider, p_doc_type: doc.docType, p_doc_id: String(doc.docId), p_token: token, p_fingerprint: doc.fingerprint || null });
      const reason = r && r.reason;
      const ledgerSaysEmit = !!(r && r.emit);
      log({ event: "claim", mode, emitter, docId: doc.docId, reason, ledgerSaysEmit });
      if (mode === "observe") return { emit: true, reason: `observe:${reason}`, token: ledgerSaysEmit ? token : null };
      if (ledgerSaysEmit) return { emit: true, reason, token };
      return { emit: !BLOCKING.has(reason), reason, token: null };
    } catch (err) {
      log({ event: "claim_error", mode, emitter, docId: doc.docId, error: String(err && err.message) });
      return { emit: true, reason: "ledger_unreachable", token: null };
    }
  }

  async function finish(emitter, doc, claimResult, success) {
    if (mode === "off" || !claimResult || !claimResult.token) return "skipped";
    try {
      const r = await rpc("accounting_emitter_finish", { p_emitter: emitter, p_provider: doc.provider, p_doc_type: doc.docType, p_doc_id: String(doc.docId), p_token: claimResult.token, p_success: !!success });
      log({ event: "finish", mode, emitter, docId: doc.docId, success: !!success, result: r });
      return r;
    } catch (err) {
      log({ event: "finish_error", mode, emitter, docId: doc.docId, error: String(err && err.message) });
      return "error";
    }
  }

  return { mode, claim, finish };
}

module.exports = { MODES, createEmitterLedger };
