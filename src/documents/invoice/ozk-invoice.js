// ============================================================================
// OZK MASTER INVOICE TEMPLATE — قالب الفاتورة الرسمي الموحّد
//
// المرجع البصري المعتمد: فاتورة «لؤي خلوف المحترم - الضاحية» رقم 634.
// هذا الملف هو مصدر الحقيقة البصري لكل مستندات الفواتير:
//   فاتورة مبيعات · مرتجع مبيعات · فاتورة مشتريات · مرتجع مشتريات
//
// ---------------------------------------------------------------------------
// لماذا ملف واحد وليس شجرة وحدات (kinds/seal/legal/adapters منفصلة)؟
//
// المشروع موقع ثابت بلا build step وبلا bundler: كل ملفات `src/*.js` تُحمَّل
// وسوماً عادية `<script defer>` في `index.html` وتتشارك النطاق العام — لا
// `import` ولا `export` في أي منها (تحقّقتُ: صفر في `src/app.js`). فكل ملف
// إضافي يعني وسماً جديداً، ومعامل نسخة جديداً يجب ألّا يُنسى، وترتيب تحميل
// جديداً يمكن أن ينكسر بصمت. ولأن حارس الاختبار يستخرج الكود من المصدر بتعابير
// نمطية، فكل ملف إضافي سطح استخراج إضافي قابل للكسر.
//
// لذلك: ملف واحد، وفضاء أسماء واحد `OZK_INVOICE`، وأقسامه الداخلية مفصولة
// كما في البنية المقترحة (STYLE / SEAL / KINDS / legalBox / markup / adapters).
// الفصل المعماري المطلوب تحقّق فعلاً: الفاتورة لم تعد تستعمل `REPORT_STYLE`
// ولا الصنف `.ozk-rpt`، بل تنسيقها الخاص وصنفها الخاص `.ozk-inv`.
// ============================================================================

const OZK_INVOICE = (() => {
  // ==========================================================================
  // 1) STYLE — تنسيق الفاتورة وحده. نسخة مستقلة عن REPORT_STYLE عمداً:
  //    قالب التقرير وقالب الفاتورة هويتان منفصلتان، وتغيير أحدهما لا يمسّ
  //    الآخر. القيم مطابقة للمرجع 634 حرفياً.
  // ==========================================================================
  const STYLE = `<style>
.ozk-inv{font-family:var(--ozk-font,Tahoma,Arial,sans-serif);line-height:var(--ozk-doc-line-height,normal);color:#221808;background:#fff;direction:rtl;padding:6px 10px;-webkit-print-color-adjust:exact;print-color-adjust:exact}
.ozk-inv .rhead{display:flex;justify-content:space-between;align-items:flex-start;border-bottom:2px solid #b8892a;padding-bottom:8px;margin-bottom:12px}
.ozk-inv .brand{font-weight:900;font-size:19px}.ozk-inv .brand small{display:block;font-weight:400;font-size:10px;color:#6b5535}
.ozk-inv .rtitle{flex:1;text-align:right;white-space:nowrap;padding-right:14px}.ozk-inv .rtitle h2{margin:0;font-size:16px;color:#b8892a;white-space:nowrap}.ozk-inv .rtitle span{font-size:10px;color:#6b5535;white-space:nowrap}
.ozk-inv .balbox{background:#f6ead0;border:1px solid #b8892a;border-radius:8px;padding:10px 14px;display:flex;justify-content:space-between;align-items:center;margin-bottom:8px}
.ozk-inv .balbox .nm{font-weight:900;font-size:15px}.ozk-inv .balbox .big{font-size:24px;font-weight:900;color:#c0271f}
.ozk-inv .muted{color:#6b5535;font-size:10.5px}
.ozk-inv .sec{font-weight:800;font-size:12.5px;margin:12px 0 4px}
.ozk-inv table{width:100%;border-collapse:collapse;font-size:12px}
.ozk-inv th{background:#ece6d4;padding:6px 8px;text-align:right;border:1px solid #c8b890;font-size:11px}
.ozk-inv td{padding:5px 8px;border:1px solid #c8b890}
.ozk-inv table{page-break-inside:auto}.ozk-inv thead{display:table-header-group}.ozk-inv tfoot{display:table-footer-group}.ozk-inv tr{page-break-inside:avoid}.ozk-inv .rhead,.ozk-inv .balbox{page-break-inside:avoid}
.ozk-inv tr:nth-child(even) td{background:#faf6ec}
.ozk-inv .deb{color:#c0271f;font-weight:700}.ozk-inv .cred{color:#16794f;font-weight:700}
.ozk-inv .rlogo{height:46px;width:auto}
.ozk-inv .inv-wm{display:none}
@media print{.ozk-inv .inv-wm{display:block;position:fixed;left:50%;top:50%;width:118mm;height:auto;transform:translate(-50%,-50%);pointer-events:none;z-index:3}}
.ozk-inv .legalbox{margin:10px 0 0;padding:7px 10px;border:1px solid #c8b890;border-radius:6px;background:#f6ead0;font-size:11.5px;font-weight:700;text-align:center}
.ozk-inv .rfoot{margin-top:16px;border-top:1.5px solid #b8892a;padding-top:7px;font-size:10px;color:#6b5535;display:flex;justify-content:space-between}
.ozk-inv .items-table{table-layout:fixed}
.ozk-inv .items-table td,.ozk-inv .items-table th{overflow-wrap:anywhere}
.ozk-inv .qty{display:block}
.ozk-inv .qg{display:block;overflow:hidden;padding-bottom:.3em;margin-bottom:-.3em}
.ozk-inv .qg .qv{float:right}
.ozk-inv .qg .qu{float:right;margin-right:4px}
.ozk-inv .qty span{white-space:nowrap}
.ozk-inv .q-det{color:#6b5535;font-size:.9em}
.ozk-inv .stamp-wrap{margin-top:16px;display:flex;justify-content:flex-start;page-break-inside:avoid}
.ozk-inv .seal{border:2.5px solid #16357a;outline:1.5px solid #16357a;outline-offset:3px;border-radius:12px;color:#16357a;padding:9px 20px;text-align:center;transform:rotate(-5deg);opacity:.9;line-height:1.45}
.ozk-inv .seal .s-name{font-size:15px;font-weight:900}
.ozk-inv .seal .s-sub{font-size:12px;font-weight:700}
.ozk-inv .seal .s-logo{font-size:18px;font-weight:900;letter-spacing:1px;margin:2px 0}
.ozk-inv .seal .s-info{font-size:10.5px;font-weight:700}
.ozk-inv .seal .s-addr{font-size:11px;font-weight:700;border-top:1px solid #16357a;margin-top:4px;padding-top:3px}
.ozk-inv .inv-closing>p,.ozk-inv .legalbox,.ozk-inv .inv-tail{page-break-inside:avoid;break-inside:avoid}
.ozk-inv .items-table td{padding:2px 8px}.ozk-inv .items-table th{padding:4px 8px}
.ozk-inv .inv-closing td,.ozk-inv .inv-closing th{padding:3px 8px}
.ozk-inv .inv-closing .stamp-wrap{margin-top:10px}.ozk-inv .inv-closing .rfoot{margin-top:10px}
.ozk-inv .items-table tr.items-total td{background:#ece6d4;font-weight:900}
</style>`;

  // ==========================================================================
  // 2) SEAL — الختم الكحلي المعتمد في المرجع 634.
  //
  // ⚠️ لونه `#16357a` كحليّ مقصود ومعتمد من صاحب النظام. أي حارس ألوان مستقبلي
  //    من نوع «NO BLUE» على مستندات OZK **يجب أن يستثني الختم صراحةً**. لا
  //    يُغيَّر لونه ولا حدوده ولا دورانه ولا شفافيته ولا محاذاته ولا نصّه.
  // ==========================================================================
  const SEAL_COLOR = "#16357a";

  // العلامة المائية: الشعار الكامل بلون ذهبي واحد وشفافية مدمجة في الملف نفسه (≈8.5%)،
  // بلا أي أسود فلا هالة ولا حبر يُذكر. تظهر في الطباعة وحدها (position:fixed ⇒ تتكرر
  // على كل ورقة في طباعة المتصفح، ولا تأخذ مكاناً في التخطيط فلا تغيّر عدد الأوراق).
  // مسار PDF الهاتف (html2pdf) يرسمها على كل ورقة بعد التصوير: createPortablePdfBlob.
  const WATERMARK_SRC = "public/icons/ozk-watermark-2026.png";
  const SEAL = `
    <div class="stamp-wrap"><div class="seal">
      <div class="s-name">مركز أبو زياد</div>
      <div class="s-sub">لتجارة الدخان</div>
      <div class="s-logo">OZK TOBACCO</div>
      <div class="s-info" dir="ltr">0985000771 - 0984000662 · رقم المركز: 0994092038</div>
      <div class="s-addr">دوما - ساحة الغنم</div>
    </div></div>`;

  // ==========================================================================
  // 3) KINDS — أنواع المستندات الأربعة وهوية كل نوع.
  //    `legal` يعني ظهور صندوق صفة البيع والسجل التجاري (مستندات البيع وحدها).
  // ==========================================================================
  const KINDS = {
    invoice: {
      title: "فاتورة", partyLabel: "", amountLabel: "قيمة الفاتورة",
      amountColor: "#c0271f", prefix: "INV", archiveType: "invoice",
      legal: true, seal: true, itemsLabel: "أصناف الفاتورة",
      ledgerAmountLabel: "قيمة هذه الفاتورة",
      note: "هذه فاتورة صادرة عن OZK TOBACCO."
    },
    return: {
      title: "فاتورة مرتجع", partyLabel: "", amountLabel: "قيمة المرتجع",
      amountColor: "#16794f", prefix: "RET", archiveType: "return_invoice",
      legal: true, seal: true, itemsLabel: "أصناف المرتجع",
      ledgerAmountLabel: "قيمة هذا المرتجع",
      note: "هذا سند رسمي بقيمة البضاعة المرتجعة إلى OZK TOBACCO — خُصمت من رصيد حسابكم."
    },
    purchase: {
      title: "فاتورة مشتريات", partyLabel: "المورد", amountLabel: "قيمة فاتورة المشتريات",
      amountColor: "#c0271f", prefix: "PO", archiveType: "purchase_invoice",
      legal: false, seal: true, itemsLabel: "أصناف فاتورة المشتريات",
      ledgerAmountLabel: "قيمة هذه الفاتورة",
      note: "هذه فاتورة مشتريات صادرة عن نظام OZK TOBACCO."
    },
    purchase_return: {
      title: "مرتجع مشتريات", partyLabel: "المورد", amountLabel: "قيمة مرتجع المشتريات",
      amountColor: "#16794f", prefix: "PRET", archiveType: "purchase_return",
      legal: false, seal: true, itemsLabel: "أصناف مرتجع المشتريات",
      ledgerAmountLabel: "قيمة هذا المرتجع",
      note: "هذا مستند بمرتجع مشتريات صادر عن نظام OZK TOBACCO."
    }
  };

  // «OZK TOBACCO» داخل جملة عربية يُعزل اتجاهياً. html2canvas (PDF الهاتف) يرسم كل كلمة
  // من الحافة اليسرى لمستطيلها ومعها ما يلاصقها من محايد، فبلا عزل تقع النقطة أو « —»
  // يسار «OZK» ويرسم «TOBACCO» فوقها (مرتجع #37 على iPhone). والمسافة قبل العبارة في
  // عنصرها وحدها: لو بقيت ذيلاً للكلمة العربية لرُسمت الكلمة ملاصقة للعبارة. النص نفسه
  // لم يتغيّر حرفاً. يُطبَّق بعد الهروب، فلا يمرّ منه إلا هذا الوسم.
  const BRAND = "<span> </span><bdi>OZK TOBACCO</bdi>";
  function isolateBrand(html) {
    return String(html).split(" OZK TOBACCO").join(BRAND);
  }

  // ==========================================================================
  // 4) LEGAL — صفة البيع والسجل التجاري.
  //    مصدر الحقيقة واحد: الثابتان `SALES_TRADE_CAPACITY` و
  //    `SALES_TRADE_REGISTER_NO` في `src/app.js`. لا نُكرّر قيمتهما هنا؛
  //    نقرؤهما وقت الاستدعاء فلا يهمّ ترتيب تحميل الوسوم.
  // ==========================================================================
  function legalBox(esc) {
    const capacity = typeof SALES_TRADE_CAPACITY === "string" ? SALES_TRADE_CAPACITY : "";
    const register = typeof SALES_TRADE_REGISTER_NO === "string" ? SALES_TRADE_REGISTER_NO : "";
    return `<div class="legalbox">صفة البيع: ${esc(capacity)} · السجل التجاري: <span dir="ltr">${esc(register)}</span></div>`;
  }

  // ==========================================================================
  // 5) نسب أعمدة جدول الأصناف — عقد ثابت: 37 / 26 / 20 / 17
  //    بدونها يترك المتصفح عرض الأعمدة لحسابه الخاص، فيتغيّر الشكل بتغيّر
  //    طول أسماء المواد — ولا يمكن لحارس بصري أن يضمن مطابقة المرجع.
  // ==========================================================================
  const COLUMN_WIDTHS = ["37%", "26%", "20%", "17%"];
  const COLUMN_HEADS = ["المادة", "الكمية", "سعر الوحدة", "قيمة السطر"];
  const ITEMS_COLGROUP = `<colgroup>${COLUMN_WIDTHS.map((w) => `<col style="width:${w}">`).join("")}</colgroup>`;

  // ==========================================================================
  // 6) MARKUP — بناء المستند.
  //
  //    كل القيم المحاسبية تصل جاهزة من المستدعي: الكمية وسعر الوحدة وقيمة
  //    السطر والأرصدة ونصوصها. هذا القالب **عرض فقط** ولا يحسب شيئاً ولا
  //    يقرّب ولا يعيد كتابة منطق `invoiceLine*` ولا `balanceText`.
  // ==========================================================================
  // جدول المواد بأعمدته الأربعة المعتمدة. عرضٌ محض: النصوص تصل جاهزة ولا
  // يُشتقّ هنا شيء من الكمية ولا الوحدة ولا سعر الوحدة ولا قيمة السطر.
  // خانة الكمية تُركَّب **هندسياً**، لا بخوارزمية BiDi ولا بترتيب flex.
  //
  // ثلاث محاولات وثلاث قياسات:
  //   ١. عقدة نصّية واحدة «0.12 كرتونة (6 كروز)» — `html2canvas` (بلا
  //      foreignObjectRendering) لا يطبّق BiDi: يأخذ مواضع الصناديق من
  //      التخطيط الحقيقي ثم يرسم نصّ كل عقدة بنفسه. والقوسان لا ينجوان بأي
  //      صياغة. فكُسِرت الخانة إلى أجزاء ذرّية بلا أقواس — وهذا باقٍ.
  //   ٢. الأجزاء داخل `<bdi>` سطرية — ترتيبها البصري يبقى ناتج BiDi، فخرج
  //      صحيحاً على Chromium ومقلوباً على WebKit.
  //   ٣. مجموعات flex بـ`direction:ltr` — وهذه زادت الطين بلّة: نُمذج طيّ
  //      الخانة إلى فقرة واحدة بأساس ltr فأعاد لقطة الآيفون حرفاً بحرف في
  //      الحالات الثلاث. أي أن `direction:ltr` نفسها كانت المادة الفعّالة.
  //
  // فالعلاج الحالي لا يسأل المحرّك أن يرتّب شيئاً:
  //   • كل مجموعة `display:block` ⇒ سطرها المستقل، فلا تتداخل مجموعتان.
  //   • الرقم والوحدة `float:right` ⇒ موضعهما **فيزيائي**: الأول يمين
  //     المجموعة والثاني يساره، بلا علاقة باتجاه الفقرة. والعائم صندوق
  //     كتليّ — وهو الصنف الذي يحترمه المحرّك فعلاً (الجدول نفسه رُسم
  //     سليماً على الآيفون بأعمدته وحدوده).
  //   • علامة RLM في مقدّمة كل مجموعة تضمن الترتيب حتى لو طُوي كل شيء إلى
  //     نصّ بأساس ltr. وقياسها على المحرّك: صفر حبر إضافي، فلا أثر بصري.
  //
  // القياس الكامل للنماذج الأربعة في
  // `scripts/check-invoice-quantity-render.mjs`.
  function qtyCellHtml(line, esc) {
    const parts = line.qtyParts;
    if (!parts) return `<bdi>${esc(line.qtyText || "")}</bdi>`;
    const group = (value, unit, cls) => {
      const atoms = [
        value ? `<span class="qv">${esc(value)}</span>` : "",
        unit ? `<span class="qu">${esc(unit)}</span>` : ""
      ].filter(Boolean).join(" ");
      return `<span class="qg${cls}">\u200f${atoms}</span>`;
    };
    const main = group(parts.value, parts.unit, "");
    // التوضيح ثانوي بصرياً (أخفت وأصغر) بدل الأقواس التي كانت تحمل هذا الدور.
    const detail = parts.detailValue ? group(parts.detailValue, parts.detailUnit, " q-det") : "";
    return `<span class="qty">${main}${detail}</span>`;
  }

  // سطر الإجمالي أسفل جدول الأصناف: مجموع ما طُبع فعلاً في عمود الكمية، لا عدد
  // الأسطر ولا عدد الأصناف. ليس حساباً محاسبياً: يجمع أرقام الخانة نفسها كما وصلت
  // نصّاً من `invoiceLineQtyParts` (`formatMoney`: أرقام وفواصل آلاف ونقطة، حتى ثلاث
  // منازل)، فيطابق المجموعُ مجموعَ ما يقرؤه الزبون سطراً سطراً بلا تقريب ثانٍ.
  // الجمع بأجزاء الألف صحيحةً (0.1 + 0.2 = 0.3 لا 0.30000000000000004).
  // لا يُجمع صنفان مختلفا الوحدة: لكل وحدة مجموعها وبترتيب أول ظهور (كرتونة ثم كف).
  // التوضيح الثانوي (الكروز تحت الكرتونة) لا يدخل: هو الكمية نفسها بوحدة أخرى.
  // سطر بلا كمية («—») لا يضيف شيئاً. وأي كمية لا تُقرأ رقماً صريحاً ⇐ لا مجموع
  // إطلاقاً بدل مجموع ناقص.
  const QTY_NUMBER = /^-?\d{1,3}(,\d{3})*(\.\d+)?$/;
  function quantityTotals(lines) {
    const totals = new Map();
    for (const line of lines) {
      const parts = line.qtyParts;
      if (!parts) return [];
      const value = String(parts.value || "").trim();
      if (value === "" || value === "—") continue;
      if (!QTY_NUMBER.test(value)) return [];
      const unit = String(parts.unit || "").trim();
      const milli = Math.round(Number(value.replace(/,/g, "")) * 1000);
      totals.set(unit, (totals.get(unit) || 0) + milli);
    }
    const fmt = new Intl.NumberFormat("en-US", { maximumFractionDigits: 3 });
    return [...totals].map(([unit, milli]) => ({ value: fmt.format(milli / 1000), unit }));
  }

  // نفس بناء خانة الكمية الهندسي أعلاه (مجموعة لكل وحدة، الرقم والوحدة عائمان)
  // كي تُرسم على الهاتف كما تُرسم خانات الأسطر تماماً.
  function totalRowHtml(doc, lines, esc) {
    const groups = quantityTotals(lines).map((t) => {
      const atoms = [`<span class="qv">${esc(t.value)}</span>`, t.unit ? `<span class="qu">${esc(t.unit)}</span>` : ""]
        .filter(Boolean).join(" ");
      return `<span class="qg">\u200f${atoms}</span>`;
    }).join("");
    const qty = groups ? `<span class="qty">${groups}</span>` : "";
    return `<tr class="items-total"><td>الإجمالي</td><td>${qty}</td><td></td>`
      + `<td><bdi>${esc(doc.amountText || "")}</bdi></td></tr>`;
  }

  function itemsTableHtml(doc, kind, esc) {
    const lines = Array.isArray(doc.lines) ? doc.lines : [];
    if (!lines.length) return "";
    const body = lines.map((line) => {
      // `<bdi>` يعزل كل خلية مختلطة الاتجاه عن جاراتها، فلا ينقلب
      // «2 كرتونة (100 كروز)» ولا يتبدّل ترتيب «$ 250 / كرتونة».
      const rest = [line.priceText || "", line.valueText || ""];
      return `<tr><td>${esc(line.material || "")}</td>`
        + `<td>${qtyCellHtml(line, esc)}</td>`
        + rest.map((c) => `<td><bdi>${esc(c)}</bdi></td>`).join("")
        + `</tr>`;
    }).join("");
    return `
    <div class="sec">${esc(kind.itemsLabel)}</div>
    <table class="items-table">
      ${ITEMS_COLGROUP}
      <thead><tr>${COLUMN_HEADS.map((h) => `<th>${esc(h)}</th>`).join("")}</tr></thead>
      <tbody>${body}${totalRowHtml(doc, lines, esc)}</tbody>
    </table>`;
  }

  // أسطر الدفتر كما ينتجها `voucherLedgerRows`. لا يقرّر هذا الشقّ أي سطر
  // يظهر ولا بأي ترتيب — يرسم ما وصله كما وصله.
  function infoRowsHtml(doc, dateHtml, esc) {
    return (doc.rows || []).map((row) => {
      const width = row.width ? ` style="width:${row.width}"` : "";
      const cls = row.tone === "cred" ? ' class="cred"' : (row.tone === "deb" ? ' class="deb"' : "");
      const value = row.isDate ? dateHtml : `<bdi>${esc(row.value)}</bdi>`;
      const body = row.strong ? `<b>${value}</b>` : value;
      return `<tr><th${width}>${esc(row.label)}</th><td${cls}>${body}${row.suffixHtml || ""}</td></tr>`;
    }).join("");
  }

  function markup(doc) {
    const esc = doc.escapeHtml;
    const kind = KINDS[doc.kind] || KINDS.invoice;
    const cur = doc.cur || "ل.س";
    const dstr = String(doc.date || "").slice(0, 10);

    // BiDi: التاريخ ISO رقمٌ لاتيني داخل سياق عربي. بلا عزل صريح قد يقلبه
    // خوارزم الاتجاه إلى 05-09-2026. `dir="ltr"` يعزله فيبقى 2026-09-05.
    const dateHtml = `<span dir="ltr">${esc(dstr)}</span>`;

    const itemsTable = itemsTableHtml(doc, kind, esc);
    const infoRows = infoRowsHtml(doc, dateHtml, esc);
    const partyMeta = doc.partyMeta || "";

    return `${STYLE}<div class="ozk-inv">
    <div class="rhead">
      <div style="display:flex;align-items:center;gap:10px">
        <img src="public/icons/ozk-logo-2026-lockup.png" class="rlogo" alt="OZK TOBACCO" onerror="this.style.display='none'">
        <div class="brand">OZK TOBACCO<small>مركز أبو زياد — لتجارة الدخان</small></div>
      </div>
      <div class="rtitle"><h2>${esc(doc.title || kind.title)}</h2><span>رقم: ${esc(doc.no || "")} · ${dateHtml}</span></div>
    </div>
    <div class="balbox">
      <div><div class="nm">${esc(doc.party || "")}</div>
        <div class="muted">${partyMeta}</div></div>
      <div style="text-align:left"><div class="muted">${esc(doc.amountLabel || kind.amountLabel)}</div>
        <div class="big" style="color:${doc.amountColor || kind.amountColor}"><bdi>${esc(doc.amountText || "")} ${esc(cur)}</bdi></div></div>
    </div>${itemsTable}
    <div class="inv-closing">
    <table>${infoRows}</table>
    <p class="muted" style="margin:8px 0 0">${isolateBrand(esc(doc.note || kind.note))}</p>
    ${kind.legal ? legalBox(esc) : ""}
    <div class="inv-tail">${kind.seal ? SEAL : ""}
    <div class="rfoot"><span>صادر آليًا عن نظام${BRAND} · رقم المركز: 0994092038</span><span dir="ltr">0985000771 — 0984000662</span></div>
    </div>
    </div>
    <img src="${WATERMARK_SRC}" class="inv-wm" alt="" aria-hidden="true" onerror="this.remove()">
  </div>`;
  }

  return { STYLE, WATERMARK_SRC, SEAL, SEAL_COLOR, KINDS, legalBox, markup, quantityTotals, COLUMN_WIDTHS, COLUMN_HEADS };
})();

if (typeof window !== "undefined") window.OZK_INVOICE = OZK_INVOICE;
