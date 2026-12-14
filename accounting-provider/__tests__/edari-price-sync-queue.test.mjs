// المزامنة الفورية للأسعار بالطابور (الهجرة 50) والعامل المقيم: بيانات مصطنعة فقط، بلا شبكة ولا PowerShell.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const modesLib = require("../lib/domain-modes.js");
const { syncQueueCycle, watchLoop, primedIo, acquireWatchLock, parentGone, parsePids, CHUNK_ITEMS } = require("../workers/edari-price-live.js");

const FAKE_RW = { read: { verified: true, method: "test-only", evidence: "fixture" }, write: { verified: true, method: "test-only", evidence: "fixture", domains: ["prices_write"] } };
const modesFor = (primary) => {
  const m = modesLib.defaultModes();
  if (primary === "edari") m.domains.prices_write = { primary: "edari", shadow: null, cutoverAt: "2026-12-05T00:00:00Z", approvedBy: "o", approvedAt: "2026-12-01T00:00:00Z" };
  return { state: "ok", modes: modesLib.validateModes(m, FAKE_RW) };
};
const card = (Num, f, p1, p2 = 0) => ({ Seq: 1, Num, UFactor2: f, DefUnit: 0, SellCurr: "0", SellPr1: p1, SellPr2: p2, SellPr3: 0, SellPr4: 0, SellPr5: 0 });
const feedRow = (code, sale, carton, f, retailCarton) => ({ item_guid: `G-${code}`, item_code: code, item_name: `n${code}`, unit1_name: "كروز", sale_price: sale, unit2_price: carton, unit2_factor: f, retail_carton_usd: retailCarton });

function fakeIo(cards, { failReads = 0 } = {}) {
  const db = new Map(cards.map((c) => [c.Num, { ...c }]));
  const calls = { reads: [], writes: [] };
  let fails = failReads;
  return {
    db, calls,
    async readCards(nums) {
      if (fails > 0) { fails -= 1; throw new Error("live read failed: cannot connect to nxServer"); }
      calls.reads.push([...nums]);
      return nums.filter((n) => db.has(n)).map((n) => ({ ...db.get(n) }));
    },
    async writeCards(plan) {
      calls.writes.push(plan);
      for (const l of plan) { const c = db.get(l.num); if (Math.abs(c[`SellPr${l.level}`] - l.expectedOld) > 1e-9) return { status: "failed_rolled_back", error: "CONFLICT" }; }
      for (const l of plan) db.get(l.num)[`SellPr${l.level}`] = l.new;
      return { status: "committed", allVerified: true };
    },
  };
}

// نموذج للقفل (الهجرة 32) والطابور (الهجرة 50) بالدلالة نفسها: المعلّق حتى upto_id يُغلق، retry يزيد المحاولات.
function fakeDb({ feed = [], primary = "edari" } = {}) {
  const state = { feed: feed.map((r) => ({ ...r })), queue: [], seq: 0, log: [], reports: [], beats: [] };
  let lease = null, fence = 0, batch = 0;
  state.change = (code, patch) => {
    const r = state.feed.find((x) => x.item_code === code);
    Object.assign(r, patch);
    state.queue.push({ id: ++state.seq, item_guid: r.item_guid, item_code: code, status: "pending", attempts: 0 });
  };
  state.rpc = async (name, a) => {
    state.log.push(name);
    if (name === "accounting_edari_price_feed") return state.feed.map((r) => ({ ...r }));
    if (name === "edari_price_sync_pending") {
      const by = new Map();
      for (const q of state.queue.filter((x) => x.status === "pending")) {
        const g = by.get(q.item_guid) || { item_guid: q.item_guid, upto_id: 0, pending_count: 0, attempts: 0 };
        g.upto_id = Math.max(g.upto_id, q.id); g.pending_count += 1; g.attempts = Math.max(g.attempts, q.attempts);
        by.set(q.item_guid, g);
      }
      return [...by.values()];
    }
    if (name === "edari_price_sync_report") {
      state.reports.push(a.p_results);
      for (const r of a.p_results) {
        if (r.upto_id === null) { state.queue.push({ id: ++state.seq, item_guid: r.item_guid, status: r.status, attempts: 1, source: "reconcile" }); continue; }
        for (const q of state.queue) {
          if (q.item_guid !== r.item_guid || q.status !== "pending" || q.id > r.upto_id) continue;
          q.attempts += 1; q.error = r.error;
          if (r.status !== "retry") { q.status = r.status; q.result = r.result; }
        }
      }
      return { closed: a.p_results.length };
    }
    if (name === "edari_price_sync_heartbeat") { state.beats.push(a.p_state); return null; }
    if (name === "accounting_provider_acquire_write_lease") {
      if (a.p_holder !== primary) return { granted: false, reason: "not_active_target" };
      if (lease && lease.token !== a.p_token) return { granted: false, reason: "held_by_other" };
      if (!lease) lease = { token: a.p_token, fence: ++fence };
      return { granted: true, fence: lease.fence };
    }
    if (name === "accounting_write_batch_begin") { assert.equal(a.p_fence, lease.fence); return ++batch; }
    if (name === "accounting_write_batch_finish") return a.p_status;
    if (name === "accounting_provider_release_write_lease") { lease = null; return "released"; }
    throw new Error(`unexpected rpc ${name}`);
  };
  state.pending = () => state.queue.filter((q) => q.status === "pending");
  return state;
}

const FEED = [
  feedRow("0005", 6.2, 310, 50, 365),
  feedRow("9112", 10, 120, 12, 125),
  feedRow("4444", 5, 250, 50, 260),   // Edari factor 40 ⇒ مرفوض
  feedRow("19008", 3.4, 170, 36, 175), // مستثنى بقرار المالك
  feedRow("7000", 2, 100, 50, 110),
];
const CARDS = [card("0005", 50, 6.2, 7.3), card("9112", 12, 10, 10.417), card("4444", 40, 5), card("19008", 36, 0), card("7000", 50, 2, 2.2)];
const EX = ["240023", "19008", "1006", "13006"];
const cycle = (db, io, extra = {}) => syncQueueCycle({ rpc: db.rpc, io, modesLoaded: modesFor("edari"), apply: true, token: "tok-q", exclusions: EX, ...extra });

test("queue: nothing pending ⇒ no Edari read, no feed call, no lease", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  const r = await cycle(db, io);
  assert.equal(r.status, "idle_no_pending");
  assert.deepEqual(db.log, ["edari_price_sync_pending"]);
  assert.equal(io.calls.reads.length, 0);
});

test("queue: idle unless prices_write = edari (no Supabase call at all)", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  db.change("0005", { sale_price: 6.4, unit2_price: 320 });
  const r = await syncQueueCycle({ rpc: db.rpc, io, modesLoaded: { state: "ok", modes: modesLib.validateModes(modesLib.defaultModes(), FAKE_RW) }, apply: true, token: "t", exclusions: EX });
  assert.equal(r.status, "idle_not_active_target");
  assert.deepEqual(db.log, []);
});

test("queue: one item changed ⇒ only that card read, both levels written, verified, row closed synced", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  db.change("0005", { sale_price: 6.4, unit2_price: 320, retail_carton_usd: 375 });
  const r = await cycle(db, io);
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.deepEqual(io.calls.reads, [["0005"], ["0005"]], "one read before (cached for plan+write), one fresh read after");
  assert.equal(io.db.get("0005").SellPr1, 6.4);
  assert.equal(io.db.get("0005").SellPr2, 7.5, "retail carton 375 / 50");
  assert.equal(io.db.get("9112").SellPr1, 10, "other items untouched");
  assert.equal(db.pending().length, 0);
  const row = db.queue[0];
  assert.equal(row.status, "synced");
  assert.deepEqual(row.result.written.map((w) => [w.level, w.old, w.new]).sort(), [["retail", 7.3, 7.5], ["wholesale", 6.2, 6.4]]);
  for (const c of io.db.values()) for (const k of ["SellPr3", "SellPr4", "SellPr5"]) assert.equal(c[k], 0);
});

test("queue: several items at once in one batch; carton/unit derived per item (factor 12 ⇒ 3 decimals)", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  db.change("0005", { sale_price: 6.3, unit2_price: 315 });
  db.change("9112", { sale_price: 10.5, unit2_price: 126, retail_carton_usd: 130 });
  db.change("7000", { retail_carton_usd: 115 });
  const r = await cycle(db, io);
  assert.equal(r.status, "ok", JSON.stringify(r));
  assert.equal(r.batches.length, 1);
  assert.equal(io.db.get("0005").SellPr1, 6.3);
  assert.equal(io.db.get("9112").SellPr1, 10.5);
  assert.equal(io.db.get("9112").SellPr2, 10.833, "130 / 12 to three decimals");
  assert.equal(io.db.get("7000").SellPr2, 2.3);
  assert.equal(io.db.get("7000").SellPr1, 2, "unchanged level not rewritten");
  assert.equal(io.calls.writes.length, 1);
  assert.equal(io.calls.writes[0].length, 4);
  assert.ok(db.queue.every((q) => q.status === "synced"));
});

test("queue: mismatched or excluded item is isolated (skipped with reason), the rest syncs", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  db.change("4444", { sale_price: 5.2, unit2_price: 260 });
  db.change("19008", { sale_price: 3.5, unit2_price: 175 });
  db.change("0005", { sale_price: 6.5, unit2_price: 325 });
  const r = await cycle(db, io);
  assert.equal(io.db.get("4444").SellPr1, 5, "factor mismatch never written");
  assert.equal(io.db.get("19008").SellPr1, 0, "excluded never written");
  assert.equal(io.db.get("0005").SellPr1, 6.5);
  const by = Object.fromEntries(db.queue.map((q) => [q.item_code, q]));
  assert.equal(by["4444"].status, "skipped");
  assert.match(by["4444"].error, /FACTOR_MISMATCH/);
  assert.equal(by["19008"].status, "skipped");
  assert.equal(by["19008"].error, "EXCLUDED_BY_OWNER");
  assert.equal(by["0005"].status, "synced");
  assert.ok(r.results.length === 3);
});

test("queue: same item saved twice ⇒ the latest site price is written once, both rows closed; a re-run writes nothing", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  db.change("0005", { sale_price: 6.6, unit2_price: 330 });
  db.change("0005", { sale_price: 6.7, unit2_price: 335 });
  await cycle(db, io);
  assert.equal(io.db.get("0005").SellPr1, 6.7);
  assert.equal(io.calls.writes.length, 1);
  assert.equal(io.calls.writes[0].filter((l) => l.level === 1).length, 1);
  assert.deepEqual(db.queue.map((q) => q.status), ["synced", "synced"]);
  db.change("0005", { sale_price: 6.7, unit2_price: 335 }); // نفس السعر محفوظ مرة أخرى
  const again = await cycle(db, io);
  assert.equal(io.calls.writes.length, 1, "no second write");
  assert.equal(again.batches[0].status, "nothing_to_write");
  assert.equal(db.queue.at(-1).status, "synced", "already equal in Edari (read back) ⇒ synced");
});

test("queue: an older request never overwrites a newer price; a change after the pending read stays pending", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  db.change("0005", { sale_price: 6.8, unit2_price: 340 });
  const origPending = db.rpc;
  let injected = false;
  db.rpc = async (name, a) => {
    const out = await origPending(name, a);
    if (name === "edari_price_sync_pending" && !injected) { injected = true; db.change("0005", { sale_price: 6.9, unit2_price: 345 }); }
    return out;
  };
  await cycle(db, io);
  assert.equal(io.db.get("0005").SellPr1, 6.9, "the current site price (newest) is what gets written");
  assert.equal(db.queue[0].status, "synced");
  assert.equal(db.queue[1].status, "pending", "row added after the read waits for the next cycle");
  await cycle(db, io);
  assert.equal(db.queue[1].status, "synced");
  assert.equal(io.calls.writes.length, 1, "next cycle finds Edari already equal");
});

test("queue: Edari unreachable ⇒ rows stay pending with attempts and error; recovery syncs them", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS, { failReads: 2 });
  db.change("0005", { sale_price: 6.1, unit2_price: 305 });
  let r = await cycle(db, io);
  assert.equal(r.status, "edari_read_failed");
  r = await cycle(db, io);
  assert.equal(db.pending().length, 1);
  assert.equal(db.pending()[0].attempts, 2);
  assert.match(db.pending()[0].error, /EDARI_READ/);
  r = await cycle(db, io);
  assert.equal(r.status, "ok");
  assert.equal(io.db.get("0005").SellPr1, 6.1);
  assert.equal(db.queue[0].status, "synced");
});

test("queue: Edari changed between read and write ⇒ writer refuses (expectedOld), rows retried, then synced", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  db.change("0005", { sale_price: 6.25, unit2_price: 312.5 });
  const realWrite = io.writeCards.bind(io);
  let first = true;
  io.writeCards = async (plan) => { if (first) { first = false; io.db.get("0005").SellPr1 = 6.21; } return realWrite(plan); };
  const r = await cycle(db, io);
  assert.equal(r.status, "degraded");
  assert.equal(io.db.get("0005").SellPr1, 6.21, "nothing written over a concurrent change");
  assert.equal(db.pending().length, 1);
  await cycle(db, io);
  assert.equal(io.db.get("0005").SellPr1, 6.25);
  assert.equal(db.queue[0].status, "synced");
});

test("queue: dry run (no apply flag) writes nothing and closes nothing", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  db.change("0005", { sale_price: 6.45, unit2_price: 322.5 });
  const r = await cycle(db, io, { apply: false });
  assert.equal(r.status, "dry_run");
  assert.equal(io.calls.writes.length, 0);
  assert.equal(db.reports.length, 0);
  assert.equal(db.pending().length, 1);
});

test("queue: large bulk change is split into chunks under the batch limit", async () => {
  const feed = [], cards = [];
  for (let i = 0; i < 200; i++) { const c = `8${String(i).padStart(3, "0")}`; feed.push(feedRow(c, 1, 50, 50, 55)); cards.push(card(c, 50, 1, 1.1)); }
  const db = fakeDb({ feed });
  const io = fakeIo(cards);
  for (const r of feed) db.change(r.item_code, { sale_price: 1.2, unit2_price: 60, retail_carton_usd: 60 });
  const r = await cycle(db, io);
  assert.equal(r.status, "ok", JSON.stringify(r.batches));
  assert.equal(r.batches.length, Math.ceil(200 / CHUNK_ITEMS));
  assert.ok(io.calls.writes.every((w) => w.length <= 200));
  assert.ok([...io.db.values()].every((c) => c.SellPr1 === 1.2 && c.SellPr2 === 1.2));
  assert.equal(db.pending().length, 0);
});

test("full compare: Edari edited outside the site is restored and logged as a reconcile row", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  io.db.get("9112").SellPr1 = 9.5;
  const r = await cycle(db, io, { full: true });
  assert.equal(io.db.get("9112").SellPr1, 10);
  const rec = db.queue.find((q) => q.source === "reconcile");
  assert.equal(rec.item_guid, "G-9112");
  assert.equal(rec.status, "synced");
  assert.equal(r.full, true);
});

test("primedIo: two reads served from the cycle's read, then fresh after a write", async () => {
  const io = fakeIo([card("1", 50, 1)]);
  const p = primedIo(io, [card("1", 50, 1)]);
  await p.readCards(["1"]); await p.readCards(["1"]);
  assert.equal(io.calls.reads.length, 0);
  await p.writeCards([]);
  await p.readCards(["1"]);
  assert.equal(io.calls.reads.length, 1);
});

test("watch loop: survives a network outage with backoff, heartbeats, and stops on request", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  db.change("0005", { sale_price: 6.15, unit2_price: 307.5 });
  let t = 0, down = 2;
  const logs = [];
  const out = await watchLoop({
    getRpc: async () => { if (down > 0) { down -= 1; throw new Error("fetch failed"); } return db.rpc; },
    makeIo: () => io,
    loadModesNow: () => modesFor("edari"),
    applyAllowed: () => true,
    log: (o) => logs.push(o),
    sleep: async (ms) => { t += ms; },
    now: () => t,
    stop: () => t > 120000,
  });
  assert.equal(out.status, "watch_ended");
  assert.equal(logs.filter((l) => l.error).length, 2, JSON.stringify(logs));
  assert.equal(io.db.get("0005").SellPr1, 6.15);
  assert.equal(db.queue[0].status, "synced");
  assert.ok(db.beats.length >= 1 && db.beats[0].role === "produce");
});

test("watch loop: apply flag removed ⇒ dry cycles only (instant rollback of writes)", async () => {
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  db.change("0005", { sale_price: 6.05, unit2_price: 302.5 });
  let t = 0, n = 0;
  await watchLoop({ getRpc: async () => db.rpc, makeIo: () => io, loadModesNow: () => modesFor("edari"), applyAllowed: () => false,
    sleep: async (ms) => { t += ms; }, now: () => t, stop: () => ++n > 10 });
  assert.equal(io.calls.writes.length, 0);
  assert.equal(db.pending().length, 1);
});

test("watch lock: a second live process is refused, a stale lock is taken over", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "price-lock-"));
  const f = path.join(dir, "watch.lock");
  assert.equal(acquireWatchLock(f, { pid: 100, alive: () => true }), true);
  assert.equal(acquireWatchLock(f, { pid: 200, alive: (p) => p === 100 }), false);
  assert.equal(acquireWatchLock(f, { pid: 300, alive: () => false }), true);
  assert.equal(fs.readFileSync(f, "utf8"), "300");
});

test("parent watch: a stopped task (launcher killed) makes the resident worker exit; EPERM counts as alive", async () => {
  assert.deepEqual(parsePids("12, 34,x,-1,0"), [12, 34]);
  assert.deepEqual(parsePids(null), []);
  assert.equal(parentGone([process.pid]), false);
  const { spawn } = await import("node:child_process");
  const child = spawn(process.execPath, ["-e", "setTimeout(()=>{},50)"]);
  const pid = child.pid;
  assert.equal(parentGone([process.pid, pid]), false);
  await new Promise((r) => child.on("exit", r));
  assert.equal(parentGone([process.pid, pid]), true);
  assert.equal(parentGone([1, 2], (p) => p !== 2), true);
  // watch loop stops at the next 1 s slice once a parent is gone
  const db = fakeDb({ feed: FEED });
  const io = fakeIo(CARDS);
  let t = 0, gone = false;
  const out = await watchLoop({ getRpc: async () => db.rpc, makeIo: () => io, loadModesNow: () => modesFor("edari"), applyAllowed: () => true,
    sleep: async (ms) => { t += ms; if (t > 5000) gone = true; }, now: () => t, stop: () => gone });
  assert.ok(t < 10000, "exits within a few seconds of the parent dying");
  assert.ok(out);
});
