// ============================================================================
// لوحة «مزوّد المحاسبة» للمالك (Dual Provider: الأمين + الإداري).
//
// تقرأ جداول الهجرة 32 (accounting_provider_modes / _status / _switch_requests) بجلسة
// المستخدم، فتحكمها RLS: المالك وحده يرى الصفوف؛ غيره يرى صفراً فلا تظهر الشارة.
// الهجرة غير مطبّقة ⇒ خطأ قراءة ⇒ لا شارة ولا أثر.
//
// قواعد ثابتة:
//   * معطّلة افتراضياً: appConfig.accountingProvider.panelUi === true بعد التفعيل.
//   * الحداثة = آخر حركة حقيقية في البرنامج المحاسبي، لا وقت المزامنة؛ ولا يُعرض مزوّد
//     بديلاً عن آخر حين يتأخر — شارة تأخر فقط.
//   * الكتابة الوحيدة: accounting_provider_request_switch (طلب، لا تبديل). عامل Windows
//     يتحقق من الشروط ويطبّق أو يرفض؛ القاعدة نفسها ترفض الإداري ما دامت وسيلته
//     الرسمية غير متحقق منها.
//   * كل نص مُهرَّب.
// ============================================================================
(function () {
  "use strict";

  const REFRESH_MS = 60 * 1000;
  const SYNC_STALE_MS = 15 * 60 * 1000;
  const SOURCE_QUIET_MS = 24 * 60 * 60 * 1000;
  const DOMAINS = Object.freeze([
    ["items_prices_read", "المواد والأسعار (قراءة)"],
    ["prices_write", "كتابة سعر الجملة والمفرق"],
    ["invoices", "الفواتير"],
    ["print_auto", "الطباعة التلقائية"],
    ["print_manual", "الطباعة اليدوية A4"],
    ["reprint", "إعادة الطباعة"],
    ["archive", "الأرشفة"],
    ["stock", "المخزون والمستودعات"],
    ["receivables", "الذمم والحسابات"],
    ["supabase_sync", "مزامنة Supabase"],
    ["reports_profit", "التقارير والأرباح"],
    ["telegram", "تيليغرام"],
    ["site", "بقية وظائف الموقع"],
  ]);
  const PROVIDER_LABEL = Object.freeze({ ameen: "الأمين", edari: "الإداري", off: "متوقف" });
  const FRESH = Object.freeze({
    fresh: { label: "حديث", color: "#3ecf7a" },
    warn: { label: "هادئ", color: "#e0a43a" },
    stale: { label: "متأخر", color: "#e05a4f" },
    unknown: { label: "لا تقرير", color: "#9a9a9a" },
  });

  function escapeText(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch]));
  }

  function fmtTime(value) {
    const d = new Date(value);
    if (!value || Number.isNaN(d.getTime())) return "—";
    try {
      return d.toLocaleString("en-GB", { timeZone: "Asia/Damascus", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hour12: false });
    } catch {
      return d.toISOString().slice(0, 16).replace("T", " ");
    }
  }

  // نفس قواعد freshness.js في مكتبة المزوّد؛ check-accounting-provider-panel يطابقهما.
  function freshness(status, nowMs) {
    if (!status) return "unknown";
    const sync = Date.parse(status.last_sync_at || "");
    const err = Date.parse(status.last_error_at || "");
    const src = Date.parse(status.last_source_txn_at || "");
    if (status.frozen_since || !Number.isFinite(sync)) return "stale";
    if (nowMs - sync > SYNC_STALE_MS) return "stale";
    if (Number.isFinite(err) && err > sync) return "stale";
    if (!Number.isFinite(src) || nowMs - src > SOURCE_QUIET_MS) return "warn";
    return "fresh";
  }

  // نموذج العرض: نقي، يُختبر بلا DOM.
  function buildView(modes, statuses, requests, nowMs) {
    if (!Array.isArray(modes) || modes.length === 0) return null;
    const byDomain = new Map(modes.map((m) => [m.domain, m]));
    const st = new Map((statuses || []).map((s) => [`${s.domain}|${s.provider}`, s]));
    const rows = DOMAINS.map(([key, label]) => {
      const m = byDomain.get(key) || null;
      const primary = m ? m.primary_provider : null;
      const shadow = m ? m.shadow_provider || null : null;
      const ps = primary && primary !== "off" ? st.get(`${key}|${primary}`) || null : null;
      return {
        key, label, missing: !m, primary, shadow,
        freshness: primary === "off" ? null : freshness(ps, nowMs),
        lastSourceTxnAt: ps ? ps.last_source_txn_at : null,
        lastSyncAt: ps ? ps.last_sync_at : null,
        lastError: ps ? ps.last_error : null,
        diffCount: shadow ? (st.get(`${key}|${shadow}`) || {}).diff_count ?? null : null,
        cutoverAt: m ? m.cutover_at : null,
      };
    });
    const pending = (requests || []).filter((r) => r.status === "pending");
    const counts = { ameen: 0, edari: 0, off: 0 };
    rows.forEach((r) => { if (counts[r.primary] !== undefined) counts[r.primary] += 1; });
    const stale = rows.filter((r) => r.freshness === "stale").length;
    return { rows, pending, recent: (requests || []).slice(0, 10), counts, stale, complete: rows.every((r) => !r.missing) };
  }

  function chipText(view) {
    const parts = [`الأمين ${view.counts.ameen}`];
    if (view.counts.edari) parts.push(`الإداري ${view.counts.edari}`);
    if (view.counts.off) parts.push(`متوقف ${view.counts.off}`);
    const extra = (view.stale ? ` · متأخر ${view.stale}` : "") + (view.pending.length ? ` · طلبات ${view.pending.length}` : "");
    return `مزوّد المحاسبة: ${parts.join(" · ")}${extra}`;
  }

  function rowHtml(r) {
    const f = r.freshness ? FRESH[r.freshness] : null;
    return `<tr data-domain="${escapeText(r.key)}">`
      + `<td>${escapeText(r.label)}</td>`
      + `<td>${escapeText(r.missing ? "غير مضبوط" : PROVIDER_LABEL[r.primary] || r.primary)}</td>`
      + `<td>${escapeText(r.shadow ? PROVIDER_LABEL[r.shadow] : "—")}</td>`
      + `<td>${f ? `<span style="color:${f.color}">●</span> ${escapeText(f.label)}` : "—"}</td>`
      + `<td>${escapeText(fmtTime(r.lastSourceTxnAt))}</td>`
      + `<td>${escapeText(fmtTime(r.lastSyncAt))}</td>`
      + `<td>${escapeText(r.lastError || "")}${r.diffCount ? ` · فروقات ${escapeText(r.diffCount)}` : ""}</td>`
      + "</tr>";
  }

  function panelHtml(view) {
    const options = DOMAINS.map(([k, l]) => `<option value="${k}">${escapeText(l)}</option>`).join("");
    const pending = view.pending.length
      ? `<h4>طلبات معلّقة</h4><ul>${view.pending.map((r) => `<li>${escapeText(DOMAINS.find(([k]) => k === r.domain)?.[1] || r.domain)} ← ${escapeText(PROVIDER_LABEL[r.to_primary] || r.to_primary)} · ${escapeText(fmtTime(r.requested_at))}</li>`).join("")}</ul>` : "";
    return `<div class="app-head"><strong>مزوّد المحاسبة لكل مجال</strong><button type="button" data-close>×</button></div>`
      + `<p>الحداثة تُحسب من آخر حركة حقيقية في البرنامج، لا من وقت المزامنة. لا تحويل تلقائي بين البرنامجين.</p>`
      + `<table><thead><tr><th>المجال</th><th>المصدر</th><th>الظل</th><th>الحالة</th><th>آخر حركة</th><th>آخر مزامنة</th><th>خطأ/فروقات</th></tr></thead>`
      + `<tbody>${view.rows.map(rowHtml).join("")}</tbody></table>${pending}`
      + `<h4>طلب تبديل</h4><form data-switch><select name="domain" aria-label="المجال">${options}</select>`
      + `<select name="to" aria-label="المصدر الجديد"><option value="ameen">الأمين</option><option value="edari">الإداري</option><option value="off">متوقف</option></select>`
      + `<select name="shadow" aria-label="الظل"><option value="">بلا ظل</option><option value="ameen">الأمين</option><option value="edari">الإداري</option></select>`
      + `<input name="cutover" type="datetime-local" aria-label="موعد القطع (إلزامي للإداري)" title="موعد القطع: إلزامي ومستقبلي عند اختيار الإداري">`
      + `<input name="note" maxlength="300" placeholder="سبب الطلب" aria-label="سبب الطلب"><button>إرسال الطلب</button></form>`
      + `<p><small>الطلب لا يبدّل شيئاً بنفسه: يُطبَّق فقط بعد تحقق الشروط، والإداري مرفوض حتى إثبات وسيلة الاتصال الرسمية.</small></p>`
      + `<p data-msg role="status"></p>`;
  }

  let chip = null;
  let panel = null;
  let lastView = null;
  let timer = null;
  let generation = 0;
  let authUserId = null;
  let authWatched = false;

  function config() {
    try { return (window.appConfig && window.appConfig.accountingProvider) || {}; } catch { return {}; }
  }
  function client() {
    return typeof window !== "undefined" ? window.ozkSupabaseClient : null;
  }

  async function load(c) {
    if (!c || typeof c.from !== "function") return null;
    if (c.auth && typeof c.auth.getSession === "function") {
      const { data } = await c.auth.getSession();
      if (!data || !data.session) return null;
    }
    const modes = await c.from("accounting_provider_modes").select("domain,primary_provider,shadow_provider,cutover_at,updated_at").order("domain").limit(50);
    if (modes.error || !Array.isArray(modes.data) || !modes.data.length) return null; // غير المالك، أو الهجرة غير مطبّقة
    const status = await c.from("accounting_provider_status").select("domain,provider,connection,last_sync_at,last_source_txn_at,last_error_at,last_error,frozen_since,diff_count").order("domain").limit(100);
    const reqs = await c.from("accounting_provider_switch_requests").select("id,domain,to_primary,to_shadow,status,requested_at,reasons").order("requested_at", { ascending: false }).limit(20);
    return buildView(modes.data, status.error ? [] : status.data, reqs.error ? [] : reqs.data, Date.now());
  }

  function hide() {
    if (chip) { chip.remove(); chip = null; }
    if (panel) { panel.remove(); panel = null; }
  }
  function resetSession() { generation++; lastView = null; hide(); }

  function watchAuth(c) {
    if (authWatched || !c || !c.auth || typeof c.auth.onAuthStateChange !== "function") return;
    authWatched = true;
    c.auth.onAuthStateChange((event, session) => {
      const userId = (session && session.user && session.user.id) || null;
      if (event !== "SIGNED_OUT" && userId === authUserId) return;
      authUserId = userId;
      resetSession();
      if (userId) refresh();
    });
  }

  function renderChip(view) {
    if (!chip || !chip.isConnected) {
      chip = document.createElement("button");
      chip.type = "button";
      chip.setAttribute("data-ozk-accounting-provider", "");
      chip.dir = "rtl";
      chip.style.cssText = [
        "position:fixed", "inset-inline-end:16px", "bottom:14px", "z-index:99998",
        "display:flex", "align-items:center", "gap:6px", "padding:4px 9px", "border-radius:999px",
        "font:600 11px/1.6 Tahoma,Arial,sans-serif", "cursor:pointer", "opacity:.85",
        "background:rgba(20,16,10,.78)", "color:#efe7d8", "border:1px solid rgba(255,255,255,.12)",
      ].join(";");
      chip.addEventListener("click", togglePanel);
      document.body.appendChild(chip);
    }
    chip.textContent = "";
    const dot = document.createElement("span");
    dot.style.cssText = `width:7px;height:7px;border-radius:50%;flex:0 0 auto;background:${view.stale ? FRESH.stale.color : FRESH.fresh.color}`;
    const label = document.createElement("span");
    label.textContent = chipText(view);
    chip.append(dot, label);
  }

  function togglePanel() {
    if (panel) { panel.remove(); panel = null; return; }
    if (!lastView) return;
    panel = document.createElement("div");
    panel.setAttribute("data-ozk-accounting-provider-panel", "");
    panel.dir = "rtl";
    panel.style.cssText = [
      "position:fixed", "inset-inline-end:16px", "bottom:48px", "z-index:99999",
      "width:min(760px,calc(100vw - 32px))", "max-height:70vh", "overflow:auto", "padding:12px 14px",
      "border-radius:12px", "background:#1b1611", "color:#efe7d8", "font:13px/1.7 Tahoma,Arial,sans-serif",
      "box-shadow:0 10px 30px rgba(0,0,0,.4)", "border:1px solid rgba(255,255,255,.12)",
    ].join(";");
    panel.innerHTML = panelHtml(lastView);
    panel.addEventListener("click", (e) => { if (e.target.closest("[data-close]")) togglePanel(); });
    panel.querySelector("[data-switch]").addEventListener("submit", onSwitch);
    document.body.appendChild(panel);
  }

  function message(text) {
    const el = panel && panel.querySelector("[data-msg]");
    if (el) el.textContent = text;
  }

  async function onSwitch(event) {
    event.preventDefault();
    const f = new FormData(event.target);
    const domain = String(f.get("domain") || "");
    const to = String(f.get("to") || "");
    const shadow = String(f.get("shadow") || "") || null;
    if (!DOMAINS.some(([k]) => k === domain) || !PROVIDER_LABEL[to]) return;
    if (shadow && shadow === to) { message("الظل لا يكون نفس المصدر."); return; }
    // موعد القطع: القاعدة ترفض الانتقال إلى الإداري بلا موعد مستقبلي (cutover_required)، فيُجمع
    // هنا ويُرسل بتوقيت UTC. لا يُرسل لغير الإداري (cutover_only_for_edari).
    // البقاء على الإداري (تعديل الظل وحده) لا يقبل موعداً جديداً: موعد التحويل الأصلي ثابت.
    const row = lastView && lastView.rows ? lastView.rows.find((r) => r.key === domain) : null;
    let cutoverAt = null;
    if (to === "edari" && !(row && row.primary === "edari")) {
      const raw = String(f.get("cutover") || "");
      const at = raw ? new Date(raw) : null;
      if (!at || Number.isNaN(at.getTime()) || at.getTime() <= Date.now()) { message("الإداري يتطلب موعد قطع مستقبلياً."); return; }
      cutoverAt = at.toISOString();
    }
    const button = event.target.querySelector("button");
    button.disabled = true;
    try {
      const { error } = await client().rpc("accounting_provider_request_switch", {
        p_domain: domain, p_to_primary: to, p_to_shadow: shadow, p_cutover_at: cutoverAt, p_note: String(f.get("note") || "").slice(0, 300),
      });
      message(error ? "تعذّر تسجيل الطلب (ربما يوجد طلب معلّق لنفس المجال)." : "سُجّل الطلب؛ لا يتغير شيء حتى يتحقق العامل من الشروط.");
      if (!error) refresh();
    } catch {
      message("تعذّر تسجيل الطلب.");
    } finally {
      button.disabled = false;
    }
  }

  async function refresh() {
    if (config().panelUi !== true || typeof document === "undefined" || !document.body) { hide(); return; }
    const c = client();
    watchAuth(c);
    const started = generation;
    let view = null;
    try { view = await load(c); } catch { view = null; }
    if (started !== generation) return;
    lastView = view;
    if (!view) { hide(); return; }
    renderChip(view);
  }

  function boot() {
    if (config().panelUi !== true) return;
    refresh();
    timer = setInterval(() => { if (!document.hidden) refresh(); }, REFRESH_MS);
    document.addEventListener("visibilitychange", () => { if (!document.hidden) refresh(); });
  }

  const api = Object.freeze({ buildView, panelHtml, chipText, freshness, refresh, DOMAINS });
  if (typeof window !== "undefined") {
    window.ozkAccountingProviderPanel = api;
    if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
    else boot();
  }
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  void timer;
})();
