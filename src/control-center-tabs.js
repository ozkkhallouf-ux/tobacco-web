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
        <label>المبلغ الكلي للقسط (اختياري؛ يشمل ما دُفع منه)<input type="number" name="amount" min="0" step="any"></label>
        <label>السبب<input name="note" maxlength="2000" dir="auto"></label>
        <div class="cc-filter-actions"><button class="button" type="submit">إعادة جدولة</button></div>
      </form>
      <form class="cc-filters" data-cc-form="tab:promise-cancel">
        <label>سبب الإلغاء<input name="note" maxlength="2000" dir="auto" required></label>
        <div class="cc-filter-actions"><button class="button secondary" type="submit">إلغاء القسط</button></div>
      </form>
      <p class="muted">إعادة الجدولة تحفظ الموعد السابق في السجل، وما دُفع من القسط يبقى محسوباً له بعد الجدولة؛ والإلغاء لا يحذف شيئاً. لا يُكتب أي قبض ولا يتغيّر أي رصيد.</p>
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

  // --------------------------------------------------------------------------
  // المشروع 4: التنبؤ بالسيولة
  // --------------------------------------------------------------------------
  const COMPLETENESS = {
    NO_CASH_BOXES: "لا صناديق مقروءة بهذه العملة",
    BOX_BALANCE_MISSING: "صندوق بلا رصيد مقروء",
    RECEIPTS_STALE: "قراءة سندات القبض قديمة",
    RECEIPTS_UNKNOWN: "لا قراءة لسندات القبض بعد",
    SUPPLIER_DUES_UNSCHEDULED: "ديون موردين بلا مواعيد سداد مدخلة",
    RECEIVABLES_UNKNOWN: "لا قراءة لذمم الزبائن: التعهدات غير محقّقة مقابل الدين",
    PROMISES_EXCEED_DEBT: "تعهدات تتجاوز دين الزبون الحالي (مرتجع/حسم؟) — الزائد خارج التوقع، للمراجعة",
    COMMITMENTS_PAST_DUE: "بنود حلّ موعدها ولم تُلغَ — أُدرجت في اليوم الأول؛ ألغِ ما سُدّد منها"
  };

  function cashCurrencyBlock(c, cf) {
    const h = c.horizons;
    const sym = c.currency === "SYP" ? "SYP" : "USD";
    const m = (v) => money(v, sym);
    const b30 = h[30] && h[30].base;
    const cards = `<div class="cc-cards">
      ${card(`الرصيد الفعلي الآن (${sym === "SYP" ? "ليرة" : "دولار"})`, m(c.opening), `${c.boxes.length} صندوق`)}
      ${card("المتوقع بعد 30 يوماً (أساسي)", b30 ? m(b30.closing) : "—", b30 ? `متحفظ ${m(h[30].conservative.closing)} · متفائل ${m(h[30].optimistic.closing)}` : "")}
      ${card("أدنى رصيد خلال 30 يوماً", b30 ? m(b30.minBalance) : "—", b30 && b30.minDay ? `يوم ${b30.minDay}` : "")}
      ${card("القدرة على الشراء (30 يوماً)", b30 ? m(b30.purchaseCapacity) : "—", `فوق حد الأمان ${m(c.safety)}`)}
      ${card("المطلوب تحصيله للبقاء فوق الحد", b30 ? m(b30.amountToCollect) : "—", b30 && b30.firstBelowSafety ? `تحت الحد من ${b30.firstBelowSafety}` : "لا نزول تحت الحد")}
    </div>`;
    const rows = Object.keys(h).map((k) => `<tr><td>${k} يوماً</td>${cf.SCENARIOS.map((s) => {
      const x = h[k][s];
      return `<td>${m(x.closing)}<br><span class="muted">أدنى ${m(x.minBalance)}${x.firstShortage ? ` · عجز من ${esc(x.firstShortage)}` : ""}</span></td>`;
    }).join("")}<td>${m(h[k].base.inPromises)}</td><td>${m(h[k].base.inReceivables)}</td><td>${m(h[k].base.outConfirmed)}</td><td>${m(h[k].base.outPlanned)}</td></tr>`).join("");
    const table = `<div class="cc-table-wrap"><table class="cc-table">
      <thead><tr><th>المدى</th>${cf.SCENARIOS.map((s) => `<th>${esc(cf.SCENARIO_LABELS[s])}</th>`).join("")}<th>وارد تعهدات</th><th>وارد ذمم</th><th>صادر مؤكد</th><th>صادر مخطط</th></tr></thead>
      <tbody>${rows}</tbody></table></div>`;
    const info = `<p class="muted">الذمم المفتوحة ${m(c.receivableTotal)}، منها ${m(c.coveredByPromises)} مغطاة بتعهدات (تُحسب مرة واحدة عبر التعهد).
      غير مؤكد خارج السيناريو الأساسي: تعهدات بلا سجل التزام ${m(c.uncertain.promises)}، وذمم بلا سجل تحصيل كافٍ ${m(c.uncertain.receivables)}.
      ${c.unscheduledSupplierDues > 0 ? `ديون موردين بلا مواعيد: ${m(c.unscheduledSupplierDues)} — غير محسوبة في الصادر.` : ""}</p>`;
    const days = `<details class="cc-exceptions"><summary>الحركة اليومية المتوقعة (${c.days.length} يوماً)</summary><div class="cc-table-wrap"><table class="cc-table">
      <thead><tr><th>اليوم</th><th>تعهدات</th><th>ذمم</th><th>وارد آخر</th><th>صادر مؤكد</th><th>صادر مخطط</th><th>متحفظ</th><th>أساسي</th><th>متفائل</th></tr></thead>
      <tbody>${c.days.map((d) => `<tr class="${d.base < 0 ? "cc-row-deficit" : d.base < c.safety ? "cc-row-low" : ""}"><td>${esc(d.day)}</td><td>${fmt(d.inPromisesBase)}</td><td>${fmt(d.inReceivablesBase)}</td><td>${fmt(d.inOther)}</td><td>${fmt(d.outConfirmed)}</td><td>${fmt(d.outPlanned)}</td><td>${fmt(d.conservative)}</td><td>${fmt(d.base)}</td><td>${fmt(d.optimistic)}</td></tr>`).join("")}</tbody></table></div></details>`;
    return `<section class="cc-currency"><h3 class="cc-subtitle">${sym === "SYP" ? "الليرة السورية" : "الدولار"}</h3>${cards}${table}${info}${days}</section>`;
  }

  function cashItemsBox(st, cf) {
    const items = (st.data?.items || []);
    const rows = items.map((it) => `<tr class="${it.cancelled ? "muted" : ""}"><td>${esc(cf.KIND_LABELS[it.kind] || it.kind)}</td><td>${esc(it.label)}</td><td>${money(it.amount, it.currency)}</td><td>${esc(it.date)}</td>
      <td>${esc({ none: "مرة", weekly: "أسبوعي", monthly: "شهري" }[it.recurrence] || it.recurrence)}</td><td>${it.status === "confirmed" ? "مؤكد" : "مخطط"}</td>
      <td>${it.cancelled ? "ملغى" : `<button class="button secondary cc-mini" type="button" data-cc-action="tab" data-cc-tab-action="cash-cancel" data-id="${esc(it.id)}">إلغاء</button>`}</td></tr>`).join("");
    return `<details class="cc-exceptions" ${st.itemsOpen ? "open" : ""}><summary>مستحقات ومصاريف والتزامات ومشتريات مخططة (${items.filter((i) => !i.cancelled).length})</summary>
      ${rows ? `<div class="cc-table-wrap"><table class="cc-table"><thead><tr><th>النوع</th><th>البيان</th><th>المبلغ</th><th>التاريخ</th><th>التكرار</th><th>الحالة</th><th></th></tr></thead><tbody>${rows}</tbody></table></div>` : '<p class="muted">لا بنود بعد.</p>'}
      <form class="cc-filters" data-cc-form="tab:cash-item">
        <label>النوع<select name="kind">${Object.entries(cf.KIND_LABELS).map(([k, v]) => `<option value="${k}">${esc(v)}</option>`).join("")}</select></label>
        <label>البيان<input name="label" maxlength="200" dir="auto" required></label>
        <label>العملة<select name="currency"><option value="USD">دولار</option><option value="SYP">ليرة</option></select></label>
        <label>المبلغ<input type="number" name="amount" min="0" step="any" required></label>
        <label>التاريخ<input type="date" name="date" required></label>
        <label>التكرار<select name="recurrence"><option value="none">مرة واحدة</option><option value="weekly">أسبوعي</option><option value="monthly">شهري</option></select></label>
        <label>حتى (اختياري)<input type="date" name="until"></label>
        <label>الحالة<select name="status"><option value="confirmed">مؤكد</option><option value="planned">مخطط</option></select></label>
        <div class="cc-filter-actions"><button class="button" type="submit">إضافة</button></div>
      </form>
      <p class="muted">البنود تُسجَّل للتوقع فقط؛ لا تُنشئ أي قيد أو دفعة. لا تُعدّل بعد الإدخال، والإلغاء يُبقيها في السجل.</p>
    </details>`;
  }

  function cashSettingsAndSim(st) {
    const safety = st.data?.safety || {};
    const sim = st.sim || {};
    return `<div class="cc-dims">
      <form class="cc-filters" data-cc-form="tab:cash-safety">
        <label>حد الأمان بالدولار<input type="number" name="USD" min="0" step="any" value="${esc(safety.USD ?? 0)}"></label>
        <label>حد الأمان بالليرة<input type="number" name="SYP" min="0" step="any" value="${esc(safety.SYP ?? 0)}"></label>
        <div class="cc-filter-actions"><button class="button secondary" type="submit">حفظ الحدود</button></div>
      </form>
      <form class="cc-filters" data-cc-form="tab:cash-simulate">
        <label>محاكاة شراء: المبلغ<input type="number" name="amount" min="0" step="any" value="${esc(sim.amount || "")}"></label>
        <label>العملة<select name="currency"><option value="USD" ${sim.currency === "SYP" ? "" : "selected"}>دولار</option><option value="SYP" ${sim.currency === "SYP" ? "selected" : ""}>ليرة</option></select></label>
        <label>يوم الشراء<input type="date" name="day" value="${esc(sim.day || "")}"></label>
        <label>تأخير زبون (رقم الحساب)<input name="partyId" value="${esc(sim.partyId || "")}" dir="ltr"></label>
        <label>أيام التأخير<input type="number" name="delayDays" min="0" step="1" value="${esc(sim.delayDays || "")}"></label>
        <div class="cc-filter-actions"><button class="button" type="submit">محاكاة</button>${st.sim ? '<button class="button secondary" type="button" data-cc-action="tab" data-cc-tab-action="cash-sim-clear">إلغاء المحاكاة</button>' : ""}</div>
      </form>
    </div>`;
  }

  function accuracyBox(st) {
    const acc = st.accuracy;
    if (!acc) return "";
    const rows = Object.entries(acc).map(([k, v]) => `<tr><td>${esc(k)} يوماً</td><td>${fmt(v.n, 0)}</td><td>${v.mape === null ? "—" : `${fmt(v.mape, 1)}%`}</td><td>${fmt(v.biasByCurrency.USD)}</td><td>${fmt(v.biasByCurrency.SYP, 0)}</td></tr>`).join("");
    return `<details class="cc-exceptions"><summary>دقة التوقعات السابقة</summary><div class="cc-table-wrap"><table class="cc-table">
      <thead><tr><th>المدى</th><th>نقاط</th><th>متوسط الخطأ النسبي</th><th>الانحياز $</th><th>الانحياز ل.س</th></tr></thead><tbody>${rows}</tbody></table></div>
      <p class="muted">المقارنة بين لقطة التوقع الأساسي المحفوظة يومياً ورصيد الصناديق الفعلي آخر اليوم. لا نقاط ⇒ لا حكم.</p>
      <button class="button secondary cc-mini" type="button" data-cc-action="tab" data-cc-tab-action="cash-snapshot">حفظ لقطة اليوم</button></details>`;
  }

  function renderCash(ctx) {
    const st = ctx.state;
    const cf = window.ozkControlCashForecast;
    if (st.error) return `<p class="cc-warning">${esc(st.error)}</p>`;
    if (!st.result || !cf) return `<p class="muted">${st.loading ? "جارٍ التحميل…" : "لا بيانات بعد."}</p>`;
    const r = st.result;
    const warn = r.completeness.length ? `<div class="cc-warning"><strong>التوقع ${r.complete ? "مكتمل مع ملاحظات" : "غير مكتمل — الأرقام إرشادية لا نهائية"}:</strong> ${r.completeness.map((x) => esc(`${COMPLETENESS[x.code] || x.code}${x.currency ? ` (${x.currency})` : ""}${x.amount ? `: ${fmt(x.amount)}` : ""}${x.codes ? `: ${x.codes.join("، ")}` : ""}`)).join(" · ")}</div>` : "";
    const sim = r.simulated ? '<p class="cc-note">محاكاة مفعّلة: الأرقام أدناه تشمل الشراء/التأخير المفترض ولا تُحفظ.</p>' : "";
    const scen = `<p class="muted">السيناريوهات من السجل: احتمال الوفاء بالتعهد لكل زبون Beta(ملتزم+1، غير ملتزم+1)، والمتحفظ/المتفائل ∓ انحراف معياري؛ معدل تحصيل الذمم من سندات القبض الفعلية خلال 60 يوماً. لا تحويل بين الدولار والليرة.</p>`;
    return `${warn}${sim}${st.message ? `<p class="cc-note">${esc(st.message)}</p>` : ""}${scen}
      ${Object.values(r.currencies).map((c) => cashCurrencyBlock(c, cf)).join("")}
      ${cashSettingsAndSim(st)}${cashItemsBox(st, cf)}${accuracyBox(st)}`;
  }

  function computeCash(st) {
    const cf = window.ozkControlCashForecast;
    const cc = window.ozkControlCollections;
    const core = window.ozkControlCore;
    const d = st.data || {};
    const nowIso = new Date().toISOString();
    const asOf = core.damascusDay(nowIso);
    const promises = st.promises && cc ? cc.evaluate({ installments: st.promises.installments || [], receipts: st.promises.receipts || [], today: asOf }) : null;
    const sim = st.sim ? {
      purchases: Number(st.sim.amount) > 0 && st.sim.day ? [{ currency: st.sim.currency, amount: Number(st.sim.amount), day: st.sim.day }] : [],
      delays: st.sim.partyId && Number(st.sim.delayDays) > 0 ? [{ partyId: st.sim.partyId, days: Number(st.sim.delayDays) }] : []
    } : null;
    st.result = cf.forecast({
      asOf, nowIso, receiptsObservedAt: d.receiptsObservedAt || null, boxes: d.boxes || [],
      installments: promises && promises.ok ? promises.installments : [], customers: promises && promises.ok ? promises.customers : [],
      receivables: d.receivables || [], collections: d.collections || [], suppliers: d.suppliers || [], items: d.items || [], safety: d.safety || {},
      options: { collectionWindowDays: Number(d.collectionWindowDays) || 60 }, simulate: sim || undefined
    });
    const actuals = [];
    const byDay = new Map();
    for (const h of d.history || []) {
      const k = `${h.currency}|${h.day}`;
      const cur = byDay.get(k) || { day: h.day, currency: h.currency, closing: 0, ok: true };
      if (h.balance === null || h.balance === undefined) cur.ok = false; else cur.closing += Number(h.balance);
      byDay.set(k, cur);
    }
    for (const v of byDay.values()) if (v.ok) actuals.push(v);
    st.accuracy = cf.accuracy(d.points || [], actuals);
  }

  async function loadCash(ctx) {
    const st = ctx.state;
    try {
      if (!window.ozkControlCashForecast || !window.ozkControlCore) throw new Error("محرك السيولة غير محمّل.");
      if (ctx.form) {
        const kind = ctx.form.dataset.ccForm;
        const v = formValues(ctx.form);
        if (kind === "tab:cash-simulate") { st.sim = v; computeCash(st); ctx.render(); return; }
        if (kind === "tab:cash-item") {
          await ctx.rpc("control_cash_item_add", { p_item: { kind: v.kind, label: v.label, currency: v.currency, amount: Number(v.amount), date: v.date, recurrence: v.recurrence, until: v.until || null, status: v.status } });
          st.itemsOpen = true;
          st.message = "أُضيف البند إلى التوقع.";
        } else if (kind === "tab:cash-safety") {
          await ctx.rpc("control_cash_settings_set", { p_currency: "USD", p_safety: Number(v.USD) || 0 });
          await ctx.rpc("control_cash_settings_set", { p_currency: "SYP", p_safety: Number(v.SYP) || 0 });
          st.message = "حُفظت حدود الأمان.";
        }
      } else if (ctx.action) {
        const act = ctx.action.dataset.ccTabAction;
        if (act === "cash-sim-clear") { st.sim = null; computeCash(st); ctx.render(); return; }
        if (act === "cash-cancel") {
          await ctx.rpc("control_cash_item_cancel", { p_id: Number(ctx.action.dataset.id), p_note: "" });
          st.itemsOpen = true;
          st.message = "أُلغي البند (يبقى في السجل).";
        }
        if (act === "cash-snapshot" && st.result && !st.result.simulated) {
          const n = await ctx.rpc("control_cash_snapshot_save", { p_made_on: st.result.asOf, p_rows: window.ozkControlCashForecast.snapshotRows(st.result) });
          st.message = Number(n) > 0 ? "حُفظت لقطة توقع اليوم." : "لقطة اليوم محفوظة مسبقاً (لا تُستبدل).";
          ctx.render();
          return;
        }
      }
      st.loading = true;
      ctx.render();
      const [data, promises] = await Promise.all([
        ctx.rpc("control_cash_data", {}),
        ctx.rpc("control_promises_data", {}).catch(() => null)
      ]);
      st.data = data || {};
      st.promises = promises;
      computeCash(st);
      if (!promises) st.message = st.message || "بيانات التعهدات غير متاحة: التوقع بلا وارد تعهدات.";
      st.error = "";
    } catch (error) {
      if (ctx.form && st.result) st.message = `تعذّر الحفظ: ${ctx.friendlyError(error, "55")}`;
      else st.error = ctx.friendlyError(error, "55");
    } finally {
      st.loading = false;
    }
    ctx.render();
  }

  view.registerTab("cash", renderCash, loadCash);

  // --------------------------------------------------------------------------
  // المشروع 5: الربحية والهوامش
  // --------------------------------------------------------------------------
  const DIM_LABELS = { party: "الزبون", item: "المادة", group: "المجموعة/الماركة", channel: "جملة/مفرق", kind: "نوع الوثيقة", day: "اليوم", week: "الأسبوع", month: "الشهر" };
  const pct = (v) => (v === null || v === undefined ? "—" : `${fmt(v, 2)}%`);
  const gpCell = (v) => (v === null || v === undefined ? '<span class="cc-pill cc-class-insufficient_data">ناقص</span>' : usd(v));

  function profitRows(rows, limit = 30) {
    return rows.slice(0, limit).map((r) => `<tr><td>${esc(r.label)}</td><td>${usd(r.salesGrossUsd)}</td><td>${usd(r.discountUsd)}</td><td>${usd(r.returnsUsd)}</td>
      <td>${usd(r.netSalesUsd)}</td><td>${r.cogsUsd === null ? "—" : usd(r.cogsUsd)}</td><td>${gpCell(r.grossProfitUsd)}</td><td>${pct(r.marginPct)}</td>
      <td>${r.missingCostLines ? fmt(r.missingCostLines, 0) : "—"}</td></tr>`).join("");
  }

  function matrixBox(title, m) {
    if (!m || m.medianSalesUsd === null) return "";
    const list = (label, rows) => `<div class="cc-dim"><h4>${esc(label)} (${rows.length})</h4><ul>${rows.slice(0, 8).map((r) => `<li>${esc(r.label)} — ${usd(r.netSalesUsd)} · ${pct(r.marginPct)}</li>`).join("") || '<li class="muted">لا شيء</li>'}</ul></div>`;
    return `<h3 class="cc-subtitle">${esc(title)}</h3><p class="muted">حول الوسيط: مبيعات ${usd(m.medianSalesUsd)}، هامش ${pct(m.medianMarginPct)}. الصفوف الناقصة خارج المصفوفة.</p>
      <div class="cc-dims">${list("مبيعات عالية بهامش منخفض", m.highSalesLowMargin)}${list("نجوم: مبيعات وهامش عاليان", m.star)}${list("هامش عالٍ بمبيعات منخفضة", m.highMarginLowSales)}${list("ضعيف", m.weak)}</div>`;
  }

  function renderProfit(ctx) {
    const st = ctx.state;
    if (st.error) return `<p class="cc-warning">${esc(st.error)}</p>`;
    const r = st.result;
    const f = st.filters || {};
    const form = `<form class="cc-filters" data-cc-form="tab:profit-filters">
      <label>من<input type="date" name="from" value="${esc(f.from || "")}"></label>
      <label>إلى<input type="date" name="to" value="${esc(f.to || "")}"></label>
      <label>التفصيل حسب<select name="dim">${Object.entries(DIM_LABELS).map(([k, v]) => `<option value="${k}" ${(f.dim || "item") === k ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></label>
      <div class="cc-filter-actions"><button class="button" type="submit">عرض</button></div></form>`;
    if (!r) return `${form}<p class="muted">${st.loading ? "جارٍ التحميل…" : "لا بيانات بعد."}</p>`;
    const t = r.totals;
    const statusBox = `<div class="${r.final ? "cc-note" : "cc-warning"}"><strong>${esc(r.statusLabel)}</strong>${r.final ? "" : " — الأرقام أدناه إرشادية وليست نهائية."}
      ${st.truncated ? " عدد الحقائق تجاوز الحد المعروض؛ ضيّق الفترة." : ""}${st.observedAt ? ` آخر قراءة من الإداري: ${esc(String(st.observedAt).replace("T", " ").slice(0, 16))}.` : ""}</div>`;
    const cards = `<div class="cc-cards">
      ${card("المبيعات الإجمالية", usd(t.salesGrossUsd), `حسم ${usd(t.discountUsd)} · مرتجع ${usd(t.returnsUsd)}`)}
      ${card("صافي المبيعات", usd(t.netSalesUsd))}
      ${card("كلفة البضاعة المباعة", t.cogsUsd === null ? "ناقصة" : usd(t.cogsUsd), t.missingCostLines ? `${t.missingCostLines} سطر بلا كلفة` : "كلفة وقت البيع")}
      ${card("الربح الإجمالي", t.grossProfitUsd === null ? "—" : usd(t.grossProfitUsd), r.final ? "مؤكد" : "غير نهائي")}
      ${card("الهامش", pct(t.marginPct), `متوسط هامش المواد ${pct(t.averageItemMarginPct)}`)}
      ${card("صافي الربح (بعد المصاريف)", r.net ? usd(r.net.netProfitUsd) : "—", r.net ? `مصاريف ${usd(r.net.expensesUsd)} · تسويات يدوية ${usd(r.net.journalExtrasUsd - r.net.journalDiscountsUsd)}` : "يتطلب مطابقة كل الأيام مع تقرير الإداري")}
    </div>`;
    const vi = r.violationsImpact;
    const viBox = `<p class="muted">أثر مخالفات البيع المؤكدة على الربح: ${usd(vi.lostProfitUsd)} (${fmt(vi.count, 0)} بند)${vi.grossProfitIfCompliantUsd === null ? "" : ` — الربح لو بيع بالسعر المعتمد ${usd(vi.grossProfitIfCompliantUsd)}`}.</p>`;
    const dim = f.dim || "item";
    const table = `<h3 class="cc-subtitle">حسب ${esc(DIM_LABELS[dim])}</h3><div class="cc-table-wrap"><table class="cc-table">
      <thead><tr><th>${esc(DIM_LABELS[dim])}</th><th>إجمالي</th><th>حسم</th><th>مرتجع</th><th>صافٍ</th><th>الكلفة</th><th>الربح</th><th>الهامش</th><th>بلا كلفة</th></tr></thead>
      <tbody>${profitRows(r.dims[dim] || []) || '<tr><td colspan="9" class="muted">لا بيانات في الفترة.</td></tr>'}</tbody></table></div>`;
    const cust = r.customers;
    const custBox = `<div class="cc-dims">
      <div class="cc-dim"><h4>ربح عالٍ والتزام جيد بالسداد</h4><ul>${cust.goodPayers.slice(0, 10).map((p) => `<li>${esc(p.label)} — ${usd(p.grossProfitUsd)} · التزام ${fmt(p.keepRate * 100, 0)}%</li>`).join("") || '<li class="muted">لا يكفي سجل التعهدات للحكم</li>'}</ul></div>
      <div class="cc-dim"><h4>ربح منخفض وذمم عالية (حسابات الدولار)</h4><ul>${cust.lowProfitHighReceivables.slice(0, 10).map((p) => `<li>${esc(p.label)} — ربح ${usd(p.grossProfitUsd)} · ذمة ${usd(p.receivableUsd)}</li>`).join("") || '<li class="muted">لا شيء</li>'}</ul></div>
    </div>`;
    const rec = `<details class="cc-exceptions"><summary>المطابقة اليومية مع تقرير الربح في الإداري (${r.reconciliation.length} يوماً)</summary><div class="cc-table-wrap"><table class="cc-table">
      <thead><tr><th>اليوم</th><th>الحالة</th><th>إجمالي البيع</th><th>الكلفة</th><th>الفروق</th></tr></thead>
      <tbody>${r.reconciliation.map((d) => `<tr><td>${esc(d.day)}</td><td>${esc({ confirmed: "مطابق", mismatch: "فرق", unreconciled: "بلا تقرير", incomplete: "ناقص" }[d.status] || d.status)}</td>
        <td>${usd(d.ours.salesGrossUsd)}</td><td>${usd(d.ours.salesCogsUsd)}</td><td>${esc((d.diffs || []).map((x) => `${x.field}: ${fmt(x.ours)} مقابل ${x.theirs === null ? "—" : fmt(x.theirs)}`).join("؛ ") || d.reason || "")}</td></tr>`).join("")}</tbody></table></div></details>`;
    return `${form}${statusBox}${cards}${viBox}${table}${matrixBox("مصفوفة المواد", r.matrix.items)}${matrixBox("مصفوفة الزبائن", r.matrix.customers)}${custBox}${rec}`;
  }

  async function loadProfit(ctx) {
    const st = ctx.state;
    const pf = window.ozkControlProfitability;
    const core = window.ozkControlCore;
    try {
      if (!pf || !core) throw new Error("محرك الربحية غير محمّل.");
      const today = core.damascusDay(new Date().toISOString());
      st.filters = st.filters || { from: `${today.slice(0, 8)}01`, to: today, dim: "item" };
      if (ctx.form && ctx.form.dataset.ccForm === "tab:profit-filters") {
        const v = formValues(ctx.form);
        const dimOnly = v.from === st.filters.from && v.to === st.filters.to && st.result;
        st.filters = { from: v.from || st.filters.from, to: v.to || st.filters.to, dim: v.dim || "item" };
        if (dimOnly) { ctx.render(); return; }
      }
      st.loading = true;
      ctx.render();
      const [data, promises, sales] = await Promise.all([
        ctx.rpc("control_profit_data", { p_from: st.filters.from, p_to: st.filters.to }),
        ctx.rpc("control_promises_data", {}).catch(() => null),
        ctx.rpc("control_sales_summary", { p_filters: { fromDay: st.filters.from, toDay: st.filters.to } }).catch(() => null)
      ]);
      const evaluated = promises && window.ozkControlCollections ? window.ozkControlCollections.evaluate({ installments: promises.installments || [], receipts: promises.receipts || [], today }) : null;
      const violations = (sales?.dims?.party || []).map((p) => ({ partyId: p.key, impactUsd: Number(p.confirmedImpactUsd) || 0, classification: "confirmed" }));
      st.result = pf.analyze(data?.facts || [], {
        from: st.filters.from, to: st.filters.to, reports: data?.reports || [],
        customers: evaluated && evaluated.ok ? evaluated.customers : [], receivables: data?.receivables || [], violations
      });
      st.truncated = Boolean(data?.truncated);
      st.observedAt = data?.observedAt || null;
      st.error = "";
    } catch (error) {
      st.error = ctx.friendlyError(error, "56");
    } finally {
      st.loading = false;
    }
    ctx.render();
  }

  view.registerTab("profit", renderProfit, loadProfit);

  // --------------------------------------------------------------------------
  // التكامل: الصورة الموحّدة — أولويات كل المشاريع في قائمة واحدة بلا تكرار، والزبون من كل الزوايا،
  // والسيولة مقابل المشتريات. عرض فقط: لا إرسال ولا تغيير حالة في الطابور.
  // --------------------------------------------------------------------------
  const FEED_STATUS = { pending: "معلّقة", sent: "مرسلة", suppressed: "مخمدة", all: "الكل" };

  function overviewStatusCards(st, ig) {
    const s = st.status || {};
    return `<div class="cc-cards">${ig.DOMAINS.filter((d) => d !== "integration").map((d) => {
      const x = s[d] || { available: false, complete: false, note: "" };
      const value = !x.available ? "غير متاح" : x.complete ? "مكتمل" : "ناقص";
      const q = st.feedSummary && st.feedSummary[d];
      return card(ig.DOMAIN_LABELS[d], esc(value), [x.note, q ? `معلّق ${q.pending} (عالٍ ${q.highPending})` : ""].filter(Boolean).join(" · "));
    }).join("")}</div>`;
  }

  function renderOverview(ctx) {
    const st = ctx.state;
    const ig = window.ozkControlIntegration;
    if (st.error) return `<p class="cc-warning">${esc(st.error)}</p>`;
    if (!ig) return `<p class="cc-warning">محرك التكامل غير محمّل.</p>`;
    if (!st.loaded) return `<p class="muted">${st.loading ? "جارٍ تجميع المشاريع…" : "لا بيانات بعد."}</p>`;
    const sending = st.feed ? (st.feed.alertsEnabled ? `<p class="cc-note">الإرسال إلى تيليغرام مفعّل (الحد الأدنى ${esc(st.feed.minSeverity)}).</p>` : `<p class="cc-note">الإرسال إلى تيليغرام مطفأ: التنبيهات تتجمع في الطابور ولا يُرسل شيء.</p>`) : "";
    const pr = (st.priorities || []).slice(0, 40).map((p) => `<tr><td>${ctx.severityBadge(p.severity)}</td><td>${esc(ig.DOMAIN_LABELS[p.domain] || p.domain)}</td>
      <td class="cc-desc" dir="auto">${esc(p.title)}${p.body ? `<br><span class="muted">${esc(p.body)}</span>` : ""}</td>
      <td>${p.sources.includes("queue") ? "في الطابور" : ""}${p.sources.length > 1 ? " + " : ""}${p.sources.includes("live") ? "محسوب الآن" : ""}</td></tr>`).join("");
    const priorities = `<h3 class="cc-subtitle">الأولويات الموحّدة (${(st.priorities || []).length})</h3><div class="cc-table-wrap"><table class="cc-table">
      <thead><tr><th>الخطورة</th><th>المشروع</th><th>البند</th><th>المصدر</th></tr></thead>
      <tbody>${pr || '<tr><td colspan="4" class="muted">لا أولويات مفتوحة.</td></tr>'}</tbody></table></div>`;
    const cashLine = st.cash ? `<h3 class="cc-subtitle">السيولة مقابل المشتريات</h3><div class="cc-cards">${Object.values(st.cash.currencies || {}).map((c) => {
      const b7 = c.horizons[7] && c.horizons[7].base;
      const b30 = c.horizons[30] && c.horizons[30].base;
      const sym = c.currency === "SYP" ? "SYP" : "USD";
      return card(`${sym === "SYP" ? "ليرة" : "دولار"}: القدرة على الشراء (30 يوماً)`, b30 ? money(b30.purchaseCapacity, sym) : "—",
        [b7 && b7.firstShortage ? `عجز من ${b7.firstShortage}` : "", b30 ? `أدنى رصيد ${money(b30.minBalance, sym)}` : "", st.cash.complete ? "" : "توقع ناقص"].filter(Boolean).join(" · "));
    }).join("")}</div>` : "";
    const cust = (st.customers || []).filter((r) => r.flags.length).slice(0, 25).map((r) => `<tr><td dir="auto">${esc(r.label)}</td>
      <td>${usd(r.netSalesUsd)}</td><td>${r.grossProfitUsd === null ? "ناقص" : usd(r.grossProfitUsd)}</td><td>${r.keepRate === null ? "—" : `${fmt(r.keepRate * 100, 0)}%`}</td>
      <td>${r.receivableUsd === null ? "—" : usd(r.receivableUsd)}</td><td>${r.violationImpactUsd ? usd(r.violationImpactUsd) : "—"}</td>
      <td class="cc-desc">${r.flags.map((f) => esc(ig.FLAG_LABELS[f] || f)).join("، ")}</td></tr>`).join("");
    const customers = `<h3 class="cc-subtitle">الزبون من كل الزوايا (آخر 30 يوماً)</h3><p class="muted">ربح × التزام بالتعهدات × ذمة الدولار × أثر المخالفات المؤكدة. إشارات للقرار فقط: لا يتغيّر أي حد ائتماني أو رصيد.</p>
      <div class="cc-table-wrap"><table class="cc-table"><thead><tr><th>الزبون</th><th>صافي المبيعات</th><th>الربح</th><th>الالتزام</th><th>الذمة $</th><th>أثر المخالفات</th><th>الإشارات</th></tr></thead>
      <tbody>${cust || '<tr><td colspan="7" class="muted">لا إشارات.</td></tr>'}</tbody></table></div>`;
    const feedRows = ((st.feed && st.feed.rows) || []).slice(0, 100).map((r) => `<tr><td>${ctx.severityBadge(r.severity)}</td><td>${esc(ig.DOMAIN_LABELS[r.domain] || r.domain)}</td>
      <td class="cc-desc" dir="auto">${esc(r.title)}</td><td>${esc(FEED_STATUS[r.status] || r.status)}</td><td>${ctx.dateTime(r.created_at)}</td></tr>`).join("");
    const feed = `<details class="cc-exceptions" ${st.feedOpen ? "open" : ""}><summary>طابور التنبيهات الموحّد</summary>
      <form class="cc-filters" data-cc-form="tab:overview-feed"><label>الحالة<select name="status">${Object.entries(FEED_STATUS).map(([k, v]) => `<option value="${k}" ${st.feedStatus === k ? "selected" : ""}>${esc(v)}</option>`).join("")}</select></label>
      <div class="cc-filter-actions"><button class="button" type="submit">عرض</button></div></form>
      ${st.feedError ? `<p class="cc-warning">${esc(st.feedError)}</p>` : `<div class="cc-table-wrap"><table class="cc-table"><thead><tr><th>الخطورة</th><th>المشروع</th><th>التنبيه</th><th>الحالة</th><th>أُنشئ</th></tr></thead>
      <tbody>${feedRows || '<tr><td colspan="5" class="muted">الطابور فارغ.</td></tr>'}</tbody></table></div>`}</details>`;
    return `${overviewStatusCards(st, ig)}${sending}${priorities}${cashLine}${customers}${feed}`;
  }

  async function loadOverview(ctx) {
    const st = ctx.state;
    const ig = window.ozkControlIntegration;
    const core = window.ozkControlCore;
    const cc = window.ozkControlCollections;
    const cf = window.ozkControlCashForecast;
    const pf = window.ozkControlProfitability;
    try {
      if (!ig || !core || !cc || !cf || !pf) throw new Error("محركات المنظومة غير محمّلة.");
      st.feedStatus = st.feedStatus || "pending";
      if (ctx.form && ctx.form.dataset.ccForm === "tab:overview-feed") {
        st.feedStatus = formValues(ctx.form).status || "pending";
        st.feedOpen = true;
      }
      st.loading = true;
      ctx.render();
      const today = core.damascusDay(new Date().toISOString());
      const period = { from: core.addDays(today, -29), to: today };
      const settle = (p) => p.then((v) => ({ ok: true, v }), (error) => ({ ok: false, error }));
      const [settings, feed, promises, cashData, profitData, sales] = await Promise.all([
        settle(ctx.rpc("control_settings_get", {})),
        settle(ctx.rpc("control_alerts_feed", { p_status: st.feedStatus, p_limit: 500 })),
        settle(ctx.rpc("control_promises_data", {})),
        settle(ctx.rpc("control_cash_data", {})),
        settle(ctx.rpc("control_profit_data", { p_from: period.from, p_to: period.to })),
        settle(ctx.rpc("control_sales_summary", { p_filters: { fromDay: period.from, toDay: period.to } }))
      ]);
      const evaluated = promises.ok ? cc.evaluate({ installments: promises.v?.installments || [], receipts: promises.v?.receipts || [], today }) : null;
      let cash = null;
      if (cashData.ok) {
        const tmp = { data: cashData.v || {}, promises: promises.ok ? promises.v : null };
        computeCash(tmp);
        cash = tmp.result;
      }
      const violations = sales.ok ? (sales.v?.dims?.party || []) : [];
      const profit = profitData.ok ? pf.analyze(profitData.v?.facts || [], {
        from: period.from, to: period.to, reports: profitData.v?.reports || [],
        customers: evaluated && evaluated.ok ? evaluated.customers : [], receivables: profitData.v?.receivables || [],
        violations: violations.map((p) => ({ partyId: p.key, impactUsd: Number(p.confirmedImpactUsd) || 0, classification: "confirmed" }))
      }) : null;
      st.feed = feed.ok ? feed.v : null;
      st.feedError = feed.ok ? "" : ctx.friendlyError(feed.error, "57");
      st.feedSummary = feed.ok ? ig.feedSummary(feed.v?.counts || []) : null;
      st.cash = cash;
      st.priorities = ig.priorities({
        outbox: feed.ok && st.feedStatus !== "sent" && st.feedStatus !== "suppressed" ? feed.v?.rows || [] : [],
        computed: { promises: evaluated && evaluated.ok ? cc.reminderAlerts(evaluated) : [], cash: cash && cash.complete ? cf.alerts(cash) : [] },
        profit, sales: sales.ok ? sales.v : null, period
      });
      st.customers = ig.customer360({ profitParties: profit ? profit.dims.party : [], customers: evaluated && evaluated.ok ? evaluated.customers : [],
        violations, receivables: profitData.ok ? profitData.v?.receivables || [] : [] });
      const err = (r, m) => (r.ok ? "" : ctx.friendlyError(r.error, m));
      st.status = ig.domainStatus({
        audit: { ok: settings.ok, error: err(settings, "52") },
        sales: { ok: sales.ok, error: err(sales, "53") },
        promises: { ok: promises.ok, needsReview: evaluated && evaluated.ok ? evaluated.priorities.needsReview.length : 0, error: err(promises, "54") },
        cash: { ok: cashData.ok, complete: Boolean(cash && cash.complete), error: err(cashData, "55") },
        profit: { ok: profitData.ok, final: Boolean(profit && profit.final), statusLabel: profit ? profit.statusLabel : "", error: err(profitData, "56") }
      });
      st.loaded = true;
      st.error = settings.ok ? "" : ctx.friendlyError(settings.error, "52");
    } catch (error) {
      st.error = ctx.friendlyError(error, "57");
    } finally {
      st.loading = false;
    }
    ctx.render();
  }

  view.registerTab("overview", renderOverview, loadOverview);

  window.ozkControlCenterTabs = Object.freeze({ esc, fmt, usd, card, formValues });
})();
