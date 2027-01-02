// مراقب إعدادات الإداري (طلب عمر 2026-12-15): السعر الأساسي، السعر اليومي، «آخر سعر» — بيانات وهمية فقط.
import "./helpers/as-of-2026.cjs";
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
const { evaluateEdariSettings, readFailureAlert } = require("../lib/edari-settings-guard.js");
const WORKER = fileURLToPath(new URL("../workers/edari-settings-guard.js", import.meta.url));

const NOW = "2026-12-15T19:00:00.000Z";
const ldefs = (b106) => { const b = Buffer.alloc(3847); b[106] = b106; return b.toString("base64"); };
const BASE = { Seq: 2, Curr: 2, Date: null, Equal: 1 / 15500 };
const USD = { Seq: 1, Curr: 0, Date: null, Equal: 1 };
const day = (seq, date, rate) => ({ Seq: seq, Curr: 2, Date: `${date}T00:00:00+03:00`, Equal: 1 / rate });
const USERS = [{ Seq: 1, Username: "مدير", LDefs: ldefs(0) }, { Seq: 2, Username: "خليل", LDefs: ldefs(0) }];
const run = (rates, users = USERS, cfg) => evaluateEdariSettings({ checkedAt: NOW, rates, users }, cfg);
const kinds = (r) => r.alerts.map((a) => a.kind).sort();

test("الوضع السليم: الأساسي 15,500 والأسعار اليومية الطبيعية و«آخر سعر» مطفأ ⇒ بلا تنبيه", () => {
  const r = run([USD, BASE, day(9, "2026-12-14", 15800), day(10, "2026-12-15", 15925)]);
  assert.equal(r.ok, true);
  assert.deepEqual(r.alerts, []);
  assert.equal(r.status.baseSypPerUsd, 15500);
  assert.equal(r.status.latestDaily.sypPerUsd, 15925);
  assert.deepEqual(r.status.users.map((u) => u.lastPrice), [0, 0]);
});

test("تغيير السعر اليومي الطبيعي لا يُنبّه أبداً (لا تقييد للتغيير اليومي)", () => {
  for (const rate of [12000, 15000, 16500, 18000]) {
    const r = run([BASE, day(9, "2026-12-14", 15925), day(10, "2026-12-15", rate)], USERS, { maxJumpPct: 25 });
    assert.equal(r.ok, true, `rate ${rate}`);
  }
});

test("تغيّر السعر الأساسي ⇒ تنبيه حرج بالقيمتين ومفتاح يتبع القيمة", () => {
  const r = run([{ ...BASE, Equal: 1 / 15925 }]);
  assert.deepEqual(kinds(r), ["base_rate_changed"]);
  assert.match(r.alerts[0].message, /15,925/);
  assert.match(r.alerts[0].message, /15,500/);
  assert.match(r.alerts[0].dedupeKey, /^edari-guard:base:2:/);
  assert.equal(r.ok, false);
});

test("الأساسي مفقود أو مكرر أو صفر ⇒ تنبيه", () => {
  assert.deepEqual(kinds(run([USD])), ["base_rate_missing"]);
  assert.deepEqual(kinds(run([BASE, { ...BASE, Seq: 3 }])), ["base_rate_missing"]);
  assert.deepEqual(kinds(run([{ ...BASE, Equal: 0 }])), ["base_rate_changed"]);
});

test("حادثة 15/12: سعر يومي = 1 ⇒ تنبيه خارج الحدود، وتصحيحه بعدها لا يُعدّ قفزة", () => {
  const bad = run([BASE, day(9, "2026-12-14", 15800), { Seq: 10, Curr: 2, Date: "2026-12-15T00:00:00+03:00", Equal: 1 }]);
  assert.deepEqual(kinds(bad), ["daily_rate_out_of_range"]);
  assert.equal(bad.alerts[0].dedupeKey, "edari-guard:daily:10:1");
  const fixed = run([BASE, { Seq: 9, Curr: 2, Date: "2026-12-14T00:00:00+03:00", Equal: 1 }, day(10, "2026-12-15", 15925)]);
  assert.deepEqual(kinds(fixed), ["daily_rate_out_of_range"]); // صف 14/12 الخاطئ وحده
  assert.equal(fixed.alerts[0].dedupeKey, "edari-guard:daily:9:1");
});

test("خارج الحدود من الجهتين، وقفزة أكبر من 25% ⇒ تنبيه؛ الحدود قابلة للضبط", () => {
  assert.deepEqual(kinds(run([BASE, day(10, "2026-12-15", 9500)])), ["daily_rate_out_of_range"]);
  assert.deepEqual(kinds(run([BASE, day(10, "2026-12-15", 31000)])), ["daily_rate_out_of_range"]);
  assert.deepEqual(kinds(run([BASE, day(9, "2026-12-14", 15000), day(10, "2026-12-15", 25000)])), ["daily_rate_jump"]);
  assert.equal(run([BASE, day(10, "2026-12-15", 31000)], USERS, { dailyMax: 40000, maxJumpPct: 150 }).ok, true);
});

test("الصفوف اليومية القديمة لا تُفحص (آخر 3 أيام فقط)", () => {
  assert.equal(run([BASE, { Seq: 5, Curr: 2, Date: "2026-12-01T00:00:00+03:00", Equal: 1 }, day(10, "2026-12-15", 15925)]).ok, true);
});

test("أسعار الدولار وغيرها من العملات لا تؤثر", () => {
  assert.equal(run([BASE, USD, { Seq: 7, Curr: 0, Date: "2026-12-15T00:00:00+03:00", Equal: 1 }]).ok, true);
});

test("«آخر سعر» مفعّل لمستخدم ⇒ تنبيه باسمه وحده، والبايت 106 بالضبط", () => {
  const users = [{ Seq: 1, Username: "مدير", LDefs: ldefs(0) }, { Seq: 2, Username: "خليل", LDefs: ldefs(1) }];
  const r = run([BASE], users);
  assert.deepEqual(kinds(r), ["last_price_enabled"]);
  assert.match(r.alerts[0].message, /خليل/);
  assert.equal(r.alerts[0].dedupeKey, "edari-guard:lastprice:2");
  const other = Buffer.alloc(3847); other[105] = 1; other[107] = 1;
  assert.equal(run([BASE], [{ Seq: 1, Username: "مدير", LDefs: other.toString("base64") }]).ok, true);
});

test("إعدادات مستخدم لا تُقرأ أو لا مستخدمين ⇒ تنبيه بدل الصمت", () => {
  assert.deepEqual(kinds(run([BASE], [{ Seq: 1, Username: "مدير", LDefs: null }])), ["user_settings_unreadable"]);
  assert.deepEqual(kinds(run([BASE], [{ Seq: 1, Username: "مدير", LDefs: Buffer.alloc(50).toString("base64") }])), ["user_settings_unreadable"]);
  assert.deepEqual(kinds(run([BASE], [])), ["users_unreadable"]);
});

test("لا يقرأ ولا يعيد أي كلمة سر، والإعداد الخاطئ يُرفض", () => {
  const r = run([BASE], [{ Seq: 1, Username: "مدير", LDefs: ldefs(0), Password: "secret" }]);
  assert.doesNotMatch(JSON.stringify(r), /secret/);
  assert.throws(() => run([BASE], USERS, { dailyMin: 30000, dailyMax: 10000 }), /bad daily bounds/);
  assert.throws(() => run([BASE], USERS, { baseSypPerUsd: "x" }), /bad config/);
});

test("فشل القراءة ⇒ تنبيه واحد بالساعة", () => {
  const a = readFailureAlert("Unable to connect\nto server");
  assert.equal(a.kind, "read_failed");
  assert.equal(a.dedupeMinutes, 60);
  assert.match(a.message, /Unable to connect to server/);
});

test("العامل يكتب النتيجة UTF-8 إلى --out", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "guard-"));
  const input = path.join(dir, "in.json"), out = path.join(dir, "out.json");
  fs.writeFileSync(input, "﻿" + JSON.stringify({ checkedAt: NOW, rates: [{ ...BASE, Equal: 1 / 15925 }], users: USERS }));
  const p = spawnSync(process.execPath, [WORKER, "--input", input, "--out", out]);
  assert.equal(p.status, 0, String(p.stderr));
  const r = JSON.parse(fs.readFileSync(out, "utf8"));
  assert.deepEqual(r.alerts.map((a) => a.kind), ["base_rate_changed"]);
  const f = spawnSync(process.execPath, [WORKER, "--read-failure", "boom", "--out", out]);
  assert.equal(f.status, 0);
  assert.equal(JSON.parse(fs.readFileSync(out, "utf8")).alerts[0].kind, "read_failed");
  assert.notEqual(spawnSync(process.execPath, [WORKER, "--input", input]).status, 0);
});

// الليرة الجديدة في شركة 2027: سعر يومي بكسر فوق الأساسي، بالخريطة المعتمدة نفسها وبالقارئين (الإيصال التلقائي وA4).
test("2027: سعر يومي بكسر (143.25) يُقرأ كاملاً في الإيصال وA4 وبلا تنبيه، ويوم إضافته نفسه لا يعتمده الإيصال", () => {
  const map = require("../config/edari-odbc.mapping-2027.json");
  const { fileSypPerUsd } = require("../lib/edari-syp-rate.js");
  const { edariSypPerUsd } = require("../../tools/manual-a4-print/lib/edari-source.js");
  const { sypFromPricedItems } = require("../../tools/manual-a4-print/lib/syp-view.js");
  const rows = [{ Seq: 1, Curr: 1, Date: null, Equal: 1 / 142.5 }, { Seq: 2, Curr: 1, Date: "2027-01-02T00:00:00+03:00", Equal: 1 / 143.25 }];
  const auto = (day) => fileSypPerUsd(rows, day, { sypCurrCodes: ["1"], ...map.print.retailSypRate });
  assert.equal(auto("2027-01-03").rate, 143.25);
  assert.equal(auto("2027-01-02"), null);
  // السعر الأساسي وحده (142.50 «بداية التعامل») يكفي من أول يوم بيع، بلا سعر مؤرَّخ.
  assert.equal(fileSypPerUsd(rows.slice(0, 1), "2027-01-02", { sypCurrCodes: ["1"], ...map.print.retailSypRate }).rate, 142.5);
  assert.equal(edariSypPerUsd(rows, "2027-01-03", map), 143.25);
  assert.deepEqual(evaluateEdariSettings({ checkedAt: "2027-01-03T09:00:00Z", rates: rows, users: [] }, map.settingsGuard).alerts.filter((a) => /rate|base|daily/i.test(a.kind)), []);
  const a4 = sypFromPricedItems({ total: 30.5, discount: 0, extra: 0 }, [{ name: "مادة", unit: "كروز", qty: 2, unitPrice: 7.3, lineTotal: 14.6 }, { name: "مادة", unit: "كروز", qty: 1, unitPrice: 15.9, lineTotal: 15.9 }], 143.25, null);
  assert.deepEqual([a4.items.map((i) => i.lineTotal), a4.total], [[2091, 2278], 4369]);
});
