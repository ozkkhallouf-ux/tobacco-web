// ============================================================================
// تبويبات الانتقال السنوي داخل صفحة ربط السنتين (src/fiscal-link-panel.js)، للمالك وحده:
//   تسوية الأرصدة الافتتاحية، تقرير الديون الميتة، وفروقات الجرد السنوي.
//
// قرارات ومعاينة فقط عبر دوال الهجرة 76. لا يُكتب شيء في الإداري، ولا تغيّر مدة التوقف قراراً من تلقائها، ولا يُحسب شطب
// دفعةً. المبالغ المحفوظة بعملة 2026؛ الليرة تُعرض للسنة الجديدة مقسومة على syp_divisor. الدولار والليرة لا يُجمعان أبداً.
// التوثيق: docs/ai/topics/fiscal-year-links.md
// ============================================================================
(function () {
  "use strict";

  const ACTIONS = { carry_full: "ترحيل كامل", carry_adjusted: "ترحيل معدّل أو صفري", close: "إنهاء التعامل وتصفير", hold: "معلّق للمراجعة" };
  const KINDS = { dead_debt: "شطب دين ميت", difference: "تسوية فرق حساب", waive_credit: "تنازل عن رصيد دائن" };
  const IDLE = [30, 60, 90, 180, 365];
  const DAY = 86400000;
  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch]));
  const num = (v, d = 2) => Number(v).toLocaleString("en-US", { maximumFractionDigits: d });
  const known = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
  const round = (v, d = 4) => { const n = Math.round(Number(v) * 10 ** d) / 10 ** d; return n === 0 ? 0 : n; };
  const norm = (v) => String(v || "").replace(/[\u064b-\u0652\u0640]/g, "").replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").replace(/\s+/g, " ").trim().toLowerCase();
  const CUR = { USD: "$", SYP: "ل.س" };

  // ---------------------------------------------------------------- التسوية: نموذج نقي
  // رصيد موجب = لنا عليه، وسالب = له علينا.
  function settlementRows(data, book, today = new Date().toISOString().slice(0, 10)) {
    const target = new Map();
    for (const l of data.links || []) if (l.relation === "one_to_one") for (const c of l.from_cards) target.set(`${l.entity}|${c.seq}`, l.to_cards[0]);
    const decisions = new Map((book.decisions || []).map((d) => [`${d.entity}|${d.seq}`, d]));
    const days = (d) => (d ? Math.max(0, Math.round((Date.parse(today) - Date.parse(d)) / DAY)) : null);
    return (data.cards || []).filter((c) => c.year === data.from_year && (c.entity === "party" || c.entity === "account") && c.nature === "balance").map((c) => {
      const key = `${c.entity}|${c.seq}`, a = c.activity || {}, d = decisions.get(key) || null;
      const balance = known(c.balance) ? Number(c.balance) : null;
      let status = "none";
      if (d) status = d.action === "hold" ? "hold" : balance !== Number(d.original) || c.currency !== d.currency || c.missing ? "changed" : d.approved_at ? "approved" : "saved";
      return {
        key, entity: c.entity, seq: c.seq, name: c.name, code: c.code, grp: c.grp, currency: c.currency, balance, missing: c.missing === true, decision: d, status, target: target.get(key) || null,
        lastPayment: a.last_payment || null, lastPaymentAmount: known(a.last_payment_amount) ? Number(a.last_payment_amount) : null, lastPaymentCurrency: a.last_payment_currency || null,
        lastInvoice: a.last_invoice || null, lastMove: a.last_move || null, since: a.since || null,
        // بلا دفعة في السجل كله: المدة غير معروفة وأطول من عمر السجل، فتدخل كل فترات الديون الميتة بعبارة صريحة.
        payIdle: days(a.last_payment), neverPaid: !a.last_payment && Boolean(a.since), moveIdle: days(a.last_move),
        needsLink: Boolean(d) && (d.action === "carry_full" || d.action === "carry_adjusted") && !target.get(key),
      };
    });
  }

  // أكبر رصيد أولاً، والعملتان منفصلتان.
  const byBalance = (a, b) => String(b.currency).localeCompare(String(a.currency)) * -1 || Math.abs(b.balance || 0) - Math.abs(a.balance || 0);
  const isCustomer = (r) => r.entity === "party" && /زبائن|زبون/.test(r.grp || "");

  function deadDebts(rows, minDays) {
    return rows.filter((r) => isCustomer(r) && r.balance > 0 && r.status !== "approved" && (r.neverPaid || (r.payIdle !== null && r.payIdle > minDays)));
  }

  // النوع المسموح لتغيير رصيد: القاعدة نفسها في الخادم (kind_does_not_match).
  function kindsFor(balance, opening) {
    if (opening === balance) return [];
    if (balance > 0 && opening >= 0 && opening < balance) return ["dead_debt", "difference"];
    if (balance < 0 && opening <= 0 && opening > balance) return ["waive_credit", "difference"];
    return ["difference"];
  }

  // قرار المالك على صفوف محددة ⇒ عناصر الخادم والمجاميع التي يراها قبل التأكيد. خطأ نصّي ⇒ لا إرسال.
  function plan(rows, form) {
    if (!rows.length) return { error: "حدّد زبوناً أو حساباً واحداً على الأقل." };
    if (!form.action) return { error: "اختر القرار." };
    const items = [], totals = {}, reason = String(form.reason || "").trim();
    for (const r of rows) {
      const base = { entity: r.entity, seq: r.seq, action: form.action, balance: r.balance };
      if (form.action === "clear") { if (r.decision) items.push(base); continue; }
      if (form.action === "hold") {
        items.push({ ...base, ...(reason ? { reason } : {}) });
        if (CUR[r.currency]) { const t = totals[r.currency] || (totals[r.currency] = { count: 0, original: 0, settlement: 0, opening: 0 }); t.count += 1; t.original = round(t.original + (r.balance || 0)); }
        continue;
      }
      if (r.balance === null || !CUR[r.currency]) return { error: `رصيد «${r.name}» غير معروف، فلا يُحفظ له إلا «معلّق».` };
      let opening = form.action === "carry_full" ? r.balance : 0;
      if (form.action === "carry_adjusted") {
        const v = String(form.opening ?? "").trim();
        if (!/^\d+(\.\d+)?$/.test(v)) return { error: "اكتب الرصيد الافتتاحي المعدّل، أو صفراً." };
        if (rows.length > 1 && Number(v) !== 0) return { error: "المبلغ المعدّل يُكتب لحساب واحد. لعدة حسابات اكتب صفراً." };
        opening = round(Number(v) * (r.currency === "SYP" ? form.divisor : 1) * (r.balance < 0 ? -1 : 1));
        if (opening === r.balance) return { error: `الافتتاحي يساوي رصيد «${r.name}» نفسه. اختر «ترحيل كامل».` };
      }
      const item = { ...base, ...(form.action === "carry_adjusted" ? { opening } : {}) };
      if (opening !== r.balance) {
        const allowed = kindsFor(r.balance, opening);
        // قائمة فيها مدين ودائن معاً: «شطب» للمدين و«تنازل» للدائن، كلٌّ باسمه.
        const kind = form.kind === "difference" ? "difference" : allowed.find((k) => k !== "difference");
        if (!form.kind) return { error: "اختر نوع التسوية." };
        if (!kind) return { error: `الافتتاحي المكتوب يزيد رصيد «${r.name}»، فنوعه «تسوية فرق حساب».` };
        if (!reason) return { error: "اكتب سبب التسوية." };
        Object.assign(item, { kind, reason });
      } else if (reason) item.reason = reason;
      items.push(item);
      const t = totals[r.currency] || (totals[r.currency] = { count: 0, original: 0, settlement: 0, opening: 0 });
      t.count += 1; t.original = round(t.original + r.balance); t.settlement = round(t.settlement + r.balance - opening); t.opening = round(t.opening + opening);
    }
    if (!items.length) return { error: "لا قرار محفوظ على المحدَّد." };
    return { items, totals, expected: expectedOf(totals) };
  }
  const expectedOf = (totals) => Object.fromEntries(Object.entries(totals).map(([c, t]) => [c, { count: t.count, settlement: t.settlement, opening: t.opening }]));

  function approvalPlan(rows) {
    const ready = rows.filter((r) => r.status === "saved");
    if (!ready.length) return { error: "الاعتماد النهائي لقرار محفوظ لم يتغيّر رصيده. احفظ القرار أولاً." };
    if (ready.length !== rows.length) return { error: `${rows.length - ready.length} من المحدَّد بلا قرار محفوظ، أو معلّق، أو معتمد، أو تغيّر رصيده. أزله من التحديد.` };
    const unlinked = ready.filter((r) => r.needsLink);
    if (unlinked.length) return { error: `${unlinked.length} من المحدَّد يحتاج ربط بطاقته في السنة الجديدة قبل اعتماد ترحيله، أولها «${unlinked[0].name}».` };
    const totals = {};
    for (const r of ready) {
      const t = totals[r.currency] || (totals[r.currency] = { count: 0, original: 0, settlement: 0, opening: 0 });
      t.count += 1; t.original = round(t.original + r.balance); t.settlement = round(t.settlement + Number(r.decision.settlement)); t.opening = round(t.opening + Number(r.decision.opening));
    }
    return { items: ready.map((r) => ({ entity: r.entity, seq: r.seq })), totals, expected: expectedOf(totals) };
  }

  // مجاميع لكل عملة ولكل جهة (لنا / علينا) وحدها. القرار الذي تغيّر رصيده يُحسب بلا قرار حتى يُعاد.
  function summary(rows) {
    const side = () => ({ original: 0, dead: 0, deadApproved: 0, other: 0, otherApproved: 0, carry: 0, open: 0 });
    const out = { USD: { debit: side(), credit: side() }, SYP: { debit: side(), credit: side() }, zeroed: 0, carried: 0, hold: 0, undecided: 0, unknown: 0 };
    for (const r of rows) {
      const live = r.status === "saved" || r.status === "approved";
      if (r.status === "hold") out.hold += 1; else if (!live && r.balance !== 0) out.undecided += 1;
      if (live) out[Number(r.decision.opening) === 0 ? "zeroed" : "carried"] += 1;
      if (r.balance === null || !out[r.currency]) { out.unknown += 1; continue; }
      const s = out[r.currency][r.balance < 0 ? "credit" : "debit"], abs = Math.abs(r.balance);
      s.original = round(s.original + abs);
      if (!live) { s.open = round(s.open + abs); continue; }
      const cut = round(abs - Math.abs(Number(r.decision.opening))), k = r.decision.kind === "dead_debt" ? "dead" : "other";
      if (cut !== 0) { s[k] = round(s[k] + cut); if (r.status === "approved") s[`${k}Approved`] = round(s[`${k}Approved`] + cut); }
      s.carry = round(s.carry + Math.abs(Number(r.decision.opening)));
    }
    return out;
  }

  // ---------------------------------------------------------------- فروقات الجرد: نموذج نقي
  // المواد المرتبطة ربطاً معتمداً وحدها، بالوحدة الأولى (الربط يشترط تطابقها)، وكل المستودعات مجموعة: النقل بينها ليس نقصاً.
  const storeText = (snapshot, row) => Object.entries(row.stores || {}).filter(([, q]) => Number(q) !== 0).map(([id, q]) => `${((snapshot.stores || []).find((s) => String(s.num) === id) || {}).name || `مستودع ${id}`}: ${num(q, 3)}`).join("، ");
  function countReport(data, stock) {
    const a = stock && stock[data.from_year], b = stock && stock[data.to_year];
    const out = { from: a || null, to: b || null, shortage: [], surplus: [], match: [], stopped: [], unlinkedOld: 0, unlinkedNew: 0, noCost: 0, totals: { shortage: 0, surplus: 0, net: 0 } };
    if (!a || !b) return out;
    const old = new Map(a.rows.map((r) => [String(r.seq), r])), fresh = new Map(b.rows.map((r) => [String(r.seq), r])), usedOld = new Set(), usedNew = new Set();
    for (const l of data.links || []) {
      // مادة أوقفها المالك: رصيدها الدفتري للمراجعة وحده، خارج الفروقات ومجاميعها، بلا شطب.
      if (l.entity === "item" && l.relation === "retired") {
        const x = old.get(String(l.from_cards[0].seq)), cost = x && Number(x.cost) > 0 ? Number(x.cost) : null;
        if (!x) continue;
        usedOld.add(x);
        const book = Number(x.qty);
        if (book !== 0) out.stopped.push({ name: x.name, code: x.code || "", unit: x.unit, unit2: x.unit2, factor: Number(x.factor) > 0 ? Number(x.factor) : null, book, stores: storeText(a, x), cost, value: cost === null ? null : round(book * cost, 2) });
        continue;
      }
      if (l.entity !== "item" || l.relation !== "one_to_one") continue;
      const x = old.get(String(l.from_cards[0].seq)), y = fresh.get(String(l.to_cards[0].seq));
      if (!x || !y) continue;
      usedOld.add(x); usedNew.add(y);
      const book = Number(x.qty), counted = Number(y.qty), diff = round(counted - book, 3), cost = Number(x.cost) > 0 ? Number(x.cost) : null;
      if (book === 0 && counted === 0) continue;
      const row = {
        name: y.name, oldName: x.name, unit: y.unit || x.unit, unit2: y.unit2 || x.unit2, factor: Number(y.factor) > 0 ? Number(y.factor) : Number(x.factor) > 0 ? Number(x.factor) : null,
        book, counted, diff, surplus: diff > 0 ? diff : 0, shortage: diff < 0 ? -diff : 0, cost, value: cost === null ? null : round(diff * cost, 2), percent: book > 0 ? round((diff / book) * 100, 1) : null,
      };
      out[diff > 0 ? "surplus" : diff < 0 ? "shortage" : "match"].push(row);
      if (diff !== 0 && cost === null) out.noCost += 1;
    }
    out.unlinkedOld = a.rows.filter((r) => Number(r.qty) !== 0 && !usedOld.has(r)).length;
    out.unlinkedNew = b.rows.filter((r) => Number(r.qty) !== 0 && !usedNew.has(r)).length;
    const top = (p, q) => Math.abs(q.value || 0) - Math.abs(p.value || 0) || Math.abs(q.diff) - Math.abs(p.diff);
    out.shortage.sort(top); out.surplus.sort(top); out.stopped.sort((p, q) => Math.abs(q.value || 0) - Math.abs(p.value || 0)); out.match.sort((p, q) => p.name.localeCompare(q.name, "ar"));
    out.totals.shortage = round(out.shortage.reduce((s, r) => s - (r.value || 0), 0), 2);
    out.totals.surplus = round(out.surplus.reduce((s, r) => s + (r.value || 0), 0), 2);
    out.totals.net = round(out.totals.surplus - out.totals.shortage, 2);
    return out;
  }

  // ---------------------------------------------------------------- العرض
  const cash = (v, c, tail = "") => `<bdi${c === "USD" ? ' dir="ltr"' : ""}>${num(v)} ${CUR[c] || ""}${tail}</bdi>`;
  const money = (v, c) => cash(Math.abs(v), c);
  const sided = (v, c) => (v === null ? "غير معروف" : v === 0 ? "صفر" : `${v > 0 ? "لنا" : "له"} ${money(v, c)}`);
  const newMoney = (v, c, div) => sided(c === "SYP" ? round(v / div) : v, c);
  const STATUS = { none: ["n", "بلا قرار"], hold: ["y", "معلّق"], saved: ["y", "قرار محفوظ"], approved: ["g", "معتمد نهائياً"], changed: ["r", "تغيّر الرصيد بعد القرار"] };
  const paidText = (r) => (r.lastPayment ? `<bdi>${esc(r.lastPayment)}</bdi><small>${r.lastPaymentAmount === null ? "" : money(r.lastPaymentAmount, r.lastPaymentCurrency)}</small>` : r.neverPaid ? `<small>لا دفعة منذ بداية السجل ${esc(r.since)}</small>` : "—");
  const visible = (rows, mode, ui) => (mode === "dead" ? deadDebts(rows, ui.idle) : rows.filter((r) => ui.all || r.balance !== 0 || r.decision))
    .filter((r) => (!ui.currency || r.currency === ui.currency) && (!ui.status || r.status === ui.status) && (!ui.grp || r.grp === ui.grp))
    .sort(mode === "dead" ? (a, b) => (a.currency === b.currency ? (b.payIdle ?? 1e9) - (a.payIdle ?? 1e9) || b.balance - a.balance : byBalance(a, b)) : byBalance);

  function rowHtml(r, ui, div) {
    const d = r.decision, badge = STATUS[r.status];
    return `<tr data-q="${esc(norm(`${r.name} ${r.code || ""} ${r.seq} ${r.target ? r.target.name : ""}`))}"><td><input type="checkbox" data-pickrow="${esc(r.key)}" aria-label="تحديد ${esc(r.name)}"${ui.picked.has(r.key) ? " checked" : ""}></td>`
      + `<td data-l="الحساب القديم">${esc(r.name)}<small>${[r.code ? `رمز <bdi>${esc(r.code)}</bdi>` : "", esc(r.grp || "")].filter(Boolean).join(" · ")}</small></td><td data-l="المقابل في السنة الجديدة">${r.target ? esc(r.target.name) : d && d.action === "close" ? `<small>لا يحتاج بطاقة</small>` : `<small>${r.needsLink ? "<b>يحتاج ربطاً</b>" : "غير مرتبط"}</small>`}</td>`
      + `<td data-l="الرصيد الختامي">${sided(r.balance, r.currency)}</td><td data-l="آخر دفعة">${paidText(r)}</td><td data-l="آخر فاتورة">${r.lastInvoice ? `<bdi>${esc(r.lastInvoice)}</bdi>` : "—"}</td><td data-l="توقف الحركة">${r.moveIdle === null ? "—" : `${r.moveIdle} يوم`}</td>`
      + `<td data-l="الافتتاحي المقترح">${d && known(d.opening) ? newMoney(Number(d.opening), d.currency, div) : "—"}</td><td data-l="قيمة التسوية">${d && Number(d.settlement) ? money(Number(d.settlement), d.currency) : "—"}</td>`
      + `<td data-l="السبب">${d && d.kind ? `${KINDS[d.kind]}<small>${esc(d.reason)}</small>` : d && d.reason ? `<small>${esc(d.reason)}</small>` : "—"}</td><td data-l="القرار"><span class="fl-b ${badge[0]}">${badge[1]}</span>${d ? `<small>${ACTIONS[d.action]}</small>` : ""}</td></tr>`;
  }

  function summaryHtml(s) {
    const cell = (c, side, k) => `<td data-l="${side === "debit" ? "لنا" : "علينا"} ${CUR[c]}"><bdi>${num(s[c][side][k])}</bdi></td>`;
    const line = (label, k) => `<tr><td>${label}</td>${cell("USD", "debit", k)}${cell("USD", "credit", k)}${cell("SYP", "debit", k)}${cell("SYP", "credit", k)}</tr>`;
    return `<table class="fs-sum"><thead><tr><th></th><th>دولار، لنا</th><th>دولار، علينا</th><th>ليرة 2026، لنا</th><th>ليرة 2026، علينا</th></tr></thead><tbody>${line("الأرصدة الأصلية", "original")}${line("شطب ديون ميتة (محفوظ)", "dead")}${line("منه معتمد نهائياً", "deadApproved")}${line("تسويات أخرى (محفوظ)", "other")}${line("منها معتمد نهائياً", "otherApproved")}${line("المتبقي للترحيل", "carry")}${line("بلا قرار أو معلّق", "open")}</tbody></table>`
      + `<p>حسابات مصفّرة <b>${s.zeroed}</b> · مرحّلة <b>${s.carried}</b> · معلّقة <b>${s.hold}</b> · بلا قرار وعليها رصيد <b>${s.undecided}</b>${s.unknown ? ` · رصيدها غير معروف <b>${s.unknown}</b>` : ""}</p>`;
  }

  const option = (v, text, now) => `<option value="${esc(v)}"${String(now) === String(v) ? " selected" : ""}>${esc(text)}</option>`;
  function confirmHtml(ui, div) {
    const p = ui.pending;
    if (!p) return "";
    const hold = p.fn === "plan" && p.items[0].action === "hold";
    const lines = Object.entries(p.totals).map(([c, t]) => `<tr><td>${c === "USD" ? "دولار" : "ليرة"}</td><td data-l="العدد">${t.count}</td><td data-l="الأرصدة الأصلية">${cash(t.original, c)}</td><td data-l="قيمة التسوية">${hold ? "بلا قرار" : cash(t.settlement, c)}</td><td data-l="يُرحَّل">${hold ? "بلا قرار" : cash(c === "SYP" ? t.opening / div : t.opening, c, c === "SYP" && div > 1 ? " جديدة" : "")}</td></tr>`).join("");
    return `<div class="fl-box" data-confirm><b>${p.fn === "approve" ? "اعتماد نهائي" : p.label}: ${p.items.length} حساب</b>${lines ? `<table><thead><tr><th>العملة</th><th>العدد</th><th>الأرصدة الأصلية (صافٍ)</th><th>قيمة التسوية</th><th>يُرحَّل إلى السنة الجديدة</th></tr></thead><tbody>${lines}</tbody></table>` : ""}`
      + `<small>${p.fn === "approve" ? "يثبّت القرار للتنفيذ من واجهة الإداري لاحقاً. لا يُنفَّذ أي قيد الآن." : "يُحفظ القرار للمراجعة. لا يُكتب شيء في الإداري، ولا يُسجَّل كدفعة، ويبقى تاريخ الحساب كاملاً."}</small><button type="button" class="p" data-fs="confirm">تأكيد</button><button type="button" data-fs="cancel">إلغاء</button></div>`;
  }

  function settleHtml(data, book, ui, mode) {
    const div = Number(data.syp_divisor) || 1, all = settlementRows(data, book), rows = visible(all, mode, ui), f = ui.form;
    const groups = [...new Set(all.map((r) => r.grp).filter(Boolean))].sort((a, b) => a.localeCompare(b, "ar"));
    const selects = `<select data-f="currency" aria-label="العملة">${option("", "كل العملات", ui.currency)}${option("USD", "دولار", ui.currency)}${option("SYP", "ليرة", ui.currency)}</select>`
      + `<select data-f="grp" aria-label="المجموعة">${option("", "كل المجموعات", ui.grp)}${groups.map((g) => option(g, g, ui.grp)).join("")}</select>`
      + `<select data-f="status" aria-label="حالة القرار">${option("", "كل الحالات", ui.status)}${Object.entries(STATUS).map(([k, v]) => option(k, v[1], ui.status)).join("")}</select>`
      + (mode === "dead" ? "" : `<label><input type="checkbox" data-f="all"${ui.all ? " checked" : ""}> إظهار الأرصدة الصفرية</label>`);
    const head = mode === "dead"
      ? `<p class="fl-m">زبائن عليهم رصيد لنا بلا دفعة في الفترة. المدة مؤشر للمراجعة وحدها، ولا تصفّر أي رصيد.</p><div class="fl-tabs">${IDLE.map((d) => `<button type="button" data-fs="idle" data-v="${d}" aria-selected="${ui.idle === d}">${d === 365 ? "أكثر من سنة" : `أكثر من ${d} يوم`}</button>`).join("")}</div>${deadTotals(rows)}`
      : summaryHtml(summary(all));
    return `${head}<div class="fs-bar">${selects}<button type="button" data-fs="excel">Excel</button><button type="button" data-fs="print">طباعة أو PDF</button></div>`
      + `<div class="fl-box fs-act"><b><span data-count>${ui.picked.size}</span> محدَّد</b><button type="button" data-fs="pickall">تحديد الظاهر</button><button type="button" data-fs="picknone">إلغاء التحديد</button>`
      + `<select data-g="action" aria-label="القرار">${option("", "القرار…", f.action)}${option("carry_full", "1. استمرار التعامل وترحيل كامل الرصيد", f.action)}${option("carry_adjusted", "2. استمرار التعامل وترحيل رصيد معدّل أو صفري", f.action)}${option("close", "3. إنهاء التعامل وتصفير الرصيد بلا بطاقة جديدة", f.action)}${option("hold", "4. تعليق القرار للمراجعة", f.action)}${option("clear", "محو القرار المحفوظ", f.action)}</select>`
      + `<input data-g="opening" inputmode="decimal" placeholder="الافتتاحي ${data.to_year}${div > 1 ? "، والليرة بالجديدة" : ""}" aria-label="الرصيد الافتتاحي المعدّل" value="${esc(f.opening)}"${f.action === "carry_adjusted" ? "" : " hidden"}>`
      + `<select data-g="kind" aria-label="نوع التسوية"${f.action === "close" || f.action === "carry_adjusted" ? "" : " hidden"}>${option("", "نوع التسوية…", f.kind)}${option("write_off", "شطب دين ميت، أو تنازل عن رصيد دائن", f.kind)}${option("difference", KINDS.difference, f.kind)}</select>`
      + `<input data-g="reason" placeholder="السبب" aria-label="سبب التسوية" value="${esc(f.reason)}"><button type="button" class="p" data-fs="plan">معاينة وحفظ</button><button type="button" data-fs="approve">اعتماد نهائي للمحدَّد</button></div>${confirmHtml(ui, div)}`
      + `<input type="search" data-filter placeholder="بحث بالاسم أو الرمز" aria-label="بحث في الجدول" value="${esc(ui.filter)}">`
      + (rows.length ? `<table class="fs-t"><thead><tr><th></th><th>الزبون أو الحساب القديم</th><th>المقابل في ${data.to_year}</th><th>الرصيد الختامي ${data.from_year}</th><th>آخر دفعة</th><th>آخر فاتورة</th><th>توقف الحركة</th><th>الافتتاحي المقترح ${data.to_year}</th><th>قيمة التسوية</th><th>سبب التسوية</th><th>حالة الاعتماد</th></tr></thead><tbody>${rows.map((r) => rowHtml(r, ui, div)).join("")}</tbody></table>` : `<p class="fl-m">لا حسابات ضمن هذا الاختيار.</p>`);
  }
  const deadTotals = (rows) => `<p>${["USD", "SYP"].map((c) => { const l = rows.filter((r) => r.currency === c); return `${c === "USD" ? "دولار" : "ليرة 2026"}: <b>${l.length}</b> زبون، <b>${cash(l.reduce((s, r) => s + r.balance, 0), c)}</b>`; }).join(" · ")}</p>`;

  const qtyText = (v, r) => (r.factor && r.unit2 ? `${num(v / r.factor)} ${esc(r.unit2)}<small>${num(v, 3)} ${esc(r.unit || "")}</small>` : `${num(v, 3)} ${esc(r.unit || "")}`);
  const SECTIONS = [["shortage", "نقص"], ["surplus", "زيادة"], ["match", "مطابقة تامة"]];
  function countTable(rows, title) {
    if (!rows.length) return `<h2>${title}: لا مواد</h2>`;
    return `<h2>${title}: ${rows.length}</h2><table class="fs-t"><thead><tr><th>المادة</th><th>الختامي الدفتري</th><th>الافتتاحي الفعلي</th><th>الزيادة</th><th>النقص</th><th>الكلفة الوسطية المرجعية</th><th>قيمة الفرق</th><th>نسبة الفرق</th><th>حالة المطابقة</th></tr></thead><tbody>${rows.map((r) => `<tr data-q="${esc(norm(`${r.name} ${r.oldName}`))}"><td data-l="المادة">${esc(r.name)}${r.oldName !== r.name ? `<small>كان: ${esc(r.oldName)}</small>` : ""}</td><td data-l="الختامي الدفتري">${qtyText(r.book, r)}</td><td data-l="الافتتاحي الفعلي">${qtyText(r.counted, r)}</td><td data-l="الزيادة">${r.surplus ? qtyText(r.surplus, r) : "—"}</td><td data-l="النقص">${r.shortage ? qtyText(r.shortage, r) : "—"}</td>`
      + `<td data-l="الكلفة المرجعية">${r.cost === null ? "غير معروفة" : `<bdi>${num(r.cost, 3)} $</bdi><small>لكل ${esc(r.unit || "وحدة")}</small>`}</td><td data-l="قيمة الفرق">${r.value === null ? "غير معروفة" : cash(r.value, "USD")}</td><td data-l="النسبة">${r.percent === null ? "—" : `<bdi dir="ltr">${num(r.percent, 1)}%</bdi>`}</td><td data-l="الحالة">${title}</td></tr>`).join("")}</tbody></table>`;
  }
  // العدّ الفعلي يُكتب باليد: المادة بلا بطاقة في السنة الجديدة فلا جرد لها في الإداري.
  function stoppedTable(rows) {
    if (!rows.length) return "";
    const total = round(rows.reduce((s, r) => s + (r.value || 0), 0), 2);
    return `<h2>مواد موقوفة نهائياً لها رصيد دفتري: ${rows.length}</h2><p class="fl-m">للمراجعة مقابل العدّ الفعلي، وليست ضمن الفروقات. لا تُنقل كمياتها، ولا يُسجَّل لها شطب. صافي قيمتها الدفترية ${cash(total, "USD")}.</p>`
      + `<table class="fs-t"><thead><tr><th>المادة</th><th>الرصيد الدفتري</th><th>المستودعات</th><th>الكلفة الوسطية المرجعية</th><th>القيمة الدفترية</th><th>العدّ الفعلي</th></tr></thead><tbody>${rows.map((r) => `<tr data-q="${esc(norm(`${r.name} ${r.code}`))}"><td data-l="المادة">${esc(r.name)}<small><bdi>${esc(r.code)}</bdi></small></td><td data-l="الرصيد الدفتري">${qtyText(r.book, r)}${r.book < 0 ? "<small>رصيد سالب</small>" : ""}</td><td data-l="المستودعات"><small>${esc(r.stores)}</small></td><td data-l="الكلفة المرجعية">${r.cost === null ? "غير معروفة" : `<bdi>${num(r.cost, 3)} $</bdi>`}</td><td data-l="القيمة الدفترية">${r.value === null ? "غير معروفة" : cash(r.value, "USD")}</td><td data-l="العدّ الفعلي"></td></tr>`).join("")}</tbody></table>`;
  }
  const at = (s) => (s ? new Date(s.taken_at).toLocaleString("en-GB", { timeZone: "Asia/Damascus", dateStyle: "short", timeStyle: "short" }) : "—");
  function countHead(rep, data) {
    const t = rep.totals, card = (l, v) => `<div class="fl-k">${l}<b><bdi dir="ltr">${v}</bdi></b></div>`;
    const final = rep.from && rep.from.final_at && rep.to && rep.to.final_at;
    return `<p class="fl-m">${final ? "اللقطتان مثبّتتان." : "أرقام أولية: الجرد لم يُثبَّت بعد."} دفتر ${data.from_year}: <bdi>${at(rep.from)}</bdi> · جرد ${data.to_year}: <bdi>${at(rep.to)}</bdi>. كل المستودعات مجموعة. للمراجعة فقط، بلا أي تسوية تلقائية.</p>`
      + `<div class="fl-cards">${card("قيمة النقص", `${num(t.shortage)} $`)}${card("قيمة الزيادة", `${num(t.surplus)} $`)}${card("صافي الفرق", `${num(t.net)} $`)}${card("مواد مطابقة", rep.match.length)}</div>`
      + `<p>${rep.unlinkedOld || rep.unlinkedNew ? `خارج المقارنة لأنها غير مرتبطة، وليست فروقات: <b>${rep.unlinkedOld}</b> مادة من ${data.from_year} و<b>${rep.unlinkedNew}</b> من ${data.to_year}. ` : ""}${rep.noCost ? `<b>${rep.noCost}</b> مادة فيها فرق بلا كلفة مرجعية، فقيمتها ليست ضمن المجموع.` : ""}</p>`;
  }
  function countHtml(data, book, ui) {
    const rep = countReport(data, book.stock);
    if (!rep.from || !rep.to) return `<p class="fl-m">لم تصل لقطة المخزون لإحدى السنتين بعد.</p>`;
    const fin = (y, s) => `<button type="button" data-fs="final" data-id="${esc(s.id)}" data-v="${s.final_at ? "" : "1"}">${s.final_at ? `إعادة فتح لقطة ${y}` : `تثبيت لقطة ${y}`}</button>`;
    return `${countHead(rep, data)}<div class="fs-bar">${fin(data.from_year, rep.from)}${fin(data.to_year, rep.to)}<button type="button" data-fs="excel">Excel</button><button type="button" data-fs="print">طباعة أو PDF</button></div>`
      + `<input type="search" data-filter placeholder="بحث باسم المادة" aria-label="بحث في الجدول" value="${esc(ui.filter)}">${SECTIONS.map(([k, t]) => countTable(rep[k], t)).join("")}${stoppedTable(rep.stopped)}`;
  }

  // ---------------------------------------------------------------- التصدير
  function settleSheet(rows, data) {
    const div = Number(data.syp_divisor) || 1;
    return [["الحساب القديم", "الرمز", "المجموعة", `المقابل في ${data.to_year}`, "العملة", `الرصيد الختامي ${data.from_year}`, "الجهة", "تاريخ آخر دفعة", "قيمة آخر دفعة", "آخر فاتورة", "أيام توقف الحركة", `الافتتاحي المقترح ${data.to_year}`, "قيمة التسوية", "نوع التسوية", "السبب", "القرار", "حالة الاعتماد"],
      ...rows.map((r) => { const d = r.decision || {}; return [r.name, r.code || "", r.grp || "", r.target ? r.target.name : "", r.currency || "", r.balance === null ? "غير معروف" : Math.abs(r.balance), r.balance > 0 ? "لنا" : r.balance < 0 ? "له" : "", r.lastPayment || (r.neverPaid ? `لا دفعة منذ ${r.since}` : ""), r.lastPaymentAmount ?? "", r.lastInvoice || "", r.moveIdle ?? "", known(d.opening) ? Math.abs(d.currency === "SYP" ? d.opening / div : d.opening) : "", known(d.settlement) ? Math.abs(d.settlement) : "", KINDS[d.kind] || "", d.reason || "", ACTIONS[d.action] || "", STATUS[r.status][1]]; })];
  }
  function countSheet(rep, data) {
    const head = ["المادة", `الاسم في ${data.from_year}`, "الوحدة", "الوحدة الثانية", "العامل", `الختامي الدفتري ${data.from_year}`, `الافتتاحي الفعلي ${data.to_year}`, "الزيادة", "النقص", "الكلفة الوسطية المرجعية $", "قيمة الفرق $", "نسبة الفرق %", "حالة المطابقة"];
    return [head, ...SECTIONS.flatMap(([k, t]) => rep[k].map((r) => [r.name, r.oldName, r.unit || "", r.unit2 || "", r.factor ?? "", r.book, r.counted, r.surplus, r.shortage, r.cost ?? "غير معروفة", r.value ?? "غير معروفة", r.percent ?? "", t])),
      [], ["إجمالي قيمة النقص $", rep.totals.shortage], ["إجمالي قيمة الزيادة $", rep.totals.surplus], ["صافي الفرق $", rep.totals.net], ["مواد غير مرتبطة خارج المقارنة", rep.unlinkedOld + rep.unlinkedNew],
      ...(rep.stopped.length ? [[], ["مواد موقوفة نهائياً لها رصيد دفتري (خارج الفروقات)"], ["المادة", "الرمز", "الوحدة", "الوحدة الثانية", "العامل", "الرصيد الدفتري", "الكلفة الوسطية المرجعية $", "القيمة الدفترية $", "المستودعات", "العدّ الفعلي"],
        ...rep.stopped.map((r) => [r.name, r.code, r.unit || "", r.unit2 || "", r.factor ?? "", r.book, r.cost ?? "غير معروفة", r.value ?? "غير معروفة", r.stores, ""])] : [])];
  }
  // خلية تبدأ بـ= أو + تبقى نصاً: aoa_to_sheet يكتب السلسلة نصاً لا معادلة.
  function excel(aoa, sheet, file) {
    if (!window.XLSX) return "مكتبة Excel لم تتحمّل بعد. حدّث الصفحة ثم جرّب.";
    const ws = window.XLSX.utils.aoa_to_sheet(aoa), wb = window.XLSX.utils.book_new();
    ws["!cols"] = aoa[0].map((_, i) => ({ wch: i === 0 ? 34 : 16 }));
    wb.Workbook = { Views: [{ RTL: true }] };
    window.XLSX.utils.book_append_sheet(wb, ws, sheet);
    window.XLSX.writeFile(wb, file);
    return "";
  }
  const PRINT_CSS = `:root{--ozk-font:Cairo,Tahoma,Arial,sans-serif}@page{size:A4 landscape;margin:9mm}*{box-sizing:border-box}body{font:11px/1.5 var(--ozk-font);color:#000;background:#fff;margin:0}h1{font-size:17px;margin:0 0 6px}h2{font-size:14px;margin:12px 0 4px}table{width:100%;border-collapse:collapse}th,td{border:1px solid #999;padding:3px 5px;text-align:right}th{background:#eee}thead{display:table-header-group}tr{break-inside:avoid}small{display:block;color:#444;font-size:9.5px}.fl-cards{display:flex;gap:18px}.fl-k b{display:block;font-size:14px}`;
  function printPage(title, body) {
    if (typeof window.printHtmlDocument !== "function") return "الطباعة غير متاحة الآن. حدّث الصفحة ثم جرّب.";
    window.printHtmlDocument(`<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><title>${esc(title)}</title><style>${PRINT_CSS}</style></head><body><h1>${esc(title)}</h1>${body}</body></html>`, { title });
    return "";
  }
  function settlePrint(rows, data) {
    const [head, ...body] = settleSheet(rows, data);
    return ["USD", "SYP"].map((c) => { const l = body.filter((r) => r[4] === c); return l.length ? `<h2>${c === "USD" ? "دولار" : "ليرة"}: ${l.length} حساب</h2><table><thead><tr>${head.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead><tbody>${l.map((r) => `<tr>${r.map((v) => `<td>${typeof v === "number" ? `<bdi>${num(v)}</bdi>` : esc(v)}</td>`).join("")}</tr>`).join("")}</tbody></table>` : ""; }).join("");
  }

  const CSS = `.fl .fs-bar,.fl .fs-act{display:flex;flex-wrap:wrap;gap:8px;align-items:center;margin:12px 0}.fl select,.fl .fs-act input{font:inherit;padding:7px 10px;border:1px solid #dccfae;border-radius:8px;background:#fff;color:inherit;max-width:100%;min-height:40px}.fl .fs-t bdi{white-space:nowrap}.fl [hidden]{display:none!important}.fl .fs-act{position:sticky;bottom:8px;z-index:1}.fl h2{font-size:18px;margin:22px 0 8px;color:inherit}.fl .fs-t{font-size:13.5px}.fl .fs-t td,.fl .fs-t th{padding:8px}.fl .fs-t input,.fl .fs-bar input{width:20px;height:20px;vertical-align:middle}@media(max-width:720px){.fl .fs-act{position:static}.fl .fs-act>*{flex:1 1 100%}.fl .fs-sum td:first-child{font-weight:700}}`;

  const newUi = () => ({ picked: new Set(), form: { action: "", opening: "", kind: "", reason: "" }, pending: null, currency: "", grp: "", status: "", all: false, idle: 90, filter: "" });
  const TABS = [["settle", "تسوية الأرصدة"], ["dead", "الديون الميتة"], ["count", "فروقات الجرد"]];
  const has = (tab) => TABS.some((t) => t[0] === tab);
  const html = (tab, data, book, ui) => (tab === "count" ? countHtml(data, book, ui) : settleHtml(data, book, ui, tab));

  // ctx: { tab, data, book, ui, call(fn, args, done, then), draw(), message(text), armed(btn, text, note) }
  function click(event, ctx) {
    const btn = event.target.closest("[data-fs]");
    if (!btn) return false;
    const { data, book, ui, tab } = ctx, act = btn.dataset.fs, rows = tab === "count" ? [] : settlementRows(data, book), shown = tab === "count" ? [] : visible(rows, tab, ui);
    const picked = rows.filter((r) => ui.picked.has(r.key));
    const years = { p_from: data.from_year, p_to: data.to_year };
    if (act === "idle") { ui.idle = Number(btn.dataset.v); ui.picked.clear(); ui.pending = null; ctx.draw(); }
    if (act === "pickall") { const q = norm(ui.filter); for (const r of shown) if (!q || norm(`${r.name} ${r.code || ""} ${r.seq} ${r.target ? r.target.name : ""}`).includes(q)) ui.picked.add(r.key); ui.pending = null; ctx.draw(); }
    if (act === "picknone") { ui.picked.clear(); ui.pending = null; ctx.draw(); }
    if (act === "cancel") { ui.pending = null; ctx.draw(); }
    if (act === "plan" || act === "approve") {
      const p = act === "plan" ? plan(picked, { ...ui.form, divisor: Number(data.syp_divisor) || 1 }) : approvalPlan(picked);
      if (p.error) { ctx.message(p.error); return true; }
      ui.pending = { ...p, fn: act, label: ACTIONS[ui.form.action] || "محو القرار" };
      ctx.message(""); ctx.draw(); ctx.show("[data-confirm]");
    }
    if (act === "confirm" && ui.pending) {
      const p = ui.pending, clear = () => { ui.picked.clear(); ui.form = newUi().form; ctx.draw(); };
      ui.pending = null;
      if (p.fn === "approve") ctx.call("fiscal_settlements_approve", { ...years, p_keys: p.items, p_expected: p.expected }, "اعتُمد نهائياً. لم يُنفَّذ أي قيد في الإداري.", clear);
      else ctx.call("fiscal_settlement_decide", { ...years, p_items: p.items, p_expected: p.expected }, "حُفظ القرار للمراجعة.", clear);
    }
    if (act === "final") {
      const on = btn.dataset.v === "1";
      if (ctx.armed(btn, on ? "أكّد التثبيت" : "أكّد إعادة الفتح", on ? "بعد التثبيت لا تستبدلها أي قراءة لاحقة. ثبّت لقطة الجرد بعد انتهائه وقبل أول بيع." : "تعود اللقطة للتحديث من الإداري.")) ctx.call("fiscal_stock_finalize", { p_id: Number(btn.dataset.id), p_final: on }, on ? "ثُبّتت اللقطة." : "أُعيد فتح اللقطة.");
    }
    if (act === "excel" || act === "print") {
      const day = new Date().toISOString().slice(0, 10);
      const title = tab === "count" ? `فروقات الجرد السنوي ${data.from_year}–${data.to_year}` : tab === "dead" ? `الديون الميتة، أكثر من ${ui.idle} يوم بلا دفعة` : `تسوية الأرصدة الافتتاحية ${data.to_year}`;
      const rep = tab === "count" ? countReport(data, book.stock) : null;
      const error = act === "excel" ? excel(rep ? countSheet(rep, data) : settleSheet(shown, data), { count: "فروقات الجرد", dead: "الديون الميتة", settle: "تسوية الأرصدة" }[tab], `${title.replace(/[،–\s]+/g, "-")}-${day}.xlsx`)
        : printPage(title, rep ? countHead(rep, data) + SECTIONS.map(([k, t]) => countTable(rep[k], t)).join("") + stoppedTable(rep.stopped) : (tab === "dead" ? deadTotals(shown) : summaryHtml(summary(rows))) + settlePrint(shown, data));
      ctx.message(error);
    }
    return true;
  }

  function change(event, ctx) {
    const el = event.target, { ui } = ctx;
    if (el.matches("[data-pickrow]")) { ui.picked[el.checked ? "add" : "delete"](el.dataset.pickrow); if (ui.pending) { ui.pending = null; ctx.draw(); } else ctx.count(ui.picked.size); return true; }
    if (el.matches("[data-f]")) { ui[el.dataset.f] = el.type === "checkbox" ? el.checked : el.value; ui.picked.clear(); ui.pending = null; ctx.draw(); return true; }
    if (el.matches("[data-g]")) { ui.form[el.dataset.g] = el.value; if (el.dataset.g === "action" || ui.pending) { ui.pending = null; ctx.draw(); } return true; }
    return false;
  }

  window.ozkFiscalSettlement = Object.freeze({ TABS, CSS, ERRORS: {
    years_order: "السنتان غير مرتّبتين.", bad_items: "التحديد غير صالح. حدّث الصفحة.", nominal_account: "حساب نتيجة يُقفل بنهاية السنة، ولا يُرحَّل رصيده.",
    balance_changed: "تغيّر رصيد أحد الحسابات بعد عرضه. راجعه ثم أعد القرار.", opening_required: "الرصيد الافتتاحي المعدّل مطلوب.", opening_same: "الافتتاحي يساوي الرصيد نفسه.",
    reason_required: "سبب التسوية مطلوب.", kind_required: "نوع التسوية مطلوب.", kind_does_not_match: "نوع التسوية لا يناسب جهة الرصيد.", linked_unlink_first: "أحد الحسابات مرتبط ببطاقة جديدة. فكّ ربطه أولاً ثم أنهِ التعامل.",
    totals_changed: "المجموع لم يعد كما عُرض عليك. راجعه ثم أكّد من جديد.", no_decision: "لا قرار محفوظ على أحد الحسابات.", on_hold: "أحد الحسابات معلّق.", already_approved: "أحد القرارات معتمد من قبل.",
    not_linked: "أحد الحسابات المرحّلة بلا بطاقة مرتبطة في السنة الجديدة.", currency_differs: "عملة البطاقة الجديدة تختلف عن عملة الرصيد.", party_closed: "أُنهي التعامل مع هذا الحساب. امحُ قراره أولاً لتربطه.",
    use_close: "على الحساب رصيد. أنهِ التعامل من تبويب «تسوية الأرصدة».", snapshot_not_found: "اللقطة لم تعد موجودة. حدّث الصفحة.", snapshot_not_latest: "وصلت لقطة أحدث. حدّث الصفحة ثم ثبّتها.",
  }, has, html, click, change, newUi, settlementRows, deadDebts, plan, approvalPlan, summary, countReport, settleSheet, countSheet });
})();
