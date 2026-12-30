"use strict";
// عامل «تحليل المبيعات» للمالك (قراءة فقط من لقطة الإداري). يستدعيه tools/edari-read/run-edari-control-scan.ps1 على لقطة
// دورة الرقابة نفسها (كل 15 دقيقة) فقط مع -Apply ووجود sales-analytics-apply-enabled.flag في مجلد حالة الرقابة.
//
//   node accounting-provider/workers/edari-sales-analytics.js --snapshot <مجلد لقطة full> --identity <identity-approved.json> \
//        --out <مجلد> [--from-day 2026-01-01] [--state-dir <مجلد>] [--now ISO] [--apply]
//
// بلا --apply (الافتراضي = الاستيراد التاريخي الجاف Backfill): لا نداء شبكة إطلاقاً؛ يكتب في --out:
//   summary.json            التغطية لكل شهر، عدد الحقائق والأيام، المشكلات والتحذيرات.
//   items.json              أبعاد المواد (المفتاح، الرمز، الاسم، المجموعة، الوحدات، المعامل، حالة الوحدة).
//   group-months.json       مجاميع شهر × مجموعة × قناة × نوع (بالوحدة الأولى) للمطابقة اليدوية.
//   daily-unit-totals.json  يوم × قناة × نوع × اسم الوحدة الثانية (الكمية ÷ المعامل) — بالشكل الذي يحمله ملخص حركة الأمين
//                           اليومي، للمقارنة المستقلة مع الأمين المجمّد على الأشهر قبل 10/12.
//   evidence.json           إعادة عدّ مستقلة من الصفوف الخام (مسار حساب ثانٍ) + فحص أساس الكمية (Σ Quant×Price = Total).
// لا أسماء زبائن ولا أرصدة ولا كلفة ولا أسعار في أي ملف ناتج.
//
// مع --apply: يشترط ملف sales-analytics-apply-enabled.flag في --state-dir والمتغيّر OZK_SALES_ANALYTICS_APPLY=1، ولقطة
// كاملة بلا مشكلات. النشر عبر control_ingest_batch (عامل المحاسبة وحده، الهجرة 58):
//   1. sales_pass {phase:start}          سجل مرور جديد (يظهر للمالك «مزامنة جارية» حتى الإنهاء).
//   2. sales_items                       أبعاد المواد، مع سجل تغيّر المعامل/الوحدات (إضافة فقط).
//   3. sales_days_pull                   بصمات الأيام المخزّنة في النطاق.
//   4. sales_day (لكل يوم تغيّرت بصمته)   يُتحقق منه ويُخزَّن مرحلياً؛ لا يتغيّر شيء معروض بعد.
//   5. sales_pass {phase:finish}         يطبّق كل الأيام المرحلية في معاملة واحدة (استبدال ذرّي: ما لم يعد موجوداً يصير
//                                         stale بلا حذف؛ فاتورة عُدّلت أو حُذفت أو رُحّلت أو تغيّر تاريخها تُعاد قيمة يومها
//                                         كاملة، فلا ازدواج ولا خليط مرورين) ويوثّق التغطية. مرور فشل قبل الإنهاء لا يغيّر شيئاً.
// إعادة التشغيل آمنة: اليوم الذي لم تتغيّر بصمته لا يُرسل، والمرسل يستبدل قيمته بالمفتاح نفسه.

const { yearIdentityRows } = require("../lib/year-identity");
const { floorDay, registeredYear, activeMappingFile } = require("../lib/fiscal-year");
const fs = require("fs");
const path = require("path");
const { buildSalesAnalytics } = require("./sales-analytics-canonical");

const DEFAULT_FROM_DAY = "2026-01-01";
const ITEMS_CHUNK = 300;
const MAX_FACTS_PER_DAY = 5000;

function parseArgs(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i];
    if (!k.startsWith("--")) throw new Error(`unexpected argument ${k}`);
    const name = k.slice(2);
    if (name === "apply") { a.apply = true; continue; }
    const v = argv[++i];
    if (v === undefined) throw new Error(`missing value for ${k}`);
    a[name] = v;
  }
  return a;
}

function readJson(file) {
  return JSON.parse(fs.readFileSync(file, "utf8").replace(/^\uFEFF/, ""));
}

function writeAtomic(file, value) {
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 1));
  fs.renameSync(tmp, file);
}

// مفاتيح المواد بخريطة الهوية المعتمدة نفسها التي يبني بها الناشر تقرير المخزون (buildEdariNativeStockRows).
async function itemKeysFromSnapshot({ runQuery, mapping, identityRows, links = null, year = null, raw = {} }) {
  const { createEdariOdbcAdapter } = require("../adapters/edari-odbc/adapter");
  const { buildEdariNativeStockRows } = require("../lib/edari-stock-rows");
  const { validateMap } = require("../lib/identity-map");
  const adapter = createEdariOdbcAdapter({ runQuery, mapping });
  const mapResult = validateMap(yearIdentityRows({ identityRows, links, year, raw }));
  const stock = buildEdariNativeStockRows({
    edariItems: await adapter.getItems(), edariStock: await adapter.getStock(), ameenItems: [], mapResult, excludedStores: mapping.stockExcludedStores
  });
  if (!stock.ok) {
    const e = new Error(`identity/stock keys unavailable: ${JSON.stringify(stock.problems).slice(0, 300)}`);
    e.code = "NO_ITEM_KEYS";
    throw e;
  }
  return stock.keyByItemId;
}

// مجاميع للمطابقة: شهر × مجموعة × قناة × نوع، مرحّل فقط (كتقرير الإداري) مع عدّ غير المرحّل منفصلاً.
function groupMonths(result) {
  const itemByKey = new Map(result.items.map((i) => [i.itemKey, i]));
  const m = new Map();
  for (const d of result.days) for (const f of d.facts) {
    const it = itemByKey.get(f.itemKey) || {};
    const k = [f.day.slice(0, 7), it.groupId || "", f.channel, f.kind].join("|");
    const row = m.get(k) || { month: f.day.slice(0, 7), groupId: it.groupId || null, groupName: it.groupName || null, channel: f.channel, kind: f.kind, qty: 0, bonusQty: 0, zeroPriceQty: 0, lines: 0, unpostedQty: 0, unpostedLines: 0 };
    if (f.posted) { row.qty += f.qty; row.bonusQty += f.bonusQty; row.zeroPriceQty += f.zeroPriceQty; row.lines += f.lines; }
    else { row.unpostedQty += f.qty; row.unpostedLines += f.lines; }
    m.set(k, row);
  }
  return [...m.values()].map((r) => ({ ...r, qty: round(r.qty), bonusQty: round(r.bonusQty), zeroPriceQty: round(r.zeroPriceQty), unpostedQty: round(r.unpostedQty) }))
    .sort((a, b) => (a.month + (a.groupName || "") + a.channel + a.kind).localeCompare(b.month + (b.groupName || "") + b.channel + b.kind));
}

// يوم × قناة × نوع × اسم الوحدة الثانية: الكمية ÷ معامل المادة الحالي (كما يحسب ملخص حركة الأمين اليومي «units»).
// المواد بلا معامل صالح تُجمع باسم وحدتها الأولى (لا تحويل)، وتُعلَّم.
function dailyUnitTotals(result) {
  const itemByKey = new Map(result.items.map((i) => [i.itemKey, i]));
  const m = new Map();
  for (const d of result.days) for (const f of d.facts) {
    if (!f.posted) continue;
    const it = itemByKey.get(f.itemKey) || {};
    const convertible = it.unitStatus === "ok" && Number(it.unit2Factor) > 1;
    const unit = convertible ? it.unit2Name : (it.unit1Name || "?");
    const k = [f.day, f.channel, f.kind, unit, convertible ? "u2" : "u1"].join("|");
    const row = m.get(k) || { day: f.day, channel: f.channel, kind: f.kind, unit, basis: convertible ? "unit2" : "unit1", units: 0 };
    row.units += convertible ? f.qty / Number(it.unit2Factor) : f.qty;
    m.set(k, row);
  }
  return [...m.values()].map((r) => ({ ...r, units: round(r.units) })).sort((a, b) => (a.day + a.channel + a.kind + a.unit).localeCompare(b.day + b.channel + b.kind + b.unit));
}

// مسار حساب ثانٍ مستقل عن الباني: من الصفوف الخام مباشرة (رأس ← دفتر ← أسطر)، بلا مفاتيح ولا بصمات، ثم مقارنة
// مجموع كل شهر × مجموعة × قناة × نوع بمجاميع الحقائق. وفحص أساس الكمية لكل رأس بيع/مرتجع: Σ Quant×Price = Total.
function independentEvidence({ raw, mapping, result }) {
  const books = mapping.books || {};
  const groupOf = new Map((raw.items_raw || []).map((r) => [String(r.Seq), String(r.Group1 == null ? "" : r.Group1)]));
  const linesBy = new Map();
  for (const l of raw.invoice_lines_changed || []) {
    const k = String(l.BillSeq);
    if (!linesBy.has(k)) linesBy.set(k, []);
    linesBy.get(k).push(l);
  }
  const recount = new Map();
  let headsChecked = 0, headsMatched = 0;
  const mismatchedHeads = [];
  for (const h of raw.invoice_heads_raw || []) {
    const info = books[`${Number(h.Kind)}:${Number(h.Book)}`];
    if (!info || (info.kind !== "sale" && info.kind !== "sale_return")) continue;
    const day = String(h.Date || "").slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day < result.fromDay || day > result.toDay) continue;
    const posted = !/^(true|1|-1)$/i.test(String(h.UnPosted == null ? "" : h.UnPosted).trim());
    const ls = linesBy.get(String(h.Seq)) || [];
    let gross = 0;
    for (const l of ls) {
      gross += Number(l.Quant || 0) * Number(l.Price || 0);
      if (!posted) continue;
      const k = [day.slice(0, 7), groupOf.get(String(l.Mat)) || "", info.channel, info.kind].join("|");
      recount.set(k, (recount.get(k) || 0) + Number(l.Quant || 0));
    }
    headsChecked += 1;
    if (Math.abs(gross - Number(h.Total || 0)) <= 0.011) headsMatched += 1;
    else if (mismatchedHeads.length < 20) mismatchedHeads.push({ number: String(h.Num), day, book: `${h.Kind}:${h.Book}`, linesGross: round(gross), total: round(Number(h.Total || 0)) });
  }
  const facts = new Map();
  for (const r of groupMonths(result)) facts.set([r.month, r.groupId || "", r.channel, r.kind].join("|"), r.qty);
  const keys = new Set([...recount.keys(), ...facts.keys()]);
  const diffs = [];
  for (const k of keys) {
    const a = round(recount.get(k) || 0), b = round(facts.get(k) || 0);
    if (Math.abs(a - b) > 0.0005) diffs.push({ key: k, independent: a, facts: b });
  }
  return {
    quantityBasis: { headsChecked, headsMatched, rule: "sum(Quant*Price) = Total ⇒ Quant in unit1 with Price per unit1", mismatchedHeads },
    recount: { cells: keys.size, diffs: diffs.length, firstDiffs: diffs.slice(0, 20) }
  };
}

function round(x) { return Math.round(Number(x) * 1000) / 1000; }

async function publish(rpc, result) {
  const sent = { items: 0, daysChanged: 0, daysUnchanged: 0, facts: 0 };
  const start = await rpc("control_ingest_batch", { p_kind: "sales_pass", p_batch: { phase: "start", observedAt: result.observedAt, snapshotAt: result.snapshotAt, fromDay: result.fromDay, toDay: result.toDay } });
  const passId = start && start.passId;
  if (!passId) throw new Error("sales_pass start returned no passId");
  for (let i = 0; i < result.items.length; i += ITEMS_CHUNK) {
    const part = result.items.slice(i, i + ITEMS_CHUNK);
    await rpc("control_ingest_batch", { p_kind: "sales_items", p_batch: { observedAt: result.observedAt, items: part } });
    sent.items += part.length;
  }
  const pulled = await rpc("control_ingest_batch", { p_kind: "sales_days_pull", p_batch: { fromDay: result.fromDay, toDay: result.toDay } });
  const stored = new Map(((pulled && pulled.days) || []).map((d) => [String(d.day), String(d.digest)]));
  for (const d of result.days) {
    if (stored.get(d.day) === d.digest) { sent.daysUnchanged += 1; continue; }
    if (d.facts.length > MAX_FACTS_PER_DAY) throw new Error(`day ${d.day}: ${d.facts.length} facts exceeds ${MAX_FACTS_PER_DAY}`);
    await rpc("control_ingest_batch", { p_kind: "sales_day", p_batch: { observedAt: result.observedAt, passId, day: d.day, digest: d.digest, facts: d.facts } });
    sent.daysChanged += 1;
    sent.facts += d.facts.length;
  }
  await rpc("control_ingest_batch", {
    p_kind: "sales_pass",
    p_batch: {
      phase: "finish", passId, complete: true, factCount: result.factCount, daysChanged: sent.daysChanged,
      coverage: result.coverage, problems: result.problems.length, warnings: result.warnings.slice(0, 50)
    }
  });
  return { passId, ...sent };
}

async function main(argv, { rpcFactory, now } = {}) {
  const a = parseArgs(argv);
  if (!a.snapshot || !a.out || !a.identity) throw new Error("usage: --snapshot <dir> --identity <identity-approved.json> --out <dir> [--from-day YYYY-MM-DD] [--state-dir dir] [--apply]");
  const { loadSnapshot } = require("./edari-shadow-sync");
  const nowIso = a.now || (now ? new Date(now).toISOString() : new Date().toISOString());
  const { manifest, raw, runQuery } = loadSnapshot(a.snapshot, { now: Date.parse(nowIso) });
  const mapping = readJson(a.mapping || activeMappingFile());
  const identity = readJson(a.identity);
  const identityRows = Array.isArray(identity) ? identity : identity.rows || [];
  const keyByItemId = await itemKeysFromSnapshot({ runQuery, mapping, identityRows, links: a.links ? readJson(a.links) : null, year: registeredYear(manifest.alias), raw });
  const fromDay = floorDay(registeredYear(manifest.alias), a["from-day"] || DEFAULT_FROM_DAY);
  const result = buildSalesAnalytics({ raw, manifest, mapping, keyByItemId, fromDay, nowIso, snapshotAt: manifest.finishedAt });

  fs.mkdirSync(a.out, { recursive: true });
  const evidence = independentEvidence({ raw, mapping, result });
  const summary = {
    schema: result.schema, nowIso, snapshotAt: result.snapshotAt, fromDay: result.fromDay, toDay: result.toDay,
    ok: result.ok, complete: result.complete, factCount: result.factCount, days: result.days.length,
    daysWithFacts: result.days.filter((d) => d.facts.length).length, items: result.items.length,
    unitStatus: countBy(result.items, (i) => i.unitStatus), unclassifiedItems: result.items.filter((i) => !i.groupId).length,
    coverage: result.coverage, problems: result.problems, warnings: result.warnings,
    evidence: { quantityBasis: { headsChecked: evidence.quantityBasis.headsChecked, headsMatched: evidence.quantityBasis.headsMatched }, recountDiffs: evidence.recount.diffs },
    applied: false
  };
  writeAtomic(path.join(a.out, "items.json"), result.items);
  writeAtomic(path.join(a.out, "group-months.json"), groupMonths(result));
  writeAtomic(path.join(a.out, "daily-unit-totals.json"), dailyUnitTotals(result));
  writeAtomic(path.join(a.out, "evidence.json"), evidence);

  if (a.apply) {
    if (!a["state-dir"]) throw new Error("--apply needs --state-dir");
    const flag = path.join(a["state-dir"], "sales-analytics-apply-enabled.flag");
    if (!fs.existsSync(flag) || process.env.OZK_SALES_ANALYTICS_APPLY !== "1") throw new Error(`apply disabled: needs ${flag} and OZK_SALES_ANALYTICS_APPLY=1`);
    if (!result.ok) throw new Error(`refused: ${JSON.stringify(result.problems).slice(0, 300)}`);
    if (evidence.recount.diffs) throw new Error(`refused: independent recount differs in ${evidence.recount.diffs} cell(s)`);
    const rpc = rpcFactory ? await rpcFactory() : await require("./worker-rpc").supabaseRpcFromEnv(process.env, globalThis.fetch, require("./worker-rpc").RPC_TIMEOUT_MS);
    summary.sent = await publish(rpc, result);
    summary.applied = true;
  }
  writeAtomic(path.join(a.out, "summary.json"), summary);
  return summary;
}

function countBy(list, fn) {
  const out = {};
  for (const x of list) { const k = fn(x); out[k] = (out[k] || 0) + 1; }
  return out;
}

if (require.main === module) {
  require("./worker-rpc").thenEndSessions(main(process.argv.slice(2))).then(
    (s) => { console.log(JSON.stringify({ ok: s.ok, complete: s.complete, fromDay: s.fromDay, toDay: s.toDay, factCount: s.factCount, items: s.items, problems: s.problems.length, recountDiffs: s.evidence.recountDiffs, applied: s.applied, sent: s.sent || null })); },
    (e) => { console.error(`edari-sales-analytics: ${require("./worker-rpc").describeError(e)}`); process.exit(1); }
  );
}

module.exports = { parseArgs, main, publish, groupMonths, dailyUnitTotals, independentEvidence, itemKeysFromSnapshot, DEFAULT_FROM_DAY };
