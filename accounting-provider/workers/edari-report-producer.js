"use strict";
// منتِج تقارير الموقع من الإداري — تجهيز فقط، ملفات للمراجعة، بلا أي إرسال (2026-12-02).
//
// يبني من لقطة إداري واحدة كل الحمولات التي تبنيها سكربتات الأمين اليوم، بالشكل نفسه، كي يقرأها الموقع
// والبوت والتقارير وتنبيهات تيليغرام (التي تتبع جداول Supabase) بلا أي تعديل عندها:
//   stock-rows.json        صفوف tools/ameen-stock-query.sql        ← Build-InventoryReport (ameen_sql_agent)
//   balance-rows.json      صفوف tools/ameen-customer-balances-query.sql ← Build-CustomerBalanceReport
//   customer-invoices.json حمولة push-customer-invoices.ps1 v2 (ameen_customer_invoices)
//   customer-movements.json حمولة push-customer-movements.ps1 (ameen_customer_movements، كشف الحساب)
//   daily-movement.json    حمولة push-daily-movement.ps1 (daily_movement_reports)
//   daily-profit.json      شكل ameen_daily_profit
//   invoice-series.json    حمولة push-invoice-series.ps1 (ameen_invoice_series، رقم الفاتورة التالي لكل دفتر)
//   item-sales.json        حمولة push-item-sales.ps1 (ameen_item_sales، ترتيب تنبيه النفاد حسب المبيعات)
//   item-details.json      حمولة push-item-details.ps1 (ameen_item_details، توزيع المستودعات في شاشة البيع)
//   item-costs.json        متوسط تكلفة كل مادة من الإداري ← جدول item_costs (كان push-item-costs.ps1 من الأمين)
//   purchase-invoices.json، warehouse-transfers.json، account-balances.json (lib/edari-ops-reports.js، الهجرة 74)
//   summary.json           لكل حمولة: ok أو سبب الرفض، ودور العامل لو شُغّل الآن (produce/idle)
//
// الوضع الافتراضي native (قرار المالك 2026-12-13): الإداري المصدر الوحيد، كل مادة وزبون بمعرّفه الأصلي إن لم يُربط
// (التفاصيل عند MODES أدناه). الوضع parity القديم:
// لا تقرير ناقص: كل باني يرفض الحمولة كلها (ok=false) عند أي مادة أو زبون بلا ربط معتمد في identity map،
// أو صناديق لم يقرّر المالك ربطها. لا إرسال إلى Supabase في هذا الملف إطلاقاً: الإرسال يأتي بعد اعتماد الهويات
// وتبديل المجال في accounting_provider_modes، كلٌّ بموافقة المالك.
//
//   node accounting-provider/workers/edari-report-producer.js --snapshot <مجلد لقطة full> \
//     [--ameen-stock <تقرير ameen_sql_agent JSON>] [--ameen-balances <تقرير ameen_customer_balances JSON>] [--mode native|parity] \
//     --identity <صفوف identity map المعتمدة JSON> --date YYYY-MM-DD --out <مجلد> [--invoices-from YYYY-MM-DD] \
//     [--previous-tail <ذيل السنة المقفلة>] [--tail-out <ملف: يبني الذيل من لقطة الإقفال>] \
//     [--line-kinds-overrides <ملف أسطر المالك المحلي؛ بصمته في mapping.lineKinds.overridesSha256>]

const { yearIdentityRows, createYearIdentity } = require("../lib/year-identity");
const { buildYearTail, saleDaysOf, scopeDocuments, mergeYearTail } = require("../lib/previous-year-tail");
const { registeredYear, BARE_ID_YEAR, activeMappingFile } = require("../lib/fiscal-year");
const fs = require("fs");
const path = require("path");
const { loadSnapshot } = require("./edari-shadow-sync");
const { readItems } = require("./edari-identity-proposal");
const { createEdariOdbcAdapter } = require("../adapters/edari-odbc/adapter");
const { buildEdariCustomerInvoices, nonCustomerParties } = require("../adapters/edari-odbc/customer-invoices");
const { buildEdariDailyMovement } = require("../adapters/edari-odbc/daily-movement");
const { buildEdariStockRows, buildEdariNativeStockRows } = require("../lib/edari-stock-rows");
const { buildEdariItemSales, buildEdariItemDetails } = require("../lib/edari-item-reports");
const { buildEdariItemCosts } = require("../lib/edari-item-costs");
const { buildEdariPurchaseInvoices, buildEdariWarehouseTransfers, buildEdariAccountBalances } = require("../lib/edari-ops-reports");
const { buildEdariBalanceRows } = require("../lib/edari-balance-rows");
const { buildEdariMovementRows } = require("../lib/edari-movement-rows");
const { createLineKindClassifier, resolveLineKinds } = require("../lib/edari-line-kinds");
const { buildEdariInvoiceSeries } = require("../lib/edari-invoice-series");
const { validateMap } = require("../lib/identity-map");

const MAPPING = require(activeMappingFile());
const s = (v) => String(v == null ? "" : v).trim();
const DAY = /^\d{4}-\d{2}-\d{2}$/;

function args(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!/^--[a-z-]+$/.test(k)) throw new Error(`bad argument ${k}`);
    out[k.slice(2)] = argv[++i];
  }
  const required = ["snapshot", "identity", "date", "out", ...(out.mode === "parity" ? ["ameen-stock", "ameen-balances"] : [])];
  for (const need of required) if (!out[need]) throw new Error(`--${need} required`);
  if (!DAY.test(out.date)) throw new Error("--date must be YYYY-MM-DD");
  if (out.mode == null) out.mode = "native";
  if (!MODES.has(out.mode)) throw new Error("--mode must be native or parity");
  return out;
}

// آخر فاتورة بيع وشراء لكل طرف وقيمتها الصافية بالدولار، من الرؤوس المرحّلة المؤرّخة وحدها (رأس بلا تاريخ لا يقع في أي يوم).
// فاتورتان في اليوم نفسه: الأحدث تسجيلاً (رقم المستند الداخلي الأكبر).
function lastInvoicesByParty(heads, books) {
  const out = {}, docs = new Map();
  for (const h of heads) {
    const b = books[s(h.book_code)];
    const d = s(h.date).slice(0, 10);
    if (!b || !h.posted || !DAY.test(d) || d.startsWith("1899-12-30") || !s(h.party_id)) continue;
    const field = b.kind === "sale" ? "lastSale" : b.kind === "purchase" ? "lastPurchase" : null;
    if (!field) continue;
    const p = (out[s(h.party_id)] ||= { lastSale: null, lastPurchase: null, lastSaleUsd: null, lastPurchaseUsd: null });
    const k = `${s(h.party_id)}|${field}`, doc = Number(h.doc_id) || 0;
    if (p[field] && (d < p[field] || (d === p[field] && doc < docs.get(k)))) continue;
    const usd = (Number(h.total) - Number(h.discount || 0)) * Number(h.rate);
    p[field] = d;
    p[`${field}Usd`] = Number.isFinite(usd) ? Math.round(usd * 1000) / 1000 : null;
    docs.set(k, doc);
  }
  return out;
}

function countKinds(list) {
  const out = {};
  for (const w of list) out[w.kind] = (out[w.kind] || 0) + 1;
  return out;
}

async function attempt(fn) {
  try {
    return await fn();
  } catch (err) {
    return { ok: false, problems: [{ kind: err.code || "ERROR", message: err.message }] };
  }
}

// نافذة فواتير الزبائن = نافذة الأمين (push-customer-invoices.ps1 -PeriodDays 60): الموقع يقرأ أحدث تقرير واحد
// ولا يدمج التقارير، فتقرير يوم واحد كان يُسقط فواتير الأيام السابقة من الموقع (مراجعة Codex على f135f85f).
const INVOICE_WINDOW_DAYS = 60;
function invoiceWindowFrom(date, days = INVOICE_WINDOW_DAYS) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s(date))) throw new Error(`bad date ${date}`);
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() - days);
  return d.toISOString().slice(0, 10);
}

// mode:
//   "native" (الافتراضي، قرار المالك 2026-12-13): الإداري المصدر الوحيد للموقع. كل مادة وزبون في الإداري يُنشر كما هو،
//            بمعرّف الأمين إن كان له ربط معتمد (فلا تنقطع الروابط القائمة: الأسعار وحدود الائتمان وكشف الحساب)،
//            وإلا بمعرّف الإداري الأصلي (edari-item:<id> / edari-party:<id>). لا يشترط الربط ولا مطابقة الأمين؛
//            ما لا يُربط يُذكر في warnings ولا يوقف الحمولة.
//   "parity" السلوك السابق: كل مادة وزبون يجب أن يُربط بالأمين وإلا رُفضت الحمولة كلها.
const MODES = new Set(["native", "parity"]);

async function produceReports({ snapshotDir, ameenStock = [], ameenBalances = [], identityRows, date, invoicesFrom = null, mapping = MAPPING, now, mode = "native", lineOverridesText = null, links = null, previousTail = null, tailOf = null } = {}) {
  if (!MODES.has(mode)) throw new Error(`bad mode ${mode}`);
  const native = mode === "native";
  const { manifest, raw, runQuery } = loadSnapshot(snapshotDir, now ? { now } : undefined);
  const adapter = createEdariOdbcAdapter({ runQuery, mapping });
  // بعد 2026: المفاتيح من الربط المعتمد، والأسماء والرموز والوحدات من بطاقات السنة نفسها لا من مرجع الأمين.
  const year = registeredYear(manifest.alias);
  if (year !== null && year !== BARE_ID_YEAR) ameenStock = [];
  const mapResult = validateMap(yearIdentityRows({ identityRows, links, year, raw }));
  const excludedPartyIds = native ? [...nonCustomerParties(mapping)] : [];

  const stock = await attempt(async () => (native
    ? buildEdariNativeStockRows({
      edariItems: await adapter.getItems(), edariStock: await adapter.getStock(), ameenItems: ameenStock, mapResult, excludedStores: mapping.stockExcludedStores,
    })
    : buildEdariStockRows({
      edariStock: await adapter.getStock(), ameenItems: ameenStock, mapResult, excludedStores: mapping.stockExcludedStores,
    })));
  // لقطة بلا فواتير (profile balances) ⇒ lastInvoices = null، فتغيب أعمدة آخر نشاط ويعرض الموقع «بانتظار المزامنة».
  const balances = await attempt(async () => {
    const mov = await adapter.getCashMovement(date);
    const heads = await runQuery("invoices_changed").catch(() => null);
    return buildEdariBalanceRows({
      parties: await adapter.getParties(), balances: await adapter.getBalances(), ledger: await adapter.getLedger(),
      cashAccountIds: mov.cashboxes.map((b) => b.accountId),
      lastInvoices: heads ? lastInvoicesByParty(heads, mapping.books || {}) : null,
      ameenParties: ameenBalances, mapResult, now: now || Date.now(), native, excludedPartyIds,
      invoiceHeadIds: heads ? heads.map((h) => h.doc_id) : null,
    });
  });
  // دفتر حركات الزبائن من اللقطة نفسها التي تُبنى منها الأرصدة، فيغلق كل كشف على رصيد البطاقة المنشور معه.
  // نوع كل سطر (lineKinds v1) بعد دليل قراءة معتمد وحده (mapping.lineKinds.verified)؛ وإلا بلا نوع كما كان.
  // أسطر المالك من ملف محلي ببصمة مثبّتة (resolveLineKinds)؛ أي خلل فيه ⇒ بلا نوع (الحد الذكي مطفأ) لا كشف ناقص.
  const lineKinds = resolveLineKinds(mapping, lineOverridesText);
  const movements = await attempt(async () => {
    const parties = await adapter.getParties();
    const ledger = await adapter.getLedger();
    const classify = lineKinds.enabled
      ? createLineKindClassifier({ accounts: await runQuery("accounts"), parties, heads: await runQuery("invoices_changed"), ledger, mapping: lineKinds.mapping })
      : null;
    return buildEdariMovementRows({
      parties, balances: await adapter.getBalances(), ledger,
      ameenParties: ameenBalances, mapResult, now: now || Date.now(), native, excludedPartyIds, classify,
    });
  });
  const itemNames = new Map((ameenStock || []).map((r) => [s(r.itemGuid).toLowerCase(), s(r.name)]));
  const invoices = await attempt(async () => buildEdariCustomerInvoices({
    snap: raw, ref: raw, mapping, mapResult, fromDate: invoicesFrom || invoiceWindowFrom(date), itemNames, now: new Date(now || Date.now()),
  }));
  const movement = await attempt(async () => ({ ok: true, problems: [], payload: await buildEdariDailyMovement({ adapter, mapping, date }) }));
  const series = await attempt(async () => buildEdariInvoiceSeries({ heads: await runQuery("invoices_changed"), books: mapping.books || {}, now: now || Date.now() }));
  const profit = await attempt(async () => ({ ok: true, problems: [], payload: await adapter.getDailyProfit(date) }));
  // مبيعات الأصناف وتوزيع المستودعات: بمفاتيح تقرير المخزون نفسه (native وحده؛ parity لا يحمل keyByItemId فيُرفضان).
  const itemSales = await attempt(async () => {
    const page = await adapter.getInvoicesChangedSince(null);
    const books = mapping.books || {};
    const undatedSaleBills = page.undated.filter((u) => ["sale", "sale_return"].includes((books[u.bookCode] || {}).kind)).length;
    return buildEdariItemSales({ invoices: page.items, undatedSaleBills, stock, date, now: now || Date.now() });
  });
  const itemDetails = await attempt(async () => buildEdariItemDetails({
    edariStock: await adapter.getStock(), stock, storeNames: mapping.stores || {}, excludedStores: mapping.stockExcludedStores, now: now || Date.now(),
  }));
  // متوسط التكلفة من بطاقات المواد في اللقطة نفسها، بمفاتيح تقرير المخزون (native وحده).
  const itemCosts = await attempt(async () => buildEdariItemCosts({ itemsRaw: raw.items_raw, stock, now: now || Date.now() }));

  const newYear = year !== null && year !== BARE_ID_YEAR;
  const identity = newYear ? createYearIdentity({ year, identityRows, links }) : null;
  // المشتريات والمناقلات بمفاتيح تقرير المخزون (native وحده)، وأرصدة دليل الحسابات من بطاقات الحسابات نفسها.
  const purchases = await attempt(async () => buildEdariPurchaseInvoices({
    heads: await runQuery("invoices_changed"), lines: await runQuery("invoice_lines"), accounts: await runQuery("accounts"), books: mapping.books || {},
    storeNames: mapping.stores || {}, currencyByCurr: (mapping.print || {}).currencyByCurr || {}, stock, date, now: now || Date.now(),
    ...(identity ? { supplierKey: (id) => identity.nativeKeyOf("party", id) } : {}),
  }));
  const transfers = await attempt(async () => buildEdariWarehouseTransfers({
    heads: await runQuery("invoices_changed"), lines: await runQuery("invoice_lines"), storeNames: mapping.stores || {}, stock, date, now: now || Date.now(),
  }));
  const accountBalances = await attempt(async () => buildEdariAccountBalances({ balances: await runQuery("balances"), accountsRaw: raw.accounts_raw, now: now || Date.now() }));

  // سنتان في حمولة واحدة: معرّفات مستندات السنة الجديدة تحمل سنتها، ثم يُضم ذيل السنة المقفلة إن وُجد.
  scopeDocuments({ invoices, movements, purchases, transfers }, year);
  // بلا ذيل ⇒ خطأ: غيابه يُسقط فواتير آخر السنة الماضية من الموقع بصمت.
  const previousYear = newYear
    ? mergeYearTail({ reports: { invoices, movements, purchases, itemSales, stock, balances }, tail: previousTail, year, invoicesFrom: invoicesFrom || invoiceWindowFrom(date) }) : null;
  const tail = tailOf ? buildYearTail({ year, reports: { invoices, movements, purchases, balances }, saleDays: saleDaysOf({ invoices: (await adapter.getInvoicesChangedSince(null)).items, keyByItemId: stock.keyByItemId }), now: now || Date.now() }) : null;

  const brief = (r, n) => ({
    ok: !!r.ok, count: r.ok ? n : 0, problems: (r.problems || []).length, firstProblems: (r.problems || []).slice(0, 10),
    ...(r.warnings ? { warnings: r.warnings.length, warningKinds: countKinds(r.warnings) } : {}),
  });
  const summary = {
    schema: "ozk.edari-report-producer.v1",
    mode,
    date,
    snapshot: { startedAt: manifest.startedAt, finishedAt: manifest.finishedAt, profile: manifest.profile },
    identity: { ok: mapResult.ok, errors: mapResult.ok ? [] : (mapResult.errors || []).slice(0, 10) },
    stock: brief(stock, (stock.rows || []).length),
    balances: brief(balances, (balances.rows || []).length),
    customerInvoices: brief(invoices, (invoices.items || []).length),
    customerMovements: brief(movements, (movements.items || []).length),
    lineKinds: { enabled: lineKinds.enabled, reason: lineKinds.reason, overridesSha256: lineKinds.sha256 || null, overrides: lineKinds.rows == null ? null : lineKinds.rows },
    invoiceSeries: brief(series, (series.items || []).length),
    itemSales: brief(itemSales, (itemSales.items || []).length),
    itemDetails: brief(itemDetails, (itemDetails.items || []).length),
    itemCosts: brief(itemCosts, (itemCosts.items || []).length),
    purchaseInvoices: brief(purchases, (purchases.items || []).length),
    warehouseTransfers: brief(transfers, (transfers.items || []).length),
    accountBalances: brief(accountBalances, (accountBalances.items || []).length),
    dailyMovement: brief(movement, 1),
    dailyProfit: brief(profit, 1),
    invoicesFrom: invoicesFrom || invoiceWindowFrom(date),
    ...(newYear ? { fiscalYear: year, previousYear } : {}),
    sent: false,
    note: "files only: nothing was sent to Supabase; sending needs approved identities and the owner's domain switch",
  };
  return { summary, stock, balances, invoices, movements, movement, profit, series, itemSales, itemDetails, itemCosts, purchases, transfers, accountBalances, tail };
}

async function main(argv) {
  const a = args(argv);
  const identity = JSON.parse(fs.readFileSync(a.identity, "utf8").replace(/^﻿/, ""));
  const res = await produceReports({
    snapshotDir: a.snapshot,
    // مرجعا الأمين اختياريان في native: منهما أسماء المواد المربوطة وحدود الائتمان فقط.
    ameenStock: a["ameen-stock"] ? readItems(a["ameen-stock"]) : [],
    ameenBalances: a["ameen-balances"] ? readItems(a["ameen-balances"]) : [],
    mode: a.mode,
    identityRows: Array.isArray(identity) ? identity : identity.rows || [],
    date: a.date,
    links: a.links && fs.existsSync(a.links) ? JSON.parse(fs.readFileSync(a.links, "utf8")) : null,
    invoicesFrom: a["invoices-from"] || null,
    previousTail: a["previous-tail"] && fs.existsSync(a["previous-tail"]) ? JSON.parse(fs.readFileSync(a["previous-tail"], "utf8")) : null,
    tailOf: a["tail-out"] || null,
    lineOverridesText: a["line-kinds-overrides"] && fs.existsSync(a["line-kinds-overrides"]) ? fs.readFileSync(a["line-kinds-overrides"], "utf8") : null,
  });
  fs.mkdirSync(a.out, { recursive: true });
  const w = (name, body) => fs.writeFileSync(path.join(a.out, name), JSON.stringify(body, null, 2), "utf8");
  w("stock-rows.json", res.stock);
  w("balance-rows.json", res.balances);
  w("customer-invoices.json", res.invoices);
  w("customer-movements.json", res.movements);
  w("daily-movement.json", res.movement);
  w("daily-profit.json", res.profit);
  w("invoice-series.json", res.series);
  w("item-sales.json", res.itemSales);
  w("item-details.json", res.itemDetails);
  w("item-costs.json", res.itemCosts);
  w("purchase-invoices.json", res.purchases);
  w("warehouse-transfers.json", res.transfers);
  w("account-balances.json", res.accountBalances);
  w("summary.json", res.summary);
  if (a["tail-out"]) fs.writeFileSync(a["tail-out"], JSON.stringify(res.tail), "utf8");
  process.stdout.write(JSON.stringify(res.summary) + "\n");
}

module.exports = { produceReports, MODES, lastInvoicesByParty, invoiceWindowFrom, INVOICE_WINDOW_DAYS };

if (require.main === module) main(process.argv.slice(2)).catch((err) => { process.stderr.write(`edari-report-producer: ${err.message}\n`); process.exit(1); });
