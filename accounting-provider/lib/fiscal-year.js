"use strict";
// السنة المالية: مصدر واحد لاسم قاعدة كل سنة وحالتها (config/fiscal-years.json)، وهوية المستند بين السنوات.
//
// الإداري يفتح قاعدة لكل سنة ويعيد ترقيم المعرّف الداخلي (Seq) من أوله، فالمستند 5 في 2027 ليس المستند 5 في 2026.
// معرّفات 2026 محفوظة في الدفتر والأرشيف بلا سنة ولا تتغيّر أبداً؛ كل سنة بعدها يسبق معرّفَها رقمُ السنة.
// السنة تُؤخذ من القاعدة المفتوحة فعلاً، لا من تاريخ المستند (فاتورة 2027 قد تُؤرَّخ خطأً بـ2026).

const fs = require("fs");
const path = require("path");

const SCHEMA = "ozk.fiscal-years.v1";
const DEFAULT_PATH = path.join(__dirname, "../config/fiscal-years.json");
const BARE_ID_YEAR = 2026;
const STATUSES = Object.freeze(["founding", "active", "closed"]);

function fyError(code, msg) {
  const e = new Error(`fiscal year: ${msg}`);
  e.code = code;
  return e;
}

function validateFiscalYears(cfg) {
  if (!cfg || cfg.schema !== SCHEMA || !cfg.years || typeof cfg.years !== "object") throw fyError("FISCAL_CONFIG_INVALID", `${SCHEMA} required`);
  const aliases = new Set();
  for (const [key, y] of Object.entries(cfg.years)) {
    if (!/^20\d\d$/.test(key)) throw fyError("FISCAL_CONFIG_INVALID", `bad year ${key}`);
    if (!y || !/^[A-Za-z0-9_]+$/.test(String(y.alias || ""))) throw fyError("FISCAL_CONFIG_INVALID", `${key}: alias required`);
    if (aliases.has(y.alias.toLowerCase())) throw fyError("FISCAL_CONFIG_INVALID", `alias ${y.alias} used twice`);
    aliases.add(y.alias.toLowerCase());
    if (!STATUSES.includes(y.status)) throw fyError("FISCAL_CONFIG_INVALID", `${key}: status must be ${STATUSES.join("|")}`);
    if (y.status !== "founding" && !y.mapping) throw fyError("FISCAL_CONFIG_INVALID", `${key}: mapping required once the year is ${y.status}`);
    // شروط الجاهزية (اعتماد الربط والجرد والأرصدة…): سنة عليها شرط ناقص لا تُفعَّل، فلا يكفي تغيير رقم السنة بالخطأ.
    if (y.pending !== undefined && !Array.isArray(y.pending)) throw fyError("FISCAL_CONFIG_INVALID", `${key}: pending must be a list`);
    if (y.status === "active" && (y.pending || []).length) throw fyError("FISCAL_YEAR_NOT_READY", `${key}: ${y.pending.join("; ")}`);
  }
  const active = Object.keys(cfg.years).filter((k) => cfg.years[k].status === "active");
  if (active.length !== 1 || Number(active[0]) !== Number(cfg.active)) throw fyError("FISCAL_CONFIG_INVALID", "exactly one active year, equal to 'active'");
  return cfg;
}

function loadFiscalYears(file = DEFAULT_PATH) {
  return validateFiscalYears(JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, "")));
}

// سنة القاعدة المفتوحة. اسم غير معروف ⇒ خطأ صريح، لا افتراض.
function yearForAlias(alias, cfg = loadFiscalYears()) {
  const a = String(alias || "").trim().toLowerCase();
  const hit = Object.entries(cfg.years).find(([, y]) => y.alias.toLowerCase() === a);
  if (!hit) throw fyError("FISCAL_ALIAS_UNKNOWN", `unknown company alias '${alias}'`);
  return Number(hit[0]);
}

// كالسابقة، وalias غير مسجَّل (مختبر، اختبار) ⇒ null.
function registeredYear(alias, cfg = loadFiscalYears()) {
  try { return yearForAlias(alias, cfg); } catch (e) { if (e.code === "FISCAL_ALIAS_UNKNOWN") return null; throw e; }
}

// حارس العمّال التلقائيين والكتابة: السنة النشطة وحدها.
function requireActiveAlias(alias, cfg = loadFiscalYears()) {
  const year = yearForAlias(alias, cfg);
  if (year !== Number(cfg.active)) throw fyError("FISCAL_YEAR_NOT_ACTIVE", `${alias} is not the active year (${cfg.active})`);
  return year;
}

// يرفق شجرة حسابات الشركة ورموز عملاتها باللقطة، بحسب الـalias المكتوب في manifest. alias غير مسجَّل (مختبر، اختبار) ⇒
// بلا تغيير. حساب المجموعة موجود برمز آخر ⇒ خطأ: الإداري أعاد استعمال المعرّف، والقراءة به تخلط الزبائن بالصناديق.
// personal: ديون شخصية (طلب عمر 2027-01-02) — في تقرير الذمم كالزبائن، ونوعها يبقى منفصلاً فلا تُرسل سنداتها إلى مجموعة الموظفين.
const PARTY_KINDS = ["customer", "supplier", "personal"];

function attachChart(raw, alias, cfg = loadFiscalYears()) {
  const y = Object.values(cfg.years).find((x) => x.alias.toLowerCase() === String(alias || "").trim().toLowerCase());
  if (!y || !y.chart) return raw;
  const parties = y.chart.parties.filter((p) => PARTY_KINDS.includes(p.kind));
  // دليل كامل (فيه حسابات أب) ⇒ كل المجموعات مطلوبة. autoprint يقرأ حسابات الزبائن وحدها بلا آبائها ⇒ يُفحص ما حضر فقط.
  const full = (raw.accounts_raw || []).some((r) => Number(r.SubCount) > 0);
  const code = new Map((raw.accounts_raw || []).map((r) => [String(r.Seq).trim(), String(r.Num).trim()]));
  for (const g of [...y.chart.cash, ...parties]) if ((full || code.has(g.seq)) && code.get(g.seq) !== g.code) throw fyError("FISCAL_CHART_CHANGED", `${y.alias}: account ${g.seq} is not ${g.code}`);
  raw.chart = { currency: y.chart.currency, partyMaster: Object.fromEntries(parties.map((p) => [p.seq, p.kind])) };
  return raw;
}

function scopedId(year, id) {
  const y = Number(year);
  if (!Number.isInteger(y) || y < BARE_ID_YEAR || y > 2099) throw fyError("FISCAL_YEAR_INVALID", `bad year ${year}`);
  if (id === undefined || id === null || String(id).trim() === "") throw fyError("FISCAL_ID_INVALID", "document id required");
  return y === BARE_ID_YEAR ? String(id) : `${y}:${String(id).trim()}`;
}

// ملفات حالة العامل (بصمات، سجل طباعة) مفاتيحها Seq: لكل سنة بعد 2026 مجلد فرعي، وملفات 2026 مكانها.
function yearStateDir(dir, year) {
  return Number(year) === BARE_ID_YEAR ? dir : path.join(dir, `fy${Number(year)}`);
}

// ملف mapping سنة (دفاترها وصناديقها ومستودعاتها وحدود سعر ليرتها). السنة النشطة والمقفلة بلا mapping مرفوضتان في validate.
function mappingFile(year, cfg = loadFiscalYears()) {
  const y = cfg.years[year];
  if (!y || !y.mapping) throw fyError("FISCAL_MAPPING_MISSING", `${year}: no mapping`);
  return path.join(__dirname, "../config", y.mapping);
}
const activeMappingFile = (cfg = loadFiscalYears()) => mappingFile(cfg.active, cfg);
const activeAlias = (cfg = loadFiscalYears()) => cfg.years[cfg.active].alias;

// سنوات يجوز قراءة مستنداتها وإعادة طباعتها: النشطة والمقفلة، الأحدث أولاً. شركة قيد التأسيس ليست منها.
function readableYears(cfg = loadFiscalYears()) {
  return Object.keys(cfg.years).filter((k) => cfg.years[k].status !== "founding").map(Number).sort((a, b) => b - a);
}
function aliasForYear(year, cfg = loadFiscalYears()) {
  const y = Number(year);
  if (!readableYears(cfg).includes(y)) throw fyError("FISCAL_YEAR_NOT_READABLE", `${year} is not an open or closed company year`);
  return cfg.years[y].alias;
}

// حسابات «بلا سطر رصيد» (no-balance-parties.json على الجهاز) أرقام Seq، والرقم نفسه زبون آخر في سنة أخرى: القائمة
// القديمة parties لسنة 2026 وحدها، وكل سنة بعدها قائمتها في years["2027"]. غيابها ⇒ خطأ، لا إخفاء رصيد زبون بالخطأ.
function noBalanceList(raw, year = null) {
  if (year === null) year = loadFiscalYears().active;
  const list = Number(year) === BARE_ID_YEAR ? raw.parties : raw.years && raw.years[year];
  if (!Array.isArray(list)) throw fyError("FISCAL_NO_BALANCE_LIST_MISSING", `no-balance parties: list for ${year} required`);
  return list;
}

// أول يوم يحق لشركة السنة أن تحكم عليه في الأنظمة المتراكمة (تحليلات المبيعات، الرقابة): شركة 2027 لا تعرف أيام 2026، فلولا
// هذا الحد لعُدّت فواتير 2026 كلها محذوفة.
function floorDay(year, day) {
  const first = `${year}-01-01`;
  return year === null || Number(year) === BARE_ID_YEAR || day >= first ? day : first;
}

// سنة طلب القراءة (إعادة طباعة): فارغ أو 0 ⇒ النشطة، وغير ذلك سنة نشطة أو مقفلة حصراً.
function requestedYear(value, cfg = loadFiscalYears()) {
  if (value === undefined || value === null || value === "" || Number(value) === 0) return Number(cfg.active);
  aliasForYear(value, cfg);
  return Number(value);
}

module.exports = { requestedYear, mappingFile, activeAlias, readableYears, aliasForYear, floorDay, registeredYear, activeMappingFile, noBalanceList, SCHEMA, BARE_ID_YEAR, validateFiscalYears, loadFiscalYears, yearForAlias, requireActiveAlias, attachChart, scopedId, yearStateDir };
