"use strict";
// Verification tool only (OZK2026, owner-approved checks): renders local screenshots; never committed data, never publishes.
// Real-data UI check for the owner page «تحليل المبيعات» on OZK2026 (read only, nothing published).
//   node scripts/sales-analytics-real-data-ui.cjs --code <tobacco-web copy> --snapshot <full Edari snapshot dir> \
//        --identity <identity-approved.json> --out <dir> [--puppeteer <path to puppeteer-core>] [--edge <msedge.exe>]
// Builds the same daily facts as the worker (buildSalesAnalytics + approved identity keys), serves the real
// page files from --code on 127.0.0.1, replaces only window.tobaccoData.controlRpc with an in-page stand-in that
// answers control_sales_analytics_meta/_facts from those facts (same shape as migration 58), then renders:
// Windows 1366 light/dark, iPhone 390 light/dark, group drill-down. Writes PNGs + ui-dump.json (KPI cards,
// top table rows, group totals per month) to --out. The page is served on loopback only; no network, no Supabase.
const fs = require("fs");
const path = require("path");
const http = require("http");

function args(argv) {
  const a = {};
  for (let i = 0; i < argv.length; i += 2) a[argv[i].replace(/^--/, "")] = argv[i + 1];
  return a;
}

function buildData({ code, raw, manifest, keyByItemId, stockRows }) {
  const { buildSalesAnalytics } = require(path.join(code, "accounting-provider/workers/sales-analytics-canonical"));
  const mapping = JSON.parse(fs.readFileSync(path.join(code, "accounting-provider/config/edari-odbc.mapping.json"), "utf8"));
  const result = buildSalesAnalytics({ raw, manifest, mapping, keyByItemId, fromDay: "2026-01-01", nowIso: manifest.finishedAt, snapshotAt: manifest.finishedAt });
  if (!result.ok) throw new Error("build not ok: " + JSON.stringify(result.problems).slice(0, 300));
  const facts = [];
  const unposted = [];
  for (const d of result.days) for (const f of d.facts) {
    const row = [f.day, f.itemKey, f.channel, f.kind, f.qty, f.bonusQty, f.zeroPriceQty, f.lines, f.docs];
    (f.posted ? facts : unposted).push(row);
  }
  const meta = {
    lastPass: { passId: 1, observedAt: result.observedAt, snapshotAt: result.snapshotAt, fromDay: result.fromDay, toDay: result.toDay, finishedAt: result.observedAt,
      factCount: result.factCount, daysChanged: result.days.length, problems: 0, coverage: result.coverage, warnings: result.warnings.slice(0, 50) },
    runningPass: null,
    coveredDays: { from: result.fromDay, to: result.toDay, count: result.days.length },
    items: result.items.map((i) => ({ itemKey: i.itemKey, code: i.itemCode, name: i.itemName, groupId: i.groupId, groupName: i.groupName,
      unit1Name: i.unit1Name, unit2Name: i.unit2Name, unit2Factor: i.unit2Factor, unitStatus: i.unitStatus })),
    unitHistory: [],
    stock: { createdAt: manifest.finishedAt, reportDate: result.toDay, provider: "edari", items: stockRows.map((r) => ({ k: r.item_guid, q: r.stock_qty })) }
  };
  return { meta, facts, unposted, covered: { from: result.fromDay, to: result.toDay }, today: result.toDay };
}

async function snapshotData({ code, snapshot, identity }) {
  const { loadSnapshot } = require(path.join(code, "accounting-provider/workers/edari-shadow-sync"));
  const mapping = JSON.parse(fs.readFileSync(path.join(code, "accounting-provider/config/edari-odbc.mapping.json"), "utf8"));
  const manifest0 = JSON.parse(fs.readFileSync(path.join(snapshot, "manifest.json"), "utf8"));
  const { manifest, raw, runQuery } = loadSnapshot(snapshot, { now: Date.parse(manifest0.finishedAt) });
  const { createEdariOdbcAdapter } = require(path.join(code, "accounting-provider/adapters/edari-odbc/adapter"));
  const { buildEdariNativeStockRows } = require(path.join(code, "accounting-provider/lib/edari-stock-rows"));
  const { validateMap } = require(path.join(code, "accounting-provider/lib/identity-map"));
  const idj = JSON.parse(fs.readFileSync(identity, "utf8").replace(/^\uFEFF/, ""));
  const adapter = createEdariOdbcAdapter({ runQuery, mapping });
  const stock = buildEdariNativeStockRows({ edariItems: await adapter.getItems(), edariStock: await adapter.getStock(), ameenItems: [],
    mapResult: validateMap(Array.isArray(idj) ? idj : idj.rows || []), excludedStores: mapping.stockExcludedStores });
  if (!stock.ok) throw new Error("stock keys: " + JSON.stringify(stock.problems).slice(0, 300));
  return buildData({ code, raw, manifest, keyByItemId: stock.keyByItemId, stockRows: stock.rows });
}

function stubSource(data) {
  // Runs in the page. Same aggregation contract as control_sales_analytics_facts (posted only; unposted apart).
  return `(() => {
    const D = ${JSON.stringify(data)};
    const dayList = (from, to) => { const out = []; for (let t = new Date(from + "T00:00:00Z"); t.toISOString().slice(0, 10) <= to; t.setUTCDate(t.getUTCDate() + 1)) out.push(t.toISOString().slice(0, 10)); return out; };
    window.__calls = [];
    window.tobaccoData = { async controlRpc(name, p) {
      window.__calls.push(name);
      if (name === "control_sales_analytics_meta") return JSON.parse(JSON.stringify(D.meta));
      if (name !== "control_sales_analytics_facts") throw new Error("unexpected " + name);
      const days = dayList(p.p_from, p.p_to);
      const missing = days.filter((d) => d < D.covered.from || d > D.covered.to);
      const per = (d) => p.p_grain === "month" ? d.slice(0, 7) : p.p_grain === "day" ? d : "";
      const agg = new Map();
      for (const f of D.facts) {
        if (f[0] < p.p_from || f[0] > p.p_to) continue;
        const k = [per(f[0]), f[1], f[2], f[3]].join("|");
        const r = agg.get(k) || [per(f[0]), f[1], f[2], f[3], 0, 0, 0, 0, 0];
        for (let i = 4; i < 9; i++) r[i] += f[i];
        agg.set(k, r);
      }
      const up = D.unposted.filter((f) => f[0] >= p.p_from && f[0] <= p.p_to);
      return { from: p.p_from, to: p.p_to, grain: p.p_grain, days: days.length, coveredDays: days.length - missing.length, missingDays: missing,
        rowCount: agg.size, truncated: false, rows: [...agg.values()].sort((a, b) => (a[0] + a[1] + a[2] + a[3]).localeCompare(b[0] + b[1] + b[2] + b[3])),
        unposted: { lines: up.reduce((a, f) => a + f[7], 0), qty: up.reduce((a, f) => a + f[4], 0) } };
    } };
  })();`;
}

async function render({ code, data, out, puppeteerPath, edge }) {
  fs.mkdirSync(out, { recursive: true });
  const files = {
    "/src/styles.css": "text/css", "/src/sales-analytics.css": "text/css",
    "/src/sales-analytics.js": "application/javascript", "/src/sales-analytics-view.js": "application/javascript",
    "/public/vendor/echarts-6.1.0/echarts.min.js": "application/javascript"
  };
  const page0 = `<!doctype html><html dir="rtl" lang="ar"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover"><link rel="icon" href="data:,">
<link rel="stylesheet" href="/src/styles.css"><link rel="stylesheet" href="/src/sales-analytics.css"><title>تحليل المبيعات</title></head><body><div id="app"></div></body></html>`;
  const server = http.createServer((req, res) => {
    const p = String(req.url || "/").split("?")[0];
    if (files[p]) { res.writeHead(200, { "Content-Type": files[p] + "; charset=utf-8" }); return res.end(fs.readFileSync(path.join(code, p))); }
    if (p === "/stub.js") { res.writeHead(200, { "Content-Type": "application/javascript; charset=utf-8" }); return res.end(stubSource(data)); }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" }); return res.end(page0);
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const origin = "http://127.0.0.1:" + server.address().port;
  let browser;
  if (puppeteerPath) browser = await require(puppeteerPath).launch({ executablePath: edge, headless: true, args: ["--no-first-run"] });
  else browser = await require("playwright").chromium.launch();
  const isPw = !puppeteerPath;
  const dump = { shots: [], errors: [] };
  async function open(name, width, height, theme, mobile) {
    const page = isPw ? await browser.newPage({ viewport: { width, height }, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile })
      : await browser.newPage();
    if (!isPw) await page.setViewport({ width, height, deviceScaleFactor: 2, isMobile: mobile, hasTouch: mobile });
    page.on("pageerror", (e) => dump.errors.push(name + ": " + String(e)));
    page.on("request", (r) => { const u = r.url(); if (!u.startsWith(origin) && !u.startsWith("data:")) dump.errors.push(name + ": external request " + u); });
    await page.goto(origin + "/");
    await page.evaluate((theme) => {
      document.documentElement.dataset.theme = theme;
      window.state = { session: { id: "owner" }, route: "salesAnalytics", darkMode: theme === "dark" };
      window.app = document.getElementById("app");
      window.shell = (html) => '<div class="app-shell route-' + window.state.route + '"><aside class="sidebar"><nav><button class="nav-link">الرئيسية</button><button class="nav-link">مركز الرقابة</button></nav></aside><main class="main">' + html + "</main></div>";
      window.render = () => { window.app.innerHTML = window.shell("<p>-</p>"); };
      window.allowedRoutes = new Set(); window.setRoute = (r) => { window.state.route = r; window.render(); };
      window.applyTheme = () => {}; window.ozkCanAccessRoute = () => true;
      window.XLSX = { utils: { aoa_to_sheet: (a) => ({ a }), book_new: () => ({ s: [] }), book_append_sheet: (b, s, n) => b.s.push([n, s]) }, writeFile: (b, n) => { window.__export = { n, rows: b.s[0][1].a.length }; } };
    }, theme);
    await page.addScriptTag({ url: "/stub.js" });
    await page.addScriptTag({ url: "/src/sales-analytics.js" });
    await page.addScriptTag({ url: "/src/sales-analytics-view.js" });
    await page.waitForSelector(".sa-kpis", { timeout: 60000 });
    await page.waitForFunction(() => document.querySelectorAll("[data-sa-chart] canvas").length >= document.querySelectorAll("[data-sa-chart]").length && document.querySelectorAll("[data-sa-chart]").length > 0, { timeout: 60000 });
    await new Promise((r) => setTimeout(r, 1500));
    const info = await page.evaluate(() => ({
      overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      kpis: [...document.querySelectorAll(".sa-kpis > *")].map((e) => e.textContent.replace(/\s+/g, " ").trim()),
      rows: [...document.querySelectorAll(".sa-table-panel .sa-table tbody tr")].slice(0, 12).map((r) => r.textContent.replace(/\s+/g, " ").trim()),
      bad: ["NaN", "undefined", "Infinity", "[object Object]"].filter((b) => document.getElementById("app").textContent.includes(b)),
      calls: window.__calls.slice()
    }));
    const file = path.join(out, "sales-analytics-real-" + name + ".png");
    await page.screenshot({ path: file, fullPage: true });
    dump.shots.push({ name, width, theme, file, ...info });
    return page;
  }
  try {
    await (await open("windows-light", 1366, 900, "light", false)).close();
    const dark = await open("windows-dark", 1366, 900, "dark", false);
    // drill-down into the first group of the table, then export.
    const clicked = await dark.evaluate(() => { const b = document.querySelector(".sa-table-panel .sa-table tbody tr [data-sa-drill], .sa-table-panel .sa-table tbody tr button, .sa-table-panel .sa-table tbody tr"); if (b) { b.click(); return true; } return false; });
    if (clicked) {
      await new Promise((r) => setTimeout(r, 2500));
      await dark.screenshot({ path: path.join(out, "sales-analytics-real-drilldown-dark.png"), fullPage: true });
      dump.drill = await dark.evaluate(() => [...document.querySelectorAll(".sa-table-panel .sa-table tbody tr")].slice(0, 12).map((r) => r.textContent.replace(/\s+/g, " ").trim()));
    }
    await dark.close();
    await (await open("iphone-light", 390, 844, "light", true)).close();
    await (await open("iphone-dark", 390, 844, "dark", true)).close();
  } finally {
    await browser.close();
    server.close();
  }
  fs.writeFileSync(path.join(out, "ui-dump.json"), JSON.stringify(dump, null, 1));
  return dump;
}

async function main() {
  const a = args(process.argv.slice(2));
  if (!a.code || !a.out || (!a.snapshot && !a.fixture)) throw new Error("usage: --code <dir> --snapshot <dir> --identity <file> --out <dir> [--puppeteer <dir> --edge <exe>]");
  const data = a.fixture ? JSON.parse(fs.readFileSync(a.fixture, "utf8")) : await snapshotData({ code: a.code, snapshot: a.snapshot, identity: a.identity });
  const dump = await render({ code: a.code, data, out: a.out, puppeteerPath: a.puppeteer, edge: a.edge });
  console.log(JSON.stringify({ shots: dump.shots.map((s) => ({ name: s.name, overflow: s.overflow, bad: s.bad, kpis: s.kpis.length, rows: s.rows.length })), errors: dump.errors }));
}

if (require.main === module) main().catch((e) => { console.error("real-data-ui: " + e.message); process.exit(1); });
module.exports = { buildData, stubSource, render };
