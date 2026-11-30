// Page-count sweep of the INSTALLED Windows A4 template with FAKE data only.
// No SQL, no Drive, no Telegram, no printer. Writes PDFs only into <outDir>.
// Usage: node sweep-pages.js manual|drive <toolDir> <outDir>
//   manual: <toolDir> = ...\app\tools\manual-a4-print   (renderer from server.js, plain layout)
//   drive : <toolDir> = the drive-invoice-archive worker folder (its renderer, plain + priced layouts)
// Prints: SWEEP <layout> u<units>: <pages for 1..25 items>  and  QTYROW ok|missing
"use strict";
const path = require("path");
const fs = require("fs");
const [kind, toolArg, outArg] = process.argv.slice(2);
const toolDir = path.resolve(toolArg);
const outDir = path.resolve(outArg);
fs.mkdirSync(outDir, { recursive: true });
const template = require(path.join(toolDir, "..", "ameen-autoprint", "invoice-html.js"));
let renderer, paper;
if (kind === "manual") {
  const srv = require(path.join(toolDir, "server.js"));
  renderer = srv.createRenderer(srv.loadConfig());
  paper = require(path.join(toolDir, "lib", "paper.js")).paperFor("A4", { papers: ["A4"] });
} else if (kind === "drive") {
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(path.join(toolDir, "config.json"), "utf8").replace(/^﻿/, "")); } catch (e) { cfg = {}; }
  renderer = require(path.join(toolDir, "lib", "renderer.js")).createRenderer({ browserPath: cfg.browserPath });
  paper = require(path.join(toolDir, "..", "manual-a4-print", "lib", "paper.js")).paperFor("A4", { papers: ["A4"] });
} else {
  console.error("usage: node sweep-pages.js manual|drive <toolDir> <outDir>");
  process.exit(2);
}
const UNITS = ["كرتونة", "شرحة", "علبة"];
function fakeInvoice(n, units) {
  const items = [];
  for (let i = 0; i < n; i++) {
    const qty = i === 1 ? 0.12 : (i % 3) + 1;
    items.push({ name: "TEST ITEM " + (i + 1), qty, unit: UNITS[i % units], unitPrice: 12.5, lineTotal: qty * 12.5 });
  }
  const total = items.reduce((s, it) => s + it.lineTotal, 0);
  return { number: 900000 + n, date: "2026-11-28", customer: "TEST", currency: "USD", total, discount: 0, firstPay: 0, items };
}
(async () => {
  const layouts = kind === "drive" ? [false, true] : [false];
  let qtyOk = true, fontOk = true;
  try {
    for (const priced of layouts) {
      for (const units of [1, 2, 3]) {
        const pages = [];
        for (let n = 1; n <= 25; n++) {
          const html = template.buildInvoiceHtml(fakeInvoice(n, units), { linePrices: priced });
          const m = html.match(/<tr class="totrow">([\s\S]*?)<\/tr>/);
          if (!m || !m[1].includes(UNITS[0]) || /NaN|undefined/.test(m[1])) qtyOk = false;
          const r = await renderer.render(html, paper, path.join(outDir, `sweep-${priced ? "p" : "n"}-${units}-${n}.pdf`));
          if (!r.fontOk) fontOk = false;
          pages.push(r.pages);
        }
        console.log(`SWEEP ${priced ? "priced" : "plain"} u${units}: ${pages.join(",")}`);
      }
    }
  } finally {
    await renderer.close();
  }
  console.log(`QTYROW ${qtyOk ? "ok" : "missing"}`);
  console.log(`FONT ${fontOk ? "ok" : "missing"}`);
})().catch((e) => { console.error("SWEEP_ERROR " + (e && e.message || e)); process.exit(1); });
