// تحليل المبيعات للمالك: لقطة إداري وهمية ← حقائق كميات يومية ← بروتوكول النشر (بقاعدة وهمية في الذاكرة).
// كل الأرقام والأسماء وهمية. لا شبكة ولا إنتاج.
import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const { buildSalesAnalytics, damascusDay, unitStatus } = require("../workers/sales-analytics-canonical.js");
const worker = require("../workers/edari-sales-analytics.js");
const mapping = JSON.parse(fs.readFileSync(new URL("../config/edari-odbc.mapping.json", import.meta.url), "utf8"));

const manifest = { schema: "ozk.edari-snapshot.v1", profile: "full", since: "1900-01-01T00:00:00", finishedAt: "2027-01-03T08:00:00Z" };
const NOW = "2027-01-03T08:05:00.000Z";
const KEYS = { 11: "a1b2c3d4-0000-0000-0000-000000000011", 12: "edari-item:12", 13: "edari-item:13", 14: "edari-item:14" };

// head(Seq, Kind, Book, Date, posted?) ; line(Seq, BillSeq, Mat, Quant, Price, OBonus, OUnt)
const H = (Seq, Kind, Book, Date, extra = {}) => ({ Seq, Num: Seq, Kind, Book, Date, Two: 501, curr: 0, Equa: 1, Total: 0, DisCnt: 0, Discnt2: 0, UnPosted: false, remarks: "", ...extra });
const L = (Seq, BillSeq, Mat, Quant, Price, OBonus = 0, OUnt = 0) => ({ Seq, BillSeq, Mat, Quant, Price, OBonus, OUnt, Mst: 3, Kind: 4, Version: 1 });

function snapshot({ editQty = null, moveReturnTo = null, deleteRetail = false } = {}) {
  const heads = [
    H(1, 4, 1, "2026-12-30T00:00:00"),                      // جملة
    H(2, 4, 0, "2026-12-30T00:00:00"),                      // مفرق
    H(3, 5, 1, moveReturnTo || "2026-12-30T00:00:00"),      // مرتجع جملة
    H(4, 4, 1, "2026-12-31T00:00:00", { UnPosted: true }),  // غير مرحّلة
    H(5, 4, 1, "2027-01-02T00:00:00"),                      // السنة التالية
    H(6, 1, 0, "2026-12-30T00:00:00"),                      // مشتريات — خارج التحليل
    H(7, 7, 0, "2026-12-30T00:00:00"),                      // مناقلة — خارج التحليل
    H(8, 4, 1, "1899-12-30T00:00:00"),                      // بلا تاريخ
    H(9, 4, 1, "2025-12-31T00:00:00")                       // قبل fromDay
  ].filter((h) => !(deleteRetail && h.Seq === 2));
  const lines = [
    L(1, 1, 11, editQty ?? 100, 5.5, 0, 2), L(2, 1, 12, 20, 3, 5), L(3, 1, 13, 4, 0),   // سعر صفري لا يُفترض بونصاً
    L(4, 2, 11, 3, 6), L(5, 3, 11, 10, 5.5), L(6, 4, 11, 7, 5.5), L(7, 5, 11, 50, 5.6), L(8, 5, 14, 2, 1),
    L(9, 6, 11, 1000, 4), L(10, 7, 11, 500, 0), L(11, 8, 11, 9, 5), L(12, 9, 11, 9, 5), L(13, 1, 99, 1, 1)  // 99: مادة بلا بطاقة
  ];
  for (const h of heads) h.Total = lines.filter((l) => l.BillSeq === h.Seq).reduce((a, l) => a + l.Quant * l.Price, 0);
  return {
    invoice_heads_raw: heads, invoice_lines_changed: lines,
    items_raw: [
      { Seq: 11, Num: "0011", Name1: "ماستر وهمي", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 50, Group1: 1 },
      { Seq: 12, Num: "0012", Name1: "غلواز وهمي", Unt1: "كروز", Unt2: "كرتونة", UFactor2: 10, Group1: 2 },
      { Seq: 13, Num: "0013", Name1: "معسل وهمي", Unt1: "كيلو", Unt2: "", UFactor2: 0, Group1: 2 },
      { Seq: 14, Num: "0014", Name1: "مادة بلا مجموعة", Unt1: "قطعة", Unt2: "كرتونة", UFactor2: 0, Group1: 0 }
    ],
    item_groups_raw: [{ G_seq: 1, G_name: "ماستر" }, { G_seq: 2, G_name: "غلواز" }],
    stock_by_store: [{ Mat: 11, Mst: 3, Qty: 250 }, { Mat: 11, Mst: 4, Qty: 99 }, { Mat: 12, Mst: 3, Qty: 0 }]
  };
}
const build = (raw, extra = {}) => buildSalesAnalytics({ raw, manifest, mapping, keyByItemId: KEYS, fromDay: "2026-01-01", nowIso: NOW, ...extra });
const total = (r, pred) => r.days.flatMap((d) => d.facts).filter(pred).reduce((a, f) => a + f.qty, 0);

test("الأساس: يوم دمشق، حالة الوحدة (عامل ناقص ≠ وحدة واحدة)", () => {
  assert.equal(damascusDay("2026-12-31T21:30:00Z"), "2027-01-01");
  assert.equal(damascusDay("2026-12-31T20:30:00Z"), "2026-12-31");
  assert.equal(unitStatus({ unit1_name: "كروز", unit2_name: "كرتونة", unit2_factor: 50 }), "ok");
  assert.equal(unitStatus({ unit1_name: "قطعة", unit2_name: "كرتونة", unit2_factor: 0 }), "factor_missing");
  assert.equal(unitStatus({ unit1_name: "كيلو", unit2_name: "", unit2_factor: 0 }), "single");
  assert.equal(unitStatus({ unit1_name: "كروز", unit2_name: "كروز", unit2_factor: 1 }), "single");
});

test("الحقائق: بيع/مرتجع/بونص/سعر صفري/جملة/مفرق؛ المشتريات والمناقلات وبلا تاريخ وقبل البداية خارجها", () => {
  const r = build(snapshot());
  assert.equal(r.ok, true, JSON.stringify(r.problems));
  assert.equal(r.fromDay, "2026-01-01");
  assert.equal(r.toDay, "2027-01-03");
  assert.equal(r.days.length, 368, "كل يوم من 1/1/2026 حتى يوم اللقطة له بصمة (366+2)");
  const posted = (f) => f.posted;
  assert.equal(total(r, (f) => posted(f) && f.kind === "sale" && f.channel === "wholesale" && f.day < "2027-01-01"), 100 + 20 + 4 + 1);
  assert.equal(total(r, (f) => posted(f) && f.kind === "sale" && f.channel === "retail"), 3);
  assert.equal(total(r, (f) => f.kind === "sale_return"), 10);
  assert.equal(total(r, (f) => !f.posted), 7, "غير المرحّل منفصل");
  assert.equal(total(r, (f) => f.day >= "2027-01-01"), 52, "الانتقال إلى 2027 في المرور نفسه");
  const facts = r.days.flatMap((d) => d.facts);
  const zero = facts.find((f) => f.itemKey === "edari-item:13");
  assert.deepEqual([zero.qty, zero.zeroPriceQty, zero.bonusQty, zero.kind], [4, 4, 0, "sale"], "السعر الصفري يبقى بيعاً بكميته ويُعلَّم");
  assert.equal(facts.find((f) => f.itemKey === "edari-item:12").bonusQty, 5);
  assert.equal(facts.find((f) => f.itemKey === KEYS[11] && f.day === "2026-12-30" && f.channel === "wholesale" && f.kind === "sale").unit2InputLines, 1);
  assert.equal(r.coverage.undatedSaleHeads, 1);
  assert.equal(r.coverage.beforeFromDayHeads, 1);
  assert.ok(r.warnings.some((w) => w.code === "LINE_ITEM_NOT_IN_CARDS" && w.edariItemId === "99"));
  assert.equal(facts.filter((f) => f.itemKey === KEYS[11]).reduce((a, f) => a + f.qty, 0), 100 + 3 + 10 + 7 + 50, "لا مشتريات ولا مناقلات ولا بلا تاريخ");
  assert.doesNotMatch(JSON.stringify(r), /501|party|price"|cost/i, "لا زبون ولا سعر ولا كلفة في الناتج");
});

test("الهوية: المفتاح المعتمد لا الرقم ولا الاسم؛ مفتاح لمادتين يمنع النشر", () => {
  const r = build(snapshot());
  const it = r.items.find((i) => i.edariItemId === "11");
  assert.equal(it.itemKey, KEYS[11]);
  assert.equal(it.groupId, "1");
  assert.equal(r.items.find((i) => i.edariItemId === "14").groupName, null, "غير المصنّف يبقى بلا مجموعة ولا يُستبعد");
  assert.equal(r.items.find((i) => i.edariItemId === "14").unitStatus, "factor_missing");
  const bad = build(snapshot(), { keyByItemId: { ...KEYS, 12: KEYS[11] } });
  assert.equal(bad.ok, false);
  assert.ok(bad.problems.some((p) => p.code === "ITEM_KEY_SHARED"));
});

test("المجموعات = مجموع أصنافها (لا ضياع ولا ازدواج)", () => {
  const r = build(snapshot());
  const gm = worker.groupMonths(r);
  const sumGroups = gm.reduce((a, g) => a + g.qty, 0);
  assert.equal(Math.round(sumGroups * 1000) / 1000, total(r, (f) => f.posted));
  assert.ok(gm.some((g) => g.groupId === null), "قسم غير المصنّف موجود");
});

test("لقطة غير كاملة (incremental أو since محدود) ⇒ لا نشر", () => {
  const r = build(snapshot(), { manifest: { ...manifest, profile: "incremental" } });
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.code === "SNAPSHOT_NOT_COMPLETE"));
});

test("المطابقة المستقلة: إعادة العدّ من الصفوف الخام = الحقائق، وأساس الكمية Σ Quant×Price = Total", () => {
  const raw = snapshot();
  const r = build(raw);
  const ev = worker.independentEvidence({ raw, mapping, result: r });
  assert.equal(ev.recount.diffs, 0, JSON.stringify(ev.recount.firstDiffs));
  assert.equal(ev.quantityBasis.headsMatched, ev.quantityBasis.headsChecked);
});

test("الوحدات: الإجمالي اليومي بالكرتونة = الكمية ÷ معامل كل مادة؛ بلا معامل صالح يبقى بوحدته الأولى", () => {
  const u = worker.dailyUnitTotals(build(snapshot()));
  const d = u.filter((x) => x.day === "2026-12-30" && x.channel === "wholesale" && x.kind === "sale");
  assert.equal(d.find((x) => x.unit === "كرتونة").units, 100 / 50 + 20 / 10);
  assert.equal(d.find((x) => x.unit === "كيلو").basis, "unit1");
});

// قاعدة وهمية تطبّق دلالات الهجرة 58: أيام المرور مرحلية، والإنهاء يطبّقها ذرّياً (استبدال اليوم وstale).
function fakeDb() {
  const db = { days: new Map(), facts: new Map(), items: new Map(), passes: [], calls: [] };
  const applyDay = (b) => {
    const keys = new Set(b.facts.map((f) => f.factKey));
    for (const [k, f] of db.facts) if (f.day === b.day && f.status === "active" && !keys.has(k)) f.status = "stale";
    for (const f of b.facts) db.facts.set(f.factKey, { ...f, status: "active" });
    db.days.set(b.day, b.digest);
  };
  const rpc = async (name, { p_kind: kind, p_batch: b }) => {
    assert.equal(name, "control_ingest_batch");
    db.calls.push(kind);
    if (kind === "sales_pass" && b.phase === "start") { db.passes.push({ id: db.passes.length + 1, open: true, from: b.fromDay, to: b.toDay, stage: new Map() }); return { passId: db.passes.length }; }
    if (kind === "sales_pass" && b.phase === "finish") {
      const p = db.passes[b.passId - 1];
      assert.ok(p.open);
      assert.equal(p.stage.size, b.daysChanged, "daysChanged = الأيام المرحلية");
      for (const day of [...p.stage.keys()].sort()) applyDay(p.stage.get(day));
      p.open = false; p.coverage = b.coverage;
      return { finished: true };
    }
    if (kind === "sales_items") { for (const i of b.items) db.items.set(i.itemKey, i); return { items: b.items.length }; }
    if (kind === "sales_days_pull") return { days: [...db.days].filter(([d]) => d >= b.fromDay && d <= b.toDay).map(([day, digest]) => ({ day, digest })) };
    if (kind === "sales_day") {
      const p = db.passes[b.passId - 1];
      assert.ok(p.open && b.day >= p.from && b.day <= p.to);
      for (const f of b.facts) assert.ok(db.items.has(f.itemKey), "المادة قبل حقائقها");
      p.stage.set(b.day, b);
      return { facts: b.facts.length, staged: true };
    }
    throw new Error(`unknown kind ${kind}`);
  };
  const active = (pred = () => true) => [...db.facts.values()].filter((f) => f.status === "active" && f.posted && pred(f)).reduce((a, f) => a + f.qty, 0);
  return { db, rpc, active };
}

test("النشر: أول مرور يرسل كل الأيام؛ إعادة التشغيل بلا تغيير لا ترسل يوماً؛ التعديل يستبدل يومه فقط بلا ازدواج", async () => {
  const { db, rpc, active } = fakeDb();
  const r1 = build(snapshot());
  const s1 = await worker.publish(rpc, r1);
  assert.equal(s1.daysChanged, 368);
  const before = active();
  const s2 = await worker.publish(rpc, build(snapshot()));
  assert.equal(s2.daysChanged, 0, "لا تغيير ⇒ لا يوم مرسل");
  assert.equal(active(), before, "إعادة المزامنة لا تضاعف");
  // تعديل كمية فاتورة قديمة + حذف فاتورة مفرق + نقل تاريخ مرتجع إلى 31/12.
  const s3 = await worker.publish(rpc, build(snapshot({ editQty: 60, deleteRetail: true, moveReturnTo: "2026-12-31T00:00:00" })));
  assert.equal(s3.daysChanged, 2, "اليومان المتأثران فقط");
  assert.equal(active((f) => f.kind === "sale" && f.day === "2026-12-30"), 60 + 20 + 4 + 1);
  assert.equal(active((f) => f.channel === "retail"), 0, "الفاتورة المحذوفة لم تعد تُحتسب");
  assert.equal(active((f) => f.kind === "sale_return" && f.day === "2026-12-30"), 0);
  assert.equal(active((f) => f.kind === "sale_return" && f.day === "2026-12-31"), 10, "المرتجع بتاريخه الجديد مرة واحدة");
  assert.equal(db.passes.filter((p) => !p.open).length, 3);
});

test("العامل: --apply مرفوض بلا العلم والمتغيّر؛ التشغيل الجاف لا يلمس الشبكة ولا يخرج بيانات زبائن", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-"));
  const snap = path.join(dir, "snap");
  fs.mkdirSync(snap);
  const raw = snapshot();
  const queries = {};
  for (const [k, v] of Object.entries(raw)) { fs.writeFileSync(path.join(snap, `${k}.json`), JSON.stringify(v)); queries[k] = { rows: v.length }; }
  fs.writeFileSync(path.join(snap, "manifest.json"), JSON.stringify({ ...manifest, queries }));
  fs.writeFileSync(path.join(dir, "identity.json"), "[]");
  const out = path.join(dir, "out");
  const now = Date.parse(NOW);
  const s = await worker.main(["--snapshot", snap, "--identity", path.join(dir, "identity.json"), "--out", out], { now, rpcFactory: async () => { throw new Error("no network in dry run"); } });
  assert.equal(s.applied, false);
  assert.equal(s.ok, true, JSON.stringify(s.problems));
  assert.equal(s.evidence.recountDiffs, 0);
  for (const f of ["summary.json", "items.json", "group-months.json", "daily-unit-totals.json", "evidence.json"]) assert.ok(fs.existsSync(path.join(out, f)), f);
  const all = ["items.json", "group-months.json", "daily-unit-totals.json", "evidence.json"].map((f) => fs.readFileSync(path.join(out, f), "utf8")).join("");
  assert.doesNotMatch(all, /"(partyId|partyName|customer|balance|cost|unitCost)"/);
  await assert.rejects(worker.main(["--snapshot", snap, "--identity", path.join(dir, "identity.json"), "--out", out, "--apply", "--state-dir", dir], { now }), /apply disabled/);
  fs.rmSync(dir, { recursive: true, force: true });
});
