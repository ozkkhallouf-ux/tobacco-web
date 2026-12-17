// ============================================================================
// تبويبات «مركز الرقابة» للمشاريع 2–5 — تُسجَّل في src/control-center-view.js.
//
// عرض فقط فوق دوال control_* (المالك وحده). لا تعديل لأي فاتورة أو سعر أو رصيد؛
// الكتابة الوحيدة: مراجعات واستثناءات المالك (سجلات إضافية لا تُحذف).
// ============================================================================
(function () {
  "use strict";

  const view = window.ozkControlCenterView;
  if (!view || typeof view.registerTab !== "function") return;

  const esc = (value) => String(value ?? "").replace(/[&<>"']/g, (char) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#039;" }[char]));
  const fmt = (value, digits = 2) => {
    const n = Number(value);
    return value === null || value === undefined || value === "" || !Number.isFinite(n) ? "—" : n.toLocaleString("en-US", { maximumFractionDigits: digits });
  };
  const usd = (value) => (fmt(value) === "—" ? "—" : `${fmt(value)} $`);
  const card = (label, value, note = "") => `<div class="cc-card"><span>${esc(label)}</span><strong>${value}</strong>${note ? `<span>${esc(note)}</span>` : ""}</div>`;
  const formValues = (form) => {
    const out = {};
    form.querySelectorAll("[name]").forEach((input) => {
      if (input.type === "checkbox") out[input.name] = input.checked;
      else if (input.multiple) out[input.name] = [...input.selectedOptions].map((o) => o.value);
      else out[input.name] = input.value;
    });
    return out;
  };

  // --------------------------------------------------------------------------
  // المشروع 2: مخالفات البيع وسلامة الأسعار
  // --------------------------------------------------------------------------
  const SALES_TYPES = {
    zero_price: "سعر صفري", below_cost: "بيع تحت الكلفة", below_approved: "أقل من المعتمد", above_approved: "أعلى من المعتمد",
    unit_factor_error: "خطأ وحدة/معامل", channel_misuse: "جملة/مفرق", stale_price: "سعر قديم", unusual_discount: "حسم غير معتاد",
    fx_mismatch: "سعر صرف مخالف", missing_approved_price: "لا سعر معتمد"
  };
  const SALES_CLASSES = {
    confirmed: "مخالفة مؤكدة", possible: "مخالفة محتملة", needs_review: "تحتاج مراجعة",
    approved_exception: "استثناء معتمد", insufficient_data: "بيانات غير كافية"
  };
  const REVIEW = { open: "مفتوح", reviewed: "تمت المراجعة", approved: "معتمد", escalated: "مُصعَّد", false_positive: "إنذار خاطئ" };

  function salesFilters(st) {
    const f = st.filters || {};
    const opt = (map, value) => Object.entries(map).map(([k, label]) => `<option value="${esc(k)}" ${value === k ? "selected" : ""}>${esc(label)}</option>`).join("");
    return `<form class="cc-filters" data-cc-form="tab:sales-filters">
      <label>التصنيف<select name="classification"><option value="">الكل</option>${opt(SALES_CLASSES, f.classification)}</select></label>
      <label>النوع<select name="type"><option value="">الكل</option>${opt(SALES_TYPES, f.type)}</select></label>
      <label>القناة<select name="channel"><option value="">الكل</option>${opt({ wholesale: "جملة", retail: "مفرق" }, f.channel)}</select></label>
      <label>الزبون<input type="search" name="party" value="${esc(f.party || "")}" dir="auto"></label>
      <label>من<input type="date" name="fromDay" value="${esc(f.fromDay || "")}"></label>
      <label>إلى<input type="date" name="toDay" value="${esc(f.toDay || "")}"></label>
      <label class="cc-check"><span>المتكرر فقط</span><input type="checkbox" name="recurringOnly" ${f.recurringOnly ? "checked" : ""}></label>
      <div class="cc-filter-actions"><button class="button" type="submit">بحث</button></div>
    </form>`;
  }

  function dimTable(title, rows) {
    if (!rows || !rows.length) return "";
    return `<div class="cc-dim"><h4>${esc(title)}</h4><div class="cc-table-wrap"><table class="cc-table">
      <thead><tr><th>البند</th><th>العدد</th><th>مؤكد</th><th>أثر مؤكد</th><th>أثر محتمل</th></tr></thead>
      <tbody>${rows.slice(0, 8).map((r) => `<tr><td dir="auto">${esc(r.label || r.key)}</td><td>${fmt(r.count, 0)}</td><td>${fmt(r.confirmed, 0)}</td><td class="cc-num">${usd(r.confirmedImpactUsd)}</td><td class="cc-num">${usd(r.possibleImpactUsd)}</td></tr>`).join("")}</tbody>
    </table></div></div>`;
  }

  function salesTable(st) {
    if (!st.rows) return `<p class="muted">${st.loading ? "جاري التحميل…" : ""}</p>`;
    if (!st.rows.length) return `<p class="muted">لا مخالفات مطابقة.</p>`;
    const body = st.rows.map((r) => `<tr>
      <td>${esc(r.sale_date)}</td>
      <td><span class="cc-class cc-class-${esc(r.effective_class)}">${esc(SALES_CLASSES[r.effective_class] || r.effective_class)}</span>${r.recurring ? ` <span class="cc-sev cc-sev-medium">متكرر ×${esc(r.recurring_count)}</span>` : ""}</td>
      <td>${esc(SALES_TYPES[r.finding_type] || r.finding_type)}</td>
      <td>${r.channel === "retail" ? "مفرق" : r.channel === "wholesale" ? "جملة" : "—"} <bdi>${esc(r.doc_number || "")}</bdi></td>
      <td dir="auto">${esc(r.party_name || r.party_id || "—")}</td>
      <td dir="auto">${esc(r.item_name || r.item_id || "—")}</td>
      <td class="cc-num">${fmt(r.actual_unit_usd, 3)}</td>
      <td class="cc-num">${fmt(r.expected_unit_usd, 3)}</td>
      <td class="cc-num">${usd(r.impact_usd)}</td>
      <td class="cc-desc">${esc(r.reason)}</td>
      <td>${esc(REVIEW[r.review_status] || r.review_status)}
        <button class="button secondary cc-mini" type="button" data-cc-action="tab" data-cc-tab-action="sales-review" data-key="${esc(r.finding_key)}">مراجعة</button></td>
    </tr>`).join("");
    return `<div class="cc-table-wrap"><table class="cc-table">
      <thead><tr><th>التاريخ</th><th>التصنيف</th><th>النوع</th><th>الفاتورة</th><th>الزبون</th><th>المادة</th><th>الفعلي $/وحدة</th><th>المعتمد $/وحدة</th><th>الأثر</th><th>السبب</th><th>المراجعة</th></tr></thead>
      <tbody>${body}</tbody></table></div>
      <p class="muted">${fmt(st.rows.length, 0)} من ${fmt(st.total, 0)} · الموظف المسؤول غير متاح في مصدر الإداري، فلا تجميع بالموظف.</p>`;
  }

  function reviewBox(st) {
    if (!st.reviewKey) return "";
    const row = (st.rows || []).find((r) => r.finding_key === st.reviewKey);
    return `<form class="cc-review" data-cc-form="tab:sales-review">
      <select name="status">${["reviewed", "approved", "escalated", "false_positive"].map((s) => `<option value="${s}">${esc(REVIEW[s])}</option>`).join("")}</select>
      <textarea name="note" rows="2" maxlength="2000" dir="auto" placeholder="ملاحظة على: ${esc(row ? `${SALES_TYPES[row.finding_type] || ""} — ${row.item_name || ""}` : "")}"></textarea>
      <button class="button" type="submit">حفظ المراجعة</button>
    </form>`;
  }

  function exceptionsBox(st) {
    const list = st.exceptions || [];
    const rows = list.map((x) => `<tr><td dir="auto">${esc(x.label)}</td>
      <td>${esc([x.item_id && `مادة ${x.item_id}`, x.group_id && `مجموعة ${x.group_id}`, x.party_id && `زبون ${x.party_id}`, x.channel && (x.channel === "retail" ? "مفرق" : "جملة")].filter(Boolean).join(" · "))}</td>
      <td>${esc((x.finding_types || []).map((t) => SALES_TYPES[t] || t).join("، ") || "كل الأنواع")}</td>
      <td>${esc(x.valid_from)} → ${esc(x.valid_to || "مفتوح")}</td>
      <td>${x.revoked_at ? "ملغى" : `<button class="button secondary cc-mini" type="button" data-cc-action="tab" data-cc-tab-action="sales-revoke" data-id="${esc(x.id)}">إلغاء</button>`}</td></tr>`).join("");
    return `<details class="cc-exceptions"><summary>الاستثناءات والعروض المعتمدة (${fmt(list.filter((x) => !x.revoked_at).length, 0)} نشط)</summary>
      ${rows ? `<div class="cc-table-wrap"><table class="cc-table"><thead><tr><th>الاسم</th><th>النطاق</th><th>الأنواع</th><th>الصلاحية</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : `<p class="muted">لا استثناءات.</p>`}
      <form class="cc-filters" data-cc-form="tab:sales-exception">
        <label>الاسم<input name="label" required minlength="2" dir="auto" placeholder="عرض/استثناء"></label>
        <label>رقم المادة<input name="itemId"></label>
        <label>رقم المجموعة<input name="groupId"></label>
        <label>رقم الزبون<input name="partyId"></label>
        <label>القناة<select name="channel"><option value="">الكل</option><option value="wholesale">جملة</option><option value="retail">مفرق</option></select></label>
        <label>من<input type="date" name="validFrom"></label>
        <label>إلى<input type="date" name="validTo"></label>
        <label>ملاحظة<input name="note" dir="auto"></label>
        <div class="cc-filter-actions"><button class="button" type="submit">إضافة استثناء</button></div>
      </form>
      <p class="muted">الاستثناء يتطلب نطاقاً (مادة أو مجموعة أو زبون)، ولا يُحذف؛ الإلغاء يُبقيه في السجل. لا يغيّر أي سعر أو فاتورة.</p>
    </details>`;
  }

  function renderSales(ctx) {
    const st = ctx.state;
    if (st.error) return `<p class="cc-warning">${esc(st.error)}</p>`;
    const s = st.summary;
    const cards = s ? `<div class="cc-cards">
      ${card("أثر المخالفات المؤكدة", usd(s.confirmedImpactUsd))}
      ${card("أثر المخالفات المحتملة", usd(s.possibleImpactUsd), "غير نهائي")}
      ${card("عدد المخالفات", fmt(s.total, 0))}
      ${card("متكررة", fmt(s.recurring, 0))}
    </div>` : "";
    const dims = s && s.dims ? `<div class="cc-dims">${dimTable("حسب الزبون", s.dims.party)}${dimTable("حسب المادة", s.dims.item)}${dimTable("حسب المجموعة/الماركة", s.dims.group)}${dimTable("حسب الشهر", s.dims.month)}</div>` : "";
    return `${cards}${salesFilters(st)}${st.message ? `<p class="cc-note">${esc(st.message)}</p>` : ""}${reviewBox(st)}${salesTable(st)}${dims}${exceptionsBox(st)}`;
  }

  function salesFilterPayload(f) {
    const out = {};
    for (const k of ["classification", "type", "channel", "party", "fromDay", "toDay"]) if (f[k]) out[k] = String(f[k]).trim();
    if (f.recurringOnly) out.recurringOnly = "true";
    return out;
  }

  async function loadSales(ctx) {
    const st = ctx.state;
    st.filters = st.filters || {};
    try {
      if (ctx.form) {
        const values = formValues(ctx.form);
        if (ctx.form.dataset.ccForm === "tab:sales-filters") st.filters = values;
        else if (ctx.form.dataset.ccForm === "tab:sales-review" && st.reviewKey) {
          await ctx.rpc("control_sales_review", { p_finding_key: st.reviewKey, p_status: values.status, p_note: values.note || "" });
          st.reviewKey = null;
          st.message = "حُفظت المراجعة.";
        } else if (ctx.form.dataset.ccForm === "tab:sales-exception") {
          await ctx.rpc("control_sales_exception_add", { p_exception: {
            label: values.label, itemId: values.itemId, groupId: values.groupId, partyId: values.partyId, channel: values.channel,
            validFrom: values.validFrom, validTo: values.validTo, note: values.note, types: []
          } });
          st.message = "أُضيف الاستثناء. يُطبَّق على المخالفات عند العرض ولا يغيّر الفواتير.";
        }
      } else if (ctx.action) {
        const act = ctx.action.dataset.ccTabAction;
        if (act === "sales-review") { st.reviewKey = ctx.action.dataset.key; ctx.render(); return; }
        if (act === "sales-revoke") {
          await ctx.rpc("control_sales_exception_revoke", { p_id: Number(ctx.action.dataset.id) });
          st.message = "أُلغي الاستثناء (يبقى في السجل).";
        }
      }
      st.loading = true;
      ctx.render();
      const filters = salesFilterPayload(st.filters);
      const [list, summary, exceptions] = await Promise.all([
        ctx.rpc("control_sales_list", { p_filters: filters, p_limit: 200, p_offset: 0 }),
        ctx.rpc("control_sales_summary", { p_filters: filters }),
        ctx.rpc("control_sales_exceptions_list", {})
      ]);
      st.rows = Array.isArray(list?.rows) ? list.rows : [];
      st.total = Number(list?.total) || 0;
      st.summary = summary || null;
      st.exceptions = Array.isArray(exceptions) ? exceptions : [];
      st.error = "";
    } catch (error) {
      st.error = ctx.friendlyError(error, "53");
    } finally {
      st.loading = false;
    }
    ctx.render();
  }

  view.registerTab("sales", renderSales, loadSales);

  window.ozkControlCenterTabs = Object.freeze({ esc, fmt, usd, card, formValues });
})();
