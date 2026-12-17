// ============================================================================
// المشروع 1 — سجل الرقابة المحاسبية والإدارية (محرك نقي).
//
// يقارن «مروراً» جديداً لوثائق الإداري (فواتير، سندات، أسعار صرف، إعدادات حساسة)
// بآخر نسخة محفوظة لكل وثيقة، ويُخرج:
//   • نسخاً تاريخية (versions): بصمة SHA-256 للحقول المحاسبية + الوثيقة كاملة.
//   • أحداثاً (events): إنشاء / تعديل بفرق حقلي (قديم ← جديد) / حذف مؤكد.
//
// مبادئ مأخوذة من OCA auditlog (سجل رأس + أسطر قيم قديمة/جديدة) ومن Frappe Version
// (فرق الأسطر الفرعية بالمعرّف الثابت: added / removed / row_changed) — تصميم مستقل.
//
// ضوابط الصدق (لا تُكسر):
//   1. الحذف لا يُعلن إلا من مرور كامل ناجح (pass.complete=true) ولوثيقة داخل نطاق
//      المرور (scope)، ثم يُؤكَّد بعد confirmPasses مرور كامل متتالٍ. مرور ناقص أو
//      فاشل أو انقطاع لا يعدّ غياباً أبداً. عودة الوثيقة تلغي الاشتباه.
//   2. detectedAt = وقت الاكتشاف دائماً. occurredAt فقط إن قدّم المصدر طابعاً تغيّر
//      فعلاً مع هذا التعديل (meta.changedAt + meta.changedAtEvidence)، وإلا null مع
//      نافذة [آخر مشاهدة، وقت الاكتشاف].
//   3. الموظف: لا ادعاء. actor فقط إن قدّمه المصدر مع دليل (meta.actor + meta.actorEvidence)،
//      وإلا null و actorEvidence = "not_available_in_source".
//   4. منع التكرار: eventKey = SHA-256(نوع، وثيقة، بصمة قبل، بصمة بعد) — إعادة تشغيل
//      المرور نفسه تعطي المفتاح نفسه، والقاعدة تفرض تفرّده.
//   5. أول مرور = خط أساس صامت: نسخ بلا أحداث «إنشاء» (لا إغراق بآلاف الأحداث).
//
// شكل الوثيقة الموحّدة (يبنيها control-canonical.js في طبقة مزوّد المحاسبة):
//   { docKey, kind: "invoice"|"voucher"|"fx_rate"|"setting", number, date, partyId, partyName,
//     header: {…}, lines: [{ id, … }], meta: { amountUsd, changedAt, changedAtEvidence, actor,
//     actorEvidence, alert: { severity, reason } } }
// الحقول الداخلة في البصمة: header + lines (+ number/date/partyId). meta لا تدخل البصمة.
//
// التوثيق: docs/control-suite/DESIGN.md §4 المشروع 1.
// ============================================================================
(function () {
  "use strict";

  const core = (typeof globalThis !== "undefined" && globalThis.ozkControlCore)
    || (typeof window !== "undefined" && window.ozkControlCore);
  if (!core) throw new Error("control-audit-trail: load src/control-core.js first");
  const { canonicalJson, sha256Hex, damascusDay, daysBetween, bumpSeverity, maxSeverity, severityRank, round, num, str } = core;

  const DOC_KINDS = Object.freeze(["invoice", "voucher", "fx_rate", "setting"]);
  const DOC_KIND_LABELS = Object.freeze({ invoice: "فاتورة", voucher: "سند", fx_rate: "سعر صرف", setting: "إعداد حساس" });

  const DEFAULTS = Object.freeze({
    confirmPasses: 2,       // مرور كامل متتالٍ قبل إعلان الحذف
    backdateDays: 1,        // وثيقة تاريخها أقدم من يوم الاكتشاف بأكثر من هذا ⇒ «بأثر رجعي»
    bigAmountUsd: 500,      // أثر مالي يرفع الخطورة درجة
    maxEventsPerPass: 5000  // حماية: مرور ينتج أكثر من هذا يُرفض (غالباً خطأ مصدر لا تعديلات حقيقية)
  });

  // نوع التغيير ← تسميته وخطورته الأساسية.
  const CHANGE_TYPES = Object.freeze({
    created: { label: "إنشاء", severity: "info" },
    deleted: { label: "حذف", severity: "critical" },
    price_change: { label: "تغيير سعر", severity: "high" },
    discount_change: { label: "تغيير حسم", severity: "high" },
    party_change: { label: "تغيير الزبون/الطرف", severity: "high" },
    currency_change: { label: "تغيير العملة", severity: "high" },
    rate_change: { label: "تغيير سعر صرف الوثيقة", severity: "high" },
    type_change: { label: "تغيير نوع الوثيقة", severity: "high" },
    amount_change: { label: "تغيير مبلغ", severity: "high" },
    account_change: { label: "تغيير الحساب", severity: "high" },
    item_change: { label: "تبديل مادة", severity: "high" },
    line_removed: { label: "حذف مادة من الفاتورة", severity: "high" },
    line_added: { label: "إضافة مادة للفاتورة", severity: "medium" },
    qty_change: { label: "تغيير كمية", severity: "medium" },
    bonus_change: { label: "تغيير بونص", severity: "medium" },
    store_change: { label: "تغيير المستودع", severity: "medium" },
    unit_change: { label: "تغيير الوحدة", severity: "medium" },
    date_change: { label: "تغيير التاريخ", severity: "medium" },
    total_change: { label: "تغيير الإجمالي", severity: "medium" },
    posting_change: { label: "تغيير حالة الترحيل", severity: "low" },
    remarks_change: { label: "تغيير البيان", severity: "low" },
    value_change: { label: "تغيير قيمة", severity: "medium" },
    other_change: { label: "تغيير آخر", severity: "low" }
  });

  // حقل ← نوع التغيير.
  const HEADER_FIELD_TYPES = Object.freeze({
    partyId: "party_change", currency: "currency_change", rate: "rate_change", book: "type_change",
    docType: "type_change", date: "date_change", discount: "discount_change", total: "total_change",
    posted: "posting_change", remarks: "remarks_change", storeId: "store_change", value: "value_change",
    number: "other_change", amount: "amount_change"
  });
  const LINE_FIELD_TYPES = Object.freeze({
    qty: "qty_change", price: "price_change", bonus: "bonus_change", itemId: "item_change", unit: "unit_change",
    storeId: "store_change", amount: "amount_change", accountId: "account_change", debit: "amount_change",
    currency: "currency_change", rate: "rate_change", discount: "discount_change"
  });
  const FIELD_LABELS = Object.freeze({
    partyId: "الطرف", currency: "العملة", rate: "سعر الصرف", book: "الدفتر/النوع", docType: "نوع الوثيقة",
    date: "التاريخ", discount: "الحسم", total: "الإجمالي", posted: "مرحّلة", remarks: "البيان", storeId: "المستودع",
    value: "القيمة", number: "الرقم", amount: "المبلغ", qty: "الكمية", price: "السعر", bonus: "البونص",
    itemId: "المادة", unit: "الوحدة", accountId: "الحساب", debit: "مدين/دائن"
  });

  const NOT_AVAILABLE = "not_available_in_source";

  function resolveOptions(opts) {
    const o = { ...DEFAULTS, ...opts };
    for (const k of Object.keys(DEFAULTS)) {
      if (!Number.isFinite(Number(o[k])) || Number(o[k]) < 0) throw new Error(`control-audit-trail: bad option ${k}`);
      o[k] = Number(o[k]);
    }
    if (o.confirmPasses < 1) throw new Error("control-audit-trail: confirmPasses must be ≥ 1");
    return o;
  }

  // حقول السطر للعرض فقط (اسم المادة) أو المشتقة (تبدأ بـ"_"، مثل الكلفة الوسطية التي يعيد الإداري حسابها
  // بلا أي تعديل من المستخدم) لا تدخل البصمة ولا الفرق: إعادة تسمية مادة ليست تعديلاً على الفاتورة.
  const isDisplayField = (f) => f === "label" || f.startsWith("_");
  function hashedLine(l) {
    const out = {};
    for (const k of Object.keys(l || {})) if (!isDisplayField(k)) out[k] = l[k];
    return out;
  }

  // ما يدخل البصمة فقط.
  function hashedBody(doc) {
    return {
      kind: doc.kind, number: str(doc.number), date: doc.date || null, partyId: str(doc.partyId) || null,
      header: doc.header || {}, lines: [...(doc.lines || [])].map(hashedLine).sort((a, b) => str(a.id).localeCompare(str(b.id), "en"))
    };
  }

  function docHash(doc) {
    return sha256Hex(canonicalJson(hashedBody(doc)));
  }

  function validateDoc(doc) {
    if (!doc || typeof doc !== "object") return "not an object";
    if (!str(doc.docKey)) return "docKey required";
    if (!DOC_KINDS.includes(doc.kind)) return `unknown kind ${doc.kind}`;
    if (!str(doc.docKey).startsWith(`${doc.kind === "fx_rate" ? "fx" : doc.kind}:`)) return "docKey prefix must match kind";
    if (doc.lines && !Array.isArray(doc.lines)) return "lines must be an array";
    const ids = new Set();
    for (const l of doc.lines || []) {
      const id = str(l && l.id);
      if (!id) return "line id required";
      if (ids.has(id)) return `duplicate line id ${id}`;
      ids.add(id);
    }
    return null;
  }

  function same(a, b) {
    return canonicalJson(a === undefined ? null : a) === canonicalJson(b === undefined ? null : b);
  }

  // فرق بنيوي على نمط Frappe: changed (رأس)، added / removed / rowChanged (أسطر بالمعرّف).
  function diffDocs(oldDoc, newDoc) {
    const out = { changed: [], added: [], removed: [], rowChanged: [] };
    const oh = { number: str(oldDoc.number), date: oldDoc.date || null, partyId: str(oldDoc.partyId) || null, ...oldDoc.header };
    const nh = { number: str(newDoc.number), date: newDoc.date || null, partyId: str(newDoc.partyId) || null, ...newDoc.header };
    const hkeys = [...new Set([...Object.keys(oh), ...Object.keys(nh)])].sort();
    for (const k of hkeys) {
      if (!same(oh[k], nh[k])) out.changed.push({ field: k, old: oh[k] === undefined ? null : oh[k], new: nh[k] === undefined ? null : nh[k] });
    }
    const oldLines = new Map((oldDoc.lines || []).map((l) => [str(l.id), l]));
    const newLines = new Map((newDoc.lines || []).map((l) => [str(l.id), l]));
    for (const [id, l] of newLines) {
      if (!oldLines.has(id)) { out.added.push(l); continue; }
      const o = oldLines.get(id);
      const fields = [...new Set([...Object.keys(o), ...Object.keys(l)])].filter((f) => f !== "id" && !isDisplayField(f)).sort();
      const changes = [];
      for (const f of fields) if (!same(o[f], l[f])) changes.push({ field: f, old: o[f] === undefined ? null : o[f], new: l[f] === undefined ? null : l[f] });
      if (changes.length) out.rowChanged.push({ id, label: str(l.label || o.label), changes });
    }
    for (const [id, l] of oldLines) if (!newLines.has(id)) out.removed.push(l);
    return out;
  }

  function typesOfDiff(diff) {
    const t = new Set();
    for (const c of diff.changed) t.add(HEADER_FIELD_TYPES[c.field] || "other_change");
    for (const r of diff.rowChanged) for (const c of r.changes) t.add(LINE_FIELD_TYPES[c.field] || "other_change");
    if (diff.added.length) t.add("line_added");
    if (diff.removed.length) t.add("line_removed");
    return [...t];
  }

  function primaryType(types) {
    // الأعلى خطورة؛ وعند التعادل يُفضّل السبب على النتيجة (الإجمالي نتيجة لتغيّر الأسطر).
    const rank = (t) => severityRank((CHANGE_TYPES[t] || CHANGE_TYPES.other_change).severity) * 10 + (t === "total_change" || t === "other_change" ? 0 : 1);
    let best = null;
    for (const t of types) if (!best || rank(t) > rank(best)) best = t;
    return best || "other_change";
  }

  function isBackdated(doc, detectedDay, o) {
    if (!doc || !doc.date || !detectedDay) return false;
    const age = daysBetween(doc.date, detectedDay);
    return age !== null && age > o.backdateDays;
  }

  function amountUsd(doc) {
    const v = doc && doc.meta ? doc.meta.amountUsd : null;
    return v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v);
  }

  function severityFor({ base, doc, detectedDay, impactUsd, alert }, o) {
    let sev = base;
    const tags = [];
    if (isBackdated(doc, detectedDay, o)) { sev = bumpSeverity(sev); tags.push("backdated"); }
    if (impactUsd !== null && Math.abs(impactUsd) >= o.bigAmountUsd) { sev = bumpSeverity(sev); tags.push("large_amount"); }
    if (alert && alert.severity) { sev = maxSeverity(sev, alert.severity); tags.push("source_alert"); }
    return { severity: sev, tags };
  }

  function timing(doc, prevEntry, detectedAt, isModification) {
    const m = (doc && doc.meta) || {};
    const prevChanged = prevEntry && prevEntry.doc && prevEntry.doc.meta ? prevEntry.doc.meta.changedAt : null;
    // طابع المصدر يُقبل دليلاً فقط إن تغيّر مع هذا التعديل (وإلا فهو طابع تعديل سابق).
    const evidenced = m.changedAt && m.changedAtEvidence && (!isModification || str(m.changedAt) !== str(prevChanged));
    return {
      occurredAt: evidenced ? m.changedAt : null,
      occurredEvidence: evidenced ? m.changedAtEvidence : NOT_AVAILABLE,
      windowFrom: prevEntry ? prevEntry.lastSeenAt : null,
      windowTo: detectedAt
    };
  }

  function actorOf(doc) {
    const m = (doc && doc.meta) || {};
    if (str(m.actor) && str(m.actorEvidence)) return { actor: str(m.actor), actorEvidence: str(m.actorEvidence) };
    return { actor: null, actorEvidence: NOT_AVAILABLE };
  }

  // رقما النسخة جزء من المفتاح: A→B→A→B تعديلان حقيقيان مختلفان بنفس البصمتين، ولا يجوز أن يبتلع
  // ON CONFLICT الثاني. إعادة المرور نفسه على الحالة نفسها تعطي النسختين نفسيهما ⇒ المفتاح نفسه (idempotent).
  function eventKey(type, docKey, fromHash, toHash, fromVersion, toVersion) {
    return sha256Hex(canonicalJson(["ozk-control-audit-v2", type === "created" || type === "deleted" ? type : "modified", docKey, fromHash || null, toHash || null,
      fromVersion ?? null, toVersion ?? null]));
  }

  function baseEvent(doc, entry) {
    const d = doc || (entry && entry.doc) || {};
    return {
      docKind: d.kind, docKey: d.docKey, docNumber: str(d.number) || null, docDate: d.date || null,
      partyId: str(d.partyId) || null, partyName: str(d.partyName) || null
    };
  }

  function emptyState() {
    return { schema: 1, baselineDone: false, docs: {}, passes: 0, lastCompletePassAt: null };
  }

  function cloneState(state) {
    if (!state || typeof state !== "object" || state.schema !== 1 || typeof state.docs !== "object") return emptyState();
    return { ...state, docs: { ...state.docs } };
  }

  // المرور: { observedAt, complete, scope: { fromDay, kinds[] }, documents[], source }
  function runAuditPass(prevState, pass, opts) {
    const o = resolveOptions(opts);
    const state = cloneState(prevState);
    const detectedAt = str(pass && pass.observedAt);
    if (!detectedAt || !Number.isFinite(Date.parse(detectedAt))) return { ok: false, reason: "observedAt required", state: prevState, events: [], versions: [] };
    const detectedDay = damascusDay(detectedAt);
    const docs = Array.isArray(pass.documents) ? pass.documents : null;
    if (!docs) return { ok: false, reason: "documents must be an array", state: prevState, events: [], versions: [] };

    // سلامة المرور قبل أي حكم: مرور فيه وثيقة تالفة أو مكررة يُرفض كله (لا نصف حكم).
    const seen = new Map();
    for (const d of docs) {
      const err = validateDoc(d);
      if (err) return { ok: false, reason: `invalid document ${str(d && d.docKey)}: ${err}`, state: prevState, events: [], versions: [] };
      if (seen.has(d.docKey)) return { ok: false, reason: `duplicate docKey ${d.docKey}`, state: prevState, events: [], versions: [] };
      seen.set(d.docKey, d);
    }

    const baseline = !state.baselineDone;
    const events = [];
    const versions = [];
    const stats = { baseline, documents: docs.length, created: 0, modified: 0, unchanged: 0, deleted: 0, missingPending: 0, reappeared: 0 };

    for (const d of docs) {
      const hash = docHash(d);
      const prev = state.docs[d.docKey];
      if (prev && prev.hash === hash && !prev.deleted) {
        if (prev.missing) stats.reappeared++;
        state.docs[d.docKey] = { ...prev, lastSeenAt: detectedAt, missing: null, doc: d };
        stats.unchanged++;
        continue;
      }
      const version = prev ? num(prev.version) + 1 : 1;
      versions.push({ docKey: d.docKey, version, hash, doc: d, observedAt: detectedAt });
      const amt = amountUsd(d);
      if (!prev || prev.deleted) {
        if (!baseline) {
          const sev = severityFor({ base: CHANGE_TYPES.created.severity, doc: d, detectedDay, impactUsd: null, alert: d.meta && d.meta.alert }, o);
          events.push({
            eventKey: eventKey("created", d.docKey, prev ? prev.hash : null, hash, prev ? prev.version : null, version), eventType: prev && prev.deleted ? "created" : "created",
            tags: ["created", ...(prev && prev.deleted ? ["recreated_after_delete"] : []), ...sev.tags], severity: sev.severity,
            ...baseEvent(d), fromVersion: prev ? prev.version : null, toVersion: version, fromHash: prev ? prev.hash : null, toHash: hash,
            changes: { changed: [], added: [], removed: [], rowChanged: [] }, amountUsd: amt, impactUsd: null,
            detectedAt, ...timing(d, prev, detectedAt, false), ...actorOf(d)
          });
          stats.created++;
        }
      } else {
        const diff = diffDocs(prev.doc, d);
        const types = typesOfDiff(diff);
        const type = primaryType(types);
        const prevAmt = amountUsd(prev.doc);
        const impact = amt !== null && prevAmt !== null ? round(amt - prevAmt, 2) : null;
        const sev = severityFor({ base: (CHANGE_TYPES[type] || CHANGE_TYPES.other_change).severity, doc: d, detectedDay, impactUsd: impact, alert: d.meta && d.meta.alert }, o);
        events.push({
          eventKey: eventKey(type, d.docKey, prev.hash, hash, prev.version, version), eventType: type, tags: [...types, ...sev.tags], severity: sev.severity,
          ...baseEvent(d), fromVersion: prev.version, toVersion: version, fromHash: prev.hash, toHash: hash,
          changes: diff, amountUsd: amt, impactUsd: impact, detectedAt, ...timing(d, prev, detectedAt, true), ...actorOf(d)
        });
        stats.modified++;
      }
      state.docs[d.docKey] = { hash, version, doc: d, firstSeenAt: prev && !prev.deleted ? prev.firstSeenAt : detectedAt, lastSeenAt: detectedAt, missing: null, deleted: false };
    }

    // الحذف: من مرور كامل فقط، داخل نطاقه فقط، وبعد تأكيد متتالٍ.
    if (pass.complete === true && !baseline) {
      const scope = pass.scope || {};
      const kinds = Array.isArray(scope.kinds) && scope.kinds.length ? new Set(scope.kinds) : new Set(DOC_KINDS);
      const fromDay = core.isDay(scope.fromDay) ? scope.fromDay : null;
      for (const [key, entry] of Object.entries(state.docs)) {
        if (seen.has(key) || entry.deleted) continue;
        const doc = entry.doc || {};
        if (!kinds.has(doc.kind)) continue;
        // خارج النافذة الزمنية: خرج من نطاق المرور ولم يُحذف.
        if (fromDay && (!doc.date || doc.date < fromDay)) continue;
        const missing = entry.missing ? { since: entry.missing.since, passes: entry.missing.passes + 1 } : { since: detectedAt, passes: 1 };
        if (missing.passes >= o.confirmPasses) {
          const amt = amountUsd(doc);
          const sev = severityFor({ base: CHANGE_TYPES.deleted.severity, doc, detectedDay, impactUsd: amt !== null ? -amt : null, alert: null }, o);
          events.push({
            eventKey: eventKey("deleted", key, entry.hash, null, entry.version, null), eventType: "deleted", tags: ["deleted", ...sev.tags], severity: sev.severity,
            ...baseEvent(null, entry), fromVersion: entry.version, toVersion: null, fromHash: entry.hash, toHash: null,
            changes: { changed: [], added: [], removed: doc.lines || [], rowChanged: [] }, amountUsd: amt, impactUsd: amt !== null ? round(-amt, 2) : null,
            detectedAt, occurredAt: null, occurredEvidence: NOT_AVAILABLE, windowFrom: entry.lastSeenAt, windowTo: detectedAt,
            evidence: { absentFromCompletePasses: missing.passes, missingSince: missing.since, scope: { fromDay, kinds: [...kinds] } },
            actor: null, actorEvidence: NOT_AVAILABLE
          });
          state.docs[key] = { ...entry, missing: null, deleted: true, deletedAt: detectedAt };
          stats.deleted++;
        } else {
          state.docs[key] = { ...entry, missing };
          stats.missingPending++;
        }
      }
      state.lastCompletePassAt = detectedAt;
    }

    if (events.length > o.maxEventsPerPass) {
      return { ok: false, reason: `too many events (${events.length}) — source problem suspected; nothing recorded`, state: prevState, events: [], versions: [] };
    }
    state.baselineDone = true;
    state.passes = num(state.passes) + 1;
    return { ok: true, state, events, versions, stats };
  }

  // ---- البحث والعرض -----------------------------------------------------------
  function describeChange(c) {
    return `${FIELD_LABELS[c.field] || c.field}: ${c.old === null ? "—" : c.old} ← ${c.new === null ? "—" : c.new}`;
  }

  function describeEvent(e) {
    const parts = [];
    const ch = e.changes || {};
    for (const c of ch.changed || []) parts.push(describeChange(c));
    for (const r of ch.rowChanged || []) for (const c of r.changes) parts.push(`${r.label || `سطر ${r.id}`} — ${describeChange(c)}`);
    for (const l of ch.added || []) if (e.eventType !== "created") parts.push(`أُضيف: ${str(l.label) || `سطر ${l.id}`}`);
    for (const l of ch.removed || []) if (e.eventType !== "deleted") parts.push(`حُذف: ${str(l.label) || `سطر ${l.id}`}`);
    return parts;
  }

  function filterEvents(events, f) {
    const q = f || {};
    const needle = str(q.text).toLowerCase();
    return (events || []).filter((e) => {
      if (q.severities && q.severities.length && !q.severities.includes(e.severity)) return false;
      if (q.types && q.types.length && !q.types.includes(e.eventType) && !(e.tags || []).some((t) => q.types.includes(t))) return false;
      if (q.docKinds && q.docKinds.length && !q.docKinds.includes(e.docKind)) return false;
      if (q.fromDay && damascusDay(e.detectedAt) < q.fromDay) return false;
      if (q.toDay && damascusDay(e.detectedAt) > q.toDay) return false;
      if (q.party && !str(e.partyName).includes(str(q.party)) && str(e.partyId) !== str(q.party)) return false;
      if (q.docNumber && str(e.docNumber) !== str(q.docNumber)) return false;
      if (q.actor && str(e.actor) !== str(q.actor)) return false;
      if (q.reviewStatus && (e.reviewStatus || "open") !== q.reviewStatus) return false;
      if (needle && !`${e.docNumber} ${e.partyName} ${(e.tags || []).join(" ")}`.toLowerCase().includes(needle)) return false;
      return true;
    });
  }

  function summarize(events) {
    const bySeverity = {};
    const byType = {};
    for (const e of events || []) {
      bySeverity[e.severity] = (bySeverity[e.severity] || 0) + 1;
      byType[e.eventType] = (byType[e.eventType] || 0) + 1;
    }
    return { total: (events || []).length, bySeverity, byType, openCritical: (events || []).filter((e) => e.severity === "critical" && (e.reviewStatus || "open") === "open").length };
  }

  const api = Object.freeze({
    DOC_KINDS, DOC_KIND_LABELS, DEFAULTS, CHANGE_TYPES, FIELD_LABELS, NOT_AVAILABLE,
    docHash, diffDocs, typesOfDiff, primaryType, eventKey, emptyState, runAuditPass,
    describeEvent, filterEvents, summarize, validateDoc
  });
  if (typeof window !== "undefined") window.ozkControlAuditTrail = api;
  if (typeof globalThis !== "undefined") globalThis.ozkControlAuditTrail = api;
})();
