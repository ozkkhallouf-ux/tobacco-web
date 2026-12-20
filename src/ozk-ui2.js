/* ============================================================================
 * OZK UI 2.0 — شريط تنقل أفقي للكمبيوتر + بحث سريع (Cmd/Ctrl + K).
 *
 * المبدأ: هذه الوحدة **لا تملك أي وظيفة ولا أي صلاحية**. مصدر الحقيقة الوحيد
 * للتنقل هو القائمة الجانبية الأصلية (`#app .sidebar nav`) التي يبنيها app.js
 * وتضيف إليها كل وحدة زرّها بعد فحص `ozkCanAccessRoute`. الشريط العلوي «إسقاط»
 * لتلك القائمة: يقرأ أزرارها الظاهرة فعلاً، ويجمّعها في أقسام، وعند الضغط ينفّذ
 * `click()` على الزر الأصلي نفسه. لذلك:
 *   • لا يظهر في الشريط إلا ما يظهر في القائمة الجانبية لهذا المستخدم بالذات؛
 *   • لا رابط وهمي ولا صفحة فارغة: كل عنصر زر حقيقي موجود؛
 *   • أي وظيفة تُضاف مستقبلاً للقائمة تظهر تلقائياً (في «المزيد» إن لم تُصنَّف).
 *
 * العزل عن الهاتف: كل المظهر في src/ozk-ui2.css داخل
 * `@media (min-width: 1200px)` ومحصور بالصنف `html.ozk-ui2`. تحت 1200px يبقى
 * الشريط العلوي مخفياً ولا يتغيّر أي شيء في واجهة الآيفون.
 *
 * التبديل والرجوع (Feature Flag):
 *   • appConfig.ui2.enabled = false  ⇒ مفتاح إيقاف شامل (يعود الجميع للقديم).
 *   • appConfig.ui2.defaultOn        ⇒ التصميم الافتراضي على الكمبيوتر.
 *   • localStorage["ozk-ui2-pref"] = "2" | "classic" ⇒ تفضيل الجهاز، يغيّره المالك
 *     وحده من زر التبديل أو من لوحة البحث السريع. لا يمسّ الصلاحيات ولا البيانات.
 * ========================================================================== */
(function () {
  "use strict";

  const PREF_KEY = "ozk-ui2-pref";
  const DESKTOP_QUERY = "(min-width: 1200px)";
  const icon = (name, size) => (window.OzkUi2Icons ? window.OzkUi2Icons.icon(name, size) : "");

  // الأقسام بالترتيب المعروض. short: اسم الشريط، title: عنوان القائمة.
  const SECTIONS = [
    { id: "home", short: "الرئيسية", title: "الرئيسية", icon: "home" },
    { id: "control", short: "الإدارة والرقابة", tight: "الإدارة", title: "الإدارة والرقابة", icon: "shield-check" },
    { id: "sales", short: "المبيعات", title: "المبيعات", icon: "chart-line" },
    { id: "customers", short: "الزبائن", title: "الزبائن", icon: "users" },
    { id: "pricing", short: "المواد والتسعير", tight: "التسعير", title: "المواد والتسعير", icon: "tags" },
    { id: "stock", short: "المستودعات والجرد", tight: "المستودعات", title: "المستودعات والجرد", icon: "building-warehouse" },
    { id: "purchases", short: "المشتريات", title: "المشتريات", icon: "truck" },
    { id: "reports", short: "التقارير", title: "التقارير", icon: "report" },
    { id: "settings", short: "الإعدادات", title: "الإعدادات والأدوات", icon: "settings" },
    { id: "more", short: "المزيد", title: "وظائف أخرى", icon: "layout-dashboard" }
  ];

  // مفتاح العنصر: اسم المسار، أو "action:<اسم>" للأزرار التي تعمل بـdata-action.
  const ITEM_META = {
    overview: { section: "home", icon: "home" },
    dailySummary: { section: "home", icon: "calendar-stats" },
    control: { section: "control", icon: "shield-check" },
    command: { section: "control", icon: "brain" },
    decision: { section: "control", icon: "target-arrow" },
    sales: { section: "sales", icon: "file-invoice" },
    salesAnalytics: { section: "sales", icon: "chart-bar" },
    customerIntel: { section: "customers", icon: "user-star" },
    balances: { section: "customers", icon: "credit-card" },
    requests: { section: "customers", icon: "clipboard-list" },
    pricing: { section: "pricing", icon: "tags" },
    "action:spr-nav-open": { section: "pricing", icon: "clipboard-list" },
    ameen: { section: "stock", icon: "package" },
    warehouses: { section: "stock", icon: "building-warehouse" },
    inventoryRecon: { section: "stock", icon: "clipboard-check" },
    smartInventory: { section: "stock", icon: "checklist" },
    purchases: { section: "purchases", icon: "shopping-cart" },
    dashboard: { section: "reports", icon: "report-analytics" },
    staff: { section: "settings", icon: "users-group" },
    ai: { section: "settings", icon: "robot" },
    login: { section: "settings", icon: "login-2" }
  };

  const HINTS = {
    command: "لوحة القيادة التنفيذية للمالك",
    control: "الرقابة على المبيعات والتحصيل والتدقيق",
    customerIntel: "تحليل سلوك الزبائن والحدود الذكية",
    "action:spr-nav-open": "فواتير التسعير بانتظار المراجعة"
  };

  let appEl = null;
  let topnav = null;
  let lastSignature = "";
  let items = [];
  let openSection = "";
  let palette = null;
  let paletteState = { query: "", index: 0, results: [] };
  let scheduled = false;
  const desktopMql = window.matchMedia ? window.matchMedia(DESKTOP_QUERY) : { matches: false, addEventListener() {} };

  // ------------------------------------------------------------------ flag
  function config() {
    const cfg = (window.appConfig && window.appConfig.ui2) || {};
    return { enabled: cfg.enabled !== false, defaultOn: cfg.defaultOn === true };
  }
  function readPref() {
    try { return localStorage.getItem(PREF_KEY) || ""; } catch { return ""; }
  }
  function isActive() {
    const cfg = config();
    if (!cfg.enabled) return false;
    const pref = readPref();
    if (pref === "2") return true;
    if (pref === "classic") return false;
    return cfg.defaultOn;
  }
  // كل تعديل على الصفحة (الشريط، مسار الصفحة، بطاقات الأقسام) يجري على الكمبيوتر فقط:
  // تحت 1200px لا يُلمس DOM الصفحة إطلاقاً، فتبقى واجهة الآيفون كما هي حرفياً.
  function desktopActive() {
    return isActive() && desktopMql.matches;
  }
  function ownerNow() {
    try { return typeof isOwner === "function" && Boolean(isOwner()); } catch { return false; }
  }
  function setPref(value) {
    if (!ownerNow()) return; // التبديل للمالك وحده
    try { localStorage.setItem(PREF_KEY, value); } catch { /* وضع خاص: يبقى للجلسة الحالية فقط */ }
    applyFlag();
  }
  function applyFlag() {
    const active = isActive();
    document.documentElement.classList.toggle("ozk-ui2", active);
    if (!active) {
      closeMenu();
      closePalette();
    }
    lastSignature = "";
    sync();
  }

  // ------------------------------------------------------------ projection
  function cleanLabel(text) {
    // يحذف الإيموجي والرموز في بداية النص («🏠 الرئيسية» ⇒ «الرئيسية»).
    return String(text || "")
      .replace(/^[\s\u00A0]*(?:[\p{Extended_Pictographic}\p{Emoji_Presentation}\u200D\uFE0F\u20E3]|\p{So})+[\s\u00A0]*/u, "")
      .replace(/\s+/g, " ")
      .trim();
  }
  function keyOf(node) {
    if (node.dataset.route) return node.dataset.route;
    if (node.dataset.action) return `action:${node.dataset.action}`;
    return "";
  }
  function sidebarNav() {
    return appEl ? appEl.querySelector(".sidebar nav") : null;
  }
  // بعض الصفحات (مثل مركز الرقابة) ترسم قائمتها الجانبية دون أزرار وحدات أخرى
  // (عيب قائم في الواجهة الكلاسيكية). كي لا «تختفي» أقسام من الشريط عند فتح تلك
  // الصفحات، تُحفظ عناصر المسارات التي ظهرت فعلاً لهذا الحساب طوال الجلسة نفسها
  // (تُمسح عند تغيّر الحساب)، ويُعاد فحص الصلاحية عند كل عرض وعند كل ضغطة.
  let seenOwner = "";
  const seen = new Map();
  const ORDER = Object.keys(ITEM_META);
  function sessionKey() {
    try { return typeof state === "object" && state && state.session ? `${state.session.id || ""}|${state.session.email || ""}|${state.session.accessRole || ""}` : ""; } catch { return ""; }
  }
  function routeAllowed(key) {
    try { return typeof window.ozkCanAccessRoute === "function" ? Boolean(window.ozkCanAccessRoute(key)) : false; } catch { return false; }
  }
  function readItems() {
    const nav = sidebarNav();
    if (!nav) return [];
    const owner = sessionKey();
    if (owner !== seenOwner) { seen.clear(); seenOwner = owner; }
    const present = new Map();
    nav.querySelectorAll("[data-route], [data-action]").forEach((node) => {
      const key = keyOf(node);
      if (!key || present.has(key)) return;
      const meta = ITEM_META[key] || { section: "more", icon: "layout-dashboard" };
      const hint = HINTS[key] || node.getAttribute("title") || "";
      const item = { key, label: cleanLabel(node.textContent) || key, hint, section: meta.section, icon: meta.icon, active: isCurrent(key, node) };
      present.set(key, item);
      if (!key.startsWith("action:")) seen.set(key, { ...item, active: false });
    });
    // عناصر مسارات ظهرت سابقاً لهذا الحساب ولم تُرسم في هذه الصفحة: تبقى إن بقيت مسموحة.
    for (const [key, item] of seen) {
      if (present.has(key)) continue;
      if (!routeAllowed(key)) { seen.delete(key); continue; }
      present.set(key, { ...item, active: key === currentRoute() });
    }
    const rank = (key) => { const i = ORDER.indexOf(key); return i < 0 ? ORDER.length : i; };
    return [...present.values()].sort((a, b) => rank(a.key) - rank(b.key));
  }
  // الصفحة الحالية من state.route لا من صنف .active: الأزرار التي تحقنها الوحدات
  // تنسخ className من أول زر في القائمة، فقد ترث «active» خطأً (عيب قائم في القائمة الجانبية).
  function currentRoute() {
    try { return typeof state === "object" && state ? String(state.route || "") : ""; } catch { return ""; }
  }
  function isCurrent(key, node) {
    if (key.startsWith("action:")) return node.classList.contains("active");
    return key === currentRoute();
  }
  function findOriginal(key) {
    const nav = sidebarNav();
    if (!nav) return null;
    return [...nav.querySelectorAll("[data-route], [data-action]")].find((node) => keyOf(node) === key) || null;
  }
  function activate(key) {
    closeMenu();
    closePalette();
    const node = findOriginal(key);
    if (node) node.click();
    else if (!key.startsWith("action:") && routeAllowed(key) && typeof setRoute === "function") setRoute(key);
    else return;
    window.scrollTo({ top: 0, behavior: "auto" });
  }
  function grouped() {
    return SECTIONS.map((section) => ({ ...section, items: items.filter((item) => item.section === section.id) }))
      .filter((section) => section.items.length);
  }

  // --------------------------------------------------------------- render
  function esc(value) {
    return String(value ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[ch]);
  }
  function isMac() {
    return /Mac|iPhone|iPad/i.test(navigator.platform || navigator.userAgent || "");
  }
  function brandMarkup() {
    const name = (window.appConfig && window.appConfig.name) || "OZK TOBACCO";
    return `<button type="button" class="ozk-tn-brand" data-ozk-tn="home" aria-label="${esc(name)} — الرئيسية">
      <img src="public/icons/ozk-logo-2026-lockup.png?v=tobacco-179" alt="" width="132" height="34"></button>`;
  }
  function sectionMarkup(section) {
    const active = section.items.some((item) => item.active);
    if (section.items.length === 1) {
      const item = section.items[0];
      return `<li class="ozk-tn-section"><button type="button" class="ozk-tn-link${active ? " is-active" : ""}" data-ozk-item="${esc(item.key)}"${active ? ' aria-current="page"' : ""} title="${esc(item.hint)}">
        ${icon(item.icon, 18)}<span>${esc(section.id === "more" || section.id === "settings" ? item.label : section.short)}</span></button></li>`;
    }
    const open = openSection === section.id;
    const mega = section.items.length >= 4;
    const list = section.items.map((item) => `
      <li role="none"><button type="button" role="menuitem" class="ozk-tn-item${item.active ? " is-active" : ""}" data-ozk-item="${esc(item.key)}"${item.active ? ' aria-current="page"' : ""}>
        <span class="ozk-tn-item-icon">${icon(item.icon, 20)}</span>
        <span class="ozk-tn-item-text"><strong>${esc(item.label)}</strong>${item.hint ? `<small>${esc(item.hint)}</small>` : ""}</span>
      </button></li>`).join("");
    return `<li class="ozk-tn-section${open ? " is-open" : ""}">
      <button type="button" class="ozk-tn-link${active ? " is-active" : ""}" data-ozk-section="${esc(section.id)}" aria-haspopup="menu" aria-expanded="${open}" aria-controls="ozk-tn-menu-${esc(section.id)}">
        ${icon(section.icon, 18)}<span class="ozk-tn-label" data-full="${esc(section.short)}" data-tight="${esc(section.tight || section.short)}">${esc(section.short)}</span>${icon("chevron-down", 14)}
      </button>
      <div class="ozk-tn-menu${mega ? " is-mega" : ""}" id="ozk-tn-menu-${esc(section.id)}" ${open ? "" : "hidden"}>
        <div class="ozk-tn-menu-head">${icon(section.icon, 16)}<span>${esc(section.title)}</span></div>
        <ul role="menu" aria-label="${esc(section.title)}">${list}</ul>
      </div>
    </li>`;
  }
  function toolsMarkup() {
    const owner = ownerNow();
    const key = isMac() ? "⌘ K" : "Ctrl K";
    return `<div class="ozk-tn-tools">
      <button type="button" class="ozk-tn-search" data-ozk-tn="palette" aria-label="بحث سريع (${esc(key)})" title="بحث سريع وتنقل بين الصفحات">
        ${icon("search", 17)}<span class="ozk-tn-search-label">بحث سريع…</span><kbd dir="ltr">${esc(key)}</kbd>
      </button>
      ${owner ? `<button type="button" class="ozk-tn-icon-btn" data-ozk-tn="classic" title="الرجوع إلى الواجهة الكلاسيكية (القائمة الجانبية)" aria-label="الرجوع إلى الواجهة الكلاسيكية">${icon("layout-sidebar-right", 18)}</button>` : ""}
    </div>`;
  }
  function build() {
    const sections = grouped();
    topnav.innerHTML = `<div class="ozk-tn-inner">
      ${brandMarkup()}
      <nav class="ozk-tn-nav" aria-label="التنقل الرئيسي"><ul class="ozk-tn-sections">${sections.map(sectionMarkup).join("")}</ul></nav>
      ${toolsMarkup()}
    </div>`;
    fit();
    if (openSection) positionMenu(openSection);
  }

  // منع التكدّس: إن لم تتّسع الأقسام تُخفى أيقوناتها، ثم تُختصر الأسماء الطويلة
  // وتُخفى كلمة «بحث سريع». لا يُقصّ أي قسم أبداً.
  const FIT_STEPS = ["", "is-compact", "is-compact is-tight"];
  function fit() {
    if (!topnav || !desktopMql.matches) return;
    const nav = topnav.querySelector(".ozk-tn-nav");
    const list = topnav.querySelector(".ozk-tn-sections");
    if (!nav || !list) return;
    for (const step of FIT_STEPS) {
      topnav.classList.remove("is-compact", "is-tight");
      if (step) topnav.classList.add(...step.split(" "));
      topnav.querySelectorAll(".ozk-tn-label").forEach((el) => {
        el.textContent = topnav.classList.contains("is-tight") ? el.dataset.tight : el.dataset.full;
      });
      if (list.scrollWidth <= list.clientWidth + 1) return;
    }
  }

  function ensureTopnav() {
    if (topnav && document.body.contains(topnav)) return;
    topnav = document.createElement("header");
    topnav.id = "ozk-topnav";
    topnav.className = "ozk-topnav";
    topnav.setAttribute("data-ozk-ui2", "");
    topnav.addEventListener("click", onTopnavClick);
    topnav.addEventListener("keydown", onTopnavKey);
    document.body.insertBefore(topnav, appEl || document.body.firstChild);
  }

  function removeDecorations() {
    if (!appEl) return;
    appEl.querySelectorAll(".ozk-ui2-crumb, .ozk-ui2-sections, [data-ozk-tn='ui2-on']").forEach((node) => node.remove());
  }

  // عناصر مساعدة داخل #app (مسار الصفحة، زر الرجوع للمالك، صفحة الرئيسية).
  function decoratePage() {
    if (!appEl) return;
    const topbar = appEl.querySelector(".main > .topbar");
    const active = isActive();
    decorateReturnButton(topbar, active);
    if (!active || !topbar) return;
    decorateCrumb(topbar);
    decorateOverview();
    decorateQuickCards();
  }

  // زر العودة إلى 2.0 للمالك من الواجهة الكلاسيكية على الكمبيوتر (يظهر ≥1200px فقط عبر CSS).
  function decorateReturnButton(topbar, active) {
    const actions = topbar && topbar.querySelector(".topbar-actions");
    const existing = appEl.querySelector("[data-ozk-tn='ui2-on']");
    const wanted = Boolean(actions) && !active && config().enabled && ownerNow();
    if (!wanted) { if (existing) existing.remove(); return; }
    if (existing) return;
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "button secondary ozk-ui2-return";
    btn.dataset.ozkTn = "ui2-on";
    btn.title = "تفعيل واجهة OZK 2.0 (الشريط العلوي)";
    btn.textContent = "واجهة 2.0";
    btn.addEventListener("click", () => setPref("2"));
    actions.insertBefore(btn, actions.firstChild);
  }

  // مسار الصفحة (القسم › الصفحة) فوق العنوان.
  function decorateCrumb(topbar) {
    const current = items.find((item) => item.active);
    const section = current && SECTIONS.find((s) => s.id === current.section);
    let crumb = topbar.querySelector(".ozk-ui2-crumb");
    if (!section || section.id === "home") { if (crumb) crumb.remove(); return; }
    const text = `${section.title} › ${current.label}`;
    if (!crumb) {
      const holder = topbar.firstElementChild;
      if (!holder) return;
      crumb = document.createElement("div");
      crumb.className = "ozk-ui2-crumb";
      crumb.setAttribute("data-ozk-ui2", "");
      holder.insertBefore(crumb, holder.firstChild);
    }
    if (crumb.textContent !== text) crumb.textContent = text;
  }

  // الرئيسية على الكمبيوتر: بطاقات الأقسام من عناصر التنقل المسموح بها فقط (بلا أي بيانات جديدة).
  function decorateOverview() {
    const route = typeof state === "object" && state ? state.route : "";
    const main = appEl.querySelector(".route-overview .main");
    const existing = appEl.querySelector(".ozk-ui2-sections");
    if (route !== "overview" || !main) { if (existing) existing.remove(); return; }
    const sections = grouped().filter((section) => section.id !== "home");
    const signature = sections.map((s) => `${s.id}:${s.items.map((i) => i.key).join(",")}`).join("|");
    if (existing && existing.dataset.sig === signature) return;
    const html = sections.map((section) => `
      <article class="ozk-ui2-section-card">
        <header>${icon(section.icon, 20)}<h3>${esc(section.title)}</h3></header>
        <ul>${section.items.map((item) => `<li><button type="button" data-ozk-item="${esc(item.key)}">${icon(item.icon, 16)}<span>${esc(item.label)}</span></button></li>`).join("")}</ul>
      </article>`).join("");
    const panel = existing || document.createElement("section");
    panel.className = "panel wide ozk-ui2-sections";
    panel.setAttribute("data-ozk-ui2", "");
    panel.dataset.sig = signature;
    panel.innerHTML = `<div class="panel-title-row"><h2>أقسام النظام</h2><span class="muted">حسب صلاحيات حسابك</span></div><div class="ozk-ui2-section-grid">${html}</div>`;
    if (!existing) {
      panel.addEventListener("click", (event) => {
        const btn = event.target.closest("[data-ozk-item]");
        if (btn) activate(btn.dataset.ozkItem);
      });
      main.appendChild(panel);
    }
  }

  // بطاقات «بدء سريع»: أيقونة Tabler بدل الإيموجي (على الكمبيوتر فقط؛ app.js يعيد رسمها كل مرة).
  function decorateQuickCards() {
    appEl.querySelectorAll(".route-overview .quick-card[data-route] .quick-label").forEach((label) => {
      if (label.querySelector(".ozk-icon")) return;
      const meta = ITEM_META[label.closest("[data-route]").dataset.route];
      if (!meta) return;
      label.innerHTML = `${icon(meta.icon, 18)}<span>${esc(cleanLabel(label.textContent))}</span>`;
    });
  }

  function sync() {
    scheduled = false;
    if (!appEl) appEl = document.getElementById("app");
    if (!appEl) return;
    if (!desktopMql.matches) {
      // الهاتف/الشاشات الأصغر: لا شريط ولا أي إضافة داخل الصفحة.
      if (topnav) { topnav.remove(); topnav = null; }
      lastSignature = "";
      removeDecorations();
      return;
    }
    if (!isActive()) {
      if (topnav) { topnav.remove(); topnav = null; }
      lastSignature = "";
      decoratePage();
      return;
    }
    items = readItems();
    ensureTopnav();
    const signature = JSON.stringify([items, ownerNow(), openSection]);
    if (signature !== lastSignature) {
      const hadFocus = topnav.contains(document.activeElement) ? focusKey(document.activeElement) : "";
      lastSignature = signature;
      build();
      if (hadFocus) restoreFocus(hadFocus);
    }
    if (openSection && !items.some((item) => item.section === openSection)) closeMenu();
    decoratePage();
  }
  function schedule() {
    if (scheduled) return;
    scheduled = true;
    queueMicrotask(sync);
  }
  function focusKey(node) {
    const el = node.closest("[data-ozk-item], [data-ozk-section], [data-ozk-tn]");
    if (!el) return "";
    if (el.dataset.ozkItem) return `item:${el.dataset.ozkItem}`;
    if (el.dataset.ozkSection) return `section:${el.dataset.ozkSection}`;
    return `tn:${el.dataset.ozkTn}`;
  }
  function restoreFocus(key) {
    const [kind, value] = [key.slice(0, key.indexOf(":")), key.slice(key.indexOf(":") + 1)];
    const attr = kind === "item" ? "data-ozk-item" : kind === "section" ? "data-ozk-section" : "data-ozk-tn";
    const el = topnav && topnav.querySelector(`[${attr}="${CSS.escape(value)}"]`);
    if (el) el.focus({ preventScroll: true });
  }

  // ------------------------------------------------------------ dropdowns
  function menuOf(sectionId) {
    return topnav && topnav.querySelector(`#ozk-tn-menu-${CSS.escape(sectionId)}`);
  }
  function triggerOf(sectionId) {
    return topnav && topnav.querySelector(`[data-ozk-section="${CSS.escape(sectionId)}"]`);
  }
  function positionMenu(sectionId) {
    const menu = menuOf(sectionId);
    const trigger = triggerOf(sectionId);
    if (!menu || !trigger) return;
    const bar = topnav.getBoundingClientRect();
    const rect = trigger.getBoundingClientRect();
    menu.style.top = `${Math.round(bar.bottom + 6)}px`;
    const width = menu.offsetWidth || 280;
    const vw = document.documentElement.clientWidth;
    // RTL: تبدأ القائمة من الحافة اليمنى للزر، ثم تُحصر داخل الشاشة.
    let left = rect.right - width;
    left = Math.max(12, Math.min(left, vw - width - 12));
    menu.style.left = `${Math.round(left)}px`;
  }
  function openMenu(sectionId, focusFirst) {
    if (openSection === sectionId) return;
    openSection = sectionId;
    lastSignature = "";
    sync();
    const menu = menuOf(sectionId);
    if (menu) {
      positionMenu(sectionId);
      requestAnimationFrame(() => menu.classList.add("is-shown"));
      if (focusFirst) {
        const first = menu.querySelector("[role='menuitem']");
        if (first) first.focus();
      }
    }
  }
  function closeMenu(returnFocus) {
    if (!openSection) return;
    const id = openSection;
    openSection = "";
    lastSignature = "";
    if (topnav) sync();
    if (returnFocus) { const trigger = triggerOf(id); if (trigger) trigger.focus(); }
  }
  function onTopnavClick(event) {
    const item = event.target.closest("[data-ozk-item]");
    if (item) { event.preventDefault(); activate(item.dataset.ozkItem); return; }
    const section = event.target.closest("[data-ozk-section]");
    if (section) {
      event.preventDefault();
      const id = section.dataset.ozkSection;
      if (openSection === id) closeMenu(); else openMenu(id, event.detail === 0);
      return;
    }
    const tool = event.target.closest("[data-ozk-tn]");
    if (!tool) return;
    const action = tool.dataset.ozkTn;
    if (action === "home") {
      const brand = appEl && appEl.querySelector(".sidebar .brand[data-route]");
      if (brand) { closeMenu(); brand.click(); } else if (findOriginal("overview")) activate("overview");
    } else if (action === "palette") openPalette();
    else if (action === "classic") setPref("classic");
  }
  function focusables(container, selector) {
    return [...container.querySelectorAll(selector)].filter((el) => !el.closest("[hidden]"));
  }
  function onTopnavKey(event) {
    const target = event.target;
    if (target.matches("[role='menuitem']")) onMenuItemKey(event, target);
    else if (target.matches(".ozk-tn-link")) onSectionLinkKey(event, target);
  }
  // داخل القائمة: أسهم أعلى/أسفل، Home/End، Escape، Tab، ويمين/يسار للقسم المجاور.
  function onMenuItemKey(event, target) {
    const menuItems = focusables(target.closest("[role='menu']"), "[role='menuitem']");
    const index = menuItems.indexOf(target);
    const targets = { ArrowDown: index + 1, ArrowUp: index - 1, Home: 0, End: menuItems.length - 1 };
    if (event.key in targets) {
      event.preventDefault();
      menuItems[(targets[event.key] + menuItems.length) % menuItems.length].focus();
    } else if (event.key === "Escape") {
      event.preventDefault(); event.stopPropagation(); closeMenu(true);
    } else if (event.key === "Tab") {
      closeMenu();
    } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault(); stepSection(event.key === "ArrowLeft" ? 1 : -1, true);
    }
  }
  // على أزرار الشريط: يمين/يسار بين الأقسام (RTL: الأيسر = التالي)، وأسفل/Enter/Space تفتح.
  function onSectionLinkKey(event, target) {
    const sectionId = target.dataset.ozkSection;
    if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
      event.preventDefault();
      moveAcrossLinks(target, event.key === "ArrowLeft" ? 1 : -1);
    } else if (sectionId && (event.key === "ArrowDown" || event.key === "Enter" || event.key === " ")) {
      event.preventDefault();
      if (openSection === sectionId && event.key !== "ArrowDown") closeMenu();
      else { openSection = ""; openMenu(sectionId, true); }
    } else if (event.key === "Escape" && openSection) {
      event.preventDefault(); event.stopPropagation(); closeMenu(true);
    }
  }
  function moveAcrossLinks(target, direction) {
    const links = focusables(topnav, ".ozk-tn-link");
    const next = links[(links.indexOf(target) + direction + links.length) % links.length];
    if (openSection && next.dataset.ozkSection) openMenu(next.dataset.ozkSection, false);
    else if (openSection) closeMenu();
    (triggerOf(next.dataset.ozkSection || "") || next).focus();
  }
  function stepSection(direction, focusFirst) {
    const triggers = focusables(topnav, "[data-ozk-section]");
    const index = triggers.findIndex((el) => el.dataset.ozkSection === openSection);
    const next = triggers[(index + direction + triggers.length) % triggers.length];
    if (!next) return;
    openSection = "";
    openMenu(next.dataset.ozkSection, focusFirst);
  }
  function onDocumentPointer(event) {
    if (openSection && topnav && !topnav.contains(event.target)) closeMenu();
  }

  // --------------------------------------------------------- command palette
  function normalize(text) {
    return String(text || "")
      .toLowerCase()
      .replace(/[\u064B-\u0652\u0640]/g, "")
      .replace(/[أإآٱ]/g, "ا")
      .replace(/ى/g, "ي")
      .replace(/ة/g, "ه")
      .replace(/ؤ/g, "و")
      .replace(/ئ/g, "ي")
      .replace(/\s+/g, " ")
      .trim();
  }
  function paletteEntries() {
    const entries = items.map((item) => {
      const section = SECTIONS.find((s) => s.id === item.section);
      return { kind: "nav", key: item.key, icon: item.icon, label: item.label, detail: section ? section.title : "", hint: item.hint, active: item.active };
    });
    entries.push({ kind: "theme", key: "theme", icon: "moon", label: "تبديل الوضع الليلي / النهاري", detail: "المظهر", hint: "" });
    if (ownerNow()) entries.push({ kind: "classic", key: "classic", icon: "layout-sidebar-right", label: "الرجوع إلى الواجهة الكلاسيكية", detail: "المظهر — للمالك فقط", hint: "" });
    return entries;
  }
  function searchResults(query) {
    const q = normalize(query);
    const tokens = q ? q.split(" ") : [];
    const results = paletteEntries().filter((entry) => {
      if (!tokens.length) return true;
      const hay = normalize(`${entry.label} ${entry.detail} ${entry.hint} ${entry.key}`);
      return tokens.every((token) => hay.includes(token));
    });
    // بحث البيانات الحالي (نفس نموذج «بحث…» في رأس الصفحة) — للمستخدم المسجّل فقط.
    if (q && appEl && appEl.querySelector("[data-form='global-search']")) {
      results.push({ kind: "data", key: "data", icon: "search", label: `بحث في البيانات عن «${query.trim()}»`, detail: "الزبائن والمواد والفواتير", hint: "" });
    }
    return results;
  }
  function renderPalette() {
    if (!palette) return;
    const { results, index } = paletteState;
    const list = palette.querySelector(".ozk-pal-list");
    list.innerHTML = results.length
      ? results.map((entry, i) => `<li role="option" id="ozk-pal-opt-${i}" class="ozk-pal-opt${i === index ? " is-selected" : ""}" aria-selected="${i === index}" data-index="${i}">
          <span class="ozk-pal-icon">${icon(entry.icon, 18)}</span>
          <span class="ozk-pal-text"><strong>${esc(entry.label)}</strong>${entry.detail ? `<small>${esc(entry.detail)}${entry.hint ? ` · ${esc(entry.hint)}` : ""}</small>` : ""}</span>
          ${entry.active ? '<span class="ozk-pal-badge">الصفحة الحالية</span>' : ""}
        </li>`).join("")
      : `<li class="ozk-pal-empty">لا توجد نتائج مطابقة ضمن الصفحات المتاحة لحسابك.</li>`;
    const input = palette.querySelector("input");
    input.setAttribute("aria-activedescendant", results.length ? `ozk-pal-opt-${index}` : "");
    const selected = list.querySelector(".is-selected");
    if (selected) selected.scrollIntoView({ block: "nearest" });
  }
  function runEntry(entry) {
    if (!entry) return;
    const query = paletteState.query;
    closePalette();
    if (entry.kind === "nav") activate(entry.key);
    else if (entry.kind === "theme") { const btn = appEl && appEl.querySelector("[data-action='toggle-theme']"); if (btn) btn.click(); }
    else if (entry.kind === "classic") setPref("classic");
    else if (entry.kind === "data") {
      const form = appEl && appEl.querySelector("[data-form='global-search']");
      const input = form && form.elements.q;
      if (input) { input.value = query.trim(); form.requestSubmit ? form.requestSubmit() : form.dispatchEvent(new Event("submit", { cancelable: true, bubbles: true })); }
    }
  }
  function openPalette() {
    if (!desktopActive()) return;
    closeMenu();
    items = readItems();
    if (!palette) {
      palette = document.createElement("div");
      palette.className = "ozk-pal-backdrop";
      palette.setAttribute("data-ozk-ui2", "");
      palette.innerHTML = `<div class="ozk-pal" role="dialog" aria-modal="true" aria-label="بحث سريع وتنقل">
        <div class="ozk-pal-head">${icon("search", 20)}
          <input type="text" dir="auto" autocomplete="off" spellcheck="false" placeholder="اكتب اسم صفحة أو قسم… (مثال: أرصدة، جرد، تحليل)" role="combobox" aria-expanded="true" aria-controls="ozk-pal-list" aria-autocomplete="list">
          <kbd>Esc</kbd></div>
        <ul class="ozk-pal-list" id="ozk-pal-list" role="listbox" aria-label="النتائج"></ul>
        <div class="ozk-pal-foot"><span><kbd>↑</kbd><kbd>↓</kbd> تنقل</span><span><kbd>Enter</kbd> فتح</span><span><kbd>Esc</kbd> إغلاق</span><span class="ozk-pal-scope">يعرض الصفحات المسموح بها لحسابك فقط</span></div>
      </div>`;
      palette.addEventListener("mousedown", (event) => { if (event.target === palette) closePalette(); });
      palette.addEventListener("click", (event) => {
        const opt = event.target.closest("[data-index]");
        if (opt) runEntry(paletteState.results[Number(opt.dataset.index)]);
      });
      palette.addEventListener("mousemove", (event) => {
        const opt = event.target.closest("[data-index]");
        if (opt && Number(opt.dataset.index) !== paletteState.index) { paletteState.index = Number(opt.dataset.index); renderPalette(); }
      });
      const input = palette.querySelector("input");
      input.addEventListener("input", () => {
        paletteState.query = input.value;
        paletteState.results = searchResults(input.value);
        paletteState.index = 0;
        renderPalette();
      });
      input.addEventListener("keydown", (event) => {
        const count = paletteState.results.length;
        if (event.key === "ArrowDown" && count) { event.preventDefault(); paletteState.index = (paletteState.index + 1) % count; renderPalette(); }
        else if (event.key === "ArrowUp" && count) { event.preventDefault(); paletteState.index = (paletteState.index - 1 + count) % count; renderPalette(); }
        else if (event.key === "Enter") { event.preventDefault(); runEntry(paletteState.results[paletteState.index]); }
        else if (event.key === "Escape") { event.preventDefault(); event.stopPropagation(); closePalette(); }
        else if (event.key === "Tab") event.preventDefault();
      });
    }
    paletteState = { query: "", index: 0, results: searchResults(""), opener: document.activeElement };
    if (!palette.isConnected) document.body.appendChild(palette);
    const input = palette.querySelector("input");
    input.value = "";
    renderPalette();
    requestAnimationFrame(() => palette.classList.add("is-shown"));
    input.focus();
  }
  function closePalette() {
    if (!palette || !palette.isConnected) return;
    const opener = paletteState.opener;
    palette.classList.remove("is-shown");
    palette.remove();
    if (opener && opener.isConnected && typeof opener.focus === "function") opener.focus({ preventScroll: true });
  }
  function onGlobalKey(event) {
    if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && (event.code === "KeyK" || String(event.key).toLowerCase() === "k")) {
      if (!desktopActive()) return;
      event.preventDefault();
      if (palette && palette.isConnected) closePalette(); else openPalette();
      return;
    }
    if (event.key === "Escape" && openSection) { closeMenu(true); }
  }

  // ------------------------------------------------------------------ boot
  function boot() {
    appEl = document.getElementById("app");
    if (!appEl) return;
    applyFlag();
    new MutationObserver((mutations) => {
      for (const m of mutations) {
        const t = m.target;
        if (t === appEl || (t.nodeType === 1 && t.closest && t.closest(".sidebar, .topbar"))) { schedule(); return; }
      }
    }).observe(appEl, { childList: true, subtree: true, attributes: true, attributeFilter: ["class"] });
    document.addEventListener("pointerdown", onDocumentPointer, true);
    document.addEventListener("keydown", onGlobalKey, true);
    window.addEventListener("resize", () => { fit(); if (openSection) positionMenu(openSection); });
    window.addEventListener("storage", (event) => { if (event.key === PREF_KEY) applyFlag(); });
    desktopMql.addEventListener && desktopMql.addEventListener("change", () => { closeMenu(); closePalette(); lastSignature = ""; sync(); });
  }

  window.OzkUi2 = Object.freeze({
    isActive,
    enable: () => setPref("2"),
    disable: () => setPref("classic"),
    openPalette,
    _items: () => items.map((item) => ({ ...item }))
  });

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot, { once: true });
  else boot();
})();
