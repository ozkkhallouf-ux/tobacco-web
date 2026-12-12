// ============================================================================
// فحص تنفيذي لخطوات codex-review-gate.yml نفسها (إصلاح جوهري ثالث عشر، 2026-12-12).
//
// check-codex-review-gate-logic.mjs يفحص النموذج وعقود النص. هذا الملف يشغّل شيفرة bash
// الحقيقية لخطوات الـjob الثلاث (تحديد الـPR ← فحص المراجعة ← نشر الـcheck-run الكانوني)
// كما هي في الـworkflow، مع `gh` مزيّف يحاكي GitHub API بحالة في الذاكرة. فيُثبت سلوكاً لا
// نصاً: مسار workflow_run الجديد، ومعيار المراجعة على الـHEAD وحده، والحارسين isStaleHead
// وisStaleWrite، وعدم إنشاء نسخ مكررة، وfail-closed عند غياب المراجعة.
//
// لا شبكة ولا رموز: `gh` المزيّف ملف محلي في مجلد مؤقت يُقدَّم في PATH. يحتاج bash وjq وgrep -P
// (متوفرة على ubuntu-latest وعلى Linux المحلي). على Windows بلا bash يُتخطى بإعلان صريح.
// ============================================================================
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, chmodSync, rmSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const yml = await readFile(path.join(repoRoot, '.github', 'workflows', 'codex-review-gate.yml'), 'utf8');

const hasTool = (cmd, args) => spawnSync(cmd, args, { stdio: 'ignore' }).status === 0;
if (!hasTool('bash', ['-c', 'true']) || !hasTool('jq', ['--version']) || !hasTool('bash', ['-c', "echo a | grep -oP 'a'"])) {
  console.log('check-codex-review-gate-steps: تخطٍّ — bash/jq/grep -P غير متوفرة في هذه البيئة (تُشغَّل في CI على ubuntu).');
  process.exit(0);
}

// استخراج كتلة run: | لخطوة بمعرّفها (id:) — الشيفرة الحرفية من الـworkflow، بلا إعادة كتابة.
function stepScript(id) {
  const lines = yml.split('\n');
  const idAt = lines.findIndex((l) => l.trim() === `id: ${id}`);
  assert.ok(idAt !== -1, `الخطوة id: ${id} مفقودة`);
  const runAt = lines.findIndex((l, i) => i > idAt && /^\s+run: \|$/.test(l));
  assert.ok(runAt !== -1, `run: | مفقود للخطوة ${id}`);
  const runIndent = lines[runAt].search(/\S/);
  const body = [];
  for (const line of lines.slice(runAt + 1)) {
    if (line.trim() !== '' && line.search(/\S/) <= runIndent) break;
    body.push(line);
  }
  const strip = Math.min(...body.filter((l) => l.trim()).map((l) => l.search(/\S/)));
  return body.map((l) => l.slice(strip)).join('\n');
}
const PR_STEP = stepScript('pr');
const CHECK_STEP = stepScript('check');
const PUBLISH_STEP = stepScript('publish');

// ---- gh مزيّف: يقرأ/يكتب حالة JSON؛ لا شبكة. ----
const work = mkdtempSync(path.join(tmpdir(), 'codex-gate-steps-'));
const statePath = path.join(work, 'state.json');
const fakeGh = path.join(work, 'gh');
writeFileSync(
  fakeGh,
  `#!/usr/bin/env node
const fs = require('fs');
const { execFileSync } = require('child_process');
const statePath = ${JSON.stringify(statePath)};
const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
const args = process.argv.slice(2);
if (args[0] !== 'api') { console.error('fake gh: api فقط'); process.exit(2); }
let endpoint = null; let method = 'GET'; let jq = null; let input = null;
for (let i = 1; i < args.length; i += 1) {
  const a = args[i];
  if (a === '--method') method = args[++i];
  else if (a === '--jq') jq = args[++i];
  else if (a === '--input') { input = JSON.parse(fs.readFileSync(0, 'utf8')); i += 1; }
  else if (a === '--paginate') {}
  else if (a === '-f') { i += 1; }
  else if (!endpoint) endpoint = a;
}
state.calls.push(method + ' ' + endpoint);
const R = 'repos/' + state.repo + '/';
const ep = endpoint.startsWith(R) ? endpoint.slice(R.length) : endpoint;
const [route, query = ''] = ep.split('?');
const fail = (code, msg) => { fs.writeFileSync(statePath, JSON.stringify(state)); console.error(msg); process.exit(code); };
const pr = (n) => state.prs.find((p) => String(p.number) === String(n));
// head.sha الحيّ: تسلسل اختياري يتقدّم مع كل قراءة لـpulls/{n} (لمحاكاة push أثناء التشغيل).
const livePr = (p) => {
  if (p.headSeq && p.headSeq.length) { p.head.sha = p.headSeq.shift(); }
  return { number: p.number, state: p.state || 'open', merged: false, head: { sha: p.head.sha }, base: { ref: p.base } };
};
let out; let m;
if (method === 'GET' && route === 'pulls') {
  out = state.prs.filter((p) => (p.state || 'open') === 'open' && (!/base=main/.test(query) || p.base === 'main'))
    .map((p) => ({ number: p.number, head: { sha: p.head.sha }, base: { ref: p.base } }));
} else if (method === 'GET' && (m = route.match(/^pulls\\/(\\d+)$/))) {
  const p = pr(m[1]); if (!p) fail(1, 'HTTP 404'); out = livePr(p);
} else if (method === 'GET' && (m = route.match(/^pulls\\/(\\d+)\\/reviews$/))) {
  out = (pr(m[1]).reviews || []);
} else if (method === 'GET' && (m = route.match(/^pulls\\/(\\d+)\\/comments$/))) {
  out = (pr(m[1]).reviewComments || []);
} else if (method === 'GET' && (m = route.match(/^issues\\/(\\d+)\\/comments$/))) {
  out = (pr(m[1]).issueComments || []);
} else if (method === 'GET' && (m = route.match(/^compare\\/(.+)\\.\\.\\.(.+)$/))) {
  const c = (state.compare || {})[m[1] + '...' + m[2]];
  if (!c) fail(1, 'HTTP 404'); out = c;
} else if (method === 'GET' && (m = route.match(/^commits\\/([0-9a-f]+)\\/check-runs$/))) {
  out = { total_count: 0, check_runs: state.checkRuns.filter((c) => c.head_sha === m[1]) };
  out.total_count = out.check_runs.length;
} else if (method === 'POST' && route === 'check-runs') {
  const id = state.nextId++;
  out = { id, ...input, conclusion: input.conclusion ?? null };
  state.checkRuns.push(out);
} else if ((method === 'PATCH' || method === 'GET') && (m = route.match(/^check-runs\\/(\\d+)$/))) {
  const c = state.checkRuns.find((x) => String(x.id) === m[1]); if (!c) fail(1, 'HTTP 404');
  if (method === 'PATCH') {
    Object.assign(c, input);
    if (input.status === 'in_progress') c.conclusion = null;
    // سباق محاكى: كتابة متأخرة من تشغيل أقدم تصل مباشرة بعد كتابتنا.
    if (state.lateWriteAfterPatch && state.lateWriteAfterPatch.id === c.id) {
      Object.assign(c, state.lateWriteAfterPatch.payload); state.lateWriteAfterPatch = null;
    }
  }
  out = c;
} else { fail(3, 'fake gh: endpoint غير محاكى: ' + method + ' ' + endpoint); }
fs.writeFileSync(statePath, JSON.stringify(state));
const text = JSON.stringify(out);
if (jq) process.stdout.write(execFileSync('jq', ['-r', jq], { input: text, encoding: 'utf8' }));
else process.stdout.write(text + '\\n');
`,
);
chmodSync(fakeGh, 0o755);

function runBash(script, env) {
  const ghOut = path.join(work, `out-${Math.random().toString(36).slice(2)}`);
  writeFileSync(ghOut, '');
  const res = spawnSync('bash', ['-c', script], {
    env: { PATH: `${work}:${process.env.PATH}`, GITHUB_OUTPUT: ghOut, REPO: 'o/r', GH_TOKEN: 'x', CODEX_BOT_LOGIN: BOT, ...env },
    encoding: 'utf8',
  });
  const outputs = {};
  const raw = readFileSync(ghOut, 'utf8').split('\n');
  for (let i = 0; i < raw.length; i += 1) {
    const heredoc = raw[i].match(/^([a-z_]+)<<(\w+)$/);
    if (heredoc) {
      const vals = [];
      for (i += 1; i < raw.length && raw[i] !== heredoc[2]; i += 1) vals.push(raw[i]);
      outputs[heredoc[1]] = vals.join('\n');
    } else if (raw[i].includes('=')) {
      outputs[raw[i].slice(0, raw[i].indexOf('='))] = raw[i].slice(raw[i].indexOf('=') + 1);
    }
  }
  return { status: res.status, stdout: res.stdout, stderr: res.stderr, outputs };
}

const BOT = 'chatgpt-codex-connector[bot]';
const SHA_A = 'a1'.repeat(20);
const SHA_B = 'b2'.repeat(20);
const receipt = (sha) => ({ user: { login: BOT }, body: `Codex Review: Didn't find any major issues.\n\n**Reviewed commit:** \`${sha.slice(0, 10)}\`` });

function setState(s) {
  writeFileSync(statePath, JSON.stringify({ repo: 'o/r', calls: [], checkRuns: [], nextId: 100, compare: {}, ...s }));
}
const getState = () => JSON.parse(readFileSync(statePath, 'utf8'));
const gateRuns = () => getState().checkRuns.filter((c) => c.name === 'Codex Review Gate');

// تشغيل الـjob كاملاً بنفس شروط if: في الـworkflow (الخطوتان 2 و3 فقط إن كان base_ref == main).
function runGate({ event, generation, signalHeadSha = '', prNumber = '', issueNumber = '' }) {
  const pr = runBash(PR_STEP, {
    EVENT_NAME: event,
    INPUT_PR_NUMBER: prNumber,
    EVENT_ISSUE_NUMBER: issueNumber,
    SIGNAL_HEAD_SHA: signalHeadSha,
    RUN_GENERATION: generation,
  });
  if (pr.status !== 0 || pr.outputs.base_ref !== 'main') return { pr };
  const check = runBash(CHECK_STEP, { PR_NUMBER: pr.outputs.pr_number, HEAD_SHA: pr.outputs.head_sha });
  assert.equal(check.status, 0, `خطوة الفحص فشلت:\n${check.stderr}`);
  const publish = runBash(PUBLISH_STEP, {
    PR_NUMBER: pr.outputs.pr_number,
    HEAD_SHA: pr.outputs.head_sha,
    GENERATION: pr.outputs.generation,
    REVIEWED_COUNT: check.outputs.reviewed_count,
    SUMMARY: check.outputs.summary,
    BADGES: check.outputs.badges,
  });
  return { pr, check, publish };
}

try {
  // 1) نجاح: إشارة PR (workflow_run) وإيصال Codex على الـHEAD ⇒ check-run كانوني واحد success.
  setState({ prs: [{ number: 509, base: 'main', head: { sha: SHA_A }, issueComments: [receipt(SHA_A)] }] });
  let r = runGate({ event: 'workflow_run', generation: '1000.1', signalHeadSha: SHA_A });
  assert.equal(r.publish.status, 0, r.publish.stderr);
  assert.equal(gateRuns().length, 1);
  assert.deepEqual(
    (({ head_sha, status, conclusion, external_id }) => ({ head_sha, status, conclusion, external_id }))(gateRuns()[0]),
    { head_sha: SHA_A, status: 'completed', conclusion: 'success', external_id: '1000.1' },
    'workflow_run + إيصال على الـHEAD ⇒ success على head_sha الصحيح',
  );

  // 2) غياب المراجعة ⇒ in_progress (fail-closed)، لا failure ولا success.
  setState({ prs: [{ number: 509, base: 'main', head: { sha: SHA_A } }] });
  runGate({ event: 'workflow_run', generation: '1001.1', signalHeadSha: SHA_A });
  assert.equal(gateRuns().length, 1);
  assert.equal(gateRuns()[0].status, 'in_progress', 'بلا مراجعة ⇒ in_progress');
  assert.equal(gateRuns()[0].conclusion, null);

  // 3) مراجعة قديمة على sha سابق فقط (push جديد بكود) ⇒ لا تُحتسب ⇒ in_progress.
  setState({
    prs: [{ number: 509, base: 'main', head: { sha: SHA_B }, issueComments: [receipt(SHA_A)] }],
    compare: { [`${SHA_A.slice(0, 10)}...${SHA_B}`]: { status: 'ahead', commits: [{ parents: [{}] }] } },
  });
  runGate({ event: 'workflow_run', generation: '1002.1', signalHeadSha: SHA_B });
  assert.equal(gateRuns().length, 1);
  assert.equal(gateRuns()[0].head_sha, SHA_B);
  assert.equal(gateRuns()[0].status, 'in_progress', 'مراجعة الـsha السابق لا تُحتسب لـHEAD بكود جديد');
  assert.equal(getState().checkRuns.filter((c) => c.head_sha === SHA_A).length, 0, 'لا كتابة على الـsha القديم');

  // 4) إشارة sha قديم (HEAD تقدّم قبل تشغيل الـGate) ⇒ لا PR مطابق ⇒ خروج 0 بلا أي كتابة.
  setState({ prs: [{ number: 509, base: 'main', head: { sha: SHA_B }, issueComments: [receipt(SHA_A)] }] });
  r = runGate({ event: 'workflow_run', generation: '1003.1', signalHeadSha: SHA_A });
  assert.equal(r.pr.status, 0);
  assert.equal(r.publish, undefined, 'لا نشر');
  assert.equal(getState().checkRuns.length, 0, 'إشارة sha قديم لا تكتب شيئاً');

  // 5) PR بنفس الـsha لكن إلى فرع غير main ⇒ لا يُحتسب.
  setState({ prs: [{ number: 77, base: 'dev', head: { sha: SHA_A }, issueComments: [receipt(SHA_A)] }] });
  r = runGate({ event: 'workflow_run', generation: '1004.1', signalHeadSha: SHA_A });
  assert.equal(getState().checkRuns.length, 0, 'PR إلى غير main لا يُقيَّم');

  // 6) head_sha إشارة غير صالح (حقن/طول خاطئ) ⇒ فشل صريح قبل أي استدعاء API.
  for (const bad of ['', 'abc', `${SHA_A}; touch pwned`, SHA_A.toUpperCase()]) {
    setState({ prs: [{ number: 509, base: 'main', head: { sha: SHA_A } }] });
    r = runGate({ event: 'workflow_run', generation: '1005.1', signalHeadSha: bad });
    assert.notEqual(r.pr.status, 0, `sha غير صالح مرفوض: ${JSON.stringify(bad)}`);
    assert.deepEqual(getState().calls, [], 'لا استدعاء API قبل التحقق من الـsha');
  }

  // 7) isStaleHead: push يصل أثناء التشغيل (قراءة pulls/{n} الأخيرة قبل الكتابة ترى sha آخر) ⇒ لا كتابة.
  //    قراءات pulls/509: (1) head (2) base في خطوة pr، (3) الحيّة في publish ⇒ تتغيّر عند الثالثة.
  setState({ prs: [{ number: 509, base: 'main', head: { sha: SHA_A }, headSeq: [SHA_A, SHA_A, SHA_B], issueComments: [receipt(SHA_A)] }] });
  r = runGate({ event: 'workflow_run', generation: '1006.1', signalHeadSha: SHA_A });
  assert.equal(r.publish.status, 0);
  assert.match(r.publish.stdout, /HEAD تغيّر أثناء هذا التشغيل/);
  assert.equal(getState().checkRuns.length, 0, 'HEAD تغيّر أثناء التشغيل ⇒ صفر كتابة');

  // 8) تشغيلان متزامنان على نفس الـHEAD يكتملان بترتيب معكوس: الأحدث (وجد المراجعة) يكتب success
  //    أولاً، ثم الأقدم (قبل المراجعة) يحاول in_progress ⇒ isStaleWrite يمنعه، والنتيجة تبقى success.
  setState({ prs: [{ number: 509, base: 'main', head: { sha: SHA_A }, issueComments: [receipt(SHA_A)] }] });
  runGate({ event: 'issue_comment', generation: '2002.1', issueNumber: '509' });
  const st = getState();
  st.prs[0].issueComments = []; // التشغيل الأقدم رأى الحالة قبل وصول الإيصال
  writeFileSync(statePath, JSON.stringify(st));
  r = runGate({ event: 'workflow_run', generation: '2001.1', signalHeadSha: SHA_A });
  assert.match(r.publish.stdout, /generation أحدث أو مساوية/);
  assert.equal(gateRuns().length, 1, 'لا نسخة مكررة');
  assert.equal(gateRuns()[0].conclusion, 'success', 'تشغيل أقدم لا يطمس نتيجة أحدث');
  assert.equal(gateRuns()[0].external_id, '2002.1');

  // 9) تشغيل أحدث على check-run موجود ⇒ PATCH لنفس الـid (لا POST ثانٍ)، وإعادة محاولة أقدم ممنوعة.
  setState({
    prs: [{ number: 509, base: 'main', head: { sha: SHA_A }, issueComments: [receipt(SHA_A)] }],
    checkRuns: [{ id: 50, name: 'Codex Review Gate', head_sha: SHA_A, status: 'in_progress', conclusion: null, external_id: '3000.1' }],
  });
  runGate({ event: 'workflow_run', generation: '3001.1', signalHeadSha: SHA_A });
  assert.deepEqual(gateRuns().map((c) => [c.id, c.conclusion, c.external_id]), [[50, 'success', '3001.1']]);
  assert.ok(!getState().calls.includes('POST repos/o/r/check-runs'), 'لا POST عند وجود check-run كانوني');
  runGate({ event: 'workflow_run', generation: '3001.1', signalHeadSha: SHA_A });
  assert.equal(gateRuns()[0].external_id, '3001.1', 'نفس الـgeneration لا يعيد الكتابة');

  // 10) نسخ مكررة سابقة (سباق POST قديم) ⇒ الفائز بالـgeneration يُحدَّث، والنسخ الأخرى تُوحَّد بنتيجتنا.
  setState({
    prs: [{ number: 509, base: 'main', head: { sha: SHA_A } }],
    checkRuns: [
      { id: 60, name: 'Codex Review Gate', head_sha: SHA_A, status: 'completed', conclusion: 'success', external_id: '4000.1' },
      { id: 61, name: 'Codex Review Gate', head_sha: SHA_A, status: 'in_progress', conclusion: null, external_id: '4001.1' },
    ],
  });
  runGate({ event: 'workflow_run', generation: '4005.1', signalHeadSha: SHA_A });
  assert.deepEqual(
    gateRuns().map((c) => [c.id, c.status, c.conclusion, c.external_id]),
    [[60, 'in_progress', null, '4005.1'], [61, 'in_progress', null, '4005.1']],
    'بلا مراجعة على الـHEAD: لا تبقى نسخة success قديمة — fail-closed',
  );

  // 11) مصالحة ما بعد الكتابة: كتابة أقدم متأخرة تطمس نتيجتنا مباشرة بعد PATCH ⇒ إعادة تثبيت.
  setState({
    prs: [{ number: 509, base: 'main', head: { sha: SHA_A }, issueComments: [receipt(SHA_A)] }],
    checkRuns: [{ id: 70, name: 'Codex Review Gate', head_sha: SHA_A, status: 'in_progress', conclusion: null, external_id: '5000.1' }],
    lateWriteAfterPatch: { id: 70, payload: { status: 'in_progress', conclusion: null, external_id: '5000.1' } },
  });
  runGate({ event: 'workflow_run', generation: '5001.1', signalHeadSha: SHA_A });
  assert.deepEqual([gateRuns()[0].conclusion, gateRuns()[0].external_id], ['success', '5001.1'], 'المصالحة تعيد النتيجة الأحدث');

  // 12) merge-only ancestor: مراجعة على A ثم merge commit من main فقط ⇒ تبقى صالحة؛ commit كود ⇒ تسقط.
  for (const [commits, expected] of [[[{ parents: [{}, {}] }], 'success'], [[{ parents: [{}, {}] }, { parents: [{}] }], null]]) {
    setState({
      prs: [{ number: 509, base: 'main', head: { sha: SHA_B }, issueComments: [receipt(SHA_A)] }],
      compare: { [`${SHA_A.slice(0, 10)}...${SHA_B}`]: { status: 'ahead', commits } },
    });
    runGate({ event: 'workflow_run', generation: '6000.1', signalHeadSha: SHA_B });
    assert.equal(gateRuns()[0].conclusion, expected, `merge-only fallback: ${JSON.stringify(commits.map((c) => c.parents.length))}`);
  }

  // 13) workflow_dispatch برقم PR غير رقمي ⇒ رفض؛ برقم صالح ⇒ تقييم الـHEAD الحيّ.
  setState({ prs: [{ number: 509, base: 'main', head: { sha: SHA_A }, issueComments: [receipt(SHA_A)] }] });
  r = runGate({ event: 'workflow_dispatch', generation: '7000.1', prNumber: '509; id' });
  assert.notEqual(r.pr.status, 0, 'pr_number غير رقمي مرفوض');
  runGate({ event: 'workflow_dispatch', generation: '7001.1', prNumber: '509' });
  assert.equal(gateRuns()[0].conclusion, 'success');

  // 14) حدث غير متوقع (pull_request_target مثلاً لو أُعيد سهواً) ⇒ فشل صريح لا تقييم ضمني.
  setState({ prs: [{ number: 509, base: 'main', head: { sha: SHA_A } }] });
  r = runGate({ event: 'pull_request_target', generation: '8000.1' });
  assert.notEqual(r.pr.status, 0);
  assert.equal(getState().checkRuns.length, 0);

  // 15) مراجعة من حساب آخر غير Codex لا تُحتسب، حتى لو ذكرت الـsha الصحيح.
  setState({ prs: [{ number: 509, base: 'main', head: { sha: SHA_A }, issueComments: [{ ...receipt(SHA_A), user: { login: 'ozkkhallouf-ux' } }] }] });
  runGate({ event: 'workflow_run', generation: '9000.1', signalHeadSha: SHA_A });
  assert.equal(gateRuns()[0].status, 'in_progress', 'إيصال منتحل من حساب آخر لا يفتح البوابة');
} finally {
  rmSync(work, { recursive: true, force: true });
}

console.log('codex-review-gate.yml steps: 15 سيناريو تنفيذي ناجح (نجاح/فشل/تغيّر SHA/غياب مراجعة/تزامن/نسخ مكررة).');
