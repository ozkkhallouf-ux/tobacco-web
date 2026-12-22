// ============================================================================
// إعدادات بوت الموظفين «OZK STAFF» — للمالك فقط.
//
// كل قراءة وكتابة عبر دوال المالك في الهجرة 63 (staff_bot_status/set/retry) وهي ترفض غير المالك في الخادم؛ وغير المالك،
// أو غياب الهجرة ⇒ لا تظهر الشارة أصلاً. الاختباران عبر دالة staff-voucher-notify بجلسة المالك.
// لا توكن ولا معرّف محادثة يُحفظ أو يُعرض هنا؛ معرّفات المحادثات تظهر مرة الإعداد الأولى وحدها، قبل ضبط السر.
// التوثيق: docs/ai/topics/staff-bot.md
// ============================================================================
(function () {
  "use strict";

  const REFRESH_MS = 60 * 1000;
  const STALE_MS = 10 * 60 * 1000;
  const SWITCHES = [
    ["enabled", "تشغيل البوت"], ["receipts_enabled", "سندات القبض"], ["payments_enabled", "سندات الدفع"],
    ["invoices_enabled", "فواتير الجملة"], ["returns_enabled", "مرتجعات الجملة"],
  ];
  const DOCS = { receipt: "سند قبض", payment_voucher: "سند دفع", wholesale_invoice: "فاتورة", sale_return: "مرتجع مبيعات" };
  const ERRORS = {
    staff_token_missing: "توكن البوت غير مضبوط في أسرار Supabase.", staff_chat_missing: "معرّف محادثة المحاسب غير مضبوط.",
    staff_chat_invalid: "معرّف المحادثة المضبوط ليس رقماً صحيحاً.", staff_token_is_owner_bot: "التوكن المضبوط هو توكن بوت الإدارة. استعمل توكن البوت الجديد.",
    bad_chat_type: "الوجهة المضبوطة قناة. استعمل محادثة المحاسب.", bad_token: "تيليغرام رفض التوكن.", bot_not_in_group: "حساب المحاسب أوقف البوت أو لم يضغط Start.",
    chat_not_found: "المحادثة غير موجودة. افتح البوت من حساب المحاسب واضغط Start.", chat_migrated: "تغيّر معرّف المجموعة بعد ترقيتها. حدّث السر بالمعرّف الجديد.",
    rate_limited: "تيليغرام طلب التمهّل. يُعاد تلقائياً.", owner_only: "هذه الإعدادات للمالك فقط.", unauthorized: "انتهت الجلسة. سجّل الدخول من جديد.",
    lease_expired: "انقطع الإرسال قبل تأكيده.",
  };
  const STATES = { failed: "فشل، يُعاد تلقائياً", unknown: "غير مؤكد الوصول", released: "بانتظار إعادة الإرسال", void: "تعذّر سحب نسخته القديمة، يُعاد تلقائياً" };

  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch]));
  const errorText = (code) => (code ? ERRORS[code] || `خطأ تقني (${code})` : "");
  function time(value) {
    const d = new Date(value);
    if (!value || Number.isNaN(d.getTime())) return "—";
    return d.toLocaleString("en-GB", { timeZone: "Asia/Damascus", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
  }
  const amount = (d) => (d.amount ? ` · <bdi>${esc(Number(d.amount).toLocaleString("en-US", { maximumFractionDigits: 2 }))}</bdi> ${d.currency === "SYP" ? "ل.س" : "$"}` : "");
  const docLine = (d) => `${esc(DOCS[d.doc_type] || d.doc_type)} <bdi>${esc(d.doc_no)}</bdi>${d.customer_name ? ` · ${esc(d.customer_name)}` : ""}${amount(d)}`;

  // نموذج العرض: نقي، يُختبر بلا DOM.
  function buildView(status, nowMs) {
    if (!status || !status.settings) return null;
    const w = status.worker || {};
    const on = status.settings.enabled === true;
    const failed = Array.isArray(status.failed) ? status.failed : [];
    const stale = !w.last_seen_at || nowMs - Date.parse(w.last_seen_at) > STALE_MS;
    const attention = on && (stale || failed.some((f) => f.state === "unknown") || Boolean(w.held));
    return {
      on, stale, failed, held: w.held || null, settings: status.settings, lastSent: status.last_sent || null,
      sentToday: Number(status.sent_today) || 0, workerAt: w.last_seen_at || null,
      pending: Array.isArray(w.pending) ? w.pending : [], pendingCount: Number(w.pending_count) || 0,
      label: !on ? "متوقف" : stale ? "العامل لا يردّ" : failed.length ? `يحتاج انتباهاً (${failed.length})` : "يعمل",
      color: !on ? "#9a9a9a" : attention ? "#e0a43a" : "#3ecf7a",
    };
  }

  function failedRow(d) {
    const state = d.void_state === "failed" ? "void" : d.state;
    const retry = d.state === "failed" || (d.state === "unknown" && !d.void_state)
      ? ` <button type="button" data-retry="${esc(d.id)}" data-unknown="${d.state === "unknown" ? "1" : ""}">إعادة الإرسال</button>` : "";
    return `<li>${docLine(d)}<br><small>${esc(STATES[state] || state)} · <bdi>${esc(time(d.claimed_at))}</bdi>${d.last_error ? ` · ${esc(errorText(d.last_error))}` : ""}</small>${retry}</li>`;
  }

  function bodyHtml(v) {
    const list = (title, rows) => (rows.length ? `<h4>${title}</h4><ul>${rows.join("")}</ul>` : "");
    const last = v.lastSent ? `${docLine(v.lastSent)} · <bdi>${esc(time(v.lastSent.sent_at))}</bdi>${v.lastSent.void_state ? " · سُحب من المحادثة" : ""}` : "لا إرسال بعد";
    return `<p>آخر إرسال: ${last}</p>`
      + `<p>اليوم: ${v.sentToday} · معلّقة: ${v.pendingCount} · فاشلة: ${v.failed.length} · آخر اتصال للعامل: <bdi>${esc(time(v.workerAt))}</bdi></p>`
      + (v.held ? "<p>اختفى عدد كبير من المستندات من الإداري دفعة واحدة، فأُوقف سحبها مؤقتاً للتأكد. راجع الإداري.</p>" : "")
      + list("المعلّقة", v.pending.map((d) => `<li>${docLine(d)}<small>${d.action === "void" ? " · سحب نسخة قديمة" : ""}${d.error ? ` · ${esc(errorText(d.error))}` : ""}</small></li>`))
      + list("تحتاج انتباهاً", v.failed.map(failedRow));
  }

  function panelHtml(v) {
    return `<div style="display:flex;justify-content:space-between;gap:10px"><strong>بوت الموظفين OZK STAFF</strong><button type="button" data-close aria-label="إغلاق">×</button></div>`
      + `<form data-switches>${SWITCHES.map(([k, label]) => `<label style="display:flex;align-items:center;gap:8px;padding:5px 0"><input type="checkbox" name="${k}"${v.settings[k] === true ? " checked" : ""}> ${label}</label>`).join("")}`
      + `<button>حفظ</button></form>`
      + `<p><small>يُرسل ما يُسجَّل بعد التشغيل فقط. لا تُرسل إليه تقارير ولا أرباح ولا صناديق ولا مشتريات ولا مفرق.</small></p>`
      + `<p><button type="button" data-test="test-connection">اختبار الاتصال</button> <button type="button" data-test="test-send">إرسال رسالة تجريبية</button></p>`
      + `<p data-msg role="status"></p><div data-body>${bodyHtml(v)}</div>`;
  }

  function testText(route, r) {
    if (r.status === "ok" && route === "test-send") return "وصلت الرسالة التجريبية إلى المحادثة المعتمدة.";
    if (r.status === "ok") {
      return `الاتصال سليم: ${r.bot} يرسل إلى ${r.kind === "private" ? "محادثة" : "مجموعة"} «${r.chat}».`
        + (r.private_group === false ? " ⚠️ المجموعة عامة، حوّلها إلى خاصة." : "")
        + (r.protected_content ? " ⚠️ «تقييد حفظ المحتوى» مفعّل فلن يستطيع الموظف التحويل." : "")
        + (r.can_delete ? "" : " ⚠️ اجعل البوت مشرفاً بصلاحية حذف الرسائل كي يسحب النسخ القديمة.");
    }
    if (r.status === "needs_chat") {
      const list = (r.chats || []).map((x) => `«${x.title}» ${x.id}`).join("، ");
      return `التوكن سليم (${r.bot}) ومعرّف المحادثة غير مضبوط. ${list ? `اختر حساب المحاسب وحده وضع رقمه في السر STAFF_TELEGRAM_CHAT_ID: ${list}` : "افتح البوت من حساب المحاسب واضغط Start، ثم أعد الاختبار."}`;
    }
    return errorText(r.error) + (r.migrated_to ? ` (${r.migrated_to})` : "");
  }

  let chip = null;
  let panel = null;
  let view = null;
  let generation = 0; // يزداد عند الخروج أو تبدّل المستخدم: نتيجة أقدم منه تُهمل
  let userId = null;
  let watched = false;
  const client = () => window.ozkSupabaseClient || null;

  async function load(c) {
    if (!c || typeof c.rpc !== "function") return null;
    const { data } = await c.auth.getSession();
    const user = data && data.session && data.session.user;
    // الخادم هو الحكم؛ هذا يوفّر الطلب على غير المالك وحده.
    if (!user || String((user.app_metadata || {}).role || "").toLowerCase() !== "owner") return null;
    const res = await c.rpc("staff_bot_status");
    return res.error ? null : buildView(res.data, Date.now());
  }

  function reset() {
    generation++;
    view = null;
    if (chip) { chip.remove(); chip = null; }
    if (panel) { panel.remove(); panel = null; }
  }

  function watchAuth(c) {
    if (watched || !c || !c.auth || typeof c.auth.onAuthStateChange !== "function") return;
    watched = true;
    c.auth.onAuthStateChange((event, session) => {
      const id = (session && session.user && session.user.id) || null;
      if (event !== "SIGNED_OUT" && id === userId) return;
      userId = id;
      reset();
      if (id) refresh();
    });
  }

  function renderChip() {
    if (!chip) {
      chip = document.createElement("button");
      chip.type = "button";
      chip.dir = "rtl";
      chip.setAttribute("data-ozk-staff-bot", "");
      chip.style.cssText = "position:fixed;inset-inline-end:16px;bottom:46px;z-index:99997;display:flex;align-items:center;gap:6px;padding:4px 9px;border-radius:999px;"
        + "font:600 11px/1.6 Tahoma,Arial,sans-serif;cursor:pointer;opacity:.85;background:rgba(20,16,10,.78);color:#efe7d8;border:1px solid rgba(255,255,255,.12)";
      chip.addEventListener("click", togglePanel);
      document.body.appendChild(chip);
    }
    chip.innerHTML = `<span style="width:7px;height:7px;border-radius:50%;background:${view.color}"></span><span>بوت الموظفين: ${esc(view.label)}</span>`;
  }

  function togglePanel() {
    if (panel) { panel.remove(); panel = null; return; }
    if (!view) return;
    panel = document.createElement("div");
    panel.dir = "rtl";
    panel.setAttribute("data-ozk-staff-bot-panel", "");
    panel.style.cssText = "position:fixed;inset-inline-end:16px;bottom:80px;z-index:100000;box-sizing:border-box;width:min(420px,calc(100vw - 32px));max-height:70vh;overflow:auto;padding:12px 14px;"
      + "border-radius:12px;background:#1b1611;color:#efe7d8;font:13px/1.7 Tahoma,Arial,sans-serif;box-shadow:0 10px 30px rgba(0,0,0,.4);border:1px solid rgba(255,255,255,.12)";
    panel.innerHTML = panelHtml(view);
    panel.addEventListener("click", onClick);
    panel.querySelector("[data-switches]").addEventListener("submit", onSave);
    document.body.appendChild(panel);
  }

  function message(text) {
    const el = panel && panel.querySelector("[data-msg]");
    if (el) el.textContent = text;
  }

  async function onSave(event) {
    event.preventDefault();
    const form = event.target;
    const button = form.querySelector("button");
    const on = (k) => form.elements[k].checked;
    button.disabled = true;
    try {
      const { error } = await client().rpc("staff_bot_set", { p_enabled: on("enabled"), p_receipts: on("receipts_enabled"), p_payments: on("payments_enabled"), p_invoices: on("invoices_enabled"), p_returns: on("returns_enabled") });
      message(error ? "تعذّر الحفظ. لم يتغيّر شيء." : "حُفظ. يسري خلال دقيقة.");
      if (!error) await refresh();
    } catch { message("تعذّر الحفظ. تحقق من الاتصال."); }
    button.disabled = false;
  }

  async function onClick(event) {
    if (event.target.closest("[data-close]")) { togglePanel(); return; }
    const test = event.target.closest("[data-test]");
    if (test) { await runTest(test); return; }
    const retry = event.target.closest("[data-retry]");
    if (!retry) return;
    // غير مؤكد الوصول: قد يكون وصل. ضغطة ثانية بعد التنبيه (بلا نافذة confirm).
    if (retry.dataset.unknown && !retry.dataset.armed) {
      retry.dataset.armed = "1";
      retry.textContent = "تأكدت أنه لم يصل، أرسله";
      message("قد يكون هذا المستند وصل فعلاً. افتح محادثة البوت وتأكد أنه غير موجود قبل إعادة إرساله.");
      return;
    }
    retry.disabled = true;
    try {
      const { data, error } = await client().rpc("staff_bot_retry", { p_id: retry.dataset.retry });
      message(error ? "تعذّر طلب الإعادة." : data ? "طُلبت الإعادة، وتُنفَّذ خلال دقيقة." : "تغيّرت حالة المستند، لا حاجة للإعادة.");
      await refresh();
    } catch { message("تعذّر طلب الإعادة."); }
  }

  async function runTest(button) {
    button.disabled = true;
    message("جاري الاختبار…");
    try {
      const cfg = (window.appConfig && window.appConfig.supabase) || {};
      const { data } = await client().auth.getSession();
      const res = await fetch(`${String(cfg.url).replace(/\/$/, "")}/functions/v1/staff-voucher-notify/${button.dataset.test}`, {
        method: "POST", headers: { apikey: cfg.publishableKey, authorization: `Bearer ${data.session.access_token}` },
      });
      const body = await res.json().catch(() => ({}));
      message(res.status === 404 ? "دالة بوت الموظفين غير منشورة بعد." : testText(button.dataset.test, body));
    } catch { message("تعذّر الاتصال بدالة بوت الموظفين (غير منشورة بعد أو لا إنترنت)."); }
    button.disabled = false;
  }

  async function refresh() {
    const c = client();
    watchAuth(c);
    const started = generation;
    let next = null;
    try { next = await load(c); } catch { next = null; }
    if (started !== generation) return;
    if (!next) { reset(); return; }
    view = next;
    renderChip();
    const armed = panel && panel.querySelector("[data-armed]"); // لا تُسحب ضغطة تأكيد من تحت الإصبع
    if (panel && !armed) panel.querySelector("[data-body]").innerHTML = bodyHtml(view);
  }

  function boot() {
    refresh();
    setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
  }

  window.ozkStaffBotPanel = Object.freeze({ buildView, panelHtml, bodyHtml, testText, refresh });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
