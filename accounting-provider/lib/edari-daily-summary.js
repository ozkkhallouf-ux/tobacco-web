"use strict";
// الملخص اليومي لحركة المركز من الإداري (2026-12-17، قرار المالك: نفس التقرير ونفس التصميم، بيانات الإداري).
//
// التقرير الأصلي (DailySummary.ps1 على OZK2026) كان يقرأ الأمين بتسعة استعلامات SQL، والأمين مجمّد منذ 09/12،
// فخرج التقرير أصفاراً منذ 10/12. هنا تُبنى الجداول التسعة نفسها، بأسماء أعمدتها نفسها، من لقطة الإداري، فيبقى
// السكربت يرسمها كما هي. لكل جدول تعريف الأمين المقابل في التعليق:
//
//   salesUnit  (u2, q2, rev, prof)            المبيعات حسب الوحدة الثانية
//   split      (k, rev, prof)                 تجارة فعلية / تمرير بلا هامش (|سعر − كلفة| / كلفة < 0.6%)
//   bills      (bnum, btyp, cust, u2, q2, val, prof, lines)  فواتير اليوم كلها (كل الأنواع، كما في الأمين)
//   pay        (box, party, amt, note)        كل قيد مدين على صندوق اليوم، الجهة = الحساب المقابل
//   box        (box, dr, cr, net)             حركة الصناديق اليوم
//   restock    (item, u2, bal2, daily2, cover, rev30, out_of_stock)  أعلى 10 تحت حد التغطية
//   over       (Name, bal, lastpay, days)     زبائن رصيدهم > 1 وآخر قبض منذ 30 يوماً أو أكثر
//   ret        (rev, prof, n)                 مرتجعات المبيعات اليوم
//   exp        (Number, Name, amt, n, note)   مصاريف اليوم لكل حساب من شجرة المصاريف
//
// القيم بالدولار: سطر الفاتورة × سعر صرف رأسها (Equa)، والقيد Am × Equal (amount_usd)، كما في الربح اليومي
// المعتمد (adapter.getDailyProfit). الفواتير المرحّلة وحدها (كالربح اليومي)، والقيود حسب ledgerIncludesUnposted.
// الكلفة = (الكمية + البونص) × الكلفة الوسطية على السطر، كالربح اليومي؛ سطر بلا كلفة يُعدّ في missingCostLines.
//
// الحسم والإضافات اليدويان (سندات قيد على حسابي الحسم 34 والإضافات 333، journalAdjustments) ليسا في شجرة
// المصاريف، لكن الربح المعتمد يحتسبهما. يظهران هنا سطرين في جدول المصاريف (موجب للحسم، سالب للإضافة) حين لا
// يكونان صفراً، فيبقى صافي الربح مطابقاً للربح اليومي المعتمد. check يحمل المقارنة.
//
// قراءة فقط: لا كتابة على الإداري ولا على أي شيء آخر.

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const s = (v) => (v == null ? "" : String(v).trim());
const n = (v) => (v == null || v === "" ? 0 : Number(v));
const r2 = (x) => Math.round(Number(x) * 100) / 100;

// أسماء أنواع الفواتير كما في دفاتر الإداري (mapping.books evidence) وكما كان يعرضها تقرير الأمين.
const BOOK_NAMES = Object.freeze({
  "0:0": "بضاعة أول المدة",
  "1:0": "مشتريات",
  "2:0": "مرتجع مشتريات",
  "3:0": "إدخال",
  "4:0": "مبيعات مركز",
  "4:1": "مبيعات",
  "5:0": "مرتجع مبيعات مركز",
  "5:1": "مرتجع مبيعات",
  "6:0": "إخراج",
  "7:0": "مناقلة إدخال",
  "8:0": "مناقلة إخراج",
});

// الإعدادات التي كانت ثوابت في رأس DailySummary.ps1، بمقابلها في دليل الإداري.
//   personal: «مصاريف ابو زياد» (الأمين 403 في التقرير) = الإداري 4123 (أكّده المالك 2026-12-08).
//   nonOperating: الأمين 424 «ضريبة» = الإداري 4112 «الضرائب». بنود الأمين الأخرى (244 فرق جرد، 232 أرباح مدوّرة،
//   296 تأسيس) لا حساب لها في شجرة مصاريف الإداري.
const DEFAULT_OPTIONS = Object.freeze({
  coverDays: 10,
  overdueDays: 30,
  minRev30: 200,
  consignmentName: "مالبورو غولد كرتون",
  personalCodes: ["4123"],
  nonOperatingCodes: ["4112"],
  topRestock: 10,
});

function addDays(day, k) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + k);
  return d.toISOString().slice(0, 10);
}
function daysBetween(a, b) {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / 86400000);
}
const ddmmyyyy = (d) => `${d.slice(8, 10)}.${d.slice(5, 7)}.${d.slice(0, 4)}`; // CONVERT(varchar(10), x, 104)
const ledgerDay = (v) => {
  const t = s(v);
  if (!t || /^1899-12-30/.test(t)) return null;
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(t) || /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(t);
  if (!m) throw new Error(`ledger: unrecognized date ${t}`);
  return m[1].length === 4 ? `${m[1]}-${m[2]}-${m[3]}` : `${m[3]}-${m[2]}-${m[1]}`;
};
const truthy = (v) => v === true || v === 1 || s(v).toLowerCase() === "true";

// adapter: createEdariOdbcAdapter؛ runQuery: قارئ اللقطة نفسها (accounts، ledger بالأسماء المحايدة).
async function buildDailySummary({ adapter, runQuery, mapping, date, options = {} } = {}) {
  if (!DAY.test(s(date))) throw new Error("date must be YYYY-MM-DD");
  const o = { ...DEFAULT_OPTIONS, ...options };
  const books = (mapping && mapping.books) || {};
  const masters = {
    customers: ((mapping.accountMasters || {}).customers || ["82", "83"]).map(String),
    cash: ((mapping.accountMasters || {}).cash || ["7"]).map(String),
    expenses: ((mapping.accountMasters || {}).expenses || ["44"]).map(String),
  };
  const includeUnposted = mapping.ledgerIncludesUnposted === true;
  const excludedStores = new Set((mapping.stockExcludedStores || []).map(String));

  // ---- المواد: الوحدة الثانية وعاملها (الأمين: ISNULL(NULLIF(Unit2,''),Unity) و Unit2Fact أو 1) ----
  const items = new Map();
  for (const it of await adapter.getItems()) {
    const u1 = it.units[0], u2 = it.units[1];
    const ok2 = u2 && s(u2.unit) && Number(u2.factor) > 0;
    items.set(it.itemId, { name: it.name, u2: ok2 ? s(u2.unit) : s(u1.unit), f: ok2 ? Number(u2.factor) : 1 });
  }
  const itemOf = (id) => items.get(s(id)) || { name: `مادة ${s(id)}`, u2: "—", f: 1, unknown: true };

  // ---- الحسابات ----
  const acc = new Map();
  for (const a of await runQuery("accounts")) {
    const master = s(a.master);
    const ancestors = Array.isArray(a.ancestors) && a.ancestors.length ? a.ancestors.map(s) : [master];
    acc.set(s(a.account_id), { id: s(a.account_id), code: s(a.code), name: s(a.name), ancestors, opening: a.opening_balance == null ? 0 : Number(a.opening_balance) });
  }
  const inGroup = (id, group) => { const a = acc.get(s(id)); return !!a && a.ancestors.some((m) => group.includes(m)); };
  const nameOf = (id) => (acc.get(s(id)) || {}).name || "";

  // ---- الفواتير المرحّلة المؤرّخة (الرؤوس والأسطر الخام، كالربح اليومي، فالبونص وسعر الصرف من المصدر نفسه) ----
  const linesByDoc = new Map();
  for (const l of await runQuery("invoice_lines")) {
    const k = s(l.doc_id);
    if (!linesByDoc.has(k)) linesByDoc.set(k, []);
    linesByDoc.get(k).push(l);
  }
  let undatedSaleBills = 0;
  let unpostedBillsToday = 0;
  const invoices = [];
  for (const h of await runQuery("invoices_changed")) {
    const book = s(h.book_code);
    const kind = (books[book] || {}).kind || null;
    const day = ledgerDay(h.date);
    if (!day) { if (kind === "sale" || kind === "sale_return") undatedSaleBills++; continue; }
    if (!truthy(h.posted)) { if (day === date) unpostedBillsToday++; continue; }
    invoices.push({
      docId: s(h.doc_id), number: s(h.number), book, kind, date: day, partyId: s(h.party_id) || null,
      rate: h.rate == null || h.rate === "" ? 1 : Number(h.rate), lines: linesByDoc.get(s(h.doc_id)) || [],
    });
  }
  const lineVals = (inv, l) => {
    const rate = Number(inv.rate) || 1;
    const qty = n(l.qty);
    const price = n(l.price);
    const tot = qty * price * rate;
    const uc = l.unit_cost == null || l.unit_cost === "" ? null : Number(l.unit_cost);
    const cost = uc == null ? 0 : (qty + n(l.bonus)) * uc;
    return { qty, tot, cost, uc, up: price * rate, missing: uc == null };
  };

  const today = invoices.filter((inv) => inv.date === date);
  let missingCostLines = 0;
  const salesUnit = new Map();
  const split = new Map();
  const bills = new Map();
  const ret = { rev: 0, cost: 0, n: 0 };
  for (const inv of today) {
    const btyp = BOOK_NAMES[inv.book] || `دفتر ${inv.book}`;
    for (const l of inv.lines) {
      const it = itemOf(l.item_id);
      const v = lineVals(inv, l);
      if (v.missing && (inv.kind === "sale" || inv.kind === "sale_return")) missingCostLines++;
      if (inv.kind === "sale") {
        const u = salesUnit.get(it.u2) || { u2: it.u2, q2: 0, rev: 0, cost: 0 };
        u.q2 += v.qty / it.f; u.rev += v.tot; u.cost += v.cost;
        salesUnit.set(it.u2, u);
        const k = v.uc > 0 && Math.abs(v.up - v.uc) / v.uc < 0.006 ? "تمرير بلا هامش" : "تجارة فعلية";
        const sp = split.get(k) || { k, rev: 0, cost: 0 };
        sp.rev += v.tot; sp.cost += v.cost;
        split.set(k, sp);
      } else if (inv.kind === "sale_return") {
        ret.rev += v.tot; ret.cost += v.cost; ret.n++;
      }
      const key = `${btyp}|${inv.number}|${it.u2}`;
      const b = bills.get(key) || { bnum: inv.number, btyp, cust: nameOf(inv.partyId) || "—", u2: it.u2, q2: 0, val: 0, cost: 0, lines: 0 };
      b.q2 += v.qty / it.f; b.val += v.tot; b.cost += v.cost; b.lines++;
      bills.set(key, b);
    }
  }

  // ---- القيود ----
  const entries = [];
  for (const e of await runQuery("ledger")) {
    if (!includeUnposted && !truthy(e.posted)) continue;
    entries.push({
      id: s(e.entry_id), date: ledgerDay(e.date), acc: s(e.account_id), contra: s(e.contra_id) || null,
      debit: truthy(e.debit), usd: Number(e.amount_usd), note: s(e.remarks), billKind: n(e.bill_kind),
    });
  }
  const isCash = (id) => inGroup(id, masters.cash);
  const dayEntries = entries.filter((e) => e.date === date);

  // الدفعات: كل قيد مدين على صندوق (الأمين: e.Debit > 0 على أبناء الحساب 12)، الجهة = الحساب المقابل.
  const pay = dayEntries.filter((e) => isCash(e.acc) && e.debit && e.usd > 0)
    .map((e) => ({ box: nameOf(e.acc), party: nameOf(e.contra) || "—", amt: r2(e.usd), note: e.note }))
    .sort((a, b) => b.amt - a.amt);

  // حركة الصناديق اليوم.
  const boxMap = new Map();
  for (const e of dayEntries.filter((x) => isCash(x.acc))) {
    const b = boxMap.get(e.acc) || { box: nameOf(e.acc), dr: 0, cr: 0 };
    if (e.debit) b.dr += e.usd; else b.cr += e.usd;
    boxMap.set(e.acc, b);
  }
  const box = [...boxMap.values()].map((b) => ({ box: b.box, dr: r2(b.dr), cr: r2(b.cr), net: r2(b.dr - b.cr) })).sort((a, b) => b.dr - a.dr);

  // المصاريف: كل شجرة مجموعة المصاريف، لكل حساب (الأمين: شجرة الحساب 8 بالتكرار).
  const expMap = new Map();
  for (const e of dayEntries.filter((x) => inGroup(x.acc, masters.expenses))) {
    const a = acc.get(e.acc);
    const x = expMap.get(e.acc) || { Number: a.code, Name: a.name, amt: 0, n: 0, notes: [] };
    x.amt += e.debit ? e.usd : -e.usd; x.n++; x.notes.push(e.note);
    expMap.set(e.acc, x);
  }
  // الحسم والإضافات اليدويان (BillKind 0) على حسابي journalAdjustments: كما يحتسبهما الربح اليومي المعتمد.
  // تُعرض بنوداً في جدول المصاريف ثم تُطرح من الربح، فقيمة البند = مدين − دائن للحسابين معاً: الحسم المدين
  // يُنقص الربح، والإضافة الدائنة (التي يضيفها getDailyProfit إلى المبيعات) تصير مصروفاً سالباً فتزيد الربح.
  const ja = mapping.journalAdjustments || {};
  for (const [codes, label] of [[ja.discountAccountCodes, "حسم ممنوح (سند يدوي)"], [ja.extraAccountCodes, "إضافات الفواتير (سند يدوي)"]]) {
    if (!codes) continue;
    const ids = new Set([...acc.values()].filter((a) => codes.includes(a.code)).map((a) => a.id));
    const rows = dayEntries.filter((e) => e.billKind === 0 && ids.has(e.acc));
    if (!rows.length) continue;
    const amt = rows.reduce((t, e) => t + (e.debit ? e.usd : -e.usd), 0);
    expMap.set(`adj:${label}`, { Number: codes.join("/"), Name: label, amt, n: rows.length, notes: rows.map((e) => e.note) });
  }
  const exp = [...expMap.values()].filter((x) => r2(x.amt) !== 0)
    .map((x) => ({ Number: x.Number, Name: x.Name, amt: r2(x.amt), n: x.n, note: x.notes.filter(Boolean).sort()[0] || "" }))
    .sort((a, b) => b.amt - a.amt);

  // ---- أصناف يجب شراؤها: مبيع 30 يوماً حتى اليوم، والرصيد خارج المستودعات المستبعدة (الأمانة) ----
  const from30 = addDays(date, -29);
  const sold = new Map();
  for (const inv of invoices) {
    if (inv.kind !== "sale" || inv.date < from30 || inv.date > date) continue;
    for (const l of inv.lines) {
      const v = lineVals(inv, l);
      const x = sold.get(s(l.item_id)) || { q: 0, rev: 0 };
      x.q += v.qty; x.rev += v.tot;
      sold.set(s(l.item_id), x);
    }
  }
  const onHand = new Map();
  for (const st of await adapter.getStock()) {
    if (excludedStores.has(s(st.storeId))) continue;
    onHand.set(s(st.itemId), (onHand.get(s(st.itemId)) || 0) + Number(st.qty));
  }
  const restock = [];
  for (const [id, x] of sold) {
    if (!(x.q > 0)) continue;
    const it = itemOf(id);
    if (it.name === o.consignmentName || x.rev < o.minRev30) continue;
    const qty = onHand.get(id) || 0;
    const perDay = x.q / 30;
    if (!(qty <= 0 || qty / perDay < o.coverDays)) continue;
    restock.push({
      item: it.name, u2: it.u2, bal2: Math.round((qty < 0 ? 0 : qty / it.f) * 10) / 10, daily2: r2(perDay / it.f),
      cover: qty <= 0 ? 0 : Math.round((qty / perDay) * 10) / 10, rev30: Math.round(x.rev), out_of_stock: qty <= 0 ? 1 : 0,
    });
  }
  restock.sort((a, b) => b.rev30 - a.rev30);

  // ---- زبائن متأخرون: الرصيد حتى اليوم (افتتاحي البطاقة + القيود)، وآخر قيد دائن ----
  const custBal = new Map();
  for (const a of acc.values()) if (inGroup(a.id, masters.customers)) custBal.set(a.id, { bal: a.opening, lastpay: null });
  for (const e of entries) {
    const c = custBal.get(e.acc);
    if (!c || (e.date && e.date > date)) continue;
    c.bal += e.debit ? e.usd : -e.usd;
    if (!e.debit && e.usd > 0 && e.date && (!c.lastpay || e.date > c.lastpay)) c.lastpay = e.date;
  }
  const over = [];
  for (const [id, c] of custBal) {
    if (!(c.bal > 1)) continue;
    const days = c.lastpay ? daysBetween(c.lastpay, date) : 999;
    if (c.lastpay && days < o.overdueDays) continue;
    over.push({ Name: nameOf(id), bal: r2(c.bal), lastpay: c.lastpay ? ddmmyyyy(c.lastpay) : "لا يوجد", days });
  }
  over.sort((a, b) => b.bal - a.bal);

  // ---- الجداول بشكل استعلامات الأمين ----
  const tables = {
    salesUnit: [...salesUnit.values()].map((u) => ({ u2: u.u2, q2: Math.round(u.q2 * 10) / 10, rev: r2(u.rev), prof: r2(u.rev - u.cost) })).sort((a, b) => b.rev - a.rev),
    split: [...split.values()].map((x) => ({ k: x.k, rev: r2(x.rev), prof: r2(x.rev - x.cost) })),
    bills: [...bills.values()].map((b) => ({ bnum: b.bnum, btyp: b.btyp, cust: b.cust, u2: b.u2, q2: Math.round(b.q2 * 10) / 10, val: r2(b.val), prof: r2(b.val - b.cost), lines: b.lines })),
    pay, box,
    restock: restock.slice(0, o.topRestock),
    over,
    ret: [{ rev: r2(ret.rev), prof: r2(ret.rev - ret.cost), n: ret.n }],
    exp,
  };

  // ---- المقارنة مع الربح اليومي المعتمد ----
  const official = await adapter.getDailyProfit(date);
  const revenue = [...salesUnit.values()].reduce((t, u) => t + u.rev, 0);
  const cost = [...salesUnit.values()].reduce((t, u) => t + u.cost, 0);
  const expAll = exp.reduce((t, x) => t + x.amt, 0);
  const net = revenue - cost - (ret.rev - ret.cost) - expAll;
  const check = {
    revenue: r2(revenue), officialSalesGross: r2(official.sales_gross),
    netAllExpenses: r2(net), officialNetProfit: r2(official.net_profit),
    diff: r2(net - official.net_profit),
    missingCostLines, undatedSaleBills, unpostedBillsToday,
  };
  return { schema: "ozk.edari-daily-summary.v1", date, source: "edari", tables, check, generatedAt: new Date().toISOString() };
}

module.exports = { buildDailySummary, BOOK_NAMES, DEFAULT_OPTIONS };
