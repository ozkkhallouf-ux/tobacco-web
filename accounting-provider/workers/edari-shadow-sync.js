"use strict";
// عامل الظل للإداري: يقرأ لقطة JSON كتبها tools/edari-read/edari-snapshot.ps1، ويقارنها
// بقراءة الأمين نفسه (AmnDb002، قراءة فقط، على الجهاز: workers/edari-shadow-run.js)، ثم:
//   * إن كان المجال في وضع shadow=edari (قرار المالك في accounting_provider_modes):
//     يسجّل النتيجة عبر accounting_shadow_record_run وحدها.
//   * وإلا: تشغيل تجريبي محلي (dry_run) يرجع التقرير ولا يتصل بأي شيء.
// لا يكتب على الأمين ولا على الإداري ولا على جداول الموقع، ولا يغيّر المصدر النشط لأي مجال.
//
// المدخلات المحقونة (لا مفاتيح هنا):
//   snapshotDir  مجلد اللقطة (manifest.json + <query>.json)
//   ameen        { getItems(), getStock(), getBalances() } بمعرّفات الأمين (GUID)، من قراءة الأمين المباشرة.
//                getItems: wholesale/retail = سعر الوحدة الأولى (القطعة) كما في لائحة الأسعار — نفس ما يُكتب
//                في SellPrN (price-write-plan: unit1 = sale_price). getBalances: أرصدة الأطراف (زبائن/موردون) وحدها.
//   mapResult    ناتج identity-map.validateMap
//   modes        أوضاع المجالات (domain-modes)، وedariAccess لـvalidateModes
//   rpc(name,args) Supabase REST بحساب العامل — يُنادى فقط في وضع shadow

const fs = require("fs");
const path = require("path");
const { createEdariOdbcAdapter } = require("../adapters/edari-odbc/adapter");
const { runQueryFromRaw } = require("../adapters/edari-odbc/normalize");
const { validateModes, workerRole } = require("../lib/domain-modes");
const { resolve } = require("../lib/identity-map");
const { attachChart } = require("../lib/fiscal-year");
const { MONEY_TOLERANCE, QTY_TOLERANCE, FIELDS, compareKeyed, summarize } = require("../lib/comparator");

const SAMPLE_LIMIT = 50;
const MAX_SNAPSHOT_AGE_MS = 30 * 60 * 1000;

function loadSnapshot(dir, { now = Date.now() } = {}) {
  const manifest = JSON.parse(fs.readFileSync(path.join(dir, "manifest.json"), "utf8"));
  if (manifest.schema !== "ozk.edari-snapshot.v1") throw new Error("snapshot: unknown schema");
  const finished = Date.parse(manifest.finishedAt || "");
  if (!Number.isFinite(finished)) throw new Error("snapshot: unfinished (no finishedAt)");
  if (now - finished > MAX_SNAPSHOT_AGE_MS) throw new Error("snapshot: stale");
  const raw = {};
  for (const name of Object.keys(manifest.queries || {})) {
    if (!/^[a-z_]{1,40}$/.test(name)) throw new Error(`snapshot: bad query name ${name}`);
    raw[name] = JSON.parse(fs.readFileSync(path.join(dir, `${name}.json`), "utf8"));
  }
  attachChart(raw, manifest.alias);
  return { manifest, raw, runQuery: runQueryFromRaw(raw) };
}

const near = (a, b, tol) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol;

// أساس المقارنة سعر الوحدة الأولى: SellPrN في الإداري سعر القطعة، وunit2 تُرجعه القراءة null دائماً
// (normalize.prices)، فالمقارنة بـunit2 كانت تقارن null بـnull وتُسقط الجملة والمفرق كلياً.
async function edariItemRecords(adapter, levels) {
  const items = await adapter.getItems();
  const prices = await adapter.getPrices();
  const priceAt = (itemId, level) => {
    if (level === null) return null;
    const p = prices.find((x) => x.itemId === itemId && x.level === level);
    return p ? p.unit1 : null;
  };
  const m = new Map();
  for (const it of items) {
    const u2 = it.units.find((u, i) => i === 1);
    m.set(it.itemId, { unit2Factor: u2 ? u2.factor : null, wholesale: priceAt(it.itemId, levels.wholesale), retail: priceAt(it.itemId, levels.retail) });
  }
  return m;
}

// المخزون مفتاحه مركّب (مادة|مستودع)، فيُترجم كل جزء عبر identity_map.
// عدة مستودعات في الأمين قد تُربط بمستودع إداري واحد (many_to_one، مثل الأمانة والمشترك ⇒ 4):
// تُجمع كميات الأمين لكل مفتاح إداري أولاً، ثم يُقارن المجموع مرة واحدة.
function compareStock(ameenRows, edariRows, mapResult) {
  const diffs = [];
  const shadow = new Map(edariRows.map((r) => [`${r.itemId.toLowerCase()}|${r.storeId.toLowerCase()}`, r]));
  const grouped = new Map(); // key → { qty, ids: [] }
  for (const r of ameenRows) {
    let key;
    try {
      key = `${resolve(mapResult, "item", r.itemId).toLowerCase()}|${resolve(mapResult, "store", r.storeId).toLowerCase()}`;
    } catch (err) {
      diffs.push({ entity: "stock", id: `${r.itemId}|${r.storeId}`, kind: "unmapped", detail: err.code || err.message });
      continue;
    }
    const g = grouped.get(key) || { qty: 0, ids: [] };
    g.qty += Number(r.qty) || 0;
    g.ids.push(`${r.itemId}|${r.storeId}`);
    grouped.set(key, g);
  }
  const seen = new Set();
  for (const [key, g] of grouped) {
    const id = g.ids.join("+");
    const qty = Math.round(g.qty * 1e6) / 1e6;
    const s = shadow.get(key);
    if (!s) { if (!near(qty, 0, QTY_TOLERANCE)) diffs.push({ entity: "stock", id, shadowId: key, kind: "missing_in_shadow" }); continue; }
    seen.add(key);
    if (!near(qty, Number(s.qty), QTY_TOLERANCE)) diffs.push({ entity: "stock", id, shadowId: key, kind: "value", field: "qty", primary: qty, shadow: s.qty });
  }
  for (const [k, s] of shadow) if (!seen.has(k) && !near(Number(s.qty), 0, QTY_TOLERANCE)) diffs.push({ entity: "stock", shadowId: k, kind: "extra_in_shadow" });
  return diffs;
}

// المقارنة عند نقطة التجميد (قرار المالك 2026-12-10): الأمين مجمّد منذ freezeAt والإداري يتحرك، فالمقارنة المباشرة لا تصل
// صفراً أبداً. الإداري «كما كان» قبل التجميد:
//   * المخزون: stock_by_store_asof (حركات file14n بتاريخ < freezeAt، الصيغة نفسها لـstock_by_store).
//   * الذمم: الرصيد الرسمي الآن − أثر كل سطر قيد محتسب بتاريخ ≥ freezeAt (الرصيد = الافتتاحي + كل أسطر File12n، 385/385).
// حركة مؤرخة قبل التجميد وأُدخلت بعده تظهر فرقاً حقيقياً (لا تُخفى). اللقطة يجب أن تكون -Profile freeze بالتاريخ نفسه.
function assertFreezeSnapshot(manifest, raw, freezeAt) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(freezeAt))) throw new Error("snapshot: bad freezeAt");
  if (manifest.profile !== "freeze") throw new Error("snapshot: freeze comparison needs a -Profile freeze snapshot");
  if (String(manifest.since || "").slice(0, 10) !== freezeAt) throw new Error(`snapshot: freeze date ${String(manifest.since || "").slice(0, 10)} is not ${freezeAt}`);
  if (!Array.isArray(raw.stock_by_store_asof) || !Array.isArray(raw.ledger_raw)) throw new Error("snapshot: freeze queries missing");
}

function stockAsOf(raw) {
  return raw.stock_by_store_asof.map((r) => ({ itemId: String(r.Mat == null ? "" : r.Mat).trim(), storeId: String(r.Mst == null ? "" : r.Mst).trim(), qty: Number(r.Qty) || 0 }));
}

async function balancesAsOf(adapter, freezeAt) {
  const after = new Map();
  for (const e of await adapter.getLedger({ from: freezeAt })) {
    after.set(e.accountId, (after.get(e.accountId) || 0) + (e.debit ? 1 : -1) * Number(e.amountUsd));
  }
  return (await adapter.getBalances()).map((r) => ({ ...r, balance: Math.round((r.balance - (after.get(r.accountId) || 0)) * 1e6) / 1e6 }));
}

// قراءات الإداري للمخزون والأرصدة: الآن، أو «كما كانت» قبل نقطة التجميد.
function edariReads(adapter, raw, freezeAt) {
  if (!freezeAt) return { stock: () => adapter.getStock(), balances: () => adapter.getBalances() };
  return { stock: async () => stockAsOf(raw), balances: () => balancesAsOf(adapter, freezeAt) };
}

// نتيجة مجال واحد: في دور shadow تُسجَّل عبر القاعدة، وإلا فهي تشغيل تجريبي.
async function recordDomain(role, domain, diffs, rpc) {
  const sum = summarize(diffs);
  const entry = { role, total: sum.total, byKind: sum.byKind, sample: diffs.slice(0, SAMPLE_LIMIT) };
  if (role !== "shadow") return { ...entry, status: "dry_run" };
  if (typeof rpc !== "function") throw new Error("rpc required in shadow mode");
  // رفض القاعدة (مثلاً domain_has_no_shadow حين يسبق ملف الأوضاع المحلي قرار Supabase) يخصّ هذا
  // المجال وحده: يُسجَّل سببه ولا يُسقط تسجيل بقية المجالات.
  try {
    entry.runId = await rpc("accounting_shadow_record_run", { p_domain: domain, p_total: sum.total, p_by_kind: sum.byKind, p_sample: entry.sample });
    entry.status = "recorded";
  } catch (err) {
    entry.status = "record_failed";
    entry.error = String((err && (err.code || err.message)) || err).slice(0, 300);
  }
  return entry;
}

async function runEdariShadow({ snapshotDir, mapping, ameen, mapResult, modes, edariAccess, rpc, now, freezeAt = null } = {}) {
  const valid = validateModes(modes, edariAccess);
  const { manifest, raw, runQuery } = loadSnapshot(snapshotDir, now ? { now } : undefined);
  if (freezeAt) assertFreezeSnapshot(manifest, raw, freezeAt);
  const adapter = createEdariOdbcAdapter({ runQuery, mapping });
  const levels = (mapping && mapping.priceLevels) || { wholesale: null, retail: null };
  const report = { snapshot: { startedAt: manifest.startedAt, finishedAt: manifest.finishedAt }, domains: {} };
  if (freezeAt) report.freezeAt = freezeAt;
  const reads = edariReads(adapter, raw, freezeAt);

  const domains = {
    items_prices_read: async () => {
      const primary = new Map((await ameen.getItems()).map((r) => [r.itemId, r]));
      return compareKeyed({ entity: "item", primary, shadow: await edariItemRecords(adapter, levels), mapResult, primaryIsAmeen: true, fields: FIELDS.item });
    },
    stock: async () => compareStock(await ameen.getStock(), await reads.stock(), mapResult),
    receivables: async () => {
      // الأمين يرجع أرصدة الأطراف وحدها، والإداري يرجع كل الحسابات الورقية (صناديق، مصاريف...):
      // نحصر جهة الإداري بالأطراف وإلا صار كل حساب غير طرف extra_in_shadow. الطرف غير المربوط يبقى مكشوفاً.
      const partyIds = new Set((await adapter.getParties()).map((p) => p.partyId));
      const shadow = new Map((await reads.balances()).filter((r) => partyIds.has(r.accountId)).map((r) => [r.accountId, { balance: r.balance }]));
      const primary = new Map((await ameen.getBalances()).map((r) => [r.partyId, r]));
      return compareKeyed({ entity: "party", primary, shadow, mapResult, primaryIsAmeen: true, fields: [{ name: "balance", tol: MONEY_TOLERANCE }] });
    },
  };

  for (const [domain, compute] of Object.entries(domains)) {
    const role = workerRole(valid, domain, "edari");
    // الأسعار بعد التجميد: الموقع هو المرجع ويُكتب على الإداري (prices_write)، ولا لقطة أسعار «كما كانت» في الإداري.
    if (freezeAt && domain === "items_prices_read") { report.domains[domain] = { role, status: "skipped_frozen" }; continue; }
    let diffs;
    try {
      diffs = await compute();
    } catch (err) {
      report.domains[domain] = { role, status: "error", error: err.code || err.message };
      continue;
    }
    report.domains[domain] = await recordDomain(role, domain, diffs, rpc);
  }
  return report;
}

module.exports = { loadSnapshot, compareStock, runEdariShadow, assertFreezeSnapshot, MAX_SNAPSHOT_AGE_MS };
