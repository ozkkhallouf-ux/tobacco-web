// ============================================================================
// «مركز الرقابة» — شاشة المالك لمنظومة الرقابة المالية والإدارية.
//
// عرض فقط: كل رقم يأتي جاهزاً من دوال control_* في القاعدة (المالك وحده، تحقّق
// control_assert_owner()) أو من المحركات الـdeterministic في src/control-*.js.
// لا تعديل لأي فاتورة أو سعر أو رصيد من هنا. الكتابة الوحيدة المسموحة: مراجعة
// المالك على حدث (append-only) وإعدادات التنبيه.
//
// الوصول: مسار المالك فقط (`OWNER_ONLY_ROUTES` في src/app.js) والقاعدة تفرض
// الصلاحية مستقلة عن الواجهة — البوابة هنا تضيّق ولا توسّع.
// قبل تطبيق الهجرة 52 تعرض الشاشة «غير مفعّلة» بدل خطأ خام.
// ============================================================================
(function () {
  "use strict";

  const ROUTE = "control";
  const PAGE_SIZE = 50;
  const core = () => window.ozkControlCore;
  const audit = () => window.ozkControlAuditTrail;

  const TABS = [
    { id: "audit", label: "🧾 سجل الرقابة" },
    { id: "sales", label: "🏷️ مخالفات البيع" },
    { id: "promises", label: "🤝 تعهدات السداد" },
    { id: "cash", label: "💧 السيولة" },
    { id: "profit", label: "📈 الربحية" },
    { id: "overview", label: "🧭 الصورة الموحّدة" }
  ];

  const TAG_LABELS = { backdated: "تعديل بتاريخ سابق", large_amount: "مبلغ كبير", source_alert: "تنبيه حارس الإعدادات" };
  const tagLabel = (tag) => (TAG_LABELS[tag] ? escape(TAG_LABELS[tag]) : typeLabel(tag));

  const REVIEW_LABELS = { open: "مفتوح", reviewed: "تمت المراجعة", approved: "معتمد", escalated: "مُصعَّد", false_positive: "إنذار خاطئ" };

  const view = {
    tab: "audit",
    filters: { party: "", docNumber: "", fromDay: "", toDay: "", severity: "", type: "", docKind: "", reviewStatus: "" },
    offset: 0,
    selectedId: null
  };

  const data = {
    audit: { rows: null, total: 0, loading: false, error: "" },
    detail: { id: null, value: null, loading: false, error: "", saving: false, message: "" },
    settings: { value: null, error: "" },
    tabs: {}
  };

  // دوال تبويبات المشاريع التالية تُسجَّل هنا (sales/promises/cash/profit).
  const tabRenderers = {};
  const tabLoaders = {};

  const escape = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[char]));
  const isNumber = (value) => typeof value === "number" && Number.isFinite(value);
  const usd = (value) => (isNumber(Number(value)) && value !== null && value !== "" ? `${Number(value).toLocaleString("en-US", { maximumFractionDigits: 2 })} $` : "—");
  const dateTime = (value) => {
    if (!value) return "—";
    const d = new Date(value);
    return Number.isNaN(d.getTime()) ? escape(value) : escape(d.toLocaleString("ar", { timeZone: "Asia/Damascus", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }));
  };
  const severityBadge = (severity) => `<span class="cc-sev cc-sev-${escape(severity)}">${escape(core()?.SEVERITY_LABELS?.[severity] || severity)}</span>`;
  const typeLabel = (type) => escape(audit()?.CHANGE_TYPES?.[type]?.label || type);
  const kindLabel = (kind) => escape(audit()?.DOC_KIND_LABELS?.[kind] || kind);
  // اسم نوع الوثيقة كما في دفترها (مثل «مناقلة إدخال») إن حمله الحدث، وإلا التسمية العامة.
  const docKindLabel = (row) => (row?.changes?.docLabel ? escape(row.changes.docLabel) : kindLabel(row?.doc_kind));
  const allowed = () => Boolean(state?.session) && Boolean(window.ozkCanAccessRoute?.(ROUTE));

  // خطأ «الدالة غير موجودة» = الهجرة لم تُطبَّق بعد؛ لا نعرضه كعطل.
  function friendlyError(error, migration = "52") {
    const message = String(error?.message || error || "");
    if (/control_not_installed|could not find the function|schema cache|PGRST202/i.test(message)) {
      return `المنظومة غير مفعّلة بعد على قاعدة البيانات (الهجرة ${migration} مقترحة ولم تُطبَّق). لا بيانات لعرضها.`;
    }
    if (/owner_only|42501|permission/i.test(message)) return "هذه الشاشة للمالك فقط.";
    return message || "تعذّر التحميل.";
  }

  async function rpc(name, params) {
    if (!window.tobaccoData?.controlRpc) throw new Error("طبقة البيانات لا تدعم مركز الرقابة.");
    return window.tobaccoData.controlRpc(name, params || {});
  }

  function filterPayload() {
    const f = view.filters;
    const out = {};
    if (f.party.trim()) out.party = f.party.trim();
    if (f.docNumber.trim()) out.docNumber = f.docNumber.trim();
    if (core()?.isDay?.(f.fromDay)) out.fromDay = f.fromDay;
    if (core()?.isDay?.(f.toDay)) out.toDay = f.toDay;
    if (f.severity) {
      const min = core().severityRank(f.severity);
      out.severities = core().SEVERITIES.filter((s) => core().severityRank(s) >= min);
    }
    if (f.type) out.types = [f.type];
    if (f.docKind) out.docKinds = [f.docKind];
    if (f.reviewStatus) out.reviewStatus = f.reviewStatus;
    return out;
  }

  async function loadAudit() {
    if (!allowed() || data.audit.loading) return;
    data.audit.loading = true;
    render();
    try {
      const result = await rpc("control_audit_list", { p_filters: filterPayload(), p_limit: PAGE_SIZE, p_offset: view.offset });
      data.audit.rows = Array.isArray(result?.rows) ? result.rows : [];
      data.audit.total = Number(result?.total) || 0;
      data.audit.error = "";
    } catch (error) {
      data.audit.rows = null;
      data.audit.error = friendlyError(error);
    } finally {
      data.audit.loading = false;
    }
    try {
      data.settings.value = await rpc("control_settings_get", {});
      data.settings.error = "";
    } catch (error) {
      data.settings.value = null;
      data.settings.error = friendlyError(error);
    }
    render();
  }

  async function loadDetail(id) {
    if (!allowed()) return;
    data.detail = { id, value: null, loading: true, error: "", saving: false, message: "" };
    view.selectedId = id;
    render();
    try {
      data.detail.value = await rpc("control_audit_detail", { p_event_id: id });
      // الربط عبر المشاريع (57): تعديل الوثيقة ↔ مخالفات البيع ↔ أثرها على الربح. غيابه لا يعطّل التفاصيل.
      const docKey = data.detail.value?.event?.doc_key;
      if (docKey && window.ozkControlIntegration) {
        try {
          data.detail.links = window.ozkControlIntegration.docLinks(await rpc("control_doc_links", { p_doc_key: docKey }));
        } catch (linkError) {
          data.detail.links = null;
          data.detail.linksError = friendlyError(linkError, "57");
        }
      }
    } catch (error) {
      data.detail.error = friendlyError(error);
    } finally {
      data.detail.loading = false;
    }
    render();
    app.querySelector(".cc-detail")?.scrollIntoView?.({ behavior: "smooth", block: "start" });
  }

  async function saveReview(status, note) {
    if (!allowed() || data.detail.saving || !data.detail.id) return;
    data.detail.saving = true;
    data.detail.message = "";
    render();
    try {
      await rpc("control_audit_review", { p_event_id: data.detail.id, p_status: status, p_note: note || "" });
      data.detail.saving = false;
      const id = data.detail.id;
      await loadDetail(id);
      data.detail.message = "حُفظت المراجعة. الحدث نفسه لا يتغيّر؛ المراجعة سجل إضافي.";
      await loadAudit();
      return;
    } catch (error) {
      data.detail.message = friendlyError(error);
    }
    data.detail.saving = false;
    render();
  }

  async function setAlerts(enabled) {
    if (!allowed()) return;
    try {
      data.settings.value = await rpc("control_settings_set", { p_alerts_enabled: Boolean(enabled) });
      data.settings.error = "";
    } catch (error) {
      data.settings.error = friendlyError(error);
    }
    render();
  }

  // ------------------------------------------------------------------------
  // الرسم
  // ------------------------------------------------------------------------
  function camel(row) {
    return { ...row, eventType: row.event_type, docKind: row.doc_kind, reviewStatus: row.review_status };
  }

  function settingsStrip() {
    const s = data.settings.value;
    if (!s) return data.settings.error ? `<p class="cc-note">${escape(data.settings.error)}</p>` : "";
    const on = Boolean(s.alerts_enabled);
    return `<div class="cc-settings">
      <span>تنبيهات تيليغرام: <strong>${on ? "مفعّلة" : "مطفأة"}</strong> · الحد الأدنى ${severityBadge(s.min_alert_severity)} · بانتظار الإرسال: <strong>${escape(s.pendingAlerts ?? 0)}</strong></span>
      <button class="button secondary" type="button" data-cc-action="alerts" data-cc-value="${on ? "0" : "1"}">${on ? "إطفاء التنبيهات" : "تفعيل التنبيهات"}</button>
    </div>`;
  }

  function filtersForm() {
    const f = view.filters;
    const typeOptions = Object.entries(audit()?.CHANGE_TYPES || {}).map(([id, t]) => `<option value="${escape(id)}" ${f.type === id ? "selected" : ""}>${escape(t.label)}</option>`).join("");
    const sevOptions = (core()?.SEVERITIES || []).map((s) => `<option value="${escape(s)}" ${f.severity === s ? "selected" : ""}>${escape(core().SEVERITY_LABELS[s])} فأعلى</option>`).join("");
    const kindOptions = Object.entries(audit()?.DOC_KIND_LABELS || {}).map(([id, label]) => `<option value="${escape(id)}" ${f.docKind === id ? "selected" : ""}>${escape(label)}</option>`).join("");
    const reviewOptions = Object.entries(REVIEW_LABELS).map(([id, label]) => `<option value="${escape(id)}" ${f.reviewStatus === id ? "selected" : ""}>${escape(label)}</option>`).join("");
    return `<form class="cc-filters" data-cc-form="filters">
      <label>الزبون/الطرف<input type="search" data-cc-filter="party" value="${escape(f.party)}" dir="auto" placeholder="اسم أو رقم"></label>
      <label>رقم الوثيقة<input type="search" data-cc-filter="docNumber" value="${escape(f.docNumber)}" inputmode="numeric"></label>
      <label>من<input type="date" data-cc-filter="fromDay" value="${escape(f.fromDay)}"></label>
      <label>إلى<input type="date" data-cc-filter="toDay" value="${escape(f.toDay)}"></label>
      <label>الخطورة<select data-cc-filter="severity"><option value="">الكل</option>${sevOptions}</select></label>
      <label>النوع<select data-cc-filter="type"><option value="">الكل</option>${typeOptions}</select></label>
      <label>الوثيقة<select data-cc-filter="docKind"><option value="">الكل</option>${kindOptions}</select></label>
      <label>المراجعة<select data-cc-filter="reviewStatus"><option value="">الكل</option>${reviewOptions}</select></label>
      <div class="cc-filter-actions"><button class="button" type="submit">بحث</button><button class="button secondary" type="button" data-cc-action="reset">مسح</button></div>
    </form>`;
  }

  function auditTable() {
    const a = data.audit;
    if (a.error) return `<p class="cc-warning">${escape(a.error)}</p>`;
    if (!a.rows) return `<p class="muted">${a.loading ? "جاري التحميل…" : "لم تُحمّل البيانات بعد."}</p>`;
    if (!a.rows.length) return `<p class="muted">لا أحداث مطابقة.</p>`;
    const body = a.rows.map((raw) => {
      const r = camel(raw);
      const lines = audit()?.describeEvent?.(r) || [];
      return `<tr class="${view.selectedId === r.id ? "active" : ""}" data-cc-event="${escape(r.id)}" tabindex="0">
        <td>${dateTime(r.detected_at)}</td>
        <td>${severityBadge(r.severity)}</td>
        <td>${typeLabel(r.event_type)}</td>
        <td>${docKindLabel(r)} <bdi>${escape(r.doc_number || "")}</bdi><div class="muted">${escape(r.doc_date || "")}</div></td>
        <td dir="auto">${escape(r.party_name || r.party_id || "—")}</td>
        <td class="cc-num">${usd(r.impact_usd)}</td>
        <td class="cc-desc">${escape(lines.slice(0, 2).join(" · ") || "—")}${lines.length > 2 ? ` <span class="muted">(+${lines.length - 2})</span>` : ""}</td>
        <td>${escape(REVIEW_LABELS[r.reviewStatus] || r.reviewStatus || "مفتوح")}</td>
      </tr>`;
    }).join("");
    const from = view.offset + 1;
    const to = view.offset + a.rows.length;
    return `<div class="cc-table-wrap"><table class="cc-table">
      <thead><tr><th>وقت الاكتشاف</th><th>الخطورة</th><th>النوع</th><th>الوثيقة</th><th>الطرف</th><th>الأثر</th><th>التغيير</th><th>المراجعة</th></tr></thead>
      <tbody>${body}</tbody></table></div>
      <div class="cc-pager"><span class="muted">${from}–${to} من ${a.total}</span>
        <button class="button secondary" type="button" data-cc-action="prev" ${view.offset <= 0 ? "disabled" : ""}>السابق</button>
        <button class="button secondary" type="button" data-cc-action="next" ${to >= a.total ? "disabled" : ""}>التالي</button></div>`;
  }

  function changesTable(changes, eventType) {
    const rows = [];
    const label = (field) => escape(audit()?.FIELD_LABELS?.[field] || field);
    const val = (v) => (v === null || v === undefined || v === "" ? "—" : escape(typeof v === "object" ? JSON.stringify(v) : v));
    // اسم السطر مع مستودعه (المناقلة تكتب المادة نفسها مرة لكل مستودع).
    const where = (l) => {
      const store = l.store || l._store || (l.storeId ? `مستودع ${l.storeId}` : "");
      return `${escape(l.label || `سطر ${l.id}`)}${store ? ` <span class="muted">— ${escape(store)}</span>` : ""}`;
    };
    // الكمية، والسعر فقط إن وُجد (المناقلة بلا سعر: «50 × 0» كان يُقرأ خطأً).
    const qtyPrice = (l) => `${val(l.qty)}${Number(l.price) ? ` × ${val(l.price)}` : ""}`;
    for (const c of changes?.changed || []) rows.push(`<tr><td>الرأس</td><td>${label(c.field)}</td><td>${val(c.old)}</td><td>${val(c.new)}</td></tr>`);
    for (const r of changes?.rowChanged || []) for (const c of r.changes || []) rows.push(`<tr><td dir="auto">${where(r)}</td><td>${label(c.field)}</td><td>${val(c.old)}</td><td>${val(c.new)}</td></tr>`);
    if (eventType !== "created") for (const l of changes?.added || []) rows.push(`<tr class="cc-added"><td dir="auto">${where(l)}</td><td>مادة مضافة</td><td>—</td><td>${qtyPrice(l)}</td></tr>`);
    if (eventType !== "deleted") for (const l of changes?.removed || []) rows.push(`<tr class="cc-removed"><td dir="auto">${where(l)}</td><td>مادة محذوفة</td><td>${qtyPrice(l)}</td><td>—</td></tr>`);
    if (!rows.length) return `<p class="muted">لا فروق حقول (حدث ${typeLabel(eventType)}).</p>`;
    return `<div class="cc-table-wrap"><table class="cc-table cc-diff"><thead><tr><th>الموضع</th><th>الحقل</th><th>القيمة السابقة</th><th>القيمة الجديدة</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>`;
  }

  function detailPanel() {
    const d = data.detail;
    if (!d.id) return "";
    if (d.loading) return `<section class="panel wide control-center cc-detail"><p class="muted">جاري تحميل التفاصيل…</p></section>`;
    if (d.error) return `<section class="panel wide control-center cc-detail"><p class="cc-warning">${escape(d.error)}</p></section>`;
    const e = d.value?.event;
    if (!e) return "";
    const timing = e.occurred_at
      ? `وقت الحدوث: <strong>${dateTime(e.occurred_at)}</strong> <span class="muted">(الدليل: ${escape(e.occurred_evidence)})</span>`
      : `وقت الحدوث غير متاح في المصدر — وقع بين <strong>${dateTime(e.window_from)}</strong> و<strong>${dateTime(e.window_to)}</strong>`;
    const actor = e.actor
      ? `الموظف: <strong>${escape(e.actor)}</strong> <span class="muted">(الدليل: ${escape(e.actor_evidence)})</span>`
      : "الموظف: <strong>غير متاح في المصدر</strong> <span class=\"muted\">(الإداري لا يسجّل منفّذ التعديل بحقل مثبت)</span>";
    const reviews = (d.value.reviews || []).map((r) => `<li><strong>${escape(REVIEW_LABELS[r.status] || r.status)}</strong> · ${dateTime(r.createdAt)}${r.note ? ` — <span dir="auto">${escape(r.note)}</span>` : ""}</li>`).join("");
    const statusOptions = ["reviewed", "approved", "escalated", "false_positive"].map((s) => `<option value="${s}">${escape(REVIEW_LABELS[s])}</option>`).join("");
    return `<section class="panel wide control-center cc-detail">
      <div class="cc-hero"><h3>${severityBadge(e.severity)} ${typeLabel(e.event_type)} — ${docKindLabel(e)} <bdi>${escape(e.doc_number || "")}</bdi></h3>
        <button class="button secondary" type="button" data-cc-action="close-detail">إغلاق</button></div>
      <div class="cc-facts">
        <span>الطرف: <strong dir="auto">${escape(e.party_name || e.party_id || "—")}</strong></span>
        <span>تاريخ الوثيقة: <strong>${escape(e.doc_date || "—")}</strong></span>
        <span>قيمة الوثيقة: <strong>${usd(e.amount_usd)}</strong></span>
        <span>الأثر المالي: <strong>${usd(e.impact_usd)}</strong></span>
        <span>اكتُشف: <strong>${dateTime(e.detected_at)}</strong></span>
        <span>النسخة: <strong>${escape(e.from_version ?? "—")} ← ${escape(e.to_version ?? "—")}</strong></span>
      </div>
      <p>${timing}</p><p>${actor}</p>
      ${(e.tags || []).length ? `<p class="muted">وسوم: ${(e.tags || []).map((t) => tagLabel(t)).join("، ")}</p>` : ""}
      ${changesTable(e.changes, e.event_type)}
      ${linksBlock(d)}
      <h4>المراجعات</h4>
      ${reviews ? `<ul class="cc-reviews">${reviews}</ul>` : `<p class="muted">لا مراجعات بعد.</p>`}
      <form class="cc-review" data-cc-form="review">
        <select data-cc-review="status">${statusOptions}</select>
        <textarea data-cc-review="note" maxlength="2000" rows="2" placeholder="ملاحظة إدارية (اختيارية)" dir="auto"></textarea>
        <button class="button" type="submit" ${d.saving ? "disabled" : ""}>${d.saving ? "جاري الحفظ…" : "حفظ المراجعة"}</button>
      </form>
      ${d.message ? `<p class="cc-note">${escape(d.message)}</p>` : ""}
    </section>`;
  }

  function linksBlock(d) {
    if (d.linksError) return `<p class="muted">الربط مع مخالفات البيع والربح غير متاح: ${escape(d.linksError)}</p>`;
    const l = d.links;
    if (!l) return "";
    if (!l.salesAvailable) return `<p class="muted">الربط مع مخالفات البيع يتطلب تطبيق الهجرة 53.</p>`;
    const CLS = { confirmed: "مؤكدة", possible: "محتملة", needs_review: "تحتاج مراجعة", approved_exception: "استثناء معتمد", insufficient_data: "بيانات غير كافية" };
    const items = l.sales.slice(0, 20).map((f) => `<li>${escape(CLS[f.effective_class] || f.effective_class)} · <bdi dir="auto">${escape(f.item_name || f.item_id || "")}</bdi> — ${escape(f.reason || "")} (${usd(f.impact_usd)})</li>`).join("");
    return `<div class="cc-links"><h4>الوثيقة عبر المشاريع</h4>
      ${l.editedAndViolated ? `<p class="cc-warning">عُدّلت هذه الوثيقة وعليها مخالفة بيع مؤكدة: راجعهما معاً.</p>` : ""}
      <p class="muted">أحداث سجل الرقابة: ${escape(l.auditCount)} · مخالفات البيع: ${escape(l.salesCount)} (مؤكدة ${escape(l.confirmedCount)}) · الربح الضائع من المؤكدة: ${usd(l.lostProfitUsd)}</p>
      ${items ? `<ul class="cc-reviews">${items}</ul>` : `<p class="muted">لا مخالفات بيع على هذه الوثيقة.</p>`}</div>`;
  }

  function auditTab() {
    return `${settingsStrip()}${filtersForm()}${auditTable()}`;
  }

  function tabBody() {
    if (view.tab === "audit") return auditTab();
    const renderer = tabRenderers[view.tab];
    if (renderer) return renderer({ escape, usd, dateTime, severityBadge, rpc, friendlyError, render, state: data.tabs[view.tab] || (data.tabs[view.tab] = {}) });
    return `<p class="muted">هذا التبويب لم يُفعَّل في هذه النسخة.</p>`;
  }

  function page() {
    if (!state?.session) return shell(`<section class="panel"><h2>مركز الرقابة</h2><p class="muted">سجّل الدخول أولاً.</p></section>`);
    if (!allowed()) return shell(`<section class="panel"><h2>غير متاح</h2><p class="muted">مركز الرقابة متاح لحساب المالك فقط.</p></section>`);
    const tabs = TABS.map((t) => `<button type="button" class="button secondary ${view.tab === t.id ? "active" : ""}" data-cc-tab="${t.id}">${escape(t.label)}</button>`).join("");
    return shell(`
      <section class="panel wide control-center">
        <div class="cc-hero">
          <div>
            <span class="cc-kicker">OZK CONTROL · FINANCIAL &amp; ADMINISTRATIVE OVERSIGHT</span>
            <h2>🛡️ مركز الرقابة</h2>
            <p class="muted">رقابة قراءة-فقط فوق لقطات الإداري. لا يعدّل أي فاتورة أو سعر أو رصيد؛ المراجعات سجل إضافي لا يمحو الحدث.</p>
          </div>
          <button class="button secondary" type="button" data-cc-action="refresh">تحديث</button>
        </div>
        <nav class="cc-tabs">${tabs}</nav>
        ${tabBody()}
      </section>
      ${view.tab === "audit" ? detailPanel() : ""}`);
  }

  // ------------------------------------------------------------------------
  // الأحداث: مستمع واحد مفوَّض على #app (لا يتكرر مع كل رسم).
  // ------------------------------------------------------------------------
  function refreshCurrent() {
    if (view.tab === "audit") return loadAudit();
    const loader = tabLoaders[view.tab];
    if (loader) return loader({ rpc, friendlyError, render, state: data.tabs[view.tab] || (data.tabs[view.tab] = {}) });
    return undefined;
  }

  function onClick(event) {
    if (state?.route !== ROUTE || !allowed()) return;
    const tab = event.target.closest("[data-cc-tab]");
    if (tab) { view.tab = tab.dataset.ccTab; render(); refreshCurrent(); return; }
    const row = event.target.closest("[data-cc-event]");
    if (row) { loadDetail(Number(row.dataset.ccEvent)); return; }
    const action = event.target.closest("[data-cc-action]");
    if (!action) return;
    const name = action.dataset.ccAction;
    if (name === "refresh") refreshCurrent();
    else if (name === "prev") { view.offset = Math.max(0, view.offset - PAGE_SIZE); loadAudit(); }
    else if (name === "next") { view.offset += PAGE_SIZE; loadAudit(); }
    else if (name === "reset") { Object.keys(view.filters).forEach((k) => { view.filters[k] = ""; }); view.offset = 0; loadAudit(); }
    else if (name === "close-detail") { data.detail = { id: null, value: null, loading: false, error: "", saving: false, message: "" }; view.selectedId = null; render(); }
    else if (name === "alerts") setAlerts(action.dataset.ccValue === "1");
    else if (tabLoaders[view.tab] && action.dataset.ccTabAction) tabLoaders[view.tab]({ rpc, friendlyError, render, action, state: data.tabs[view.tab] || (data.tabs[view.tab] = {}) });
  }

  function onKey(event) {
    if (event.key !== "Enter" || state?.route !== ROUTE) return;
    const row = event.target.closest?.("[data-cc-event]");
    if (row) loadDetail(Number(row.dataset.ccEvent));
  }

  function onSubmit(event) {
    if (state?.route !== ROUTE || !allowed()) return;
    const form = event.target.closest("[data-cc-form]");
    if (!form) return;
    event.preventDefault();
    if (form.dataset.ccForm === "filters") {
      form.querySelectorAll("[data-cc-filter]").forEach((input) => { view.filters[input.dataset.ccFilter] = input.value || ""; });
      view.offset = 0;
      loadAudit();
    } else if (form.dataset.ccForm === "review") {
      const status = form.querySelector("[data-cc-review='status']")?.value;
      const note = form.querySelector("[data-cc-review='note']")?.value || "";
      saveReview(status, note);
    } else if (form.dataset.ccForm.startsWith("tab:") && tabLoaders[view.tab]) {
      tabLoaders[view.tab]({ rpc, friendlyError, render, form, state: data.tabs[view.tab] || (data.tabs[view.tab] = {}) });
    }
  }

  function bindShell() {
    app.querySelectorAll("[data-route]").forEach((button) => button.addEventListener("click", (event) => {
      event.preventDefault();
      setRoute(button.dataset.route);
    }));
    app.querySelector("[data-action='toggle-theme']")?.addEventListener("click", () => {
      state.darkMode = !state.darkMode;
      applyTheme();
      render();
    });
    app.querySelector("[data-action='retry-startup']")?.addEventListener("click", () => { window.location.reload(); });
  }

  function addNav() {
    if (!allowed()) {
      document.querySelectorAll(`[data-route="${ROUTE}"]`).forEach((node) => node.remove());
      return;
    }
    if (document.querySelector(`[data-route="${ROUTE}"]`)) return;
    const nav = document.querySelector("aside .sidebar nav, aside nav, .sidebar nav");
    if (!nav) return;
    const template = nav.querySelector("[data-route]");
    const button = document.createElement(template?.tagName === "A" ? "a" : "button");
    button.className = template?.className || "nav-link";
    button.textContent = "🛡️ مركز الرقابة";
    button.dataset.route = ROUTE;
    if (button.tagName === "A") button.href = "?route=control";
    button.addEventListener("click", (event) => { event.preventDefault(); setRoute(ROUTE); });
    nav.insertBefore(button, nav.firstChild);
  }

  let firstLoadDone = false;
  function syncData() {
    if (!state?.session) {
      // تسجيل الخروج: لا تبقى بيانات رقابية في الذاكرة.
      data.audit = { rows: null, total: 0, loading: false, error: "" };
      data.detail = { id: null, value: null, loading: false, error: "", saving: false, message: "" };
      data.settings = { value: null, error: "" };
      data.tabs = {};
      firstLoadDone = false;
      return;
    }
    if (state.route === ROUTE && allowed() && !firstLoadDone) {
      firstLoadDone = true;
      queueMicrotask(refreshCurrent);
    }
  }

  try {
    allowedRoutes.add(ROUTE);
    if (new URLSearchParams(window.location.search).get("route") === ROUTE && window.ozkCanAccessRoute?.(ROUTE)) state.route = ROUTE;
    app.addEventListener("click", onClick);
    app.addEventListener("keydown", onKey);
    app.addEventListener("submit", onSubmit);

    const baseRender = render;
    render = function controlCenterAwareRender() {
      if (state.route === ROUTE && allowed()) {
        app.innerHTML = page();
        bindShell();
        addNav();
        syncData();
        return;
      }
      baseRender();
      addNav();
      syncData();
    };

    window.ozkControlCenterView = Object.freeze({
      ROUTE,
      refresh: refreshCurrent,
      // تبويبات المشاريع اللاحقة تسجّل رسمها وتحميلها هنا.
      registerTab(id, renderer, loader) {
        if (!TABS.some((t) => t.id === id) || typeof renderer !== "function") return false;
        tabRenderers[id] = renderer;
        if (typeof loader === "function") tabLoaders[id] = loader;
        return true;
      }
    });

    render();
  } catch (error) {
    console.error("[OZK Control Center Init]", error);
  }
})();
