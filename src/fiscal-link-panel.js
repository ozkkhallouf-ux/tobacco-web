// ============================================================================
// ربط بطاقات سنتين ماليتين (مواد، زبائن وحسابات، صناديق، مستودعات) — للمالك فقط.
//
// كل قراءة وكتابة عبر دوال المالك في الهجرة 75، وهي ترفض غير المالك وكل ربط غير سليم في الخادم. غير المالك، أو غياب
// الهجرة، أو غياب بطاقات السنتين ⇒ لا يظهر الزر أصلاً. الاقتراح يُحسب للعرض وحده ولا يُحفظ ولا يُستعمل قبل الاعتماد.
// التوثيق: docs/ai/topics/fiscal-year-links.md
// ============================================================================
(function () {
  "use strict";

  const FROM_YEAR = 2026, TO_YEAR = 2027;
  const TABS = [["item", "المواد"], ["party", "الزبائن والموردون"], ["account", "الحسابات"], ["cashbox", "الصناديق"], ["store", "المستودعات (اختياري)"], ["log", "سجل التغييرات"]];
  const RELATIONS = { one_to_one: "واحد لواحد", merge: "دمج", split: "تقسيم", new: "جديدة", retired: "أُنهي التعامل" };
  // مادة موقوفة ليست زبوناً أُنهي التعامل معه.
  const relationText = (relation, entity) => (relation === "retired" && entity === "item" ? "موقوفة نهائياً" : RELATIONS[relation]);
  // تبويبات التسوية والجرد (src/fiscal-settlement.js، الهجرة 76)؛ بلا الهجرة لا تظهر.
  const S = window.ozkFiscalSettlement || null;
  const MANY = new Set(["cashbox", "store"]);
  const ERRORS = {
    base_unit_differs: "الوحدة الأولى مختلفة بين البطاقتين، فلا يصح ربط الكميات.", factor_needs_review: "عامل التحويل مختلف. راجعه ثم أكّد.",
    unit_name_needs_review: "اسم الوحدة الأولى مختلف والعامل نفسه. أكّد أنها الوحدة نفسها.", proposal_changed: "بطاقة تغيّرت بعد التحليل. لم يُعتمد شيء. حدّث الصفحة.", bad_pairs: "التحديد غير صالح. حدّث الصفحة.",
    currency_needs_review: "عملة البطاقتين مختلفة. راجعها ثم أكّد.",
    currency_mismatch: "عملة الصناديق مختلفة. لا يُربط صندوق دولار بصندوق ليرة.", currency_required: "عملة أحد الصناديق غير معروفة.",
    balance_unknown: "رصيد أحد الصناديق غير معروف بعد.", balance_difference: "الإقفال لا يطابق الافتتاحي. حُلّ الفرق أولاً.",
    opening_pending: "الرصيد الافتتاحي لم يُدخل بعد. يُفتح الاعتماد حين يطابق الإقفال.",
    already_linked: "إحدى البطاقات مرتبطة من قبل. فكّ ربطها أولاً.", card_not_found: "إحدى البطاقات لم تعد موجودة. حدّث الصفحة.",
    merge_split_not_allowed: "الدمج والتقسيم للصناديق والمستودعات فقط.", sides_do_not_match_relation: "اختر بطاقة واحدة على الأقل، ولا تجمع عدة بطاقات في الجهتين معاً.",
  };

  const esc = (v) => String(v ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", "\"": "&quot;", "'": "&#39;" }[ch]));
  const num = (v) => Number(v).toLocaleString("en-US", { maximumFractionDigits: 2 });
  const known = (v) => v !== null && v !== undefined && v !== "" && Number.isFinite(Number(v));
  const key = (c) => `${c.year}|${c.entity}|${c.seq}`;
  const unitOf = (c) => String(c.unit || "").trim();
  const factorOf = (c) => (Number(c.factor) > 0 ? Number(c.factor) : null);
  const norm = (v) => String(v || "").replace(/[\u064b-\u0652\u0640]/g, "").replace(/[أإآ]/g, "ا").replace(/ى/g, "ي").replace(/ة/g, "ه").replace(/\s+/g, " ").trim().toLowerCase();
  const errorText = (e) => {
    const all = { ...ERRORS, ...(S ? S.ERRORS : {}) };
    const code = Object.keys(all).find((k) => String((e && e.message) || "").includes(k));
    return code ? all[code] : "تعذّر الحفظ. لم يتغيّر شيء.";
  };

  // فحص الصندوق للعرض: الإقفال مقابل الافتتاحي بالعملة نفسها. الخادم يعيده قبل الحفظ.
  function boxCheck(from, to, sypDivisor) {
    const all = [...from, ...to];
    if (new Set(all.map((c) => c.currency || "?")).size !== 1 || !all[0].currency) return { problem: "currency_mismatch" };
    if (all.some((c) => !known(c.balance))) return { problem: "balance_unknown" };
    const div = all[0].currency === "SYP" ? Number(sypDivisor) || 1 : 1;
    const sum = (list) => list.reduce((a, c) => a + Number(c.balance), 0);
    // باقٍ مقداره نصف سنت فأقل من تقريب السنة القديمة ليس فرقاً (الهجرة 83).
    const raw = sum(to) - sum(from) / div, difference = Math.abs(raw) <= 0.005 + 1e-9 ? 0 : Math.round(raw * 100) / 100;
    return { closing: sum(from), converted: sum(from) / div, opening: sum(to), difference, problem: difference === 0 ? null : to.length && from.length && to.every((c) => Number(c.balance) === 0) ? "opening_pending" : "balance_difference" };
  }

  function problemOf(entity, from, to, sypDivisor) {
    if (entity === "item" && from.length === 1 && to.length === 1) {
      const [a, b] = [from[0], to[0]], sameSize = factorOf(a) !== null && factorOf(a) === factorOf(b);
      if (!unitOf(a) || !unitOf(b)) return "base_unit_differs";
      // العبوة نفسها واسم الوحدة تغيّر: تأكيد ثانٍ. وحدة صغرى صارت كبرى، أو عامل مختلف: لا ربط.
      if (unitOf(a) !== unitOf(b)) return sameSize && unitOf(a) !== String(b.unit2 || "").trim() && unitOf(b) !== String(a.unit2 || "").trim() ? "unit_name_needs_review" : "base_unit_differs";
      if (factorOf(from[0]) !== factorOf(to[0])) return "factor_needs_review";
    }
    if ((entity === "party" || entity === "account") && from.length === 1 && to.length === 1 && (from[0].currency || null) !== (to[0].currency || null)) return "currency_needs_review";
    return entity === "cashbox" ? boxCheck(from, to, sypDivisor).problem : null;
  }

  // اختلاف يُؤكَّد بضغطة ثانية؛ غيره يمنع الربط.
  const REVIEW = { factor_needs_review: ["العامل مختلف", "أكّد: العامل الجديد صحيح"], unit_name_needs_review: ["اسم الوحدة مختلف", "أكّد: الوحدة نفسها"], currency_needs_review: ["العملة مختلفة", "أكّد: العملة الجديدة صحيحة"] };

  // بطاقة عملتها تخالف مجموعتها (زبون بالدولار ضمن زبائن الليرة): تنبيه للعرض وحده، ولا تُعدَّل البطاقة.
  function oddCurrency(cards) {
    const groups = new Map();
    for (const c of cards) if (c.entity === "party" && c.grp && c.currency) groups.set(`${c.year}|${c.grp}`, [...(groups.get(`${c.year}|${c.grp}`) || []), c]);
    const odd = new Set();
    for (const list of groups.values()) for (const c of list) if (list.length >= 4 && list.filter((x) => x.currency === c.currency).length <= list.length * 0.25) odd.add(key(c));
    return odd;
  }

  // فئات المطابقة الذكية (الهجرة 77). تعارض الوحدة أو العامل يُحسب من البطاقات الآن: تصحيح البطاقة يرفعه بلا تحليل جديد.
  const CATS = [["high", "عالية الثقة"], ["review", "تحتاج مراجعة"], ["conflict", "تعارض أو تكرار"], ["old", `${FROM_YEAR} بلا مقابل`], ["new", `${TO_YEAR} بلا مقابل`], ["done", "معتمدة"], ["stopped", "موقوفة نهائياً"]];
  const catOf = (r) => (r.kind === "proposal" ? (r.cls !== "conflict" && r.problem === "opening_pending" ? "review" : r.problem || r.cls === "conflict" ? "conflict" : r.cls || "review") : r.kind === "unmatched" ? "old" : r.kind === "new" ? "new" : r.kind === "drift" ? "conflict" : r.relation === "retired" ? "stopped" : "done");
  const pairKey = (r) => `${r.from[0].seq}|${r.to[0].seq}`;

  // نموذج العرض لتبويب واحد: نقي، يُختبر بلا DOM.
  // الاقتراح: الاسم المطبّع نفسه، فريداً في السنتين معاً. اسم مكرر ⇒ لا اقتراح، والاختيار للمالك.
  function buildTab(data, entity) {
    const cards = (data.cards || []).filter((c) => c.entity === entity);
    const byKey = new Map(cards.map((c) => [key(c), c]));
    const old = cards.filter((c) => c.year === data.from_year), fresh = cards.filter((c) => c.year === data.to_year);
    const links = (data.links || []).filter((l) => l.entity === entity);
    const used = new Set(links.flatMap((l) => [...l.from_cards, ...l.to_cards].map(key)));
    const rows = links.map((l) => {
      // بطاقة تغيّرت وحدتها أو عاملها أو عملتها بعد الاعتماد ⇒ تنبيه، ولا يُغيَّر الربط تلقائياً.
      const drift = [...l.from_cards, ...l.to_cards].some((s) => {
        const now = byKey.get(key(s));
        return !now || now.missing || unitOf(now) !== unitOf(s) || factorOf(now) !== factorOf(s) || (now.currency || null) !== (s.currency || null);
      });
      return { kind: drift ? "drift" : "approved", id: l.id, relation: l.relation, from: l.from_cards, to: l.to_cards, at: l.approved_at };
    });
    // حساب قرّر المالك إنهاء التعامل معه: مراجَع، بلا ربط ولا بطاقة جديدة.
    const closed = new Set((data.decisions || []).filter((d) => d.entity === entity && d.action === "close").map((d) => `${data.from_year}|${entity}|${d.seq}`));
    for (const c of old) if (closed.has(key(c)) && !used.has(key(c))) { used.add(key(c)); rows.push({ kind: "closed", from: [c], to: [] }); }
    const free = (c) => !c.missing && !used.has(key(c));
    const freeOld = old.filter(free), freeNew = fresh.filter(free);
    const group = (list) => list.reduce((m, c) => m.set(norm(c.name), [...(m.get(norm(c.name)) || []), c]), new Map());
    const allOld = group(old), allNew = group(fresh), taken = new Set(), placed = new Set();
    const matches = (data.matches || []).filter((m) => m.entity === entity), alone = new Map();
    for (const m of matches) {
      if (!m.from_seq || !m.to_seq) { alone.set(m.from_seq ? `${data.from_year}|${entity}|${m.from_seq}` : `${data.to_year}|${entity}|${m.to_seq}`, m); continue; }
      const a = byKey.get(`${data.from_year}|${entity}|${m.from_seq}`), b = byKey.get(`${data.to_year}|${entity}|${m.to_seq}`);
      if (!a || !b || !free(a) || !free(b)) continue;
      const same = a.name === m.from_name && b.name === m.to_name;
      placed.add(key(a)); taken.add(key(b));
      rows.push({ kind: "proposal", from: [a], to: [b], problem: problemOf(entity, [a], [b], data.syp_divisor), cls: same || m.class === "conflict" ? m.class : "review", confidence: same ? m.confidence : null, reason: same ? m.reason : "تغيّر اسم البطاقة بعد التحليل، فراجعها" });
    }
    const whyAlone = (c) => { const m = alone.get(key(c)); return m && c.name === (m.from_name || m.to_name) ? m.reason : ""; };
    for (const c of freeOld) {
      if (placed.has(key(c))) continue;
      const n = norm(c.name), hit = (allNew.get(n) || [])[0];
      const unique = n && (allOld.get(n) || []).length === 1 && (allNew.get(n) || []).length === 1 && !used.has(key(hit)) && !taken.has(key(hit));
      if (unique) taken.add(key(hit));
      rows.push(unique
        ? { kind: "proposal", from: [c], to: [hit], problem: problemOf(entity, [c], [hit], data.syp_divisor) }
        : { kind: "unmatched", from: [c], to: [], reason: whyAlone(c) });
    }
    for (const c of freeNew) if (!taken.has(key(c))) rows.push({ kind: "new", from: [], to: [c], reason: whyAlone(c) });
    const count = (f) => rows.filter(f).length;
    const odd = oddCurrency(cards);
    for (const r of rows) r.odd = [...r.from, ...r.to].filter((c) => odd.has(key(c)));
    if (matches.length) {
      const order = CATS.map((x) => x[0]);
      rows.sort((a, b) => order.indexOf(catOf(a)) - order.indexOf(catOf(b)));
    }
    return {
      entity, rows, smart: matches.length > 0, freeOld, freeNew, total: cards.length, linked: cards.filter((c) => used.has(key(c))).length,
      percent: cards.length ? Math.floor((cards.filter((c) => used.has(key(c))).length / cards.length) * 100) : 0,
      proposals: count((r) => r.kind === "proposal" && !r.problem && r.cls !== "conflict"), unmatched: count((r) => r.kind === "unmatched" || r.kind === "new"),
      conflicts: count((r) => r.kind === "drift" || r.odd.length || (r.kind === "proposal" && catOf(r) === "conflict")),
    };
  }

  const side = (list, none) => (list.length ? list.map((c) => `<div>${esc(c.name)}<small>${c.code ? `رمز <bdi>${esc(c.code)}</bdi>` : ""}${c.grp ? ` · ${esc(c.grp)}` : ""}</small></div>`).join("") : `<span class="fl-m">${none}</span>`);
  const curText = (c) => (c === "USD" ? "دولار" : c === "SYP" ? "ليرة" : "غير معروفة");
  const button = (act, text, i, primary) => `<button type="button" data-act="${act}" data-i="${i}"${primary ? ' class="p"' : ""}>${text}</button>`;

  function detail(entity, r, div) {
    const a = r.from[0], b = r.to[0];
    if (entity === "item") {
      const card = (c) => `${esc(unitOf(c) || "بلا وحدة")}${factorOf(c) ? `، ${esc(c.unit2)} ${num(c.factor)}` : ""}`;
      if (!a || !b) return card(a || b);
      if (unitOf(a) !== unitOf(b)) return `<b>${esc(unitOf(a) || "؟")} ← ${esc(unitOf(b) || "؟")}</b><small>${[a, b].map((c) => `${c.year}: ${esc(c.unit2 || "بلا وحدة ثانية")} ${factorOf(c) ?? ""}`).join(" · ")}</small>`;
      if (factorOf(a) !== factorOf(b)) return `<b>${esc(b.unit2 || a.unit2 || "")} ${factorOf(a) ?? "بلا"} ← ${factorOf(b) ?? "بلا"}</b><small>الكمية تُحوَّل، والقيمة ثابتة</small>`;
      return card(b);
    }
    if (entity === "party" || entity === "account") return a && b && (a.currency || null) !== (b.currency || null) ? `<b>${curText(a.currency)} ← ${curText(b.currency)}</b>` : curText((a || b).currency);
    if (entity !== "cashbox") return "";
    const c = boxCheck(r.from, r.to, div), cur = curText((a || b).currency);
    if (c.problem === "currency_mismatch") return `<b>${r.from.map((x) => curText(x.currency)).join("، ")} ← ${r.to.map((x) => curText(x.currency)).join("، ")}</b>`;
    if (c.problem === "balance_unknown") return `${cur}<small>الرصيد غير معروف بعد</small>`;
    const closing = (a && a.currency === "SYP" && Number(div) > 1) ? `${num(c.closing)} قديمة = ${num(c.converted)} جديدة` : num(c.closing);
    return `${cur}<small>إقفال ${closing} · افتتاحي ${num(c.opening)} · الفرق <b>${num(c.difference)}</b></small>`;
  }

  function rowHtml(entity, r, i, data) {
    const div = data.syp_divisor;
    let badge, note = "", acts = "";
    const pick = button("pick", "اختيار آخر", i), smart = r.reason ? `${known(r.confidence) ? `<b>ثقة <bdi>${esc(r.confidence)}%</bdi></b> · ` : ""}${esc(r.reason)}` : "";
    if (r.kind === "approved") { badge = ["g", r.relation !== "retired" ? "معتمد" : entity === "item" ? "موقوفة نهائياً" : "مراجَع"]; note = `${r.relation === "retired" && entity === "item" ? "لا تحتاج بطاقة جديدة" : RELATIONS[r.relation]} · <bdi>${esc(String(r.at || "").slice(0, 10))}</bdi>`; acts = button("edit", "تعديل", i) + button("unlink", "فك الربط", i); }
    else if (r.kind === "closed") { badge = ["g", "مراجَع"]; note = "أُنهي التعامل، والقرار في «تسوية الأرصدة»"; }
    else if (r.kind === "drift") { badge = ["r", "تغيّرت البطاقة"]; note = "حُذفت، أو تغيّرت وحدتها أو عاملها أو عملتها بعد اعتمادك"; acts = button("edit", "تعديل", i) + button("unlink", "فك الربط", i); }
    else if (r.kind === "proposal" && r.cls === "conflict") { badge = ["r", "تعارض"]; note = smart; acts = button("pick", "مراجعة واختيار", i, true); }
    else if (r.kind === "proposal" && !r.problem) {
      badge = r.cls === "high" ? ["g", "عالية الثقة"] : ["y", r.cls ? "تحتاج مراجعة" : "اقتراح"]; note = smart || "الاسم نفسه في السنتين"; acts = button("approve", "اعتماد", i, true) + pick;
      if (r.cls === "high") acts = `<label class="fl-c"><input type="checkbox" data-high="${esc(pairKey(r))}"${skipped.has(pairKey(r)) ? "" : " checked"}> ضمن الجماعي</label>${acts}`;
    }
    else if (r.kind === "proposal") {
      badge = r.problem === "opening_pending" ? ["y", "ينتظر الافتتاحي"] : ["r", REVIEW[r.problem] ? REVIEW[r.problem][0] : "تعارض"]; note = `${esc(ERRORS[r.problem])}${smart ? `<br>${smart}` : ""}`;
      acts = (REVIEW[r.problem] ? button("factor", "مراجعة", i, true) : "") + pick;
    } else if (r.kind === "unmatched") {
      const bal = entity === "cashbox" ? boxCheck(r.from, [], div).problem : null;
      // زبون أو حساب عليه رصيد: ينتهي بقرار تسوية بسببه وقيمته، لا بضغطة هنا.
      const owes = (entity === "party" || entity === "account") && r.from[0].nature !== "nominal" && !(known(r.from[0].balance) && Number(r.from[0].balance) === 0);
      const end = entity === "party" || entity === "account" ? "إنهاء التعامل" : entity === "item" ? "موقوفة نهائياً" : "أُوقفت";
      badge = ["r", "بلا مقابل"]; note = bal ? "لا يُوقف قبل أن يُقفل صفراً" : smart; acts = button("pick", "بحث", i) + (bal ? "" : owes && S && data.decisions ? button("settle", end, i) : button("approve", end, i));
    } else {
      const bal = entity === "cashbox" ? boxCheck([], r.to, div).problem : null;
      badge = ["n", "جديدة"]; note = bal ? "افتتاحيها ليس صفراً، فاختر مصدره" : smart; acts = (bal ? "" : button("approve", "تأكيد أنها جديدة", i, true)) + button("pick", "بحث", i);
    }
    if (r.odd.length) note += `${note ? "<br>" : ""}<b>عملة «${esc(r.odd[0].name)}» في ${r.odd[0].year} تخالف مجموعتها «${esc(r.odd[0].grp)}»</b>`;
    return `<tr data-cat="${catOf(r)}" data-q="${esc(norm([...r.from, ...r.to].map((c) => `${c.name} ${c.code || ""} ${c.seq}`).join(" ")))}"><td data-l="بطاقة ${FROM_YEAR}">${side(r.from, "لا يوجد")}</td><td data-l="بطاقة ${TO_YEAR}">${side(r.to, "لا يوجد مقابل")}</td><td data-l="التفاصيل">${detail(entity, r, div)}</td>`
      + `<td data-l="الحالة"><span class="fl-b ${badge[0]}">${badge[1]}</span><small>${note}</small></td><td>${acts}</td></tr>`;
  }

  function pickerHtml(t, picked) {
    const type = MANY.has(t.entity) ? "checkbox" : "radio";
    const list = (cards, name) => `<div class="fl-list">${cards.map((c) => `<label data-n="${esc(norm(`${c.name} ${c.code || ""} ${c.seq}`))}"><input type="${type}" name="${name}" value="${esc(c.seq)}"${picked && picked[name].includes(c.seq) ? " checked" : ""}> ${esc(c.name)} <small><bdi>${esc(c.code || "")}</bdi>${c.currency ? ` ${curText(c.currency)}` : ""}</small></label>`).join("") || "<small>لا بطاقات غير مرتبطة</small>"}</div>`;
    return `<form class="fl-box" data-picker><b>ربط يدوي</b><small>${MANY.has(t.entity) ? "عدة بطاقات قديمة مع واحدة جديدة = دمج. واحدة قديمة مع عدة جديدة = تقسيم." : "اختر بطاقة من كل سنة."}</small>`
      + `<input type="search" data-search placeholder="بحث بالاسم أو الرمز أو المعرّف" aria-label="بحث في البطاقات غير المرتبطة"><div class="fl-two"><fieldset><legend>${FROM_YEAR}</legend>${list(t.freeOld, "from")}</fieldset><fieldset><legend>${TO_YEAR}</legend>${list(t.freeNew, "to")}</fieldset></div>`
      + `<button class="p">اعتماد الربط</button></form>`;
  }

  function logHtml(log) {
    const names = (l) => (l || []).map((c) => esc(c.name)).join(" + ") || "—";
    const time = (v) => { const d = new Date(v); return Number.isNaN(d.getTime()) ? "—" : d.toLocaleString("en-GB", { timeZone: "Asia/Damascus", dateStyle: "short", timeStyle: "short" }); };
    if (!(log || []).length) return `<p class="fl-m">لا تغييرات بعد.</p>`;
    return `<table><thead><tr><th>الوقت</th><th>الإجراء</th><th>النوع</th><th>الربط</th></tr></thead><tbody>${log.map((x) => `<tr><td data-l="الوقت"><bdi>${esc(time(x.at))}</bdi></td><td data-l="الإجراء">${x.action === "approve" ? "اعتماد" : "فك ربط"}</td>`
      + `<td data-l="النوع">${esc((TABS.find((t) => t[0] === x.link.entity) || [])[1])} · ${esc(relationText(x.link.relation, x.link.entity))}</td><td data-l="الربط">${names(x.link.from_cards)} ← ${names(x.link.to_cards)}</td></tr>`).join("")}</tbody></table>`;
  }

  function settlementLog(log) {
    if (!(log || []).length) return "";
    const act = { decide: "قرار تسوية", clear: "محو قرار", approve: "اعتماد نهائي", unapprove: "سقط الاعتماد بفك الربط", stock_final: "تثبيت لقطة مخزون", stock_reopen: "إعادة فتح لقطة" };
    const kind = { dead_debt: "شطب دين ميت", difference: "فرق حساب", waive_credit: "تنازل عن رصيد دائن" };
    const row = (x) => { const d = x.after || x.before || {}; const cur = d.currency === "USD" ? "$" : "ل.س"; return `<tr><td data-l="الوقت"><bdi>${esc(new Date(x.at).toLocaleString("en-GB", { timeZone: "Asia/Damascus", dateStyle: "short", timeStyle: "short" }))}</bdi></td><td data-l="الإجراء">${esc(act[x.action] || x.action)}</td><td data-l="الحساب">${esc(d.card ? d.card.name : d.year || "")}</td><td data-l="القيمة">${known(d.original) ? `<bdi>${num(d.original)}</bdi> ← <bdi>${num(d.opening)} ${cur}</bdi>` : "—"}</td><td data-l="السبب">${esc(kind[d.kind] || "")}<small>${esc(d.reason || "")}</small></td></tr>`; };
    return `<h2>سجل التسويات</h2><table><thead><tr><th>الوقت</th><th>الإجراء</th><th>الحساب</th><th>من ← إلى (عملة ${FROM_YEAR})</th><th>السبب</th></tr></thead><tbody>${log.map(row).join("")}</tbody></table>`;
  }

  const chosen = (t) => t.rows.filter((r) => catOf(r) === "high" && !skipped.has(pairKey(r)));
  function smartBar(t) {
    const high = t.rows.some((r) => catOf(r) === "high");
    return `<div class="fl-tabs" role="group" aria-label="فئات المطابقة">${[["", "الكل"], ...CATS].map(([k, label]) => `<button type="button" data-catbtn="${k}" aria-selected="${k === cat}">${label} <bdi>${t.rows.filter((r) => !k || catOf(r) === k).length}</bdi></button>`).join("")}</div>`
      + (high ? `<div class="fl-box"><b>اعتماد جماعي لعالية الثقة</b><small>كل صف عالي الثقة محدَّد. أزل علامة أي صف لا تريده، ثم اعتمد. الدفعة تُعتمد كلها أو لا يُعتمد منها شيء، ويمكن فك أي ربط لاحقاً.</small><button type="button" class="p" data-bulk${chosen(t).length ? "" : " disabled"}>اعتماد المحدَّد (<bdi data-bulkn>${chosen(t).length}</bdi>)</button></div>` : "");
  }

  function bodyHtml(data, tab, picked) {
    if (tab === "log") return logHtml(data.log) + settlementLog(data.settlementLog);
    const t = buildTab(data, tab);
    const card = (label, value) => `<div class="fl-k">${label}<b><bdi>${value}</bdi></b></div>`;
    return `<div class="fl-cards">${card("اكتمال الربط", `${t.percent}%`)}${card("بطاقات مراجَعة", `${t.linked} / ${t.total}`)}${card("اقتراح ينتظرك", t.proposals)}${card("بلا مقابل", t.unmatched)}${card("تعارض", t.conflicts)}</div>`
      + (t.smart ? smartBar(t) : "")
      + `<input type="search" data-filter placeholder="بحث في الجدول بالاسم أو الرمز أو المعرّف" aria-label="بحث في الجدول" value="${esc(filter)}">`
      + (t.rows.length ? `<table><thead><tr><th>بطاقة ${FROM_YEAR}</th><th>بطاقة ${TO_YEAR}</th><th>${tab === "cashbox" ? "العملة والمطابقة" : tab === "item" ? "الوحدة والعامل" : tab === "store" ? "" : "العملة"}</th><th>الحالة</th><th>الإجراء</th></tr></thead><tbody>${t.rows.map((r, i) => rowHtml(tab, r, i, data)).join("")}</tbody></table>` : `<p class="fl-m">لا بطاقات بعد.</p>`)
      + pickerHtml(t, picked);
  }

  const CSS = `.fl{position:fixed;inset:0;z-index:100001;overflow:auto;background:#f6f2e8;color:#2a2115;font:15px/1.7 Cairo,Tahoma,Arial,sans-serif;padding:max(20px,env(safe-area-inset-top)) 16px 90px}.fl *{box-sizing:border-box}.fl main{max-width:1240px;margin:auto}
.fl h1{font-size:23px;margin:0;color:inherit}.fl small{display:block;color:#7a6a4d;font-size:13px}.fl-m{color:#7a6a4d}.fl-head{display:flex;justify-content:space-between;gap:12px;align-items:start}.fl-tabs,.fl-cards{display:flex;flex-wrap:wrap;gap:10px;margin:16px 0}
.fl button{font:inherit;cursor:pointer;border:1px solid #8a6414;color:#8a6414;background:#fff;border-radius:8px;padding:5px 13px;margin:2px;min-height:40px}.fl button.p,.fl button[aria-selected=true]{background:#8a6414;color:#fff}.fl button:disabled{opacity:.5}
.fl-k{flex:1 1 140px;background:#fff;border:1px solid #dccfae;border-radius:10px;padding:10px 15px}.fl-k b{display:block;font-size:22px}.fl table{width:100%;border-collapse:collapse;background:#fff;border:1px solid #dccfae;color:inherit}.fl th,.fl td{padding:10px 12px;text-align:right;border-bottom:1px solid #eadfc4;vertical-align:middle;color:inherit;background:none}.fl th{background:#ece5d2}
.fl-b{padding:2px 11px;border-radius:20px;font-size:13px;white-space:nowrap}.fl-b.g{background:#dcefdc;color:#1c5c26}.fl-b.y{background:#fdeebf;color:#6d4c00}.fl-b.r{background:#f8d8d3;color:#8c1f12}.fl-b.n{background:#dde6f5;color:#1e3f77}
.fl-box{background:#fff;border:1px solid #dccfae;border-radius:10px;padding:14px 16px;margin-top:18px}.fl-two{display:grid;grid-template-columns:1fr 1fr;gap:12px;margin:10px 0}.fl fieldset{border:1px solid #dccfae;border-radius:8px;min-width:0}.fl-list{max-height:260px;overflow:auto}.fl-list label{display:block;padding:5px 0}.fl-list small{display:inline}.fl input[type=search]{font:inherit;width:100%;padding:8px 12px;border:1px solid #dccfae;border-radius:8px;background:#fff;color:inherit;margin-top:8px}
.fl-c{display:inline-block;margin:2px 6px;font-size:13px}
.fl-msg{position:sticky;top:0;z-index:1;background:#2a2115;color:#fff;border-radius:8px;padding:8px 14px}.fl-msg:empty{display:none}
@media(max-width:720px){.fl thead{display:none}.fl table,.fl tbody,.fl tr,.fl td{display:block;width:100%}.fl tr{border-bottom:3px solid #dccfae;padding:6px 0}.fl td{border:0;padding:5px 12px}.fl td[data-l]:not(:empty)::before{content:attr(data-l);display:block;font-size:12px;color:#7a6a4d}.fl-two{grid-template-columns:1fr}}`;

  let ui = S ? S.newUi() : null, chip = null, panel = null, data = null, tab = "item", picked = null, generation = 0, filter = "", cat = "", skipped = new Set(), userId = null, watched = false, busy = false;
  const client = () => window.ozkSupabaseClient || null;

  async function load(c) {
    if (!c || typeof c.rpc !== "function") return null;
    const { data: s } = await c.auth.getSession();
    const user = s && s.session && s.session.user;
    // الخادم هو الحكم؛ هذا يوفّر الطلب على غير المالك وحده.
    if (!user || String((user.app_metadata || {}).role || "").toLowerCase() !== "owner") return null;
    const res = await c.rpc("fiscal_links_read", { p_from: FROM_YEAR, p_to: TO_YEAR }, { get: true });
    if (res.error || !res.data) return null;
    const has = (y) => (res.data.cards || []).some((x) => x.year === y);
    if (!has(FROM_YEAR) || !has(TO_YEAR)) return null;
    // الهجرة 77 غائبة أو بلا تحليل ⇒ الاقتراح بالاسم نفسه كما كان.
    const smart = await c.rpc("fiscal_match_read", { p_from: FROM_YEAR, p_to: TO_YEAR }, { get: true });
    if (smart && !smart.error && Array.isArray(smart.data)) res.data.matches = smart.data;
    // الهجرة 76 غائبة ⇒ صفحة الربط كما هي بلا تبويبات التسوية. انقطاع ⇒ يُعاد مع التحديث التالي.
    const more = S ? await c.rpc("fiscal_settlements_read", { p_from: FROM_YEAR, p_to: TO_YEAR }, { get: true }) : null;
    if (!more || more.error || !more.data) return res.data;
    return { ...res.data, decisions: more.data.decisions || [], settlementLog: more.data.log || [], book: more.data };
  }

  function close() { if (panel) { panel.remove(); panel = null; picked = null; } }
  function reset() { generation++; data = null; cat = ""; skipped = new Set(); if (S) ui = S.newUi(); close(); if (chip) { chip.remove(); chip = null; } }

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
    if (chip) return;
    chip = document.createElement("button");
    chip.type = "button"; chip.dir = "rtl"; chip.setAttribute("data-ozk-fiscal-link", ""); chip.textContent = `ربط ${FROM_YEAR} و${TO_YEAR}`;
    chip.style.cssText = "position:fixed;inset-inline-end:16px;bottom:78px;z-index:99997;padding:4px 11px;border-radius:999px;font:600 11px/1.6 Tahoma,Arial,sans-serif;cursor:pointer;opacity:.85;background:rgba(20,16,10,.78);color:#efe7d8;border:1px solid rgba(255,255,255,.12)";
    chip.addEventListener("click", open);
    document.body.appendChild(chip);
  }

  function draw() {
    if (!panel || !data) return;
    const tabs = data.book ? [...TABS.slice(0, -1), ...S.TABS, TABS[TABS.length - 1]] : TABS;
    if (!tabs.some((t) => t[0] === tab)) tab = "item";
    panel.querySelector("[data-tabs]").innerHTML = tabs.map(([k, label]) => `<button type="button" role="tab" data-tab="${k}" aria-selected="${k === tab}">${label}</button>`).join("");
    panel.querySelector("[data-body]").innerHTML = data.book && S.has(tab) ? S.html(tab, data, data.book, ui) : bodyHtml(data, tab, picked);
    applyFilter();
  }
  function message(text) { const el = panel && panel.querySelector("[data-msg]"); if (el) el.textContent = text; }

  function open() {
    if (panel || !data) return;
    panel = document.createElement("div");
    panel.className = "fl"; panel.dir = "rtl"; panel.setAttribute("role", "dialog"); panel.setAttribute("aria-label", "ربط بطاقات السنتين");
    panel.innerHTML = `<style>${CSS}${S ? S.CSS : ""}</style><main><div class="fl-msg" role="status" data-msg></div><div class="fl-head"><div><h1>ربط بطاقات ${FROM_YEAR} مع ${TO_YEAR}</h1><small>للمالك وحده. لا يُستعمل أي ربط في الحسابات أو الطباعة قبل اعتمادك، ولا يُكتب شيء في الإداري.</small></div><button type="button" data-close>إغلاق</button></div><div class="fl-tabs" role="tablist" data-tabs></div><div data-body></div></main>`;
    panel.addEventListener("click", onClick);
    panel.addEventListener("submit", onSubmit);
    panel.addEventListener("input", onSearch);
    panel.addEventListener("change", (e) => { if (settling()) { S.change(e, settleCtx()); return; } if (e.target.matches("[data-high]")) pickHigh(e.target); });
    document.body.appendChild(panel);
    draw();
  }

  const showPicker = () => { const el = panel && panel.querySelector("[data-picker]"); if (el) el.scrollIntoView({ block: "center" }); };

  async function call(fn, args, done, then = null) {
    if (busy) return;
    busy = true;
    message("جاري الحفظ…");
    try {
      const { error } = await client().rpc(fn, args);
      if (error) message(errorText(error));
      else { picked = null; await refresh(); message(done); if (then) then(); }
    } catch { message("تعذّر الحفظ. تحقق من الاتصال."); }
    busy = false;
  }
  const approve = (from, to, factorOk) => call("fiscal_link_approve", { p_entity: tab, p_from_year: FROM_YEAR, p_to_year: TO_YEAR, p_from: from, p_to: to, p_factor_ok: factorOk === true }, "تم الاعتماد.");

  // ضغطة ثانية للتأكيد على الزر نفسه (بلا نافذة confirm).
  function armed(btn, text, note) {
    if (btn.dataset.armed) return true;
    btn.dataset.armed = "1"; btn.textContent = text; message(note);
    return false;
  }

  const settling = () => Boolean(data && data.book && S.has(tab));
  const settleCtx = () => ({
    tab, data, book: data.book, ui, call, draw, message, armed,
    show: (sel) => { const el = panel && panel.querySelector(sel); if (el) el.scrollIntoView({ block: "center" }); },
    count: (n) => { const el = panel && panel.querySelector("[data-count]"); if (el) el.textContent = String(n); },
  });

  function pickHigh(box) {
    skipped[box.checked ? "delete" : "add"](box.dataset.high);
    const n = chosen(buildTab(data, tab)).length, btn = panel.querySelector("[data-bulk]");
    delete btn.dataset.armed; btn.disabled = !n; btn.innerHTML = `اعتماد المحدَّد (<bdi data-bulkn>${n}</bdi>)`;
  }
  function approveHigh(btn) {
    const pairs = chosen(buildTab(data, tab)).map((r) => ({ from: r.from[0].seq, to: r.to[0].seq }));
    if (!pairs.length || !armed(btn, `أكّد اعتماد ${pairs.length} ربطاً`, `سيُعتمد ${pairs.length} ربطاً دفعة واحدة. لا يُنقل أي مخزون ولا تُعدَّل أي بطاقة.`)) return;
    call("fiscal_links_approve_high", { p_entity: tab, p_from_year: FROM_YEAR, p_to_year: TO_YEAR, p_pairs: pairs, p_expected: pairs.length }, `اعتُمد ${pairs.length} ربطاً.`);
  }

  function onClick(event) {
    if (event.target.closest("[data-close]")) { close(); return; }
    if (settling() && S.click(event, settleCtx())) return;
    const t = event.target.closest("[data-tab]");
    if (t) { tab = t.dataset.tab; picked = null; filter = ""; cat = ""; if (S) ui = { ...S.newUi(), idle: ui.idle }; message(""); draw(); return; }
    const c = event.target.closest("[data-catbtn]");
    if (c) { cat = c.dataset.catbtn; for (const b of panel.querySelectorAll("[data-catbtn]")) b.setAttribute("aria-selected", String(b === c)); applyFilter(); return; }
    const bulk = event.target.closest("[data-bulk]");
    if (bulk) { approveHigh(bulk); return; }
    const btn = event.target.closest("[data-act]");
    if (!btn) return;
    const row = buildTab(data, tab).rows[Number(btn.dataset.i)];
    if (!row) return;
    const from = row.from.map((c) => c.seq), to = row.to.map((c) => c.seq);
    if (btn.dataset.act === "settle") { tab = "settle"; filter = ""; ui = { ...S.newUi(), filter: row.from[0].name, picked: new Set([`${row.from[0].entity}|${row.from[0].seq}`]), form: { action: "close", opening: "", kind: "", reason: "" } }; message("اختر نوع التسوية واكتب سببها، ثم «معاينة وحفظ»."); draw(); return; }
    if (btn.dataset.act === "approve") approve(from, to);
    if (btn.dataset.act === "factor" && row.problem === "currency_needs_review") { if (armed(btn, REVIEW[row.problem][1], `العملة كانت ${curText(row.from[0].currency)} وصارت ${curText(row.to[0].currency)}. لا يُحوَّل أي رصيد.`)) approve(from, to, true); return; }
    if (btn.dataset.act === "factor" && row.problem === "unit_name_needs_review") { if (armed(btn, REVIEW[row.problem][1], `الوحدة كانت ${unitOf(row.from[0])} وصارت ${unitOf(row.to[0])}، وفي ${row.to[0].unit2 || row.from[0].unit2} منها ${factorOf(row.to[0])} في السنتين. أكّد فقط إن كانت العبوة نفسها.`)) approve(from, to, true); return; }
    if (btn.dataset.act === "factor" && armed(btn, REVIEW.factor_needs_review[1], `عدد ${row.to[0].unit} في ${row.to[0].unit2 || row.from[0].unit2}: كان ${factorOf(row.from[0]) ?? "غير محدد"} وصار ${factorOf(row.to[0]) ?? "غير محدد"}.`)) approve(from, to, true);
    if (btn.dataset.act === "unlink" && armed(btn, "أكّد فك الربط", "بعد الفك لا يظهر تاريخ البطاقة القديمة تحت الجديدة حتى تعتمد ربطاً آخر. الربط الحالي يبقى في السجل.")) call("fiscal_link_remove", { p_id: row.id }, "فُكّ الربط.");
    if (btn.dataset.act === "edit" && armed(btn, "أكّد: افتح للتعديل", "يُفك الربط الحالي ويبقى في السجل، ثم تختار البطاقة الصحيحة وتعتمدها.")) call("fiscal_link_remove", { p_id: row.id }, "فُكّ الربط. اختر البطاقة الصحيحة ثم اعتمد.", () => { picked = { from, to }; draw(); showPicker(); });
    if (btn.dataset.act === "pick") { picked = { from, to: row.kind === "proposal" && row.cls !== "conflict" ? [] : to }; draw(); showPicker(); }
  }

  function onSubmit(event) {
    event.preventDefault();
    const all = (name) => [...event.target.querySelectorAll(`input[name="${name}"]:checked`)].map((x) => x.value);
    const from = all("from"), to = all("to");
    if (!from.length || !to.length) { message("اختر بطاقة من كل سنة. للموقوفة أو الجديدة استعمل زرّها في الجدول."); return; }
    const cards = (year, seqs) => data.cards.filter((c) => c.year === year && c.entity === tab && seqs.includes(c.seq));
    const problem = problemOf(tab, cards(FROM_YEAR, from), cards(TO_YEAR, to), data.syp_divisor);
    const btn = event.target.querySelector("button");
    if (problem && !REVIEW[problem]) { message(ERRORS[problem]); return; }
    // التأكيد يخص هذا الاختيار وحده: تبديل البطاقة بعد التنبيه يطلب تأكيداً جديداً.
    const pair = `${from}|${to}`;
    if (problem && btn.dataset.pair !== pair) { btn.dataset.pair = pair; btn.textContent = REVIEW[problem][1]; message(ERRORS[problem]); return; }
    approve(from, to, Boolean(problem));
  }

  function applyFilter() {
    const q = norm(settling() ? ui.filter : filter);
    for (const tr of panel.querySelectorAll("[data-q]")) tr.style.display = (!q || tr.dataset.q.includes(q)) && (settling() || !cat || tr.dataset.cat === cat) ? "" : "none";
  }

  function onSearch(event) {
    if (event.target.matches("[data-filter]")) { if (settling()) ui.filter = event.target.value; else filter = event.target.value; applyFilter(); return; }
    if (!event.target.matches("[data-search]")) return;
    const q = norm(event.target.value);
    for (const l of panel.querySelectorAll("[data-n]")) l.style.display = !q || l.dataset.n.includes(q) || l.querySelector("input").checked ? "" : "none";
  }

  async function refresh() {
    const c = client();
    watchAuth(c);
    const started = generation;
    let next = null;
    try { next = await load(c); } catch { next = null; }
    if (started !== generation) return;
    if (!next) { if (!panel) reset(); return; } // انقطاع أثناء العمل لا يغلق الصفحة
    data = next;
    renderChip();
    draw();
  }

  window.ozkFiscalLinkPanel = Object.freeze({ buildTab, boxCheck, bodyHtml, refresh });
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", refresh);
  else refresh();
})();
