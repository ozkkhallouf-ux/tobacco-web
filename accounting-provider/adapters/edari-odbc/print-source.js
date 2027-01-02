"use strict";
// فاتورة الإداري ← الفاتورة الموحّدة (canonical-invoice v1) للطباعة والأرشفة.
//
// المصدر: لقطة الإداري الخام (رؤوس File15n + أسطر file14n المتغيرة) + بيانات مرجعية من آخر
// لقطة كاملة (File13n للمواد ووحداتها، File11n للحسابات، FileCrMst للعملات). لا اتصال هنا.
//
// قاعدة: لا تخمين. كل حقل يغيّر ما يُطبع (الوحدة، العملة، المدفوع، التدوير، اسم الزبون، أساس
// الكمية) يأتي من قسم print في edari-odbc.mapping.json، وكل قيمة فيه مثبتة بقراءة على OZK2026
// ومطابقة مع فاتورة مطبوعة من الإداري. قيمة فارغة ⇒ الطباعة مرفوضة بخطأ PRINT_UNMAPPED.

const { toCanonical, CONSISTENCY_TOLERANCE } = require("../../lib/canonical-invoice");
const { invoices } = require("./normalize");
const { parseAmeenMigrationTag, mentionsAmeenUntagged } = require("../../lib/ameen-migration-tag");
const fs = require("fs");
const { ledgerByAccount, invoiceBalanceProof, invoiceBalanceProofNative } = require("./ledger-running");
const { chartOf } = require("./normalize");
const { fileSypPerUsd } = require("../../lib/edari-syp-rate");

// retailSypRate: { pattern, min, max } أو false صراحةً — لا قيمة ضمنية لعملة إيصال المفرق.
const REQUIRED = Object.freeze(["unitByOUnt", "qtyIn", "partyKey", "currencyByCurr", "amountsIn", "paidField", "extraField", "retailSypRate"]);

// رموز رفض ثابتة يعدّها العامل الآلي في تقرير الدورة؛ نص السبب (reason) يبقى كما هو للتوافق.
function refusal(code, message) {
  const e = new Error(message);
  e.refusalCode = code;
  return e;
}

// مصدر احتياطي لسعر الليرة في فواتير المفرق، مطفأ ما لم يُضبط صراحةً (لا سياسة هنا، إمكانية فقط):
//   { source: "file", path } ⇒ ملف بمخطط ozk.road-invoice-rate.v1 (نفس ملف set-road-invoice-rate.ps1)،
//   والسعر يجب أن يقع ضمن حدود retailSypRate نفسها. ملف غائب أو تالف ⇒ لا احتياطي (رفض كما اليوم).
// البيان يبقى المصدر الأول دائماً؛ الاحتياطي يُقرأ فقط حين يخلو بيان فاتورة جديدة (غير منقولة) من سعر صالح.
const ROAD_RATE_SCHEMA = "ozk.road-invoice-rate.v1";
function resolveRetailSypRateFallback(cfg, bounds, readFile = fs.readFileSync) {
  if (!cfg) return { rate: null, why: "not_configured" };
  if (cfg.source !== "file" || typeof cfg.path !== "string" || !cfg.path) return { rate: null, why: "bad_config" };
  let doc;
  try { doc = JSON.parse(String(readFile(cfg.path, "utf8")).replace(/^\uFEFF/, "")); } catch { return { rate: null, why: "unreadable" }; }
  const rate = doc && doc.schema === ROAD_RATE_SCHEMA ? Number(doc.sypPerUsd) : NaN;
  if (!(rate >= bounds.min && rate <= bounds.max)) return { rate: null, why: "invalid" };
  return { rate, why: null, source: "fallback", path: cfg.path, setAt: (doc && doc.setAt) || null };
}

function unmapped(missing) {
  const e = new Error(`edari print: unmapped ${missing.join(", ")} (confirm on OZK2026 before printing)`);
  e.code = "PRINT_UNMAPPED";
  e.missing = missing;
  return e;
}

function assertPrintMapping(mapping) {
  const p = (mapping && mapping.print) || {};
  const missing = REQUIRED.filter((k) => p[k] === null || p[k] === undefined);
  if (missing.length) throw unmapped(missing);
  if (!["entry", "base"].includes(p.qtyIn)) throw unmapped(["qtyIn (entry|base)"]);
  if (!["invoice", "base"].includes(p.amountsIn)) throw unmapped(["amountsIn (invoice|base)"]);
  if (!["Seq", "Num"].includes(p.partyKey)) throw unmapped(["partyKey (Seq|Num)"]);
  if (p.retailSypRate !== false) {
    const r = p.retailSypRate;
    if (!r || typeof r.pattern !== "string" || !(r.min > 0) || !(r.max > r.min)) throw unmapped(["retailSypRate ({pattern,min,max}|false)"]);
  }
  return p;
}

const str = (v) => (v == null ? "" : String(v).trim());
// رموز عملة الليرة في الإداري كما يعرّفها الـmapping (currencyByCurr)، لا رمز مكتوب هنا.
const sypCurrCodes = (p) => Object.entries(p.currencyByCurr || {}).filter(([, c]) => String(c).toUpperCase() === "SYP").map(([k]) => k);
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
const r6 = (x) => Math.round(x * 1e6) / 1e6;

// ref: لقطة كاملة (items_raw, accounts_raw). snap: لقطة الفواتير (كاملة أو تزايدية).
// هاتف الزبون من بطاقة حسابه في الإداري (طلب عمر 2026-12-03): الحقل File11n.Address (ShortString50)،
// مثبت قراءةً على OZK2026 (الحساب 22105886: العمود الوحيد الذي تغيّر بإدخال الرقم؛ جداول FileTel* فارغة).
// نص كما هو كي يبقى الصفر الأول؛ نص ليس رقم هاتف (عنوان مثلاً) ⇒ null فلا يُطبع شيء.
function cardPhone(value) {
  const text = String(value == null ? "" : value).replace(/\s+/g, " ").trim();
  if (!/^[0-9+()\/ -]+$/.test(text) || (text.match(/[0-9]/g) || []).length < 6) return null;
  return text;
}

// الإداري أعاد ترقيم المنقول من الأمين، فالرقم لا يكشفه؛ الوسم في أول البيان وحده يكشفه.
// ذكرٌ لـ«أمين» بلا وسم صالح لا يُدّعى منقولاً، بل يُعلَّم للمراجعة.
function ameenMigration(remarks) {
  const tag = parseAmeenMigrationTag(remarks);
  return {
    fields: { migratedFromAmeen: tag !== null, ameenRef: tag && tag.ref },
    review: mentionsAmeenUntagged(remarks) ? "AMEEN_MENTION_UNTAGGED" : undefined,
  };
}

// يرجع { printable: [{ canonical, partyAccount, sypRate? }], refused: [{ docId, number, book, reason, code? }],
//         suppressed: [{ docId, number, book, reason, code, ameenRef }] }
// suppressed: فاتورة منقولة من الأمين لا يمكن بناؤها للطباعة (مفرق بلا سعر ليرة في البيان) — لا تُطبع أصلاً
// (suppress_migrated)، فتُعدّ «مكتومة» لا «مرفوضة» (على OZK2026: 321 فاتورة مفرق منقولة ظهرت مرفوضة).
// opts.retailSypRateFallback: انظر resolveRetailSypRateFallback (مطفأ افتراضياً).
// partyAccount.atInvoiceNative: الرصيد عند الفاتورة بعملة الحساب (ledger-running.js)، مرجعه رصيد الإداري الرسمي
// بعملة الحساب كما هو (حساب الليرة CTot1 − CTot2).
// أثر المستند على حساب الطرف بإشارته (Tot1 − Tot2 موجب = مدين): البيع يزيد ما على الطرف، والمرتجع يُنقصه، وشراء
// بضاعة من الطرف يُنقص ما عليه (أو يزيد ما له) بقيمة الفاتورة ناقص ما دُفع له منها (طلب عمر 2026-12-19).
// مرتجع المشتريات يعكس المشتريات: يُنقص ما للطرف (أو يزيد ما عليه)، فأثره +1 كالبيع.
const PARTY_EFFECT_SIGN = Object.freeze({ sale: 1, sale_return: -1, purchase: -1, purchase_return: 1 });
function partyEffectSign(kind) {
  const sign = PARTY_EFFECT_SIGN[kind];
  if (!sign) throw new Error(`no party effect sign for kind ${kind}`);
  return sign;
}

// opts.kinds: أنواع الدفاتر المبنية. الافتراضي البيع ومرتجعه وحدهما كما كان (الطباعة الآلية واليدوية وإعادة الطباعة لا
// تتغيّر). عامل الأرشيف يضيف "purchase" صراحةً حين تُفعَّل فواتير المشتريات.
const DEFAULT_KINDS = Object.freeze(["sale", "sale_return"]);
// opts.bonusKinds: الأنواع التي تقبل سطر هدية (OBonus) مستقلاً بلا قيمة. الافتراضي المشتريات وحدها كما كان، فالطباعة
// الآلية واليدوية لا تتغيّر؛ عامل الأرشيف يضيف المرتجعين صراحةً (طلب عمر 2026-12-20: مرتجع الهدية بلا قيمة كأصلها).
const DEFAULT_BONUS_KINDS = Object.freeze(["purchase"]);

// سطر فاتورة الجملة A4 كما أُدخل في الإداري (طلب عمر 2027-01-02): الوحدة التي اختارها المستخدم وكميتها وسعرها، بلا تحويل
// تلقائي إلى الكرتونة، ومعه ما تعادله الكمية بالكرتونة لإجمالي أسفل الفاتورة وحده. للرسم فقط وخارج البصمة.
// OUnt في الإداري ترتيب وحدة الإدخال: 0 الأولى و1 الثانية (mapping.print.entryUnitByOUnt)، والكمية محفوظة دائماً بالأولى.
// الكرتونة: الوحدة الثانية في بطاقة المادة نفسها (كرتونة/طرد/شرحة) بمعاملها. بطاقة بلا وحدة ثانية أو معاملها 1 أو أقل ⇒
// cartons = null، فيظهر الإجمالي «غير متاح» ويُبلَّغ عن المادة؛ لا معامل افتراضي أبداً.
const r9 = (x) => Math.round(x * 1e9) / 1e9;
function sheetLine({ item, ount, baseQty, basePrice, conv, print }) {
  const factor = num(item.UFactor2), unit1 = str(item.Unt1), unit2 = str(item.Unt2);
  const entered = (print.entryUnitByOUnt || print.unitByOUnt)[ount];
  const second = entered === "unit2" && unit2 !== "" && factor > 0;
  return {
    unit: second ? unit2 : unit1, factor: second ? factor : 1,
    qty: r9(second ? baseQty / factor : baseQty), price: r6(conv(second ? basePrice * factor : basePrice)),
    cartons: unit2 !== "" && factor > 1 ? baseQty / factor : null,
  };
}

function buildCanonicalInvoices(snap, ref, mapping, opts = {}) {
  const p = assertPrintMapping(mapping);
  const kinds = Array.isArray(opts.kinds) && opts.kinds.length ? opts.kinds : DEFAULT_KINDS;
  const bonusKinds = Array.isArray(opts.bonusKinds) ? opts.bonusKinds : DEFAULT_BONUS_KINDS;
  for (const k of kinds) partyEffectSign(k); // نوع بلا إشارة أثر معروفة لا يُبنى أبداً
  let fallback = null; // يُقرأ مرة واحدة وعند الحاجة فقط، فملف تالف لا يمسّ فواتير الجملة.
  const retailFallback = () => (fallback = fallback || resolveRetailSypRateFallback(opts.retailSypRateFallback, p.retailSypRate, opts.readFile));
  const itemsBySeq = new Map((ref.items_raw || []).map((r) => [str(r.Seq), r]));
  const accounts = new Map((ref.accounts_raw || []).map((r) => [str(r[p.partyKey]), r]));
  const rawHeads = new Map(((snap.invoice_heads_raw || snap.invoice_heads_changed) || []).map((h) => [str(h.Seq), h]));
  const { heads, lines } = invoices(snap);
  const linesByDoc = new Map();
  for (const l of lines) {
    if (!linesByDoc.has(l.doc_id)) linesByDoc.set(l.doc_id, []);
    linesByDoc.get(l.doc_id).push(l);
  }
  // الرصيد عند الفاتورة يُثبت من دفتر الإداري إن حملته اللقطة المرجعية (ledger_raw)؛ بلا دفتر لا إثبات
  // (partyAccount.atInvoice غائب)، ويقرر المستهلك: العامل الآلي والأرشفة يطبعان «غير متاح» بدل رصيد «الآن».
  const ledger = Array.isArray(ref.ledger_raw) ? ledgerByAccount(ref.ledger_raw, { includesUnposted: mapping.ledgerIncludesUnposted === true }) : null;
  const printable = [], refused = [], suppressed = [];
  for (const h of heads) {
    const book = (mapping.books || {})[h.book_code];
    if (!book) { refused.push({ docId: h.doc_id, number: h.number, book: h.book_code, reason: "BOOK_UNMAPPED", code: "BOOK_UNMAPPED" }); continue; }
    if (!kinds.includes(book.kind)) continue;
    try {
      const rh = rawHeads.get(h.doc_id) || {};
      const migration = ameenMigration(rh.remarks);
      let currency = p.currencyByCurr[str(rh.curr)];
      if (!currency) throw new Error(`currency code ${str(rh.curr)} unmapped`);
      // Equa في الإداري = دولار لكل وحدة من عملة الفاتورة (الفاتورة 7206 بالليرة: Equa = 1/15,500، 2026-12-10).
      // السعر الموحّد (canonical.rate) = وحدات عملة الفاتورة لكل دولار، كما في سعر بيان المفرق وفي balanceFor،
      // فهو مقلوب Equa. المبالغ بعملة الأساس (amountsIn base) تُحوَّل إلى عملة الفاتورة بالضرب به.
      const equa = num(rh.Equa);
      if (!(equa > 0)) throw new Error(`exchange rate Equa ${str(rh.Equa)} invalid`);
      let rate = String(currency).toUpperCase() === "USD" ? 1 : 1 / equa;
      if (String(currency).toUpperCase() === "USD" && Math.abs(equa - 1) > 1e-9) throw new Error(`USD invoice with Equa ${equa}`);
      let conv = (x) => (p.amountsIn === "base" ? r6(x * rate) : x);
      let sypRate;
      // فواتير المفرق في الإداري محفوظة بالدولار (curr=0, Equa=1)، وسعر الليرة الفعلي مكتوب في البيان
      // وحده («ل.س. سعر 16000»، 6,716 فاتورة، phase N). الإيصال يُطبع بالليرة كما اليوم، فتُحوَّل
      // المبالغ بالسعر المكتوب. بيان مفرق بلا سعر صالح ⇒ رفض الطباعة بدل طباعة دولار للزبون.
      // القاعدة تخص فاتورة المفرق المحفوظة بالدولار وحدها. فاتورة مفرق مُدخلة بعملة الليرة في الإداري
      // (currencyByCurr يربط رمزها بـSYP، والسعر Equa في رأسها) تُطبع بعملتها ومبالغها حسب amountsIn، بلا بيان.
      if (p.retailSypRate && book.channel === "retail" && String(currency).toUpperCase() === "USD") {
        const m = new RegExp(p.retailSypRate.pattern).exec(str(rh.remarks));
        let syp = m ? Number(String(m[1]).replace(/,/g, "")) : NaN;
        sypRate = { value: syp, source: "remarks" };
        if (!(syp >= p.retailSypRate.min && syp <= p.retailSypRate.max)) {
          // الوسم قبل رفض السعر: المنقول من الأمين لا يُطبع أصلاً، فلا معنى لرفضه بسبب سعر ناقص.
          if (migration.fields.migratedFromAmeen) {
            suppressed.push({ docId: h.doc_id, number: h.number, book: h.book_code, reason: "suppress_migrated", code: "RETAIL_SYP_RATE_MISSING", ameenRef: migration.fields.ameenRef });
            continue;
          }
          // البيان بلا أي سعر (لا رقم ولا رقم خارج الحدود) ⇒ سعر الليرة الموثّق في الإداري (File17n) بتاريخ الفاتورة.
          // رقم موجود في البيان لكنه خارج الحدود يُعدّ خطأ إدخال ولا يُستبدل صامتاً. تعذّر الإثبات ⇒ الاحتياطي المعطّل
          // افتراضياً ثم الرفض كما كان، بلا تخمين.
          const filed = !m ? fileSypPerUsd(ref.currency_rates, h.date, { sypCurrCodes: sypCurrCodes(p), min: p.retailSypRate.min, max: p.retailSypRate.max }) : null;
          if (filed) {
            syp = filed.rate;
            sypRate = { value: syp, source: "file17n", effectiveFrom: filed.from };
          } else {
            const fb = retailFallback();
            if (fb.rate === null) throw refusal("RETAIL_SYP_RATE_MISSING", `retail invoice without a valid SYP rate in remarks${!m ? " or a documented File17n rate on the invoice date" : ""}${opts.retailSypRateFallback ? ` (fallback ${fb.why})` : ""}`);
            syp = fb.rate;
            sypRate = { value: syp, source: "fallback", path: fb.path, setAt: fb.setAt };
          }
        }
        currency = "SYP";
        rate = syp;
        conv = (x) => r6(x * syp);
      }
      // حقل تحقق متقاطع للمدفوع (TotPayed): اختلافه عن حقل المدفوع ⇒ رفض بدل طباعة مدفوع/متبقٍّ غير مؤكد.
      if (p.paidField !== "none" && p.paidCrossCheck && rh[p.paidCrossCheck] != null
          && Math.abs(num(rh[p.paidField]) - num(rh[p.paidCrossCheck])) > 0.005) {
        throw refusal("PAID_MISMATCH", `${p.paidField} ${num(rh[p.paidField])} differs from ${p.paidCrossCheck} ${num(rh[p.paidCrossCheck])}`);
      }
      const party = accounts.get(str(rh.Two));
      if (!party) throw new Error(`party account ${str(rh.Two)} not found`);
      const docLines = (linesByDoc.get(h.doc_id) || []).sort((a, b) => a.line_no - b.line_no);
      const canonLines = docLines.flatMap((l) => {
        const item = itemsBySeq.get(l.item_id);
        if (!item) throw new Error(`item ${l.item_id} not found`);
        const which = p.unitByOUnt[str(l.unit)];
        if (which !== "unit1" && which !== "unit2") throw new Error(`OUnt ${l.unit} unmapped`);
        const factor = which === "unit2" ? num(item.UFactor2) : 1;
        if (!(factor > 0)) throw new Error(`item ${l.item_id}: unit2 factor missing`);
        const unitName = str(which === "unit2" ? item.Unt2 : item.Unt1);
        if (!unitName) throw new Error(`item ${l.item_id}: unit name missing`);
        // البونص (OBonus) لا مكان له في ورقة الفاتورة الحالية؛ إسقاطه يُخفي كمية مسلّمة، وإضافته
        // للكمية تكسر «الكمية × السعر = الإجمالي». فالفاتورة ذات البونص تُرفض حتى قرار المالك.
        // فاتورة المشتريات (طلب عمر 2026-12-19): الهدية سطر مستقل بعد سطرها، بسعر صفر وإجمالي صفر وعلامة bonus؛
        // كميتها تُطبع كما سُلّمت، وإجمالي الفاتورة لا يتغيّر (يُتحقق منه بعد بناء الأسطر). البيع يبقى مرفوضاً.
        if (l.bonus && (!bonusKinds.includes(book.kind) || !(num(l.bonus) > 0))) {
          throw refusal("BONUS_UNSUPPORTED", `line ${l.line_no}: bonus quantity ${l.bonus} has no place on the current invoice layout`);
        }
        const qtyEntry = p.qtyIn === "base" ? l.qty / factor : l.qty;
        const priceEntry = p.qtyIn === "base" ? l.price * factor : l.price;
        // فاتورة الجملة ومرتجعها وحدهما (ورقة A4)؛ المفرق وإيصال 80mm والمشتريات بلا sheet فلا تتغيّر.
        const onSheet = p.displayCarton === true && book.channel === "wholesale";
        const sheet = (qty, price) => (!onSheet ? {} : { sheet: sheetLine({
          item, ount: str(l.unit), baseQty: qty * factor, basePrice: price / factor, conv, print: p,
        }) });
        const bonusLine = () => {
          const bonusEntry = p.qtyIn === "base" ? num(l.bonus) / factor : num(l.bonus);
          const gift = sheet(bonusEntry, 0);
          const cf = num(item.UFactor2), bc = bonusEntry / cf;
          if (p.displayCarton === true && which === "unit1" && cf > 1 && str(item.Unt2) && Math.abs(bc - Math.round(bc)) < 1e-9) {
            return { itemId: l.item_id, unit: str(item.Unt2), unitFactor: cf, qty: Math.round(bc), price: 0, storeId: l.store_id, unitCost: l.unit_cost, bonus: true, ...gift };
          }
          return { itemId: l.item_id, unit: unitName, unitFactor: factor, qty: r6(bonusEntry), price: 0, storeId: l.store_id, unitCost: l.unit_cost, bonus: true, ...gift };
        };
        // سطر هدية خالص (كمية مشتراة صفر، مثبت في الإداري: فاتورتا مشتريات قديمتان): يُطبع سطر الهدية وحده، لا سطر كمية صفر.
        const withBonus = (main) => (!l.bonus ? [main] : num(l.qty) === 0 ? [bonusLine()] : [main, bonusLine()]);
        // السطر المحاسبي الموحّد (الموقع، المفرق، البصمة) كما كان: الإداري يحفظ كل أسطر البيع بالوحدة الأولى
        // (OUnt=0 في 65,575 سطراً، phase N)، فتُعرض بالكرتونة حين تكون الكمية عدداً صحيحاً من الكراتين
        // حسب عامل المادة نفسها، وإلا بالوحدة الأولى. إجمالي السطر لا يتغيّر (كمية/عامل × سعر×عامل).
        const cartonF = num(item.UFactor2);
        const cartons = qtyEntry / cartonF;
        if (p.displayCarton === true && which === "unit1" && cartonF > 1 && str(item.Unt2) && qtyEntry > 0 && Math.abs(cartons - Math.round(cartons)) < 1e-9) {
          return withBonus({ itemId: l.item_id, unit: str(item.Unt2), unitFactor: cartonF, qty: Math.round(cartons), price: conv(priceEntry * cartonF), storeId: l.store_id, unitCost: l.unit_cost, ...sheet(qtyEntry, priceEntry) });
        }
        return withBonus({ itemId: l.item_id, unit: unitName, unitFactor: factor, qty: r6(qtyEntry), price: conv(priceEntry), storeId: l.store_id, unitCost: l.unit_cost, ...sheet(qtyEntry, priceEntry) });
      });
      const canonical = toCanonical("edari", {
        docId: h.doc_id, number: h.number, kind: book.kind, channel: book.channel,
        date: String(h.date || "").slice(0, 10), partyId: str(rh.Two), partyName: str(party.Name1),
        currency, rate, total: conv(h.total), discount: conv(h.discount),
        extra: p.extraField === "none" ? 0 : conv(num(rh[p.extraField])),
        paid: p.paidField === "none" ? 0 : conv(num(rh[p.paidField])),
        posted: h.posted, createdAt: h.created_at, updatedAt: h.updated_at, lines: canonLines,
        ...migration.fields,
      });
      // فاتورة بهدية: إجمالي الإداري يجب أن يساوي مجموع الأسطر المسعّرة وحدها (الهدية بلا قيمة)؛ أي فرق يعني أن
      // الهدية دخلت القيمة بطريقة لا يعرضها القالب ⇒ رفض صريح بدل طباعة إجمالي لا يطابق أسطره.
      // إجمالي الإداري (Total) قبل الحسم والإضافة، كما يفحصه edari-archive-check (مجموع الأسطر = الإجمالي)؛ فالمقارنة
      // بمجموع الأسطر وحده، والحسم يدخل الصافي فقط (Codex P2، 2026-12-19).
      if (canonical.lines.some((l) => l.bonus)) {
        const linesSum = canonical.lines.reduce((a, l) => a + l.qty * l.price - l.discount + l.extra, 0);
        if (Math.abs(linesSum - canonical.total) > CONSISTENCY_TOLERANCE) {
          throw refusal("BONUS_TOTAL_MISMATCH", `lines ${Math.round(linesSum * 100) / 100} vs total ${canonical.total}`);
        }
      }
      // بلا تقريب وسيط: الرصيد يُضرب بسعر الليرة للمفرق، وتقريبه هنا ثم الضرب يُنتج فروق 0.01 (phase P).
      // التقريب مرة واحدة عند العرض (print-model / receipt-model).
      const balance = num(party.Tot1) - num(party.Tot2);
      // عملة الحساب (File11n.Acur) ورصيده الرسمي بها: الليرة من CTot1 − CTot2 لا من الدولار × سعر اليوم (طلب عمر 2026-12-15).
      const accountCurrency = str(party.Acur) === "" ? null : chartOf(ref).currency[Number(party.Acur)] || null;
      const nativeCols = party.CTot1 !== undefined || party.CTot2 !== undefined;
      const balanceNative = accountCurrency === "USD" ? balance : accountCurrency === "SYP" && nativeCols ? num(party.CTot1) - num(party.CTot2) : NaN;
      let atInvoice = null, atInvoiceNative = null;
      if (ledger) {
        const effect = (canonical.total - canonical.discount + canonical.extra - canonical.paid) * partyEffectSign(canonical.kind);
        const invCcy = String(canonical.currency).toUpperCase();
        const effectUsd = invCcy === "USD" ? effect : canonical.rate > 0 ? effect / canonical.rate : NaN;
        const lines = ledger.get(str(party.Seq));
        atInvoice = invoiceBalanceProof(lines, { docId: h.doc_id, effectUsd, officialBase: balance });
        const effectNative = accountCurrency === invCcy ? effect : accountCurrency === "USD" ? effectUsd : NaN;
        atInvoiceNative = invoiceBalanceProofNative(lines, {
          docId: h.doc_id, accountCurrency, currencyByCurr: p.currencyByCurr, effectNative, officialNative: balanceNative,
        });
      }
      printable.push({ canonical, partyAccount: {
        key: str(rh.Two), seq: str(party.Seq), name: str(party.Name1), phone: cardPhone(party.Address), balanceBase: balance,
        currency: accountCurrency, balanceNative, ...(atInvoice ? { atInvoice } : {}), ...(atInvoiceNative ? { atInvoiceNative } : {}),
      }, review: migration.review, ...(sypRate ? { sypRate } : {}) });
    } catch (err) {
      refused.push({ docId: h.doc_id, number: h.number, book: h.book_code, reason: err.message, ...(err.refusalCode ? { code: err.refusalCode } : {}) });
    }
  }
  return { printable, refused, suppressed };
}

module.exports = { partyEffectSign, DEFAULT_KINDS, DEFAULT_BONUS_KINDS, cardPhone, REQUIRED, ROAD_RATE_SCHEMA, assertPrintMapping, resolveRetailSypRateFallback, buildCanonicalInvoices };
