// ============================================================================
// بوت المستودعات «OZK STOCK» — منطق نصي نقي: بحث المواد، الوحدات، عرض الكمية، وتحليل رسالة المناقلة.
// بلا شبكة ولا إرسال ولا كتابة. المادة: { id, code, name, unit1, unit2, factor, stores: { "<اسم المستودع>": كمية بالوحدة الأولى } }.
//
// قاعدة واحدة تحكم كل شيء هنا: لا تخمين. تطابق غير حرفي أو أكثر من مادة ⇒ خيارات. وحدة لا تعرفها بطاقة المادة، أو كرتونة
// بلا معامل ⇒ خطأ صريح. المعامل من بطاقة المادة وحدها، ولا قيمة افتراضية له.
// ============================================================================

// store: الاسم الموحّد داخل البوت. names: اسم المستودع نفسه في شركات الإداري (خريطة كل سنة edari-odbc.mapping*.json ← stores)؛
// سنة تغيّر الاسم يُضاف اسمها هنا. المستودع الذي لا يوجد في شركة السنة النشطة لا يُعرض ولا تُقبل مناقلة منه أو إليه.
// الأمانة مستبعدة من تقرير المخزون (قرار المالك).
export const WAREHOUSES = Object.freeze([
  { key: "main", store: "دوما الأساسي", names: ["دوما الأساسي"], label: "الرئيسي", words: ["رييسي", "اساسي"] },
  { key: "reserve", store: "دوما الاحتياطي", names: ["دوما الاحتياطي", "مستودع الإحتياطي"], label: "الاحتياطي", words: ["احتياطي", "احتياط"] },
  { key: "center", store: "مركز", names: ["مركز", "مستودع المركز"], label: "المركز", words: ["مركز"] },
]);

const DIGITS = { "٠": 0, "١": 1, "٢": 2, "٣": 3, "٤": 4, "٥": 5, "٦": 6, "٧": 7, "٨": 8, "٩": 9, "۰": 0, "۱": 1, "۲": 2, "۳": 3, "۴": 4, "۵": 5, "۶": 6, "۷": 7, "۸": 8, "۹": 9 };

// حروف موحّدة وأرقام لاتينية؛ تبقى «+» و«.» بين رقمين لأن الكمية تحتاجهما.
export function normalize(value) {
  return String(value ?? "")
    .normalize("NFKC")
    .replace(/[٠-٩۰-۹]/gu, (d) => DIGITS[d])
    .replace(/[\u064B-\u065F\u0670\u0640]/gu, "")
    .replace(/[أإآٱ]/gu, "ا").replace(/[ىئ]/gu, "ي").replace(/ؤ/gu, "و").replace(/ة/gu, "ه")
    .toLowerCase()
    .replace(/(\d)[٫,.](?=\d)/gu, "$1\u0001")
    .replace(/[^\p{L}\p{N}+\u0001]+/gu, " ")
    .replace(/\u0001/gu, ".")
    .replace(/\s+/gu, " ").trim();
}

const byName = (name) => WAREHOUSES.find((w) => w.names.some((n) => normalize(n) === normalize(name)));
// كميات مادة بالأسماء الموحّدة. storeNames: مستودعات شركة السنة النشطة كما ينشرها الإداري؛ كلها تظهر ولو كانت صفراً.
// تقرير بلا storeNames (ناشر أقدم) ⇒ المستودعات المعروفة كلها، كما كان. مستودع غير معروف يبقى باسمه.
export function canonicalStores(stores, storeNames) {
  const known = storeNames ? storeNames.map(byName).filter(Boolean) : WAREHOUSES;
  const out = Object.fromEntries(known.map((w) => [w.store, 0]));
  for (const [name, qty] of stores) { const key = byName(name)?.store || name; out[key] = (out[key] || 0) + qty; }
  return out;
}
export const hasWarehouse = (items, key) => { const { store } = WAREHOUSES.find((w) => w.key === key); return items.some((i) => Object.hasOwn(i.stores, store)); };

// تهجئات متداولة لكلمة واحدة. ما يغيّر المعنى (فضي/سيلفر، ذهبي/غولد) ليس هنا: لا يُفترض أنهما مادة واحدة.
const SPELLING = Object.freeze({
  "مانغا": "منغا", "مانغو": "منغا", "مانجو": "منغا", "مانجا": "منغا", "منجا": "منغا", "منغو": "منغا",
  "مارلبورو": "مالبورو", "ملبورو": "مالبورو", "مالبرو": "مالبورو", "مارلبرو": "مالبورو",
  "جلواز": "غلواز", "قلواز": "غلواز", "غولواز": "غلواز", "كلواز": "غلواز",
  "ونستون": "وينستون", "بلاتينوم": "بلاتينيوم", "دافيدوف": "دفيدوف", "كنت": "كينت", "مانشيستر": "مانشستر",
  "كينج": "كينغ", "كنغ": "كينغ", "كينك": "كينغ", "كوينز": "كوين",
  "سيلفر": "سلفر", "دهبي": "ذهبي", "دهبيه": "ذهبي", "ذهبيه": "ذهبي", "صفرا": "اصفر", "زرقا": "ازرق", "بيضا": "ابيض", "سودا": "اسود",
  "كيلوغرام": "كيلو", "غرام": "غ", "غم": "غ", "نصف": "نص",
});

const STOP = new Set(("شو موجود موجوده قديش اديش كم كمية كميه الكميه عنا عندنا عندي في فيه من عن هل بدي بدنا اعرف مخزون المخزون رصيد الرصيد باقي ضل "
  + "لو سمحت مستودع المستودع بمستودع بالمستودع ماده الماده صنف الصنف يا").split(" ").map(normalize));

const spell = (t) => SPELLING[t] || t;
// «ال» التعريف تُسقط من الطرفين كي يلتقي «الفاخر» مع «فاخر»؛ وتبقى إن كان ما بعدها أقصر من 3 أحرف.
const stem = (t) => spell(/^ال.{3,}$/u.test(t) ? t.slice(2) : t);

function tokens(text) {
  return normalize(text).replace(/(^| )كينغدوم(?= |$)/gu, "$1كينغ دوم").replace(/(^| )ديف دوف(?= |$)/gu, "$1دفيدوف")
    .replace(/(\d)(?=\p{L})/gu, "$1 ").replace(/\+/gu, " ").split(" ").filter(Boolean).map(stem);
}

// ذكر المستودعات في سطر: موضع كل ذكر، وهل سبقه «من» (مصدر) أو «إلى/ل/ع» (وجهة).
export function findWarehouses(line) {
  const words = normalize(line).split(" ");
  const out = [];
  words.forEach((w, i) => {
    const m = /^(بال|لل|عال|ب|ل|ع|ال)?(.+)$/u.exec(w);
    for (const wh of WAREHOUSES) {
      if (!wh.words.includes(w) && !(m && wh.words.includes(m[2]))) continue;
      const prefix = wh.words.includes(w) ? "" : m[1] || "";
      const before = words.slice(Math.max(0, i - 2), i).filter((x) => !["دوما", "مستودع", "المستودع"].includes(x)).pop();
      const to = ["لل", "ل", "عال", "ع"].includes(prefix) || ["الي", "ل", "لل", "علي", "ع"].includes(before);
      out.push({ key: wh.key, index: i, role: to ? "to" : before === "من" ? "from" : null });
    }
  });
  return { words, found: out };
}

function editDistance(a, b) {
  // مسافة تحرير مع تبديل حرفين متجاورين.
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) for (let j = 1; j <= b.length; j++) {
    d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
    if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
  }
  return d[a.length][b.length];
}

// 3 حرفي، 2 بداية كلمة، 1 تقريبي (خطأ إملائي)، 0 لا تطابق. الأرقام حرفية دائماً: 100 ليست 1000.
function tokenMatch(q, n) {
  if (q === n) return 3;
  if (/\d/u.test(q) || /\d/u.test(n)) return 0;
  if (q.length >= 3 && n.startsWith(q)) return 2;
  if (q.length < 4 || n.length < 3) return 0;
  return editDistance(q, n) <= (q.length >= 7 ? 2 : 1) ? 1 : 0;
}

function matchItem(query, item) {
  const names = tokens(item.name);
  const free = new Set(names.keys());
  let weakest = 3;
  let score = 0;
  let missed = 0;
  let brand = false; // هل طابقت الكلمة الأولى (اسم الماركة غالباً)
  for (const [k, q] of query.entries()) {
    let best = 0;
    let at = -1;
    for (const i of free) { const m = tokenMatch(q, names[i]); if (m > best) { best = m; at = i; } }
    if (!best) { missed += 1; continue; }
    free.delete(at);
    if (k === 0) brand = true;
    weakest = Math.min(weakest, best);
    score += best;
  }
  return { item, weakest, score, missed, brand, exactName: !missed && weakest === 3 && free.size === 0 };
}

export const totalOf = (item) => Object.values(item.stores).reduce((a, b) => a + b, 0);
const inStock = (item) => Object.values(item.stores).some((q) => q !== 0);

// النتيجة: { status: "one" | "choose" | "suggest" | "none" | "empty", items, warehouse, more }.
//   one      مادة واحدة مؤكدة: رمزها، أو اسمها كاملاً (كلمتان فأكثر)، أو المادة الوحيدة التي تحوي كل الكلمات حرفياً.
//   choose   أكثر من مادة.   suggest  تطابق تقريبي فقط (خطأ إملائي) أو جزئي: لا يُعتمد بلا اختيار، ولو كانت مادة واحدة.
export function searchItems(items, text, { limit = 20 } = {}) {
  const { words, found } = findWarehouses(text);
  const whIdx = new Set(found.map((f) => f.index));
  const kept = words.filter((w, i) => !whIdx.has(i) && !(w === "دوما" && whIdx.has(i + 1)) && !STOP.has(w));
  const warehouse = found.length === 1 && hasWarehouse(items, found[0].key) ? found[0].key : null;
  const query = tokens(kept.join(" "));
  const result = (status, list) => ({ status, items: list.slice(0, limit), more: Math.max(0, list.length - limit), warehouse });
  if (!query.length) return result("empty", []);
  if (kept.length === 1 && /^\d+$/u.test(kept[0])) {
    const byCode = items.filter((i) => i.code === kept[0]);
    if (byCode.length === 1) return result("one", byCode);
  }
  const rank = (a, b) => a.missed - b.missed || b.exactName - a.exactName || b.score - a.score || inStock(b.item) - inStock(a.item) || totalOf(b.item) - totalOf(a.item) || a.item.name.localeCompare(b.item.name, "ar");
  const scored = items.map((i) => matchItem(query, i));
  const full = scored.filter((m) => !m.missed).sort(rank);
  const literal = full.filter((m) => m.weakest >= 2);
  const exact = full.filter((m) => m.exactName);
  if (exact.length === 1 && (query.length >= 2 || literal.length === 1)) return result("one", [exact[0].item]);
  if (literal.length === 1) return result("one", [literal[0].item]);
  if (literal.length > 1) return result("choose", literal.map((m) => m.item));
  if (full.length) return result("suggest", full.map((m) => m.item));
  const partial = scored.filter((m) => m.brand && m.score >= 2 && m.missed <= query.length / 2).sort(rank);
  if (!partial.length) return result("none", []);
  const best = partial.filter((m) => m.missed === partial[0].missed && m.score === partial[0].score);
  return result("suggest", best.map((m) => m.item));
}

// ── الوحدات ──────────────────────────────────────────────────────────────────
// [الصنف، المفرد/الجمع، المثنى]. big: الوحدة الكبيرة؛ لكل مادة وحدة كبيرة واحدة، فأسماؤها الثلاثة تعني معاملها هي.
const UNIT_WORDS = [
  ["big", ["كرتونه", "كرتون", "كراتين", "كرتونات", "طرد", "طرود", "شرحه", "شرحات"], ["كرتونتين", "طردين", "شرحتين"]],
  ["كروز", ["كروز", "كروزا", "كروزات"], ["كروزين"]],
  ["علبه", ["علبه", "علب"], ["علبتين"]],
  ["قطعه", ["قطعه", "قطع"], ["قطعتين"]],
  ["كف", ["كف", "كفوف"], ["كفين"]],
  ["دزينه", ["دزينه", "دزينات"], ["دزينتين"]],
];
const UNITS = new Map();
for (const [cls, plain, dual] of UNIT_WORDS) {
  for (const w of plain) UNITS.set(w, { cls, n: null });
  for (const w of dual) UNITS.set(w, { cls, n: 2 });
}
const unitClass = (name) => { const n = normalize(name); return UNITS.get(n)?.cls || n; };
const hasBig = (item) => item.factor > 1;
// بطاقة وحدتها الثانية مسمّاة كرتونة/طرداً ومعاملها 1 أو أقل: المعامل غير معرّف، لا «كرتونة = كروز».
export const factorMissing = (item) => !hasBig(item) && Boolean(item.unit2) && unitClass(item.unit2) === "big";
const bigName = (item) => (item.unit2 && unitClass(item.unit2) !== unitClass(item.unit1) ? item.unit2 : "كرتونة");
const r3 = (x) => Math.round(x * 1000) / 1000;
const num = (x) => `\u2066${r3(x).toLocaleString("en-US", { maximumFractionDigits: 3 })}\u2069`;

// «86 كرتونة و29 كروز». الإشارة السالبة على الطرفين كي لا يُقرأ الباقي موجباً.
export function formatQty(item, qty) {
  const base = item.unit1 || "وحدة";
  const q = r3(qty);
  if (!hasBig(item) || Math.abs(q) < item.factor) return `${num(q)} ${base}`;
  const sign = q < 0 ? -1 : 1;
  const big = Math.floor(Math.abs(q) / item.factor);
  const rest = r3(Math.abs(q) - big * item.factor);
  const text = `${num(big)} ${bigName(item)}${rest ? ` و${num(rest)} ${base}` : ""}`;
  return sign < 0 ? `سالب (${text})` : text;
}
export const formatBase = (item, qty) => `${num(qty)} ${item.unit1 || "وحدة"}`;
export const formatFactor = (item) => hasBig(item) ? `ال${bigName(item)} = ${num(item.factor)} ${item.unit1 || "وحدة"}` : null;

// ── الكمية في سطر المناقلة ────────────────────────────────────────────────────
const UNIT_RE = [...UNITS.keys()].sort((a, b) => b.length - a.length).join("|");
const PAIR = `(?:(?:\\d+(?:\\.\\d+)?|نص|نصف|ربع) ?)?(?:${UNIT_RE})(?: (?:ونص|ونصف|وربع))?`;
const PAIRS = `${PAIR}(?: ?(?:\\+|و) ?${PAIR})*`;
const TAIL_RE = new RegExp(`^(.+?) (${PAIRS})$`, "u");
const HEAD_RE = new RegExp(`^(${PAIRS}) (.+)$`, "u");
const PAIR_RE = new RegExp(`(?:(\\d+(?:\\.\\d+)?|نص|نصف|ربع) ?)?(${UNIT_RE})(?: (ونص|ونصف|وربع))?`, "gu");
const FRACTION = { "نص": 0.5, "نصف": 0.5, "ربع": 0.25, "ونص": 0.5, "ونصف": 0.5, "وربع": 0.25 };
// كلمة وحدة بلا رقم تعني «واحدة» لهذه وحدها؛ غيرها («كروز»، «كف»، «كرتون») جزء من أسماء مواد حقيقية.
const BARE = new Set(["كرتونه", "طرد", "شرحه"]);

function readPairs(text) {
  const pairs = [];
  for (const m of text.matchAll(PAIR_RE)) {
    const u = UNITS.get(m[2]);
    if (m[1] == null && u.n == null && !BARE.has(m[2])) return null;
    if (m[1] != null && u.n != null) return null; // «3 كرتونتين»
    const n = m[1] == null ? u.n ?? 1 : FRACTION[m[1]] ?? Number(m[1]);
    pairs.push({ n: n + (m[3] ? FRACTION[m[3]] : 0), cls: u.cls, word: m[2] });
  }
  return pairs.length ? pairs : null;
}

export function splitQuantity(line) {
  const t = normalize(line);
  const tail = TAIL_RE.exec(t);
  const tailPairs = tail && readPairs(tail[2]);
  if (tailPairs) return { name: tail[1], pairs: tailPairs };
  const head = HEAD_RE.exec(t);
  const headPairs = head && readPairs(head[1]);
  if (headPairs) return { name: head[2], pairs: headPairs };
  return { name: t, pairs: null };
}

// الكمية بالوحدة الأولى للمادة، أو سبب الرفض.
export function toBase(item, pairs) {
  let total = 0;
  const seen = new Set();
  for (const p of pairs) {
    let factor;
    if (p.cls === unitClass(item.unit1)) factor = 1;
    else if (p.cls === "big") {
      if (!hasBig(item)) return { error: factorMissing(item) ? "factor_missing" : "no_big_unit" };
      factor = item.factor;
    } else return { error: "unit_not_on_item" };
    if (seen.has(p.cls)) return { error: "unit_repeated" };
    seen.add(p.cls);
    total += p.n * factor;
  }
  total = r3(total);
  if (!(total > 0)) return { error: "zero" };
  if (!Number.isInteger(total)) return { error: "fraction" };
  return { qty: total };
}

// ── رسالة المناقلة ────────────────────────────────────────────────────────────
export function parseHeader(line) {
  const { words, found } = findWarehouses(line);
  if (found.length !== 2 || found[0].key === found[1].key) return null;
  const extra = words.filter((w, i) => !found.some((f) => f.index === i) && !["من", "الي", "ل", "علي", "ع", "دوما", "مستودع", "المستودع", "مناقله", "نقل", "تحويل"].includes(w));
  if (extra.length) return null;
  const [a, b] = found;
  if (a.role === "to" && b.role === "to") return null;
  if (b.role === "to" || (a.role === "from" && b.role !== "from")) return { from: a.key, to: b.key };
  if (a.role === "to" || (b.role === "from" && a.role !== "from")) return { from: b.key, to: a.key };
  return null; // «احتياطي مركز» بلا اتجاه: لا يُخمَّن
}

// «استلام من شركة النخلة إلى الرئيسي» ⇒ { to, supplier }. يبدأ بكلمة استلام وينقصه شيء ⇒ { error }. غير ذلك ⇒ null.
//   warehouse: لا مستودع واحد محدد.   supplier: بلا اسم الجهة.   internal: الجهة مستودع لنا، فهي مناقلة.
export function parseReceiptHeader(line) {
  // كلمات الاسم كما كُتبت، ومقابل كل منها كلمة موحّدة واحدة كي تتطابق المواضع مع findWarehouses.
  const raw = String(line ?? "").replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").split(" ").filter((w) => normalize(w));
  const { words, found } = findWarehouses(raw.join(" "));
  if (!["استلام", "استلمنا", "استلمت"].includes(words[0])) return null;
  const to = found.length === 1 ? found : found.filter((w) => w.role === "to");
  if (to.length !== 1 || to[0].role === "from") return { error: "warehouse" };
  const drop = new Set([0, to[0].index]);
  for (let i = to[0].index - 1; ["دوما", "مستودع", "المستودع", "الي", "ل", "لل", "علي", "ع", "في", "ب"].includes(words[i]); i--) drop.add(i);
  let kept = words.map((w, i) => i).filter((i) => !drop.has(i));
  while (kept.length && ["من", "بضاعه", "البضاعه", "بضايع", "البضايع"].includes(words[kept[0]])) kept = kept.slice(1);
  if (!kept.length) return { error: "supplier" };
  if (kept.every((i) => found.some((w) => w.index === i) || ["دوما", "مستودع", "المستودع"].includes(words[i]))) return { error: "internal" };
  return { to: to[0].key, supplier: kept.map((i) => raw[i]).join(" ").slice(0, 80) };
}

// { from, to, lines: [{ raw, status, item, options, qty, available, short }], notes, ready } أو null إن لم تكن الرسالة مناقلة.
//   status: ok | choose (options) | not_found | no_quantity | factor_missing | no_big_unit | unit_not_on_item | unit_repeated | zero | fraction | duplicate
export function parseTransfer(items, text) {
  const raw = messageLines(text);
  const header = raw.length > 1 ? parseHeader(raw[0]) : null;
  if (!header) return null;
  const closed = [header.from, header.to].find((key) => !hasWarehouse(items, key));
  if (closed) return { error: "closed", closed };
  return { ...header, ...parseLines(items, raw.slice(1), WAREHOUSES.find((w) => w.key === header.from).store) };
}

// رسالة الاستلام: { to, supplier, lines, notes, ready } أو { error } أو null. لا مصدر داخلي، فلا مقارنة برصيد.
export function parseReceipt(items, text) {
  const raw = messageLines(text);
  const header = raw.length > 1 ? parseReceiptHeader(raw[0]) : null;
  if (!header || header.error) return header;
  if (!hasWarehouse(items, header.to)) return { error: "closed", closed: header.to };
  return { ...header, ...parseLines(items, raw.slice(1), null) };
}

export const messageLines = (text) => String(text ?? "").split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);

function parseLines(items, raw, source) {
  const notes = [];
  const lines = [];
  const used = new Set();
  for (const l of raw) {
    // رقم فاتورة الشركة يهم المحاسب، فيُحفظ كما كُتب.
    if (!source && /^(?:رقم ال)?فاتور[ةه](?:\s|:|$)/u.test(l)) { notes.push(l); continue; }
    const note = /^(?:ملاحظة|ملاحظه|ملاحظات)\s*[:：-]?\s*(.*)$/u.exec(l);
    if (note) { if (note[1]) notes.push(note[1]); continue; }
    const { name, pairs } = splitQuantity(l);
    const line = { raw: l, status: "ok", item: null, options: [], pairs, qty: null };
    lines.push(line);
    if (!pairs) { line.status = "no_quantity"; continue; }
    const s = searchItems(items, name);
    if (s.status === "none" || s.status === "empty") { line.status = "not_found"; continue; }
    if (s.status !== "one") { line.status = "choose"; line.options = s.items; continue; }
    Object.assign(line, resolveLine(s.items[0], pairs, source));
    if (line.status === "ok" && used.has(line.item.id)) line.status = "duplicate";
    used.add(line.item.id);
  }
  return { lines, notes, ready: lines.length > 0 && lines.every((x) => x.status === "ok") };
}

// يُستعمل أيضاً بعد أن يختار الموظف المادة من الخيارات. sourceStore فارغ في الاستلام.
export function resolveLine(item, pairs, sourceStore) {
  const r = toBase(item, pairs);
  if (r.error) return { status: r.error, item, options: [], qty: null };
  if (!sourceStore) return { status: "ok", item, options: [], qty: r.qty };
  const available = item.stores[sourceStore] || 0;
  return { status: "ok", item, options: [], qty: r.qty, available, short: r.qty > available };
}

// ── اقتراح المناقلات الناقصة (رصيد سالب) ─────────────────────────────────────
// الرصيد السالب في مستودع = بضاعة بيعت منه قبل تسجيل وصولها إليه. المصدر يُقترح فقط إن كان مستودع واحد وحده يغطي النقص.
// { routes: [{ from, to, rows: [{ item, qty }] }], choose: [{ item, to, qty, sources }], uncovered: [{ item, to, qty, sources }] }
//   choose     أكثر من مستودع يكفي: لا يُخمَّن المصدر.   uncovered  لا مستودع يكفي وحده: الأغلب إدخال بضاعة غير مسجّل، أو أكثر من مناقلة.
export function suggestTransfers(items) {
  const out = { routes: [], choose: [], uncovered: [] };
  for (const item of items) {
    const left = Object.fromEntries(WAREHOUSES.map((w) => [w.key, item.stores[w.store] || 0]));
    for (const { key: to } of WAREHOUSES.filter((w) => left[w.key] < 0)) {
      const qty = r3(-left[to]);
      if (!qty) continue;
      const sources = WAREHOUSES.filter((w) => left[w.key] > 0).map((w) => ({ key: w.key, qty: left[w.key] }));
      const enough = sources.filter((x) => x.qty >= qty);
      if (enough.length !== 1) { out[enough.length ? "choose" : "uncovered"].push({ item, to, qty, sources: enough.length ? enough : sources }); continue; }
      const from = enough[0].key;
      left[from] -= qty; // نقص ثانٍ للمادة نفسها لا يُغطّى من الكمية ذاتها مرتين
      let route = out.routes.find((x) => x.from === from && x.to === to);
      if (!route) out.routes.push(route = { from, to, rows: [] });
      route.rows.push({ item, qty });
    }
  }
  return out;
}
