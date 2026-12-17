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

  // --------------------------------------------------------------------------
  // المشروع 3: تعهدات السداد والتحصيل
  // --------------------------------------------------------------------------
  const OUTCOMES = { reached: "تم التواصل", no_answer: "لا رد", promised_again: "وعد جديد", refused: "رفض", paid_claimed: "يقول إنه دفع", other: "أخرى" };
  const money = (value, currency) => (fmt(value) === "—" ? "—" : `${fmt(value)} ${currency === "SYP" ? "ل.س" : "$"}`);
  const byCurrency = (obj) => ["USD", "SYP"].filter((c) => Number(obj?.[c]) > 0).map((c) => money(obj[c], c)).join(" + ") || "—";

  function promiseRow(i) {
    const active = !["cancelled", "rescheduled", "fully_paid"].includes(i.status);
    return `<tr class="cc-status-${esc(i.status)}">
      <td>${esc(i.partyName || i.partyId)}</td><td>${esc(i.dueDate)}</td><td>${money(i.amount, i.currency)}</td>
      <td>${money(i.paid, i.currency)}</td><td>${money(i.remaining, i.currency)}</td>
      <td><span class="cc-pill">${esc(i.statusLabel || i.status)}</span>${i.reviewNeeded ? ' <span class="cc-pill cc-class-needs_review">عملة الحساب مختلفة — مطابقة يدوية</span>' : ""}${i.pendingPostingAmount > 0 ? ` <span class="cc-pill">بانتظار الترحيل ${money(i.pendingPostingAmount, i.currency)}</span>` : ""}</td>
      <td>${i.delayDays ? fmt(i.delayDays, 0) : "—"}</td><td>${esc(i.responsible || "—")}</td>
      <td>${active ? `<button class="button secondary cc-mini" type="button" data-cc-action="tab" data-cc-tab-action="promise-edit" data-id="${esc(i.id)}" data-promise="${esc(i.promiseId)}">متابعة</button>` : ""}</td>
    </tr>`;
  }

  function promiseTable(title, rows, empty) {
    return `<h3 class="cc-subtitle">${esc(title)}</h3>${rows.length ? `<div class="cc-table-wrap"><table class="cc-table">
      <thead><tr><th>الزبون</th><th>الموعد</th><th>المبلغ</th><th>المسدَّد</th><th>المتبقي</th><th>الحالة</th><th>أيام التأخير</th><th>المسؤول</th><th></th></tr></thead>
      <tbody>${rows.map(promiseRow).join("")}</tbody></table></div>` : `<p class="muted">${esc(empty)}</p>`}`;
  }

  function promiseEditBox(st) {
    const i = st.edit && (st.result?.installments || []).find((x) => x.id === st.edit);
    if (!i) return "";
    return `<div class="cc-review">
      <h3>متابعة تعهد ${esc(i.partyName || i.partyId)} — ${money(i.amount, i.currency)} بتاريخ ${esc(i.dueDate)}</h3>
      <form class="cc-filters" data-cc-form="tab:promise-note">
        <label>نتيجة التواصل<select name="outcome"><option value="">ملاحظة فقط</option>${Object.entries(OUTCOMES).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("")}</select></label>
        <label>ملاحظة<input name="note" maxlength="2000" dir="auto"></label>
        <div class="cc-filter-actions"><button class="button" type="submit">حفظ الملاحظة</button></div>
      </form>
      <form class="cc-filters" data-cc-form="tab:promise-reschedule">
        <label>موعد جديد<input type="date" name="dueDate" required></label>
        <label>مبلغ جديد (اختياري)<input type="number" name="amount" min="0" step="any"></label>
        <label>السبب<input name="note" maxlength="2000" dir="auto"></label>
        <div class="cc-filter-actions"><button class="button" type="submit">إعادة جدولة</button></div>
      </form>
      <form class="cc-filters" data-cc-form="tab:promise-cancel">
        <label>سبب الإلغاء<input name="note" maxlength="2000" dir="auto" required></label>
        <div class="cc-filter-actions"><button class="button secondary" type="submit">إلغاء القسط</button></div>
      </form>
      <p class="muted">إعادة الجدولة تحفظ الموعد السابق في السجل، والإلغاء لا يحذف شيئاً. لا يُكتب أي قبض ولا يتغيّر أي رصيد.</p>
    </div>`;
  }

  function promiseCreateBox(st) {
    const parties = st.parties || [];
    return `<details class="cc-exceptions" ${st.createOpen ? "open" : ""}>
      <summary>تعهد سداد جديد</summary>
      <form class="cc-filters" data-cc-form="tab:promise-party-search">
        <label>بحث عن زبون<input type="search" name="q" value="${esc(st.partyQuery || "")}" dir="auto"></label>
        <div class="cc-filter-actions"><button class="button secondary" type="submit">بحث</button></div>
      </form>
      <form class="cc-filters" data-cc-form="tab:promise-create">
        <label>الزبون<select name="partyId" required><option value="">—</option>${parties.map((p) => `<option value="${esc(p.partyId)}" data-currency="${esc(p.accountCurrency || "")}">${esc(p.name)} (${esc(p.code || p.partyId)}) — ${p.accountCurrency === "SYP" ? `${fmt(p.balanceNative)} ل.س` : usd(p.balanceUsd)}</option>`).join("")}</select></label>
        <label>العملة<select name="currency"><option value="USD">دولار</option><option value="SYP">ليرة</option></select></label>
        <label>المسؤول<input name="responsible" maxlength="120" dir="auto"></label>
        <label>الأقساط (سطر لكل قسط: التاريخ المبلغ)<textarea name="installments" rows="3" placeholder="2026-12-20 500" required></textarea></label>
        <label>ملاحظة<input name="note" maxlength="2000" dir="auto"></label>
        <div class="cc-filter-actions"><button class="button" type="submit">حفظ التعهد</button></div>
      </form>
      <p class="muted">التعهد ليس قبضاً ولا يؤثر على الرصيد. المطابقة مع سندات القبض الفعلية في الإداري بالعملة نفسها فقط.</p>
    </details>`;
  }

  function renderPromises(ctx) {
    const st = ctx.state;
    if (st.error) return `<p class="cc-warning">${esc(st.error)}</p>`;
    const r = st.result;
    if (!r) return `${st.message ? `<p class="cc-note">${esc(st.message)}</p>` : ""}${promiseCreateBox(st)}<p class="muted">${st.loading ? "جارٍ التحميل…" : "لا بيانات بعد."}</p>`;
    if (!r.ok) return `<p class="cc-warning">بيانات التعهدات غير صالحة (${esc((r.problems || []).map((p) => p.code).join("، "))}).</p>`;
    const open = { USD: 0, SYP: 0 }, overdue = { USD: 0, SYP: 0 };
    for (const c of r.customers) { for (const k of ["USD", "SYP"]) { open[k] += Number(c.open?.[k]) || 0; overdue[k] += Number(c.overdue?.[k]) || 0; } }
    const resolved = r.customers.reduce((a, c) => a + c.resolved, 0);
    const kept = r.customers.reduce((a, c) => a + c.kept, 0);
    const cards = `<div class="cc-cards">
      ${card("المتبقي على التعهدات", byCurrency(open))}
      ${card("متأخر / غير ملتزم", byCurrency(overdue))}
      ${card("مستحق اليوم", fmt(r.priorities.dueToday.length, 0))}
      ${card("نسبة الالتزام التاريخية", resolved ? `${fmt((kept / resolved) * 100, 1)}%` : "—", resolved ? `${kept} من ${resolved}` : "لا أقساط محسومة")}
    </div>`;
    const stale = st.receiptsObservedAt ? `<p class="muted">آخر قراءة لسندات القبض من الإداري: ${esc(String(st.receiptsObservedAt).replace("T", " ").slice(0, 16))}</p>` : `<p class="cc-warning">لا قراءة لسندات القبض بعد: الحالات أدناه لا تحتسب أي دفعة.</p>`;
    const worst = r.customers.filter((c) => c.resolved > 0).slice(0, 15);
    const worstTable = worst.length ? `<h3 class="cc-subtitle">سجل الالتزام حسب الزبون (الأسوأ أولاً)</h3><div class="cc-table-wrap"><table class="cc-table">
      <thead><tr><th>الزبون</th><th>محسومة</th><th>ملتزم</th><th>متأخر السداد</th><th>غير ملتزم</th><th>النسبة</th><th>أقصى تأخير</th></tr></thead>
      <tbody>${worst.map((c) => `<tr><td>${esc(c.partyName || c.partyId)}</td><td>${c.resolved}</td><td>${c.kept}</td><td>${c.paidLate}</td><td>${c.broken}</td><td>${c.keepRate === null ? "—" : `${fmt(c.keepRate * 100, 0)}%`}${c.reliable ? "" : ' <span class="muted">(عينة صغيرة)</span>'}</td><td>${fmt(c.maxDelayDays, 0)}</td></tr>`).join("")}</tbody></table></div>` : "";
    const all = r.installments.filter((i) => !["cancelled", "rescheduled"].includes(i.status) || st.showClosed);
    return `${cards}${stale}${st.message ? `<p class="cc-note">${esc(st.message)}</p>` : ""}${promiseEditBox(st)}
      ${promiseTable("أولويات اليوم: متأخر وغير ملتزم", r.priorities.overdue, "لا تعهدات متأخرة.")}
      ${promiseTable("مستحق اليوم", r.priorities.dueToday, "لا شيء مستحق اليوم.")}
      ${promiseTable("القادم خلال أسبوع", r.priorities.upcoming, "لا شيء خلال الأيام القادمة.")}
      ${r.priorities.needsReview.length ? promiseTable("تحتاج مطابقة يدوية (عملة مختلفة)", r.priorities.needsReview, "") : ""}
      ${worstTable}
      ${promiseCreateBox(st)}
      <details class="cc-exceptions"><summary>كل الأقساط (${all.length})</summary>
        <button class="button secondary cc-mini" type="button" data-cc-action="tab" data-cc-tab-action="promise-toggle-closed">${st.showClosed ? "إخفاء الملغى والمعاد جدولته" : "إظهار الملغى والمعاد جدولته"}</button>
        ${promiseTable("", all, "لا أقساط.")}
      </details>`;
  }

  function parseInstallments(text) {
    const out = [];
    for (const line of String(text || "").split(/\n+/).map((x) => x.trim()).filter(Boolean)) {
      const m = /^(\d{4}-\d{2}-\d{2})\s+([0-9]+(?:\.[0-9]+)?)$/.exec(line.replace(/,/g, ""));
      if (!m || !(Number(m[2]) > 0)) throw new Error(`سطر قسط غير صالح: «${line}». الصيغة: 2026-12-20 500`);
      out.push({ dueDate: m[1], amount: Number(m[2]) });
    }
    if (!out.length) throw new Error("أدخل قسطاً واحداً على الأقل.");
    return out;
  }

  async function loadPromises(ctx) {
    const st = ctx.state;
    const engine = window.ozkControlCollections;
    const core = window.ozkControlCore;
    try {
      if (!engine || !core) throw new Error("محرك التعهدات غير محمّل.");
      if (ctx.form) {
        const kind = ctx.form.dataset.ccForm;
        const v = formValues(ctx.form);
        const editing = (st.result?.installments || []).find((x) => x.id === st.edit);
        if (kind === "tab:promise-party-search") {
          st.partyQuery = v.q || "";
          st.parties = await ctx.rpc("control_parties_list", { p_query: st.partyQuery, p_limit: 100 }) || [];
          st.createOpen = true;
          ctx.render();
          return;
        }
        if (kind === "tab:promise-create") {
          const installments = parseInstallments(v.installments);
          const party = (st.parties || []).find((p) => p.partyId === v.partyId);
          await ctx.rpc("control_promise_create", { p_promise: { partyId: v.partyId, partyName: party ? party.name : "", currency: v.currency, responsible: v.responsible, note: v.note, installments } });
          st.createOpen = false;
          st.message = party && party.accountCurrency && party.accountCurrency !== v.currency
            ? "حُفظ التعهد. تنبيه: عملته تختلف عن عملة حساب الزبون، فلن يُطابق آلياً."
            : "حُفظ التعهد.";
        } else if (kind === "tab:promise-note" && editing) {
          await ctx.rpc("control_promise_note", { p_promise_id: Number(editing.promiseId), p_outcome: v.outcome || null, p_note: v.note || "" });
          st.message = "حُفظت الملاحظة.";
        } else if (kind === "tab:promise-reschedule" && editing) {
          await ctx.rpc("control_promise_reschedule", { p_installment_id: Number(editing.id), p_due_date: v.dueDate, p_amount: v.amount ? Number(v.amount) : null, p_note: v.note || "" });
          st.edit = null;
          st.message = "أُعيدت الجدولة، والموعد السابق محفوظ في السجل.";
        } else if (kind === "tab:promise-cancel" && editing) {
          await ctx.rpc("control_promise_cancel", { p_installment_id: Number(editing.id), p_note: v.note || "" });
          st.edit = null;
          st.message = "أُلغي القسط (يبقى في السجل).";
        }
      } else if (ctx.action) {
        const act = ctx.action.dataset.ccTabAction;
        if (act === "promise-edit") { st.edit = ctx.action.dataset.id; ctx.render(); return; }
        if (act === "promise-toggle-closed") { st.showClosed = !st.showClosed; ctx.render(); return; }
      }
      st.loading = true;
      ctx.render();
      const data = await ctx.rpc("control_promises_data", {});
      st.receiptsObservedAt = data?.receiptsObservedAt || null;
      st.events = Array.isArray(data?.events) ? data.events : [];
      st.result = engine.evaluate({ installments: data?.installments || [], receipts: data?.receipts || [], today: core.damascusDay(new Date().toISOString()) });
      if (!st.parties) st.parties = await ctx.rpc("control_parties_list", { p_query: "", p_limit: 100 }) || [];
      st.error = "";
    } catch (error) {
      // خطأ إدخال أو حفظ مع بيانات معروضة: رسالة فوق الشاشة، لا إخفاء للبيانات.
      if (ctx.form && (st.result || /سطر قسط|قسطاً/.test(String(error?.message)))) st.message = `تعذّر الحفظ: ${ctx.friendlyError(error, "54")}`;
      else st.error = ctx.friendlyError(error, "54");
    } finally {
      st.loading = false;
    }
    ctx.render();
  }

  view.registerTab("promises", renderPromises, loadPromises);

  window.ozkControlCenterTabs = Object.freeze({ esc, fmt, usd, card, formValues });
})();
