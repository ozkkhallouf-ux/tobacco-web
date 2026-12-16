"use strict";
// مراقب إعدادات الإداري الحساسة (طلب عمر 2026-12-15 بعد حادثتَي سعر الليرة = 1 و«آخر سعر»).
// قراءة فقط: يقيّم صفوف أسعار الصرف وبايت خيار «البحث عن آخر سعر تلقائياً» في
// خيارات كل مستخدم، ويعيد تنبيهات تيليغرام. لا يمنع أي تغيير ولا يكتب شيئاً في الإداري.
//
//  1. السعر الأساسي: صف الليرة بلا تاريخ (تاريخ الإداري الفارغ 1899-12-30) يقيّم أسطر الدولار المنقولة
//     في كل حسابات الليرة، فتغييره يغيّر أرصدتها بلا أي حركة. المعتمد 15,500 ل.س/$ ⇒ أي قيمة أخرى تنبيه.
//  2. السعر اليومي: يتغيّر يومياً بحرية. التنبيه فقط على قيمة غير منطقية: خارج الحدود (10,000–30,000)
//     أو قفزة كبيرة عن الصف السابق (افتراضياً 25%). صف بسعر 1 (حادثة 15/12) يقع خارج الحدود.
//  3. «آخر سعر»: خيار لكل مستخدم في خيارات المستخدم (LDefs)، البايت 106 (1 = مفعّل). مفعّل ⇒ تنبيه.
//     نسخة الخيارات العامة في جدول الثوابت قالب ليس الإعداد الفعّال (ثبت بالتجربة 15/12)، فلا تُقرأ هنا.

const DEFAULTS = Object.freeze({
  sypCurr: 2,
  baseSypPerUsd: 15500,
  baseTolerance: 0.01,
  dailyMin: 10000,
  dailyMax: 30000,
  maxJumpPct: 25,
  recentDays: 3,
  lastPriceOffset: 106,
});

const fmt = (n) => (Number.isFinite(n) ? Math.round(n * 1000) / 1000 : n).toLocaleString("en-US");
const sypPerUsd = (equal) => (Number(equal) > 0 ? 1 / Number(equal) : null);
const dayOf = (d) => (d ? String(d).slice(0, 10) : null);

function resolveConfig(cfg) {
  const c = { ...DEFAULTS, ...cfg };
  for (const k of Object.keys(DEFAULTS)) {
    if (!Number.isFinite(Number(c[k]))) throw new Error(`settings guard: bad config ${k}`);
    c[k] = Number(c[k]);
  }
  if (!(c.dailyMin > 0 && c.dailyMax > c.dailyMin)) throw new Error("settings guard: bad daily bounds");
  return c;
}

function byteAt(base64, offset) {
  if (typeof base64 !== "string" || !base64) return null;
  const buf = Buffer.from(base64, "base64");
  return offset < buf.length ? buf[offset] : null;
}

// السعر الأساسي (صف الليرة بلا تاريخ). يعيد سعره أو null.
function checkBaseRate(syp, c, add) {
  const base = syp.filter((r) => r.Date == null);
  let baseRate = null;
  if (base.length !== 1) {
    add("base_rate_missing", `edari-guard:base:count:${base.length}`, 360,
      `🚨 الإداري: سعر الليرة الأساسي (الصف بلا تاريخ) ${base.length === 0 ? "غير موجود" : `مكرر (${base.length} صفوف)`}. هذا السعر يقيّم التاريخ المحاسبي المنقول لكل حسابات الليرة؛ المعتمد ${fmt(c.baseSypPerUsd)}. لم يُعدَّل شيء تلقائياً.`);
  } else {
    baseRate = sypPerUsd(base[0].Equal);
    if (baseRate == null || Math.abs(baseRate - c.baseSypPerUsd) > c.baseTolerance) {
      add("base_rate_changed", `edari-guard:base:${base[0].Seq}:${base[0].Equal}`, 360,
        `🚨 الإداري: تغيّر سعر الليرة الأساسي إلى ${baseRate == null ? "قيمة غير صالحة" : fmt(baseRate)} بدل ${fmt(c.baseSypPerUsd)} (صف أسعار الصرف ${base[0].Seq}). هذا يغيّر أرصدة حسابات الليرة المنقولة بلا أي حركة. أعِده إلى ${fmt(c.baseSypPerUsd)} من شاشة أسعار الصرف بعد التحقق. لم يُعدَّل شيء تلقائياً.`);
    }
  }
  return baseRate;
}

// آخر سعر يومي سليم قبل الصف i، وإلا السعر الأساسي: تصحيح صف خاطئ (كسعر 1) لا يُعدّ قفزة.
function previousSaneRate(daily, i, baseRate, c) {
  for (let j = i - 1; j >= 0; j--) {
    const p = daily[j].rate;
    if (p != null && p >= c.dailyMin && p <= c.dailyMax) return p;
  }
  return baseRate;
}

function checkDailyRow(daily, i, baseRate, c, add) {
  const r = daily[i];
  if (r.rate == null || r.rate < c.dailyMin || r.rate > c.dailyMax) {
    add("daily_rate_out_of_range", `edari-guard:daily:${r.seq}:${r.equal}`, 1440,
      `⚠️ الإداري: سعر الليرة ليوم ${dayOf(r.date)} مسجَّل ${r.rate == null ? "بقيمة غير صالحة" : fmt(r.rate)} ل.س/$، خارج الحد المنطقي ${fmt(c.dailyMin)}–${fmt(c.dailyMax)} (صف أسعار الصرف ${r.seq}). فواتير الليرة بهذا السعر ستكون خاطئة؛ صحّحه من شاشة أسعار الصرف.`);
    return;
  }
  const prev = previousSaneRate(daily, i, baseRate, c);
  if (!(prev > 0)) return;
  const jump = (Math.abs(r.rate - prev) / prev) * 100;
  if (jump > c.maxJumpPct) {
    add("daily_rate_jump", `edari-guard:jump:${r.seq}:${r.equal}`, 1440,
      `⚠️ الإداري: سعر الليرة ليوم ${dayOf(r.date)} = ${fmt(r.rate)} ل.س/$، بفرق ${Math.round(jump)}% عن السعر السابق ${fmt(prev)} (صف أسعار الصرف ${r.seq}). تحقّق أنه ليس خطأ إدخال.`);
  }
}

// الأسعار اليومية الحديثة: خارج الحدود أو قفزة عن آخر سعر سليم. يعيد الصفوف مرتبة.
function checkDailyRates(syp, baseRate, checkedAt, c, add) {
  const daily = syp.filter((r) => r.Date != null)
    .map((r) => ({ seq: r.Seq, date: String(r.Date), equal: Number(r.Equal), rate: sypPerUsd(r.Equal) }))
    .sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : Number(a.seq) - Number(b.seq)));
  const since = checkedAt.getTime() - c.recentDays * 86400000;
  daily.forEach((r, i) => {
    const t = Date.parse(r.date);
    if (Number.isFinite(t) && t >= since) checkDailyRow(daily, i, baseRate, c, add);
  });
  return daily;
}

// «البحث عن آخر سعر تلقائياً» لكل مستخدم.
function checkLastPrice(users, c, add) {
  if (!users.length) {
    add("users_unreadable", "edari-guard:users:none", 360,
      "⚠️ الإداري: تعذّرت قراءة إعدادات المستخدمين، فلا يمكن التأكد أن «البحث عن آخر سعر تلقائياً» مطفأ.");
  }
  return users.map((u) => {
    const b = byteAt(u.LDefs, c.lastPriceOffset);
    const name = String(u.Username == null ? `#${u.Seq}` : u.Username).trim();
    if (b == null) {
      add("user_settings_unreadable", `edari-guard:lastprice:${u.Seq}:unreadable`, 360,
        `⚠️ الإداري: تعذّرت قراءة خيارات المستخدم «${name}»، فلا يمكن التأكد أن «البحث عن آخر سعر تلقائياً» مطفأ عنده.`);
    } else if (b !== 0) {
      add("last_price_enabled", `edari-guard:lastprice:${u.Seq}`, 360,
        `🚨 الإداري: خيار «البحث عن آخر سعر تلقائياً» مفعّل للمستخدم «${name}». فواتيره ستأخذ آخر سعر بيع بدل سعر بطاقة المادة. أطفئه من ثوابت البرنامج ← تنسيق الفاتورة وهو داخل بحسابه.`);
    }
    return { seq: u.Seq, name, lastPrice: b };
  });
}

// input: { checkedAt, rates: [{ Seq, Curr, Date, Equal }], users: [{ Seq, Username, LDefs (base64) }] }
function evaluateEdariSettings(input, cfg) {
  const c = resolveConfig(cfg);
  const checkedAt = new Date(input && input.checkedAt ? input.checkedAt : Date.now());
  if (Number.isNaN(checkedAt.getTime())) throw new Error("settings guard: bad checkedAt");
  const alerts = [];
  const add = (kind, dedupeKey, dedupeMinutes, message) => alerts.push({ kind, dedupeKey, dedupeMinutes, message });
  const syp = (Array.isArray(input && input.rates) ? input.rates : []).filter((r) => Number(r.Curr) === c.sypCurr);
  const baseRate = checkBaseRate(syp, c, add);
  const daily = checkDailyRates(syp, baseRate, checkedAt, c, add);
  const userStatus = checkLastPrice(Array.isArray(input && input.users) ? input.users : [], c, add);

  const recent = daily.length ? daily[daily.length - 1] : null;
  return {
    ok: alerts.length === 0,
    checkedAt: checkedAt.toISOString(),
    status: {
      baseSypPerUsd: baseRate == null ? null : Math.round(baseRate * 1000) / 1000,
      latestDaily: recent ? { seq: recent.seq, date: recent.date, sypPerUsd: recent.rate == null ? null : Math.round(recent.rate * 1000) / 1000 } : null,
      users: userStatus,
    },
    alerts,
  };
}

// فشل القراءة نفسه يُبلَّغ مرة كل ساعة كحد أقصى (المهمة كل 5 دقائق).
function readFailureAlert(reason) {
  const r = String(reason || "").replace(/\s+/g, " ").slice(0, 200);
  return {
    kind: "read_failed", dedupeKey: "edari-guard:read-failed", dedupeMinutes: 60,
    message: `⚠️ مراقب إعدادات الإداري: تعذّرت القراءة، فالفحص متوقف حتى تعود. السبب: ${r || "غير معروف"}`,
  };
}

module.exports = { evaluateEdariSettings, readFailureAlert, DEFAULTS };
