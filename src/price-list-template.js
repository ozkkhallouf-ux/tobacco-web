(function initOzkPriceListTemplate(root) {
  "use strict";

  // محرك التوزيع وترتيب المبيعات (src/bulletin-layout.js) يُحمَّل قبل هذا الملف في
  // index.html وفي سكربتات التوليد. لا نسخة ثانية من منطق التوزيع في أي مسار.
  const ENGINE = root.ozkBulletinLayout;
  if (!ENGINE) throw new Error("src/bulletin-layout.js لم يُحمَّل قبل src/price-list-template.js");

  const VERSION = "2026-12-27-smart-three-columns";

  // لون خلفية الصفحة لكل ثيم — التعريف الوحيد بالمشروع. الـCSS يقرأه عبر
  // --page، ويقرأه أيضاً `src/app.js` و`scripts/generate-pdfs.mjs` بدل تكرار
  // القيمة الحرفية في ثلاثة أماكن (تكرارها هو ما سمح لخلفية تصدير الموقع أن
  // تختلف عن خلفية النشرات المنشورة).
  const THEME_PAGE_BACKGROUND = Object.freeze({ dark: "#0c0a07", light: "#fffdf8" });

  // خط النشرة وسلسلته الاحتياطية. مُصدَّران كي ينتظرهما `src/app.js` قبل القياس
  // وكي يفرض السلسلة الاحتياطية على مستند الطباعة حين يقيس بها — بدل تكرار
  // الأسماء حرفياً في مكانين، تكرارٌ يجعل تغيير الخط يكسر الانتظار بصمت.
  // المصدر: الخط الرسمي الموحّد في src/ozk-font.js (Cairo) — يُحمَّل قبل هذا الملف
  // في التطبيق وفي سكربتات التوليد. وبغيابه يبقى الاسم نفسه والاحتياط يعمل.
  const OFFICIAL_FONT = root.OZK_FONT || null;
  const BULLETIN_FONT_FAMILY = OFFICIAL_FONT ? OFFICIAL_FONT.FAMILY : "Cairo";
  const BULLETIN_FALLBACK_FONT_STACK = "Tahoma,Arial,sans-serif";
  // أوزان الخط المحمَّلة فعلاً (400 افتراضي الجدول، و600 فما فوق تُستوفى من 700
  // — Cairo الرسمي وزنان فقط كما في المرجع). القياس لا يكون سليماً حتى يجهز **كلّها**:
  // وصولُ وزنٍ دون آخر يعني عموداً مقيساً بمقاييس مختلطة. مُصدَّرة كي ينتظرها
  // `src/app.js` بلا تكرار القائمة في مكانين (ملاحظة Codex P1 على dd324da).
  const BULLETIN_FONT_WEIGHTS = Object.freeze(OFFICIAL_FONT ? [...OFFICIAL_FONT.WEIGHTS] : [400, 700]);
  // عيّنات الكشف: **واحدة لكل مجموعة محارف يطلبها القالب**. Google Fonts تُقسّم
  // الخط إلى مجموعات فرعية (subsets) تصل مستقلّةً، فقد تكتمل اللاتينية بينما
  // العربية ما زالت في الطريق. وعيّنة مختلطة تنجح عندئذٍ بفضل المحارف اللاتينية
  // وحدها بينما تُقاس صفوف النشرة العربية بالخط الاحتياطي — ثم تُنهي الطباعة
  // المجموعة العربية فيختلف المطبوع عن المقيس (ملاحظة Codex P1 على adf3f51).
  // النشرة تحمل الاثنتين: أسماء عربية وأرقام أسعار لاتينية، فتُفحصان منفصلتين.
  const BULLETIN_FONT_SAMPLES = Object.freeze(["نشرة الأسعار", "0123456789"]);

  // **قرار الخط يسافر مع الترميز نفسه، لا مع المستند الذي يلفّه.**
  //
  // كان مستند الطباعة يتلقّى قاعدةً تفرض السلسلة الاحتياطية، بينما يُقاس الترميز
  // في مستند التطبيق بلا تلك القاعدة. فحين يجهز بعضُ أوجه الخط دون بعض تكون
  // النتيجة: قياسٌ بمقاييس **مختلطة** (ما جهز بخط النشرة والباقي بالاحتياطي)
  // مقابل طباعةٍ بالاحتياطي **كاملةً** — أي اختلافٌ من باب آخر
  // (ملاحظة Codex P1 على 20d0c44).
  //
  // الحلّ أن تُختم السمة `data-fallback-font` على `.ozk-price-list` داخل
  // `render()`، فتحملها **نفس نسخة الترميز** التي يقيسها المجسّ والتي تُطبع.
  // القاعدة نفسها مضمّنة في CSS المرافق للترميز، فتسري في المستندين معاً بلا
  // أي حقنٍ منفصل — ويستحيل بنيوياً أن يُقاس بخطٍّ ويُطبع بآخر.

  function themePageBackground(theme) {
    return THEME_PAGE_BACKGROUND[theme === "light" ? "light" : "dark"];
  }
  // الترتيب حين لا تتوفر بيانات مبيعات: تسلسل العلامات المعتمد، ثم بقية المجموعات
  // كما وصلت، ثم مستلزمات التدخين والمعسل. مجموعة غير مذكورة لا تسقط أبداً.
  const DEFAULT_LEADING_GROUPS = [
    "ماستر", "غلواز", "كابتن بلاك", "اليغانس", "اوسكار", "تي اس", "اختمار", "أوريس",
    "روز", "حمرا", "1970", "يونايتد", "كينغ دوم", "ولسون", "مانشستر", "نابولي"
  ];
  const DEFAULT_TRAILING_GROUPS = ["معسل", "مزايا", "نخلة", "فحم", "ورق", "فيبات", "قداحات", "سلفان"];

  function defaultGroupOrder(groups) {
    const rank = (group) => {
      const name = String(group?.name || "");
      const leading = DEFAULT_LEADING_GROUPS.indexOf(name);
      if (leading >= 0) return leading;
      const trailing = DEFAULT_TRAILING_GROUPS.indexOf(name);
      return trailing >= 0 ? 2000 + trailing : 1000;
    };
    return (Array.isArray(groups) ? groups : [])
      .map((group, index) => ({ group, index }))
      .sort((a, b) => rank(a.group) - rank(b.group) || a.index - b.index)
      .map((entry) => entry.group);
  }

  const ARABIC_MONTHS = [
    "كانون الثاني", "شباط", "آذار", "نيسان", "أيار", "حزيران",
    "تموز", "آب", "أيلول", "تشرين الأول", "تشرين الثاني", "كانون الأول"
  ];

  function formatArabicIssueDate(value = new Date()) {
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return "";
    const day = String(date.getDate()).padStart(2, "0");
    const year = String(date.getFullYear());
    return `${day} ${ARABIC_MONTHS[date.getMonth()]} ${year}`;
  }

  function renderIssueDate(value) {
    const issueDate = String(value || "").trim();
    const parts = issueDate.match(/^(\d{1,2})\s+(.+?)\s+(\d{4})$/);
    if (!parts) return escapeHtml(issueDate);
    return `<span class="issue-date-day">${escapeHtml(parts[1])}</span><span class="issue-date-month" dir="rtl">${escapeHtml(parts[2])}</span><span class="issue-date-year">${escapeHtml(parts[3])}</span>`;
  }

  // هندسة الورقة: A4 عند 96dpi. الارتفاع الحقيقي لا يُتجاوز أبداً (1122.52px).
  const PAGE_WIDTH_PX = 794;
  const A4_HEIGHT_PX = 297 / 25.4 * 96;
  const COLUMN_GAP_PX = 7;
  const PAGE_TOP_PX = 7;
  // الهامش السفلي الآمن. كروم ينقل كتلة الأعمدة **كاملةً** إلى الورقة التالية إن
  // تجاوزت ورقتها بـ0…8px (قياس 2026-09-05)، والقياس يجري في مستند غير مستند الطباعة؛
  // فالخلوص يجب أن يبقى فوق هذا النطاق كله.
  const PAGE_BOTTOM_SAFE_PX = 10;

  // أوجه الخط محلية (لا Google Fonts): في المتصفح بعناوين مطلقة، وفي النشرات
  // المولَّدة داخل public/downloads/ نسبيةً إلى جذر الموقع.
  const BULLETIN_FONT_FACES = OFFICIAL_FONT
    ? OFFICIAL_FONT.faceCss(typeof document === "undefined" ? "../../" : undefined)
    : "";

  // ارتفاع السطر صريح: «normal» في Cairo = 1.874em، فيضيع نصف العمود فراغاً. 1.3
  // للترويسة، و1.2 لصفوف الأسعار: امتداد حروف Cairo الفعلي (من أعلى الألف إلى ذيل
  // الجيم) أقل من 1.2em، فلا تتلامس السطور ويذهب الفرق إلى حجم أكبر للخط نفسه.
  const BULLETIN_LINE_HEIGHT = OFFICIAL_FONT ? 1.3 : "normal";
  const ROW_LINE_HEIGHT = OFFICIAL_FONT ? 1.2 : "normal";

  // كل مقاسات الجدول مشتقّة من حجم خط واحد (--fs) يحدده محرك التوزيع، فيكبر ويصغر
  // العنوان والاسم والسعر معاً بالنسب نفسها. --stretch تمديد السطر لملء الباقي.
  const CSS = `
    ${BULLETIN_FONT_FACES}
    @page { size: A4 portrait; margin: 0; }
    .ozk-price-list, .ozk-price-list * { box-sizing: border-box; }
    .ozk-price-list {
      --page:#0c0a07; --surface:#141009; --surface-alt:#0f0c07; --surface-strong:#1a1208;
      --text:#f3ead2; --muted:#a88d61; --line:#33240d; --gold:#d7a83f;
      --gold-strong:#efc45d; --button-text:#0c0a07;
      width:100%; margin:0; padding:0; overflow:hidden; background:var(--page); color:var(--text);
      direction:rtl; line-height:${BULLETIN_LINE_HEIGHT}; font-family:'${BULLETIN_FONT_FAMILY}',${BULLETIN_FALLBACK_FONT_STACK}; transition:background .2s ease,color .2s ease;
    }
    .ozk-price-list[data-theme="light"] {
      --page:#fffdf8; --surface:#ffffff; --surface-alt:#f8f3e8; --surface-strong:#5b3a09;
      --text:#211b12; --muted:#796a54; --line:#e4d8c1; --gold:#a56f09;
      --gold-strong:#7a4f00; --button-text:#ffffff;
    }
    .ozk-price-list { --fs:10px; --stretch:0px; -webkit-text-size-adjust:100%; text-size-adjust:100%; }
    .ozk-price-list .price-list-header {
      background:var(--page); padding:6px 12px 5px; display:flex; align-items:center;
      justify-content:space-between; gap:10px; border-bottom:2px solid var(--gold);
    }
    .ozk-price-list .price-list-header-logo { height:48px; width:auto; }
    .ozk-price-list .price-list-header-center { flex:1; text-align:center; }
    .ozk-price-list .price-list-header-title {
      font-size:20px; font-weight:900; color:var(--gold-strong); letter-spacing:1px; line-height:1.2;
    }
    .ozk-price-list .price-list-header-meta {
      display:flex; align-items:center; justify-content:center; gap:10px; margin-top:3px;
    }
    .ozk-price-list .price-list-header-date {
      display:flex; align-items:center; justify-content:center; gap:4px;
      font-size:11.5px; color:var(--muted); font-weight:600; direction:ltr; unicode-bidi:isolate; white-space:nowrap;
    }
    .ozk-price-list .price-list-currency-badge {
      display:inline-block; padding:2px 14px; border-radius:20px; font-size:11px;
      font-weight:700; letter-spacing:.3px; white-space:nowrap;
    }
    .ozk-price-list .badge-usd { background:var(--gold); color:var(--button-text); }
    .ozk-price-list .badge-syp { background:#2d6a2d; color:#c8f0c8; }
    .ozk-price-list .new-syria-flag {
      display:inline-grid; grid-template-rows:repeat(3,3px); width:16px; height:9px; overflow:hidden;
      border:1px solid rgba(255,255,255,.45); border-radius:1px; vertical-align:middle;
      direction:ltr; margin-inline-end:4px;
    }
    .ozk-price-list .new-syria-flag .green { background:#16813b; }
    .ozk-price-list .new-syria-flag .white {
      background:#fff; color:#d71920; font-size:4px; line-height:3px; letter-spacing:1px; text-align:center;
    }
    .ozk-price-list .new-syria-flag .black { background:#111; }
    .ozk-price-list .price-list-header-right { min-width:48px; text-align:left; }
    .ozk-price-list .price-list-subheader {
      background:var(--surface-alt); border-bottom:1px solid var(--line); padding:3px 12px;
      font-size:10.5px; color:var(--muted); display:flex; justify-content:space-between; align-items:center;
      gap:10px; font-weight:600; letter-spacing:.2px; margin-bottom:5px;
    }
    .ozk-price-list .price-list-subheader strong { color:var(--gold-strong); }
    .ozk-price-list .price-list-phones { display:flex; align-items:center; gap:12px; white-space:nowrap; }
    .ozk-price-list .price-list-phones span {
      font-size:11px; color:var(--muted); font-weight:800; direction:ltr;
    }
    .ozk-price-list .price-list-phones .location { color:var(--gold-strong); direction:rtl; }
    /* ثلاثة أعمدة متساوية؛ الأول هو الأيمن (RTL). */
    .ozk-price-list .price-list-columns {
      display:flex; gap:${COLUMN_GAP_PX}px; align-items:stretch;
      padding:0 ${COLUMN_GAP_PX}px; background:var(--page);
    }
    .ozk-price-list .price-list-column-stack {
      flex:1 1 0; min-width:0; background:var(--page); position:relative;
    }
    .ozk-price-list .price-list-column-stack + .price-list-column-stack::before {
      content:""; position:absolute; top:0; bottom:0; right:-${COLUMN_GAP_PX / 2 + 0.75}px; width:1.5px;
      background:var(--gold); border-radius:2px;
    }
    /* السلسلة الاحتياطية مفروضةً. تُوسَم بها **نفس نسخة الترميز** التي تُقاس
       والتي تُطبع، فيستحيل أن يُقاس بخطٍّ ويُطبع بآخر — راجع الشرح أعلى الملف
       وbulletinFontUsable في src/app.js. */
    .ozk-price-list[data-fallback-font],
    .ozk-price-list[data-fallback-font] * { font-family:${BULLETIN_FALLBACK_FONT_STACK} !important; }
    .ozk-price-list .price-list-secondary-page {
      break-before:page; page-break-before:always; padding-top:${PAGE_TOP_PX}px;
    }
    .ozk-price-list .price-list-group {
      break-inside:avoid; -webkit-column-break-inside:avoid; margin-bottom:calc(var(--fs) * .3);
      border:1px solid var(--line); border-radius:3px; overflow:hidden;
    }
    /* اسم مجموعة طويل كان يزيح الشارة خارج الرأس أو يقصّها: الاسم يلتفّ داخل
       مساحته (min-width:0 شرط ليعمل الالتفاف داخل flex) والشارة تبقى بعرضها.
       منقول من PR #115 — قواعد التفاف الاسم وحدها، وهي مشكلة مستقلة عن فواصل
       الصفحات التي عالجها هذا الفرع من جذرها. */
    .ozk-price-list .price-list-group-header {
      background:var(--surface-strong); border-bottom:1px solid var(--line);
      padding:calc(var(--fs) * .14) calc(var(--fs) * .6);
      font-size:calc(var(--fs) * 1.1); font-weight:900; color:#f2c55c; display:flex; justify-content:space-between;
      align-items:center; letter-spacing:.3px; gap:6px; line-height:${ROW_LINE_HEIGHT};
    }
    .ozk-price-list .price-list-group-name {
      min-width:0; overflow-wrap:break-word; word-break:break-word;
    }
    .ozk-price-list .price-list-group-count, .ozk-price-list .price-list-group-part {
      flex:0 0 auto; font-size:calc(var(--fs) * .85); background:rgba(255,255,255,.12); color:#f4d184;
      border-radius:8px; padding:0 6px; font-weight:700; white-space:nowrap;
    }
    /* السعر (ومعه الوحدة الاستثنائية) يأخذ عرضه الفعلي بلا التفاف، والاسم كل الباقي:
       لا عمود وحدة مستقل، ولا عرض محجوز فارغ، ولا تداخل ممكن بينهما. */
    .ozk-price-list table { width:100%; border-collapse:collapse; table-layout:auto; }
    .ozk-price-list td {
      padding:calc(var(--fs) * .09 + var(--stretch) / 2) calc(var(--fs) * .5); line-height:${ROW_LINE_HEIGHT};
      border-bottom:1px solid var(--line); font-size:var(--fs); vertical-align:middle;
    }
    .ozk-price-list td.name {
      font-weight:700; color:var(--text); overflow-wrap:anywhere; white-space:normal;
      padding-inline-end:0;
    }
    .ozk-price-list td.price {
      width:1%; white-space:nowrap; font-weight:900; text-align:left; direction:ltr;
      font-size:calc(var(--fs) * 1.06); color:var(--gold-strong);
    }
    .ozk-price-list .price-unit {
      font-size:calc(var(--fs) * .82); font-weight:700; color:var(--muted); margin-left:calc(var(--fs) * .35);
      direction:rtl; unicode-bidi:isolate;
    }
    .ozk-price-list tr.odd { background:var(--surface); }
    .ozk-price-list tr.even { background:var(--surface-alt); }
    .ozk-price-list tr:last-child td { border-bottom:none; }
    .ozk-price-list .price-list-document-tools {
      position:fixed; top:12px; left:12px; z-index:999; display:flex; flex-wrap:wrap; gap:6px;
    }
    .ozk-price-list .price-list-document-tools button,
    .ozk-price-list .price-list-document-tools a {
      background:var(--gold); color:var(--button-text); border:1px solid var(--gold); padding:8px 12px;
      border-radius:6px; font-size:11px; font-weight:900; cursor:pointer;
      font-family:'${BULLETIN_FONT_FAMILY}',${BULLETIN_FALLBACK_FONT_STACK}; text-decoration:none;
    }
    .ozk-price-list .price-list-document-tools .theme-switch {
      background:var(--surface); color:var(--text); border-color:var(--line);
    }
    /* صفحة النشرة المنشورة (HTML) وحدها: على الهاتف تُعرض قائمةً واحدة بخط كبير بترتيب
       القراءة نفسه، وعلى الشاشة الواسعة بعرض الورقة مكبَّرةً. المعاينة داخل الموقع وملف
       PDF والقياس لا تمسّها هذه القواعد (لا تحمل has-document-tools أو تحمل وسم القياس). */
    @media screen {
      .ozk-price-list.has-document-tools { max-width:${PAGE_WIDTH_PX}px; margin:0 auto; }
    }
    @media screen and (min-width:1180px) {
      .ozk-price-list.has-document-tools:not([data-measure-print]) { zoom:1.4; }
      .ozk-price-list.has-document-tools:not([data-measure-print]) .price-list-document-tools { zoom:.72; }
    }
    @media screen and (max-width:1179px) {
      /* لا متّسع بجانب الورقة: الأزرار سطر مستقل فوقها كي لا تغطي العنوان. */
      .ozk-price-list.has-document-tools:not([data-measure-print]) .price-list-document-tools { position:static; justify-content:center; padding:10px 10px 4px; }
    }
    @media screen and (max-width:720px) {
      .ozk-price-list.has-document-tools:not([data-measure-print]) .price-list-pages { --fs:13px !important; }
      .ozk-price-list.has-document-tools:not([data-measure-print]) .price-list-header-meta { flex-wrap:wrap; gap:3px 10px; }
      .ozk-price-list.has-document-tools:not([data-measure-print]) .price-list-header-right { display:none; }
      .ozk-price-list.has-document-tools:not([data-measure-print]) .price-list-subheader { flex-direction:column; }
      .ozk-price-list.has-document-tools:not([data-measure-print]) .price-list-phones { flex-wrap:wrap; justify-content:center; }
      .ozk-price-list.has-document-tools:not([data-measure-print]) .price-list-columns { display:block; }
      .ozk-price-list.has-document-tools:not([data-measure-print]) .price-list-column-stack { --stretch:6px !important; }
      .ozk-price-list.has-document-tools:not([data-measure-print]) .price-list-column-stack::before { display:none; }
    }
    @media print {
      .ozk-price-list, .ozk-price-list .price-list-columns, .ozk-price-list .price-list-column-stack {
        background:var(--page) !important;
      }
      .ozk-price-list { -webkit-print-color-adjust:exact; print-color-adjust:exact; }
      .ozk-price-list .no-print { display:none !important; }
      .ozk-price-list .price-list-secondary-page {
        break-before:page; page-break-before:always; break-inside:avoid-page; page-break-inside:avoid;
      }
    }
  `;

  // خلفية **المستند** (html/body)، لا خلفية القالب. هذه هي القاعدة التي كانت
  // غائبة عن كل مسار تصدير داخل الموقع: في الطباعة الأصلية تُرسم خلفية الورقة
  // من html/body لا من القسم، فكان ذيل الصفحة الأخيرة وأي فراغ حول القالب يخرج
  // **أبيض** داخل نشرة داكنة — وهو بالضبط عطل «صفحة نصفها أسود ونصفها أبيض».
  // `scripts/generate-pdfs.mjs` كان يحقن هذه القاعدة لنفسه فقط، ولذلك خرجت
  // النشرات المنشورة سليمة بينما خرج تصدير الموقع مكسوراً.
  function documentBackgroundCss(theme) {
    const background = themePageBackground(theme);
    return `
    html, body { margin:0; padding:0; background:${background}; }
    @media print {
      html, body { background:${background} !important; }
      html { -webkit-print-color-adjust:exact !important; print-color-adjust:exact !important; }
    }`;
  }

  function escapeHtml(value) {
    return String(value ?? "")
      .replaceAll("&", "&amp;")
      .replaceAll("<", "&lt;")
      .replaceAll(">", "&gt;")
      .replaceAll('"', "&quot;")
      .replaceAll("'", "&#039;");
  }

  // ===== القياس والتوزيع =====

  function columnCapacities(headerHeightPx) {
    return {
      firstCapacityPx: Math.max(0, A4_HEIGHT_PX - headerHeightPx - PAGE_BOTTOM_SAFE_PX),
      capacityPx: A4_HEIGHT_PX - PAGE_TOP_PX - PAGE_BOTTOM_SAFE_PX
    };
  }

  const px = (value) => parseFloat(value) || 0;

  // يقيس كل المجموعات من DOM الحقيقي بحجم خط معيّن: ارتفاع كل صف على حدة، وما
  // ليس صفوفاً (العنوان والحدود والمسافة السفلية). الاسم الملتفّ يظهر بارتفاعه الفعلي.
  function domMeasure(section, stack) {
    const elements = [...stack.children].map((el) => ({ el, rows: [...el.querySelectorAll("tr")] }));
    return (fontPx) => {
      section.style.setProperty("--fs", `${fontPx}px`);
      const oneLine = fontPx * 1.06 * 1.2 * 1.7 + 1;
      return elements.map(({ el, rows }) => {
        const heights = rows.map((row) => row.getBoundingClientRect().height);
        const total = el.getBoundingClientRect().height + px(getComputedStyle(el).marginBottom);
        return {
          head: total - heights.reduce((sum, h) => sum + h, 0),
          rows: heights,
          wrapped: heights.filter((h) => h > oneLine).length
        };
      });
    };
  }

  // يوزّع النشرة بالقياس الفعلي داخل `section` مرسوم (`.ozk-price-list`) بهندسة الطباعة.
  // المدخل الوحيد لكل المسارات: مجسّ الموقع، وصفحة توليد الـPDF.
  function measureLayout(section, groups, options = {}) {
    const list = Array.isArray(groups) ? groups : [];
    const previousFs = section.style.getPropertyValue("--fs");
    section.setAttribute("data-measure-print", "");
    const host = section.ownerDocument.createElement("div");
    host.className = "price-list-columns";
    host.style.cssText = `width:${PAGE_WIDTH_PX}px;position:absolute;visibility:hidden`;
    host.innerHTML = `<div class="price-list-column-stack"></div>`.repeat(ENGINE.COLUMN_COUNT);
    section.appendChild(host);
    try {
      const headerHeightPx = [".price-list-header", ".price-list-subheader"].reduce((sum, selector) => {
        const el = section.querySelector(selector);
        return el ? sum + el.getBoundingClientRect().height + px(getComputedStyle(el).marginBottom) : sum;
      }, 0);
      const emptyColumns = host.innerHTML;
      const plan = (trim) => {
        host.innerHTML = emptyColumns;
        const stack = host.firstElementChild;
        stack.innerHTML = list.map((group) => renderGroup(group, options)).join("");
        const capacities = columnCapacities(headerHeightPx + trim);
        return ENGINE.planLayout({
          groupCount: list.length,
          measure: domMeasure(section, stack),
          firstCapacityPx: capacities.firstCapacityPx,
          capacityPx: capacities.capacityPx - trim
        });
      };
      const layout = plan(0);
      // تحقّق أخير من الرسم نفسه (بعد التمديد والتقسيم): ارتفاع أي عمود مرسوم فعلاً
      // لا يتجاوز سعته. فارق تقريب يُعالج بإعادة التخطيط بسعة أصغر، لا بالأمل.
      const overflow = renderedOverflow(section, host, list, layout, options);
      return { ...(overflow > 0.25 ? plan(overflow + 1) : layout), headerHeightPx };
    } finally {
      host.remove();
      section.removeAttribute("data-measure-print");
      if (previousFs) section.style.setProperty("--fs", previousFs);
      else section.style.removeProperty("--fs");
    }
  }

  // مفاتيح لائحة الأسعار التي يمثّلها السطر (أكثر من واحد عند الدمج). يمرّرها مولّد
  // صفحات الزبائن وحده كي تُسقط الصفحة المنشورة ما أُخفي بعد توليدها.
  function itemKeysAttribute(item) {
    const keys = Array.isArray(item?.keys) ? item.keys.filter(Boolean) : [];
    return keys.length ? ` data-item-keys="${escapeHtml(JSON.stringify(keys))}"` : "";
  }

  function renderedOverflow(section, host, groups, layout, options) {
    section.style.setProperty("--fs", `${layout.fontPx}px`);
    return Math.max(0, ...layout.pages.map((page) => {
      host.style.alignItems = "flex-start";
      host.innerHTML = renderColumns(page, groups, options);
      return Math.max(...page.columns.map((column, i) =>
        host.children[i].getBoundingClientRect().height - column.capacity));
    }));
  }

  // تقدير بلا DOM (مولّد HTML في Node) بنفس المحرك. يميل إلى الزيادة عمداً، ويُستبدل
  // بالقياس الفعلي في scripts/generate-pdfs.mjs قبل طباعة الملف ونشر الصفحة.
  const ESTIMATED_HEADER_PX = 92;
  function estimateLayout(groups, options = {}) {
    const width = (PAGE_WIDTH_PX - COLUMN_GAP_PX * 4) / ENGINE.COLUMN_COUNT;
    const { firstCapacityPx, capacityPx } = columnCapacities(ESTIMATED_HEADER_PX);
    const layout = ENGINE.planLayout({
      groupCount: groups.length,
      firstCapacityPx,
      capacityPx,
      measure: (fs) => groups.map((group) => {
        let wrapped = 0;
        const rows = (group.items || []).map((item) => {
          const price = `${item?.price || ""}${shownUnit(item, options.baseUnit)}`;
          const room = Math.max(fs * 4, width - fs * 1.6 - price.length * fs * 0.6);
          const lines = Math.max(1, Math.ceil(String(item?.name || "").length * fs * 0.52 / room));
          if (lines > 1) wrapped += 1;
          return fs * (1.3 * lines + 0.2) + 1;
        });
        return { head: fs * 2 + 3, rows, wrapped };
      })
    });
    return { ...layout, headerHeightPx: ESTIMATED_HEADER_PX, estimated: true };
  }

  // ===== الرسم =====

  const cleanUnit = (value) => String(value ?? "").trim();

  // الوحدة لا تُكرَّر حين تطابق وحدة التسعير المذكورة في الترويسة، وتظهر بجانب السعر
  // حين تخالفها. الوحدة الحقيقية تبقى على الصف (data-unit) في الحالتين.
  function shownUnit(item, baseUnit) {
    const unit = cleanUnit(item?.unit);
    return unit && unit !== cleanUnit(baseUnit) ? unit : "";
  }

  function renderRow(item, index, baseUnit) {
    const unit = shownUnit(item, baseUnit);
    return `
          <tr class="${index % 2 === 0 ? "odd" : "even"}" data-unit="${escapeHtml(cleanUnit(item?.unit))}"${itemKeysAttribute(item)}>
            <td class="name">${escapeHtml(item?.name)}</td>
            <td class="price"><span class="price-value">${escapeHtml(item?.price)}</span>${unit ? `<span class="price-unit">${escapeHtml(unit)}</span>` : ""}</td>
          </tr>`;
  }

  // `part` جزء من مجموعة مقسومة {start, end}: كل جزء يحمل عنوان المجموعة، وما بعد
  // الأول يحمل «متابعة» بدل العدد. بلا `part` تُرسم المجموعة كاملة.
  function renderGroup(group, options = {}, part = null) {
    const items = Array.isArray(group?.items) ? group.items : [];
    const start = part?.start ?? 0;
    const end = part?.end ?? items.length;
    const badge = start > 0
      ? `<span class="price-list-group-part">متابعة</span>`
      : `<span class="price-list-group-count">${items.length}</span>`;
    return `
      <div class="price-list-group">
        <div class="price-list-group-header">
          <span class="price-list-group-name">${escapeHtml(group?.name)}</span>
          ${badge}
        </div>
        <table><tbody>${items.slice(start, end).map((item, i) => renderRow(item, start + i, options.baseUnit)).join("")}
        </tbody></table>
      </div>`;
  }

  function renderColumns(page, groups, options) {
    return page.columns.map((column) => `
        <div class="price-list-column-stack" style="--stretch:${column.stretchPx.toFixed(3)}px">${
          column.fragments.map((fragment) => renderGroup(groups[fragment.g], options, fragment)).join("\n")
        }</div>`).join("");
  }

  function renderPages(groups, layout, options) {
    return layout.pages.map((page, index) => `
      <div class="price-list-columns${index ? " price-list-secondary-page" : ""}">${renderColumns(page, groups, options)}
      </div>`).join("\n");
  }

  function resolveLayout(groups, options) {
    return Array.isArray(options?.layout?.pages) ? options.layout : estimateLayout(groups, options);
  }

  function pageCount(groups, options = {}) {
    return resolveLayout(Array.isArray(groups) ? groups : [], options).pages.length;
  }

  // محتوى متغيّر بالقياس، محدَّد بعلامتين كي يستبدله مولّد الـPDF داخل ملف HTML المنشور.
  const PAGES_START = "<!--ozk-pages-->";
  const PAGES_END = "<!--/ozk-pages-->";

  function pagesMarkup(groups, layout, options) {
    return `${PAGES_START}<div class="price-list-pages" style="--fs:${layout.fontPx}px">${renderPages(groups, layout, options)}</div>${PAGES_END}`;
  }

  function replacePages(html, groups, layout, options) {
    const start = html.indexOf(PAGES_START);
    const end = html.indexOf(PAGES_END);
    if (start < 0 || end < start) throw new Error("ملف النشرة بلا علامتَي الصفحات — أعد توليده.");
    return html.slice(0, start) + pagesMarkup(groups, layout, options) + html.slice(end + PAGES_END.length);
  }

  function render(options = {}) {
    const groups = Array.isArray(options.groups) ? options.groups : [];
    const layout = resolveLayout(groups, options);
    const tools = options.tools || null;
    const toolsMarkup = tools ? `
      <div class="price-list-document-tools no-print">
        <button type="button" onclick="window.print()">طباعة مباشرة</button>
        <a data-pdf-open href="${escapeHtml(tools.pdfFile)}">فتح PDF</a>
        <a data-pdf-download href="${escapeHtml(tools.pdfFile)}" download>تنزيل PDF</a>
        <button class="theme-switch" type="button" onclick="toggleTheme()">فاتح / داكن</button>
      </div>` : "";
    return `
      <style data-ozk-price-list-style="${VERSION}">${CSS}</style>
      <section class="ozk-price-list${tools ? " has-document-tools" : ""}" lang="ar" dir="rtl" translate="no"${options.fallbackFontOnly ? " data-fallback-font" : ""} data-theme="${options.theme === "light" ? "light" : "dark"}" data-template-version="${VERSION}">
        ${toolsMarkup}
        <header class="price-list-header">
          <img src="${escapeHtml(options.logoSrc)}" alt="OZK TOBACCO" class="price-list-header-logo">
          <div class="price-list-header-center">
            <div class="price-list-header-title">نشرة الأسعار</div>
            <div class="price-list-header-meta">
              <div class="price-list-header-date" dir="ltr">${renderIssueDate(options.issueDate)}</div>
              <span class="price-list-currency-badge ${escapeHtml(options.badgeClass)}">${options.badgeLabelHtml || ""}</span>
            </div>
          </div>
          <div class="price-list-header-right" aria-hidden="true"></div>
        </header>
        <div class="price-list-subheader">
          <span>السعر المعروض: <strong>${escapeHtml(options.unitLabel)}</strong>${options.baseUnit ? " — وأي وحدة أخرى مذكورة بجانب السعر" : ""}</span>
          <div class="price-list-phones">
            <span>0985000771</span><span>0984000662</span><span>مركز: 0994092038</span>
            <span class="location">دوما - ساحة الغنم</span>
          </div>
        </div>
        ${pagesMarkup(groups, layout, options)}
      </section>`;
  }

  // مستند طباعة مستقل كامل يلفّ نفس ناتج render() حرفياً. الطباعة الأصلية
  // للمتصفح («حفظ بصيغة PDF») هي محرك تصدير النشرة المعتمد: هي وحدها التي
  // تُشكّل الحروف العربية صحيحاً، وتحترم break-before:page فلا تُنتج صفحات
  // بيضاء، وترسم الخلفية الداكنة على كامل الورقة. لا يُبنى هنا أي HTML بديل —
  // `bodyHtml` يجب أن يكون ناتج render() نفسه الذي تعرضه المعاينة، كي يستحيل
  // أن يختلف الملف المصدَّر عن المعاينة.
  // لا خيار خطٍّ هنا: قرار الخط مختوم على الترميز نفسه (`data-fallback-font`)
  // فيصل مع `bodyHtml` كما قِيس بالضبط.
  function printDocument(options = {}) {
    const theme = options.theme === "light" ? "light" : "dark";
    const title = String(options.title || "نشرة الأسعار");
    const bodyHtml = String(options.bodyHtml || "");
    return `<!doctype html>
<html lang="ar" dir="rtl" translate="no">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=794">
<meta name="google" content="notranslate">
<title>${escapeHtml(title)}</title>
<style>${documentBackgroundCss(theme)}</style>
</head>
<body data-theme="${theme}">${bodyHtml}</body>
</html>`;
  }

  root.OZKPriceListTemplate = Object.freeze({
    VERSION,
    CSS,
    THEME_PAGE_BACKGROUND,
    BULLETIN_FONT_FAMILY,
    BULLETIN_FALLBACK_FONT_STACK,
    BULLETIN_FONT_WEIGHTS,
    BULLETIN_FONT_SAMPLES,
    themePageBackground,
    documentBackgroundCss,
    printDocument,
    formatArabicIssueDate,
    defaultGroupOrder,
    measureLayout,
    pageCount,
    render,
    renderGroup,
    shownUnit,
    replacePages,
    PAGE_WIDTH_PX,
    A4_HEIGHT_PX,
    PAGE_BOTTOM_SAFE_PX
  });
})(globalThis);
