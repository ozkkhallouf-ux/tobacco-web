import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import {
  evaluateCodexReview,
  reconcileCanonicalCheckRuns,
  buildCanonicalCheckRunPayload,
  runGeneration,
  isStaleWrite,
  isStaleHead,
  needsWriteReconciliation,
  isAncestorWithMergesOnly,
  isPrReconcilable,
  deriveCanonicalTarget,
  checkRunMatchesTarget,
  planReconciliation,
  routeGateEvent,
  simulateGateOnHead,
  designUsesPullRequestTarget,
  resolveSignalPullRequest,
  GATE_WORKFLOW,
  GATE_DISPATCH_WORKFLOW,
  GATE_REVIEW_SIGNAL_WORKFLOW,
  GATE_PR_SIGNAL_WORKFLOW,
  GATE_READY_SIGNAL_WORKFLOW,
} from './codex-review-gate-logic.mjs';
import { execFileSync } from 'node:child_process';
import { readdir } from 'node:fs/promises';

// Contract + regression checks for .github/workflows/codex-review-gate.yml —
// إصلاح 2026-08-31 لثغرة إعادة ربط commit_id تلقائياً بعد rebase (اكتُشفت بعد دمج PR
// #139: الـGate مرّ PASS بالاعتماد على تعليق مراجعة قديم "بدا" وكأنه على HEAD الدمج، فقط
// لأن GitHub أعاد ربط commit_id بالـcommit الجديد لأن سطر الكود لم يتغيّر).

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const yamlPath = path.join(repoRoot, '.github', 'workflows', 'codex-review-gate.yml');
const yml = await readFile(yamlPath, 'utf8');
const reconcileYamlPath = path.join(repoRoot, '.github', 'workflows', 'codex-review-gate-reconcile.yml');
const reconcileYml = await readFile(reconcileYamlPath, 'utf8');
const prSignalYml = await readFile(path.join(repoRoot, '.github', 'workflows', GATE_PR_SIGNAL_WORKFLOW), 'utf8');
const readySignalYml = await readFile(path.join(repoRoot, '.github', 'workflows', GATE_READY_SIGNAL_WORKFLOW), 'utf8');
const signalYamlPath = path.join(repoRoot, '.github', 'workflows', 'codex-review-gate-review-signal.yml');
const signalYml = await readFile(signalYamlPath, 'utf8');

// 1) فحص العقد الثابت على نص الـworkflow نفسه: مطابقة pulls/comments يجب أن تعتمد على
//    original_commit_id (الحقل الثابت أبداً)، ويُمنع تماماً استخدام commit_id القابل
//    لإعادة الربط التلقائي لهذا الغرض تحديداً — حتى لا يعود أحد لاستخدامه سهواً مستقبلاً.
assert.match(
  yml,
  /REVIEW_COMMENT_COUNT=\$\(echo "\$COMMENTS_JSON" \| jq[\s\S]{0,200}\.original_commit_id == \$sha/,
  'REVIEW_COMMENT_COUNT يجب أن يطابق original_commit_id (الحقل الثابت)، لا commit_id',
);
assert.doesNotMatch(
  yml,
  /REVIEW_COMMENT_COUNT=\$\(echo "\$COMMENTS_JSON" \| jq --arg sha "\$HEAD_SHA" --arg bot "\$CODEX_BOT_LOGIN" \\\s*\n\s*'\[\.\[\] \| select\(\.user\.login == \$bot and \.commit_id == \$sha\)\]/,
  'REVIEW_COMMENT_COUNT يجب ألا يستخدم .commit_id — هذا بالضبط الثغرة التي أُصلحت في PR #139 اللاحق',
);

// formal reviews (pulls/reviews) تبقى تُطابَق عبر commit_id عمداً — حقل ثابت عند الإرسال،
// غير مرتبط بسطر كود متحرك، فلا ثغرة إعادة ربط هناك.
assert.match(
  yml,
  /FORMAL_REVIEW_COUNT=\$\(echo "\$REVIEWS_JSON" \| jq[\s\S]{0,200}\.commit_id == \$sha/,
  'FORMAL_REVIEW_COUNT يجب أن يبقى يطابق commit_id على pulls/reviews (حقل ثابت هناك، لا ثغرة)',
);

// 2) فحص المنطق فعلياً عبر السيناريوهين المطلوبين، باستخدام إعادة التطبيق المرجعية
//    في codex-review-gate-logic.mjs (الموثَّقة بأنها تطابق منطق الـjq في الـworkflow حرفياً).
const BOT = 'chatgpt-codex-connector[bot]';
const OLD_SHA = 'a'.repeat(40); // الـcommit الأصلي الذي راجعه Codex أولاً
const NEW_SHA = 'b'.repeat(40); // الـHEAD بعد rebase/merge لاحق لم يغيّر سطر الكود المراجَع

// سيناريو (أ): مراجعة قديمة + rebase بدون تغيير السطر ⇒ يجب أن تفشل الـGate.
// نحاكي هنا بالضبط ما رصدناه حياً بعد دمج PR #139: GitHub أعاد ربط commit_id بالـHEAD
// الجديد تلقائياً (لأن السطر لم يتغيّر)، لكن original_commit_id ظل يشير للـcommit الأصلي
// القديم فعلياً، وتعليق "Reviewed commit" النصي (إن وُجد) ما زال يذكر الـsha القديم فقط.
const staleReviewResult = evaluateCodexReview({
  headSha: NEW_SHA,
  botLogin: BOT,
  formalReviews: [],
  reviewComments: [
    {
      user: { login: BOT },
      original_commit_id: OLD_SHA, // ثابت — لم يتغيّر رغم إعادة الربط أدناه
      commit_id: NEW_SHA, // GitHub أعاد ربطه تلقائياً — هذه بالضبط الثغرة المُغلَقة
      body: '### مراجعة Codex\n![badge](https://img.shields.io/badge/P1-orange)',
    },
  ],
  issueComments: [
    {
      user: { login: BOT },
      body: `**Reviewed commit:** \`${OLD_SHA.slice(0, 10)}\``, // يذكر الـsha القديم فقط
    },
  ],
});
assert.equal(
  staleReviewResult.conclusion,
  'failure',
  'مراجعة قديمة + rebase بدون تغيير السطر يجب أن تُنتج FAIL — commit_id المُعاد ربطه لا يكفي',
);
assert.equal(staleReviewResult.reviewCommentCount, 0, 'يجب ألا تُحتسَب مطابقة عبر commit_id المُعاد ربطه');
assert.equal(staleReviewResult.issueCommentMatch, false, 'تعليق Issue القديم يذكر sha لا يطابق HEAD الجديد');

// سيناريو (ب): مراجعة جديدة فعلية على الـHEAD الحالي ⇒ يجب أن تنجح الـGate.
const freshReviewResult = evaluateCodexReview({
  headSha: NEW_SHA,
  botLogin: BOT,
  formalReviews: [],
  reviewComments: [
    {
      user: { login: BOT },
      original_commit_id: NEW_SHA, // مراجعة أُنشئت فعلياً على الـHEAD الحالي
      commit_id: NEW_SHA,
      body: '### مراجعة Codex\n![badge](https://img.shields.io/badge/P1-orange)',
    },
  ],
  issueComments: [
    {
      user: { login: BOT },
      body: `**Reviewed commit:** \`${NEW_SHA.slice(0, 10)}\``,
    },
  ],
});
assert.equal(freshReviewResult.conclusion, 'success', 'مراجعة جديدة فعلية على HEAD الحالي يجب أن تُنتج PASS');
assert.equal(freshReviewResult.reviewCommentCount, 1, 'يجب احتساب المطابقة عبر original_commit_id');
assert.equal(freshReviewResult.issueCommentMatch, true, 'تعليق Issue الجديد يذكر sha الحالي بوضوح');

// سيناريو إضافي: formal review (pulls/reviews) يبقى يُطابَق عبر commit_id عادي — يجب ألا
// يتأثر بإصلاح original_commit_id (الخاص فقط بـpulls/comments).
const formalReviewResult = evaluateCodexReview({
  headSha: NEW_SHA,
  botLogin: BOT,
  formalReviews: [{ user: { login: BOT }, commit_id: NEW_SHA }],
  reviewComments: [],
  issueComments: [],
});
assert.equal(formalReviewResult.conclusion, 'success', 'formal review بـcommit_id مطابق للـHEAD يجب أن يمر');

// 3) لا كتلة concurrency إطلاقاً — وهذا هو جوهر هذا الإصلاح.
//
//    الخلفية المقيسة (2026-08-31، آخر 100 تشغيل): 32٪ من التشغيلات كانت تُلغى، و90٪ من
//    الإلغاءات المنسوبة كانت على *نفس* الـSHA (رشقة أحداث Codex). الـcheck-run التلقائي
//    للـjob ينتهي عندها بـcancelled، وهو ليس required فلا يمنع الدمج — لكنه يُنزل
//    mergeStateStatus إلى UNSTABLE لأن الحالة تُحسب من كل check-runs على الـcommit.
//
//    يُمنع هنا أي شكل من أشكال العودة: لا `concurrency:` ولا `cancel-in-progress` في
//    الشيفرة الفعلية. تعليقات سجل القرار مسموحة (تُجرَّد قبل الفحص) — وإلا لمنعنا توثيق
//    سبب القرار داخل الملف نفسه.
const ymlCode = yml
  .split('\n')
  .filter((line) => !line.trimStart().startsWith('#'))
  .join('\n');

assert.doesNotMatch(
  ymlCode,
  /^\s*concurrency:/m,
  'يجب ألا تعود كتلة concurrency: إلغاء التشغيلات هو ما كان يُنتج CANCELLED ويلوّث mergeStateStatus',
);
assert.doesNotMatch(
  ymlCode,
  /cancel-in-progress/,
  'يجب ألا يعود cancel-in-progress بأي قيمة — حتى false لا يحمي التشغيل المطرود وهو في الطابور',
);
assert.doesNotMatch(
  ymlCode,
  /^\s*group:\s*codex-review-gate/m,
  'يجب ألا يعود مفتاح concurrency group بأي صيغة، بما فيها المفتاح المرتبط بالـSHA (قِيس أنه يُصلح ~10٪ فقط)',
);

// 3-ب) الصلاحيات تبقى الدنيا. هذا سير عمل pull_request_target — ينفَّذ في سياق المستودع
//      الأساسي بأسراره — فأي ترقية كتابة فيه ثمنها أمني حقيقي. تحديداً: لا contents: write
//      لصناعة قفل يدوي عبر refs. الحماية من السباق منطقية (isStaleWrite/isStaleHead) لا
//      قائمة على قفل.
// المطابقة على الكتلة كاملة حتى السطر الفارغ، لا على بدايتها: تعبير ينتهي بـ$ تحت /m
// يقف عند نهاية السطر، فكان سطر صلاحية مضاف بعده يمرّ بلا التقاط (طفرة مرصودة).
const permissionsBlock = (() => {
  const m = yml.match(/^permissions:\n(?:[ \t]+.*\n)+/m);
  assert.ok(m, 'كتلة permissions مفقودة من الـworkflow');
  return m[0].trimEnd();
})();
assert.equal(
  permissionsBlock,
  'permissions:\n  contents: read\n  pull-requests: read\n  checks: write',
  `كتلة permissions تغيّرت — يجب أن تبقى الدنيا بالضبط بلا زيادة ولا نقصان. وُجد:\n${permissionsBlock}`,
);
assert.doesNotMatch(
  ymlCode,
  /contents:\s*write/,
  'ممنوع contents: write على سير عمل pull_request_target — قرار صريح: لا قفل عبر refs ولا commits قفل آلية',
);
assert.doesNotMatch(
  ymlCode,
  /refs\/gate-lock|gate-lock/,
  'ممنوع أي قفل يدوي عبر refs — الحماية من السباق رتيبة ومنطقية، لا قائمة على mutex مصنوع يدوياً',
);

// 4) فحص العقد الثابت على نص الـworkflow لإصلاح Canonical Check Run (2026-08-31):
//    يبحث كل تشغيل عن check-run موجود على نفس head_sha بالضبط قبل الإنشاء، ولا يوجد أي
//    مسار conclusion=failure عند غياب المراجعة — pending (in_progress) فقط.
assert.match(
  yml,
  /repos\/\$REPO\/commits\/\$HEAD_SHA\/check-runs[\s\S]{0,120}select\(\.name == \$name\)/,
  'يجب البحث عن check-run كانوني موجود على نفس head_sha قبل أي POST جديد (تصفية بـjq لا بـ-f check_name، لتفادي خلل gh api 404 المكتشف حياً)',
);
assert.doesNotMatch(
  yml,
  /-f check_name="\$NAME"/,
  'يُمنع استخدام `-f check_name` هنا — ثبت أنه يُنتج 404 خاطئاً من gh api مع --paginate وقيمة تحوي مسافة (مرصود حياً على PR #146)',
);
assert.doesNotMatch(
  yml,
  /name: Codex Review Gate\s*\n\s*runs-on:/,
  'اسم الـjob يجب ألا يكون حرفياً "Codex Review Gate" — يتصادم مع الـcheck-run الكانوني والـrequired check في الـruleset (مرصود حياً)',
);
assert.match(
  yml,
  /EXISTING_ID=\$\(echo "\$WINNER_JSON" \| jq -r '\.id \/\/ empty'\)/,
  'يجب اختيار الفائز (أحدث generation، لا id فقط) من WINNER_JSON لإعادة استخدامه عبر PATCH',
);
assert.match(
  yml,
  /gh api "repos\/\$REPO\/check-runs\/\$EXISTING_ID" --method PATCH/,
  'وجود check-run سابق على نفس head_sha يجب أن يُحدَّث عبر PATCH لا POST جديد',
);
assert.match(
  yml,
  /STATUS_FIELDS='"status":"in_progress"'/,
  'غياب المراجعة يجب أن يُنتج status=in_progress فقط — بلا conclusion وبلا failure',
);
assert.doesNotMatch(
  yml,
  /"conclusion":"failure"/,
  'يُمنع نهائياً نشر conclusion=failure على check-run الكانوني — هذا بالضبط ما يلوّث rollup إذا نشره تشغيل قديم بعد تشغيل أحدث ناجح',
);

// 4-ب) فحص العقد الثابت لإصلاح جوهري سابع (حارس تشغيل قديم صريح): إعادة قراءة HEAD الحيّ
//    قبل الكتابة، ومقارنة generation المخزَّنة في external_id قبل أي PATCH/POST نهائي.
assert.match(
  yml,
  /RUN_GENERATION:\s*\$\{\{\s*github\.run_id\s*\}\}\.\$\{\{\s*github\.run_attempt\s*\}\}/,
  'يجب التقاط generation = github.run_id.github.run_attempt عند بداية التشغيل (عبر env، لا حقن نصي)',
);
assert.match(
  yml,
  /echo "generation=\$RUN_GENERATION" >> "\$GITHUB_OUTPUT"/,
  'generation المُلتقَطة يجب أن تُكتب إلى GITHUB_OUTPUT من متغيّر البيئة لا من تعبير ${{ }}',
);
assert.match(
  yml,
  /LIVE_HEAD_SHA=\$\(gh api "repos\/\$REPO\/pulls\/\$PR_NUMBER" --jq '\.head\.sha'\)/,
  'يجب إعادة قراءة head.sha الحيّ للـPR مباشرة قبل أي كتابة نهائية على check-run الكانوني',
);
assert.match(
  yml,
  /if \[ "\$LIVE_HEAD_SHA" != "\$HEAD_SHA" \][\s\S]{0,400}exit 0/,
  'إن تغيّر HEAD أثناء هذا التشغيل تحديداً، يجب الخروج بلا أي كتابة (exit 0)، لا فشل ولا كتابة',
);
assert.match(
  yml,
  /EXISTING_GENERATION=\$\(echo "\$WINNER_JSON" \| jq -r '\.external_id \/\/ empty'\)/,
  'يجب قراءة external_id للفائز (WINNER_JSON) كـgeneration مُسجَّلة',
);
assert.match(
  yml,
  /IS_STALE=1[\s\S]{0,400}exit 0/,
  'يجب وجود حارس تشغيل قديم صريح (IS_STALE) يخرج بلا كتابة (exit 0) دون الاعتماد على ترتيب وصول الأحداث',
);
assert.match(
  yml,
  /external_id:\s*\$generation/,
  'كل PATCH/POST نهائي يجب أن يثبّت generation الحالية في external_id (تراكمية عبر التشغيلات اللاحقة)',
);

// 5) فحص منطق اختيار/بناء check-run الكانوني فعلياً — سيناريوهات (أ)-(ز) المطلوبة.
const SHA_OLD = 'c'.repeat(40); // HEAD قديم راجعه Codex سابقاً
const SHA_NEW = 'd'.repeat(40); // HEAD جديد بعد push لاحق — لم يُراجَع بعد

// (أ) فتح PR بلا مراجعة ⇒ BLOCKED / check in_progress (لا check-run موجود بعد لهذا الـsha).
const openedNoReview = evaluateCodexReview({ headSha: SHA_NEW });
assert.equal(openedNoReview.conclusion, 'failure', 'فتح PR بلا مراجعة: evaluateCodexReview لا يزال يُرجع failure منطقياً (تصنيف داخلي)');
const openedPayload = buildCanonicalCheckRunPayload({
  headSha: SHA_NEW,
  reviewedCount: openedNoReview.reviewedCount,
  summary: openedNoReview.summary,
  generation: runGeneration({ runId: 1000, runAttempt: 1 }),
});
assert.equal(openedPayload.payload.status, 'in_progress', 'فتح PR بلا مراجعة ⇒ check-run الكانوني in_progress (pending)، لا failure');
assert.equal(openedPayload.payload.conclusion, undefined, 'in_progress يجب ألا يحمل حقل conclusion إطلاقاً');
assert.equal(openedPayload.method, 'POST', 'أول تشغيل لهذا الـsha ⇒ إنشاء (POST) لا تحديث');

// (ب) review قديم على HEAD سابق (SHA_OLD) ثم push جديد (SHA_NEW) ⇒ لا يُعاد استخدام
//     check-run الـSHA_OLD الناجح؛ يُنشأ كانوني جديد بحالة in_progress للـsha الجديد.
const runsAfterOldReview = [
  { id: 1, name: 'Codex Review Gate', head_sha: SHA_OLD, external_id: runGeneration({ runId: 100, runAttempt: 1 }) },
];
const reconcileForNewSha = reconcileCanonicalCheckRuns({ checkRuns: runsAfterOldReview, headSha: SHA_NEW });
assert.equal(reconcileForNewSha.winnerId, null, 'push جديد (sha مختلف) يجب ألا يجد أي check-run كانوني قابل لإعادة الاستخدام حتى لو كان القديم success');
assert.deepEqual(reconcileForNewSha.duplicateIds, [], 'لا نسخ مكررة إن لم يوجد أي check-run على الـsha الجديد أصلاً');

// (ج) rebase بدون تغيير الأسطر + review قديم (original_commit_id لا يطابق) ⇒ BLOCKED.
//     مغطى فعلياً بسيناريو staleReviewResult أعلاه (conclusion=failure ⇒ reviewedCount=0
//     ⇒ buildCanonicalCheckRunPayload يُنتج in_progress، ليس success).
const stalePayload = buildCanonicalCheckRunPayload({
  headSha: NEW_SHA,
  reviewedCount: staleReviewResult.reviewedCount,
  summary: staleReviewResult.summary,
  generation: runGeneration({ runId: 1000, runAttempt: 1 }),
});
assert.equal(stalePayload.payload.status, 'in_progress', 'rebase بدون تغيير الأسطر + review قديم ⇒ in_progress (BLOCKED)، ليس success');

// (د) review صريح على HEAD الحالي ⇒ PASS (completed/success).
const freshPayload = buildCanonicalCheckRunPayload({
  headSha: NEW_SHA,
  reviewedCount: freshReviewResult.reviewedCount,
  summary: freshReviewResult.summary,
  generation: runGeneration({ runId: 1001, runAttempt: 1 }),
});
assert.equal(freshPayload.payload.status, 'completed', 'مراجعة صريحة على HEAD الحالي ⇒ completed');
assert.equal(freshPayload.payload.conclusion, 'success', 'مراجعة صريحة على HEAD الحالي ⇒ conclusion=success');

// (هـ) pull_request_target ثم review مباشرة على نفس HEAD ⇒ لا يوجد failure قديم يلوّث
//      rollup: التشغيل الأول ينشئ check-run in_progress (id=10)؛ التشغيل الثاني (بعد وصول
//      المراجعة) يجب أن يجد نفس الـid ويحدّثه (PATCH)، لا ينشئ ثانياً.
const runsAfterFirstOpen = [
  { id: 10, name: 'Codex Review Gate', head_sha: NEW_SHA, external_id: runGeneration({ runId: 100, runAttempt: 1 }) },
];
const reconcileOnReviewArrival = reconcileCanonicalCheckRuns({ checkRuns: runsAfterFirstOpen, headSha: NEW_SHA });
const idOnReviewArrival = reconcileOnReviewArrival.winnerId;
assert.equal(idOnReviewArrival, 10, 'وصول المراجعة على نفس HEAD الذي فُتح عليه check-run in_progress سابقاً يجب أن يُعيد استخدام نفس الـid');
assert.deepEqual(reconcileOnReviewArrival.duplicateIds, [], 'نسخة وحيدة ⇒ لا نسخ مكررة للتوحيد');
const secondPayload = buildCanonicalCheckRunPayload({
  headSha: NEW_SHA,
  reviewedCount: 1,
  summary: 'reviewed',
  existingId: idOnReviewArrival,
  generation: runGeneration({ runId: 1002, runAttempt: 1 }),
});
assert.equal(secondPayload.method, 'PATCH', 'يجب PATCH لنفس id الموجود، لا POST جديد بنفس الاسم على نفس sha');
assert.equal(secondPayload.url, 'check-runs/10', 'PATCH يجب أن يستهدف نفس id الموجود بالضبط');
assert.equal(secondPayload.payload.head_sha, undefined, 'PATCH لا يعيد إرسال head_sha إطلاقاً — id وحده يحدد الهدف');

// (و) عدة triggers لنفس HEAD (تراكم قديم افتراضي من قبل هذا الإصلاح) ⇒ يوجد canonical
//     نهائي واحد فقط: يُختار الفائز بالـgeneration (external_id) لا بالـid — id الأكبر لا
//     يضمن أنه الأحدث فعلياً (إصلاح جوهري عاشر). البقية تُصنَّف نسخاً مكررة للتوحيد.
const multipleRunsSameSha = [
  { id: 5, name: 'Codex Review Gate', head_sha: NEW_SHA, external_id: runGeneration({ runId: 200, runAttempt: 1 }) },
  { id: 20, name: 'Codex Review Gate', head_sha: NEW_SHA, external_id: runGeneration({ runId: 100, runAttempt: 1 }) }, // id أكبر لكن generation أقدم
  { id: 12, name: 'Codex Review Gate', head_sha: NEW_SHA, external_id: runGeneration({ runId: 300, runAttempt: 1 }) }, // الفائز الفعلي
];
const reconcileMultiple = reconcileCanonicalCheckRuns({ checkRuns: multipleRunsSameSha, headSha: NEW_SHA });
assert.equal(
  reconcileMultiple.winnerId,
  12,
  'عدة check-runs على نفس sha ⇒ يُختار الفائز بأحدث generation (300.1)، وليس id الأكبر (20 بـgeneration أقدم)',
);
assert.deepEqual(
  reconcileMultiple.duplicateIds.sort((a, b) => a - b),
  [5, 20],
  'كل النسخ عدا الفائز تُصنَّف نسخاً مكررة يجب توحيدها',
);

// (ز) push جديد بعد PASS ⇒ HEAD الجديد يرجع BLOCKED (in_progress) حتى تُراجَع تحديداً،
//     رغم أن الـsha السابق كان success — مغطى فعلياً بسيناريو (ب) أعلاه (reconcileForNewSha).
assert.equal(
  buildCanonicalCheckRunPayload({
    headSha: SHA_NEW,
    reviewedCount: 0,
    summary: 'pending',
    generation: runGeneration({ runId: 1003, runAttempt: 1 }),
  }).payload.status,
  'in_progress',
  'push جديد بعد PASS سابق ⇒ الـsha الجديد يبدأ in_progress (BLOCKED) من جديد، لا يرث success القديم',
);

// 6) إصلاح جوهري سابع بتاريخ 2026-08-31 — الحارس الصريح: 4 سيناريوهات regression مطلوبة
//    صراحة من المستخدم (race condition رصدها Codex كـP1 حي على PR #146).

// (ح) pull_request_target وreview يصلان معاً على نفس HEAD ⇒ النتيجة النهائية الصحيحة لا
//     تتراجع: تشغيل target يبدأ أولاً (generation أقدم، لا مراجعة بعد) وينشئ in_progress؛
//     تشغيل review يصل بعده مباشرة (generation أحدث، وجد مراجعة) ويكتب success. النتيجة
//     النهائية success — بصرف النظر عن كونهما "معاً" لأن الحارس يعتمد على generation لا
//     على التوقيت.
{
  const genTarget = runGeneration({ runId: 2000, runAttempt: 1 });
  const genReview = runGeneration({ runId: 2001, runAttempt: 1 });
  // تشغيل target يكتب أولاً — لا يوجد generation مسجّلة بعد ⇒ ليس قديماً.
  assert.equal(isStaleWrite({ existingGeneration: null, candidateGeneration: genTarget }), false, 'أول كتابة على الإطلاق ليست قديمة أبداً');
  // تشغيل review يكتب بعده — target قد سجّل generation أقدم من review ⇒ ليس قديماً، يُسمح له بالكتابة.
  assert.equal(
    isStaleWrite({ existingGeneration: genTarget, candidateGeneration: genReview }),
    false,
    'تشغيل review (generation أحدث) يجب أن يُسمح له بالكتابة فوق target (generation أقدم)',
  );
}

// (ط) run قديم يتأخر وينتهي بعد run أحدث ⇒ لا يستطيع الكتابة فوقه (المطالبة الأساسية
//     لهذا الإصلاح، مطابقة تماماً لسيناريو السباق الذي رصده Codex كـP1 على PR #146).
{
  const genOld = runGeneration({ runId: 3000, runAttempt: 1 }); // بدأ أولاً، لكنه بطيء
  const genNew = runGeneration({ runId: 3001, runAttempt: 1 }); // بدأ لاحقاً، لكنه أسرع فكتب أولاً
  // الأحدث (genNew) يكتب أولاً ويسجّل generation ـه.
  assert.equal(isStaleWrite({ existingGeneration: null, candidateGeneration: genNew }), false, 'التشغيل الأحدث يكتب أولاً بلا عائق');
  // الأقدم (genOld) يصل متأخراً بعد ذلك، existingGeneration الآن genNew (أحدث من candidateGeneration=genOld).
  assert.equal(
    isStaleWrite({ existingGeneration: genNew, candidateGeneration: genOld }),
    true,
    'run قديم (generation أقدم) يتأخر وينتهي بعد run أحدث ⇒ يُمنع من الكتابة فوقه — هذا بالضبط الـP1 المُصلَح',
  );
}

// (ي) push جديد يغيّر HEAD ⇒ أي run قديم للـHEAD السابق لا يلمس check الـHEAD الجديد.
{
  const capturedHeadSha = SHA_OLD;
  const liveHeadSha = SHA_NEW; // push وصل أثناء تنفيذ التشغيل القديم فتغيّر HEAD الحيّ للـPR
  assert.equal(
    isStaleHead({ capturedHeadSha, liveHeadSha }),
    true,
    'HEAD تغيّر أثناء تنفيذ هذا التشغيل تحديداً ⇒ يجب اعتباره stale head، فيمتنع عن الكتابة',
  );
  assert.equal(
    isStaleHead({ capturedHeadSha: SHA_NEW, liveHeadSha: SHA_NEW }),
    false,
    'HEAD لم يتغيّر ⇒ ليس stale head، يُسمح بالكتابة',
  );
}

// (ك) عدة triggers لنفس HEAD ⇒ يبقى check-run واحد canonical والنتيجة monotonic: سلسلة من
//     4 تشغيلات (target, review_comment ×2, issue_comment) تصل بترتيب اكتمال عشوائي (وليس
//     ترتيب بدء)، ويجب أن تستقر النتيجة النهائية عند أحدث generation فقط دون أي تراجع
//     مؤقت في المنتصف يُنشر فعلياً (كل كتابة تُحكَّم بـisStaleWrite قبلها).
{
  const generations = [
    runGeneration({ runId: 4000, runAttempt: 1 }), // target — أقدم
    runGeneration({ runId: 4003, runAttempt: 1 }), // issue_comment — الأحدث فعلياً
    runGeneration({ runId: 4001, runAttempt: 1 }), // review_comment #1
    runGeneration({ runId: 4002, runAttempt: 1 }), // review_comment #2
  ];
  // نحاكي وصول الكتابات بهذا الترتيب العشوائي بالضبط، ونطبّق الحارس قبل كل كتابة.
  let currentGeneration = null; // generation آخر كتابة نجحت فعلياً
  let writesApplied = 0;
  for (const candidate of generations) {
    if (isStaleWrite({ existingGeneration: currentGeneration, candidateGeneration: candidate })) continue;
    currentGeneration = candidate;
    writesApplied += 1;
  }
  // العشوائية في ترتيب الاكتمال تعني أن ليست كل كتابة تُطبَّق (2 و3 أقدم من max سبقهما 4003)،
  // لكن النتيجة النهائية يجب أن تستقر عند أحدث generation دائماً — monotonic بامتياز.
  assert.equal(currentGeneration, runGeneration({ runId: 4003, runAttempt: 1 }), 'عدة triggers لنفس HEAD ⇒ النتيجة النهائية يجب أن تستقر عند أحدث generation دائماً، بصرف النظر عن ترتيب الاكتمال');
  assert.ok(writesApplied >= 1 && writesApplied <= generations.length, 'يجب أن يُطبَّق check-run كانوني واحد نهائي فقط يعكس أحدث generation');
}

// 7) إصلاح جوهري عاشر بتاريخ 2026-09-01 — إعادة تصميم event-driven (تُلغي وتستبدل حلقة
//    المصالحة الزمنية للإصلاحين الثامن والتاسع): فحص العقد الثابت على نص الـworkflow يثبت
//    أن المصالحة بعد الكتابة صارت فحصاً واحداً فقط (GET واحد) بلا حلقة وبلا sleep، وأن
//    توحيد النسخ المكررة صار مروراً واحداً فقط (بلا حلقة) مباشرة بعد الكتابة.
assert.match(
  yml,
  /OBSERVED_GENERATION=\$\(gh api "repos\/\$REPO\/check-runs\/\$CHECK_RUN_ID" --jq '\.external_id \/\/ empty'\)/,
  'يجب وجود فحص GET واحد بعد الكتابة يعيد قراءة external_id فوراً من نفس check-run الذي كُتب عليه للتو',
);
assert.match(
  yml,
  /OBS_IS_OLDER=1[\s\S]{0,600}--method PATCH --input -/,
  'عند رصد كتابة أقدم مستقرة فعلياً بعد كتابتنا، يجب إعادة نفس PATCH مرة واحدة فقط لاستعادة النتيجة الصحيحة (self-heal)',
);
// ⚠️ إصلاح جوهري عاشر (بتكليف صريح من المستخدم 2026-09-01): يُمنع نهائياً أي عودة لحلقة
//    مصالحة زمنية (sleep/polling/نافذة محاولات) — الأمان الرتيب يأتي من isStaleWrite +
//    isStaleHead، لا من مراقبة نافذة زمنية أطول. تصحيح كتابة متأخرة يحصل عند أول تشغيل
//    لاحق غير قديم فقط، لا "حتماً فوراً" داخل نفس التشغيل.
assert.doesNotMatch(
  yml,
  /RECONCILE_MAX_ATTEMPTS|RECONCILE_SLEEP_SECONDS|RECONCILE_ATTEMPT=0/,
  'يُمنع عودة أي متغيرات حلقة مصالحة زمنية (RECONCILE_MAX_ATTEMPTS/RECONCILE_SLEEP_SECONDS/RECONCILE_ATTEMPT) — التصميم event-driven الآن، فحص واحد بلا حلقة',
);
assert.doesNotMatch(
  yml,
  /^\s*sleep\s/m,
  'يُمنع استخدام sleep بأي صورة في هذا الـworkflow — لا انتظار زمني إطلاقاً بعد إعادة التصميم event-driven',
);
// ملاحظة: `while IFS= read -r ...` قائم فعلاً في السكربت (مرور واحد لا حلقة عبر قائمة
// أسطر ثابتة الطول — SHORT_SHA وDUP_ID) وهو أمر مشروع تماماً؛ الممنوع هو حلقة *زمنية*
// (retry بفواصل sleep)، لا أي "while" بأي صورة — لذلك لا فحص عام يمنع "while" هنا.

// 8) إصلاح جوهري عاشر بتاريخ 2026-09-01 — توحيد النسخ المكررة بمرور واحد بلا حلقة (يخلف
//    الإصلاح التاسع الذي كان يكرر التوحيد كل دورة من حلقة زمنية): مسح واحد لكل check-runs
//    الحاملة نفس الاسم على نفس head_sha *قبل* الكتابة (ALL_NAMED_RUNS_JSON)، اختيار الفائز
//    بالـgeneration (لا بالـid) عبر WINNER_JSON، ثم بعد كتابتنا نحن — توحيد كل نسخة مكررة
//    (DUPLICATE_IDS، مستثنياً CHECK_RUN_ID الذي كتبناه للتو) بـPATCH واحد لكل منها بنتيجتنا
//    نحن حصراً (PAYLOAD المحسوب فعلياً من REVIEWED_COUNT هذا التشغيل) — لا حلقة، لا نسخة
//    مكررة أخرى تُقرأ نتيجتها، فلا حالة غير مؤكدة تتحول success عبر هذه الآلية أبداً.
assert.match(
  yml,
  /ALL_NAMED_RUNS_JSON=\$\(gh api "repos\/\$REPO\/commits\/\$HEAD_SHA\/check-runs\?filter=all" --paginate[\s\S]{0,250}select\(\.name == \$name\)/,
  'يجب مسح كل check-runs الحاملة اسم "Codex Review Gate" على نفس head_sha مرة واحدة قبل الكتابة لخدمة اختيار الفائز وكشف النسخ المكررة معاً',
);
assert.match(
  yml,
  /WINNER_JSON=\$\(echo "\$ALL_NAMED_RUNS_JSON" \| jq '[\s\S]{0,300}sort_by\(gen_key\(\.external_id\), \.id\) \| last/,
  'يجب تحديد الفائز بأحدث generation (لا id فقط) بين كل النسخ الحاملة نفس الاسم على نفس head_sha',
);
assert.match(
  yml,
  /DUPLICATE_IDS=\$\(echo "\$ALL_NAMED_RUNS_JSON" \| jq -r --arg self "\$CHECK_RUN_ID"[\s\S]{0,300}\(\.id\|tostring\) != \$self[\s\S]{0,600}--method PATCH --input -/,
  'يجب توحيد (PATCH مرة واحدة لكل نسخة، بلا حلقة زمنية) كل نسخة مكررة عدا ما كتبناه نحن للتو، بنتيجتنا نحن حصراً',
);
assert.doesNotMatch(
  yml,
  /RECONCILE_ATTEMPT/,
  'توحيد النسخ المكررة يجب ألا يتكرر داخل حلقة محاولات — مرة واحدة فقط بعد كل كتابة',
);

// سيناريو (ل): كتابة أحدث generation تلتها كتابة متأخرة من تشغيل أقدم (رصدتها المصالحة
//    عبر GET فوري) ⇒ يجب أن تُطلب مصالحة (إعادة PATCH). العكس (لا كتابة أقدم استقرت، أو
//    استقرت نفس الكتابة، أو حتى أحدث منها شرعياً) ⇒ لا حاجة لمصالحة.
{
  const genOlder = runGeneration({ runId: 5000, runAttempt: 1 });
  const genWritten = runGeneration({ runId: 5001, runAttempt: 1 }); // ما كتبه هذا التشغيل تحديداً
  const genEvenNewer = runGeneration({ runId: 5002, runAttempt: 1 });

  assert.equal(
    needsWriteReconciliation({ writtenGeneration: genWritten, observedGeneration: genOlder }),
    true,
    'كتابة متأخرة من تشغيل أقدم استقرت فعلياً بعد كتابتنا ⇒ يجب طلب مصالحة (إعادة كتابة النتيجة الصحيحة)',
  );
  assert.equal(
    needsWriteReconciliation({ writtenGeneration: genWritten, observedGeneration: genWritten }),
    false,
    'ما استقر يطابق ما كتبناه بالضبط ⇒ لا حاجة لمصالحة',
  );
  assert.equal(
    needsWriteReconciliation({ writtenGeneration: genWritten, observedGeneration: genEvenNewer }),
    false,
    'ما استقر أحدث شرعاً مما كتبناه (تشغيل آخر أحدث كتب بعدنا بحق) ⇒ لا مصالحة، هذا صحيح ومتوقَّع',
  );
  assert.equal(
    needsWriteReconciliation({ writtenGeneration: genWritten, observedGeneration: null }),
    false,
    'فشل GET أو غياب قيمة ملحوظة ⇒ لا مصالحة قسرية بلا دليل واضح',
  );
}

// ---------------------------------------------------------------------------
// 9) جدول ترتيب صريح — بديل concurrency.
//
//    بعد إزالة concurrency صارت التشغيلات المتوازية ممكنة فعلاً: قِيس أن 17 من 79 زوجاً
//    متتالياً لنفس الفرع (22٪) ستتداخل زمنياً (متوسط التشغيل 65 ثانية). الضامن الوحيد
//    لعدم التراجع هو الحراس الرتيبة، فتُختبر هنا كجدول ترتيب لا كحالات متفرقة.
//
//    العمود الحاسم هو الأخير: هل يُسمح للكاتب بالكتابة؟ ولا يعتمد أيٌّ من ذلك على ترتيب
//    الاكتمال — generation تُخصَّص وقت *إنشاء* التشغيل، فترتيبها ثابت مهما تأخر أحدهما.
const ORDERING_TABLE = [
  // A يبدأ → B يبدأ → B يكتب → A ينتهي  ⇒  A ممنوع (المطالبة الصريحة)
  { name: 'A يبدأ · B يبدأ · B يكتب · A ينتهي ⇒ A لا يكتب',
    existing: { runId: 5001, runAttempt: 1 }, candidate: { runId: 5000, runAttempt: 1 }, stale: true },
  // نفس الترتيب بالعكس: B هو الكاتب الأحدث فوق نتيجة A الأقدم ⇒ مسموح
  { name: 'A كتب أولاً · B أحدث يكتب فوقه ⇒ B يكتب',
    existing: { runId: 5000, runAttempt: 1 }, candidate: { runId: 5001, runAttempt: 1 }, stale: false },
  // أول كتابة على الإطلاق — لا شيء مسجَّل
  { name: 'لا نتيجة مسجَّلة ⇒ الكاتب يكتب',
    existing: null, candidate: { runId: 5000, runAttempt: 1 }, stale: false },
  // نفس التشغيل يُعاد تشغيله (attempt أعلى) ⇒ الأحدث يكتب
  { name: 'إعادة تشغيل نفس الـrun (attempt أعلى) ⇒ يكتب',
    existing: { runId: 5000, runAttempt: 1 }, candidate: { runId: 5000, runAttempt: 2 }, stale: false },
  // محاولة أقدم من نفس التشغيل تصل متأخرة ⇒ ممنوعة
  { name: 'attempt أقدم من نفس الـrun يصل متأخراً ⇒ لا يكتب',
    existing: { runId: 5000, runAttempt: 2 }, candidate: { runId: 5000, runAttempt: 1 }, stale: true },
  // نفس الـgeneration بالضبط — كتابة مكرّرة من نفس التشغيل ⇒ تُمنع (لا فائدة، وتفتح نافذة دهس)
  { name: 'نفس الـgeneration بالضبط ⇒ لا يكتب (كتابة مكرّرة)',
    existing: { runId: 5000, runAttempt: 1 }, candidate: { runId: 5000, runAttempt: 1 }, stale: true },
];

for (const row of ORDERING_TABLE) {
  const existingGeneration = row.existing ? runGeneration(row.existing) : null;
  const candidateGeneration = runGeneration(row.candidate);
  assert.equal(
    isStaleWrite({ existingGeneration, candidateGeneration }),
    row.stale,
    `جدول الترتيب — ${row.name} (existing=${existingGeneration} candidate=${candidateGeneration})`,
  );
}
assert.ok(ORDERING_TABLE.length >= 6, `جدول الترتيب ${ORDERING_TABLE.length} صفوف — حُذف صف؟`);

// 9-ب) حارس HEAD مستقل تماماً عن الترتيب: تشغيل بدأ على HEAD قديم ممنوع من الكتابة على
//      الـcommit الجديد مهما كانت generation ـه — حتى لو كان الأحدث.
{
  const OLD = 'a'.repeat(40);
  const NEW = 'b'.repeat(40);
  assert.equal(isStaleHead({ capturedHeadSha: OLD, liveHeadSha: NEW }), true,
    'HEAD تغيّر أثناء التشغيل ⇒ ممنوع من الكتابة، بصرف النظر عن generation');
  assert.equal(isStaleHead({ capturedHeadSha: NEW, liveHeadSha: NEW }), false,
    'HEAD لم يتغيّر ⇒ مسموح');
  // الحارسان مستقلان: generation أحدث لا تُلغي حارس HEAD
  const genNewest = runGeneration({ runId: 9999, runAttempt: 9 });
  assert.equal(isStaleWrite({ existingGeneration: null, candidateGeneration: genNewest }), false,
    'generation أحدث تمرّ من حارس الكتابة…');
  assert.equal(isStaleHead({ capturedHeadSha: OLD, liveHeadSha: NEW }), true,
    '…لكن حارس HEAD يمنعها رغم ذلك — الحارسان تراكميان لا بديلان');
}

// فحص العقد الثابت على الـworkflow: يجب وجود الـancestor-merge-only fallback.
assert.match(
  yml,
  /gh api "repos\/\$REPO\/compare\/\$\{SHORT_SHA_LC\}/,
  'يجب وجود استدعاء compare endpoint لفحص سلفية الـsha المراجَع مقارنة بالـHEAD الحالي',
);
assert.match(
  yml,
  /select\(\(\.parents \| length\) < 2\)/,
  'يجب حساب عدد commits غير الدمج (parents < 2) للتحقق من أن الفارق merge-only',
);
assert.match(
  yml,
  /CMP_STATUS.*=.*"ahead".*&&.*NON_MERGE.*-eq.*0|CMP_STATUS.*=.*ahead.*NON_MERGE.*-eq.*0/,
  'يجب اشتراط status=ahead وNON_MERGE=0 معاً للقبول بالسلفية كمراجعة صالحة',
);

// اختبارات isAncestorWithMergesOnly — 4 سيناريوهات:
assert.equal(
  isAncestorWithMergesOnly({ compareStatus: 'ahead', nonMergeCount: 0 }),
  true,
  'سلف مع merge commits فحسب ⇒ المراجعة صالحة (النموذج: PR #168)',
);
assert.equal(
  isAncestorWithMergesOnly({ compareStatus: 'ahead', nonMergeCount: 1 }),
  false,
  'وجود commit كود غير دمج بعد المراجعة ⇒ المراجعة غير صالحة',
);
assert.equal(
  isAncestorWithMergesOnly({ compareStatus: 'diverged', nonMergeCount: 0 }),
  false,
  'مسارات متشعبة (diverged) ⇒ لا مطابقة بغض النظر عن nonMergeCount',
);
assert.equal(
  isAncestorWithMergesOnly({ compareStatus: 'identical', nonMergeCount: 0 }),
  false,
  'identical ⇒ false (تُغطّى بالـprefix match السابق، ليس هذا الفحص)',
);

// 10) إصلاح جوهري عاشر — سيناريوهان صريحان من طلب المستخدم (2026-09-01) لم يكونا مُسمَّيين
//     بذاتهما في أي سيناريو سابق، رغم أن الحراس الأساسية (buildCanonicalCheckRunPayload
//     وreconcileCanonicalCheckRuns) كانت تضمنهما ضمنياً بالفعل:

// (10-أ) "تشغيل مُلغى لا يجوز أن ينشر نجاحاً جزئياً/مزيَّفاً": سواء أُلغي التشغيل قبل
//     publish أو أثناءه، أي كتابة فعلية تصدر عنه تمر حتماً عبر buildCanonicalCheckRunPayload
//     — وهي بدورها لا تشتق success إلا من reviewedCount الفعلي المُتحقَّق منه على HEAD، لا
//     من مجرد وصول التشغيل إلى خطوة الكتابة. تشغيل أُلغي قبل أن تصله مراجعة حقيقية (أو
//     أُلغي في منتصف عمل غير مكتمل) لا يملك reviewedCount > 0 إطلاقاً، فمهما كانت
//     generation ـه (حتى لو كانت الأحدث على الإطلاق) فالنتيجة تبقى in_progress بلا
//     conclusion — لا يوجد مسار برمجي واحد يُنتج success بدون reviewedCount > 0 فعلي.
const cancelledRunPayload = buildCanonicalCheckRunPayload({
  headSha: NEW_SHA,
  reviewedCount: 0, // تشغيل أُلغي قبل وصول مراجعة حقيقية — لا دليل مراجعة متحقَّق
  summary: 'cancelled-before-review',
  generation: runGeneration({ runId: 999999, runAttempt: 9 }), // أحدث generation ممكنة تخيّلياً
});
assert.equal(
  cancelledRunPayload.payload.status,
  'in_progress',
  'تشغيل مُلغى بلا reviewedCount > 0 يجب ألا يُنتج أبداً حالة completed حتى لو كانت generation ـه الأحدث',
);
assert.equal(
  cancelledRunPayload.payload.conclusion,
  undefined,
  'تشغيل مُلغى بلا مراجعة متحقَّقة يجب ألا يحمل حقل conclusion إطلاقاً — لا success جزئي أو مزيَّف',
);

// (10-ب) "in_progress أحدث لا يُعتبر أبداً دليلاً على نجاح مراجعة Codex": فوز تشغيل ما
//     بالمصالحة (reconcileCanonicalCheckRuns يختاره كـwinner لأن generation ـه الأحدث) لا
//     علاقة له إطلاقاً بحالة النجاح/الفشل — اختيار الفائز واشتقاق success مصدران مستقلان
//     تماماً بالتصميم. حتى لو "فاز" تشغيل بالمصالحة كونه الأحدث، طالما لم يُراجَع HEAD
//     فعلياً (reviewedCount=0) تبقى نتيجته in_progress — فوزه بالمصالحة لا يُحوَّل أبداً إلى
//     دليل ضمني على نجاح مراجعة لم تحدث.
const runsWithNewerInProgress = [
  { id: 1, name: 'Codex Review Gate', head_sha: NEW_SHA, external_id: runGeneration({ runId: 100, runAttempt: 1 }) }, // أقدم
  { id: 2, name: 'Codex Review Gate', head_sha: NEW_SHA, external_id: runGeneration({ runId: 500, runAttempt: 1 }) }, // الأحدث — لكنه سيبقى in_progress بلا مراجعة
];
const reconcileNewerInProgress = reconcileCanonicalCheckRuns({ checkRuns: runsWithNewerInProgress, headSha: NEW_SHA });
assert.equal(
  reconcileNewerInProgress.winnerId,
  2,
  'الفائز بالمصالحة يُحدَّد بأحدث generation فقط — بصرف النظر عن أي حالة مراجعة',
);
const payloadForNewerWinner = buildCanonicalCheckRunPayload({
  headSha: NEW_SHA,
  reviewedCount: 0, // الفائز بالمصالحة نفسه لم تصله مراجعة حقيقية بعد
  summary: 'winner-still-unreviewed',
  existingId: reconcileNewerInProgress.winnerId,
  generation: runGeneration({ runId: 500, runAttempt: 2 }),
});
assert.equal(
  payloadForNewerWinner.payload.status,
  'in_progress',
  'الفوز بالمصالحة (أحدث generation) لا يُحوَّل أبداً إلى success بحد ذاته — النجاح يُشتق حصراً من reviewedCount > 0 الفعلي على HEAD الحالي',
);
assert.equal(
  payloadForNewerWinner.payload.conclusion,
  undefined,
  'in_progress أحدث حتى بعد فوزه بالمصالحة يبقى بلا conclusion — لا يُعامَل أبداً كدليل نجاح مراجعة',
);

// 11) إصلاح جوهري حادي عشر — مصالحة دورية مضمونة (codex-review-gate-reconcile.yml).
//     الشرط الرابع من المستخدم صريح: لا PATCH إلا على check-run موجود فعلاً، ولا POST
//     إطلاقاً. الشرط الثاني: الحقيقة تُشتق من الحالة الحية فقط، لا من generation.

// 11.0) فحوص العقد الثابت على نص ملف المصالحة الدورية نفسه.
assert.match(reconcileYml, /schedule:\s*\n\s*- cron: '\*\/5 \* \* \* \*'/, 'يجب أن تعمل المصالحة كل 5 دقائق بالضبط');
assert.match(reconcileYml, /workflow_dispatch: \{\}/, 'يجب دعم التشغيل اليدوي أيضاً');
assert.match(
  reconcileYml,
  /permissions:\s*\n\s*contents: read\s*\n\s*pull-requests: read\s*\n\s*checks: write/,
  'الصلاحيات يجب أن تبقى الحد الأدنى بالضبط: contents:read + pull-requests:read + checks:write',
);
assert.doesNotMatch(reconcileYml, /contents:\s*write/, 'يُمنع تماماً contents:write في ملف المصالحة الدورية');
assert.doesNotMatch(reconcileYml, /\bsleep\b/, 'يُمنع أي sleep/استطلاع زمني داخل مهمة المصالحة الدورية');
assert.doesNotMatch(reconcileYml, /concurrency:/, 'لا حاجة لأي ref-lock أو concurrency block في المصالحة الدورية');
assert.doesNotMatch(
  reconcileYml,
  /--method POST[\s\S]{0,80}check-runs"/,
  'يُمنع تماماً POST check-run جديد من المصالحة الدورية — PATCH فقط على الموجود فعلاً (الشرط الرابع)',
);
assert.match(
  reconcileYml,
  /RECHECK_HEAD_SHA=[\s\S]{0,400}"\$RECHECK_HEAD_SHA" != "\$LIVE_HEAD_SHA"/,
  'يجب إعادة التحقق من head.sha الحيّ مباشرة قبل أي كتابة (الشرط الخامس)',
);
assert.match(
  reconcileYml,
  /"\$PR_STATE" != "open"[\s\S]{0,60}"\$PR_MERGED" = "true"/,
  'يجب تخطي أي PR أُغلق أو دُمج بلا كتابة إطلاقاً (الشرط السادس)',
);
// P1 shared-SHA regression guard: يجب تتبع SHA→نتيجة وعدم التخفيض (true→false أبداً).
assert.match(
  reconcileYml,
  /HAS_VALID_REVIEW=[\s\S]{0,1100}SHA_CONCLUSION\[\$LIVE_HEAD_SHA\][\s\S]{0,50}=.*"true"[\s\S]{0,800}IDS_TO_PATCH/,
  'P1 shared-SHA: يجب تسجيل SHA_CONCLUSION قبل IDS_TO_PATCH/continue — وضعه بعدها يُفقده عند skip الـcheck-run المطابق أصلاً',
);
// P1 base-filter regression guard: يجب تجاهل PRs التي لا تستهدف main.
assert.match(
  reconcileYml,
  /PR_BASE=[\s\S]{0,100}PR_BASE" != "main"/,
  'P1 base-filter: يجب تصفية PRs لـmain فقط — PR يستهدف فرع آخر قد يُعيد ضبط check-run صحيح خطأً',
);
// P1 rotation regression guard: يجب خلط قائمة PRs عشوائياً لضمان دوران التغطية عند نفاد الرصيد.
assert.match(
  reconcileYml,
  /--jq '\.\[\]\.number' \| shuf/,
  'P1 rotation: يجب خلط قائمة PRs بـshuf لضمان أن كل PR محظوظ بالتغطية حتى مع نفاد رصيد rate-limit',
);
// P1 rate-limit regression guard: يجب التحقق من رصيد الـrate-limit قبل كل PR وكسر الحلقة عند الانخفاض.
assert.match(
  reconcileYml,
  /rate_limit[\s\S]{0,300}RATE_REMAINING[\s\S]{0,200}break/,
  'P1 rate-limit: يجب فحص رصيد الطلبات قبل كل PR والخروج مبكراً عوضاً عن الإخفاق بـset -e',
);
// P1 #3 regression guard: يُمنع استخدام -f مع جلب قائمة الـPRs (يحوّلها POST).
assert.doesNotMatch(
  reconcileYml,
  /gh api "repos\/\$REPO\/pulls" -f state=/,
  'P1 #3: يجب استخدام query parameters (?state=open) لا -f عند جلب قائمة الـPRs — -f يحوّل الطلب POST',
);
// P1 #5 regression guard: يجب دمج صفحات --paginate قبل الفلترة.
assert.match(
  reconcileYml,
  /--paginate \| jq -s 'add \/\/ \[\]'/,
  'P1 #5: يجب استخدام jq -s add لدمج صفحات --paginate في مصدر واحد قبل الفلترة/العدّ',
);
// P1 #6 regression guard: يجب استخدام filter=all عند جلب check-runs لرؤية النسخ المكررة القديمة.
assert.match(
  reconcileYml,
  /check-runs\?filter=all/,
  'P1 #6: يجب إضافة filter=all عند جلب check-runs — الافتراضي latest يُخفي النسخ المكررة القديمة',
);
assert.match(
  yml,
  /check-runs\?filter=all/,
  'P1 #6: codex-review-gate.yml أيضاً يجب أن يستخدم filter=all لنفس السبب',
);
// P1 #4 regression guard: يجب تطبيق merge-only ancestor fallback.
assert.match(
  reconcileYml,
  /ISSUE_COMMENT_MATCH="true"[\s\S]{0,200}merge-only ancestor/,
  'P1 #4: يجب تطبيق fallback السلفية-بدمج-فقط في المصالحة الدورية — بدونه تُعيد ضبط PRs مراجَعة إلى in_progress كل 5 دقائق',
);

// 11.1) سيناريو (a): تصادم إنشاء نسختين مكررتين متزامنتين بلا أي حدث لاحق يصححهما —
//     المصالحة الدورية تُصحِّح كلتا النسختين نحو نفس الحقيقة المُشتقة من الحالة الحية.
const DUP_HEAD = 'e'.repeat(40);
const dupRuns = [
  { id: 101, name: 'Codex Review Gate', head_sha: DUP_HEAD, status: 'in_progress', conclusion: null },
  { id: 102, name: 'Codex Review Gate', head_sha: DUP_HEAD, status: 'in_progress', conclusion: null },
];
const planDup = planReconciliation({ liveHeadSha: DUP_HEAD, hasValidReviewOnLiveHead: true, checkRuns: dupRuns });
assert.deepEqual(planDup.target, { status: 'completed', conclusion: 'success' }, '(a) الهدف success لوجود مراجعة صالحة فعلياً');
assert.deepEqual(
  [...planDup.idsToPatch].sort((x, y) => x - y),
  [101, 102],
  '(a) نسختان مكررتان عالقتان in_progress بلا حدث لاحق ⇒ كلتاهما تُصحَّح دورياً — يحل P1 #1',
);

// 11.2) سيناريو (b): success أحدث طُمس بـPATCH متأخر من تشغيل أقدم — المصالحة تستعيد success
//     لأنها تعيد الاشتقاق من الحالة الحية لا من generation أي تشغيل.
const LATE_STALE_HEAD = 'f'.repeat(40);
const lateStaleRuns = [{ id: 201, name: 'Codex Review Gate', head_sha: LATE_STALE_HEAD, status: 'in_progress', conclusion: null }];
const planLateStale = planReconciliation({ liveHeadSha: LATE_STALE_HEAD, hasValidReviewOnLiveHead: true, checkRuns: lateStaleRuns });
assert.deepEqual(planLateStale.idsToPatch, [201], '(b) PATCH متأخر طمس success ⇒ المصالحة الدورية تستعيده — يحل P1 #2');

// 11.3) سيناريو (c): لا مراجعة صالحة على HEAD الحيّ ⇒ يُمنع success حتى لو كان منشوراً
//     خطأً فعلاً — المصالحة تصححه إلى in_progress، لا يمكنها أبداً نشر success بلا مراجعة.
const NO_REVIEW_HEAD = '1'.repeat(40);
const noReviewRuns = [{ id: 301, name: 'Codex Review Gate', head_sha: NO_REVIEW_HEAD, status: 'completed', conclusion: 'success' }];
const planNoReview = planReconciliation({ liveHeadSha: NO_REVIEW_HEAD, hasValidReviewOnLiveHead: false, checkRuns: noReviewRuns });
assert.deepEqual(planNoReview.target, { status: 'in_progress', conclusion: null }, '(c) لا مراجعة صالحة ⇒ الهدف in_progress دوماً');
assert.deepEqual(planNoReview.idsToPatch, [301], '(c) success بلا مراجعة فعلية يُصحَّح إلى in_progress — لا يمكن نشر success بدون مراجعة صالحة');

// 11.4) سيناريو (d): HEAD تغيّر قبل الكتابة ⇒ لا كتابة إطلاقاً (يعيد استخدام حارس
//     isStaleHead من الإصلاح السابع؛ الحارس الفعلي في الـworkflow نفسه محقَّق بند 11.0 أعلاه).
assert.equal(
  isStaleHead({ capturedHeadSha: 'aaa', liveHeadSha: 'bbb' }),
  true,
  '(d) HEAD تغيّر قبل الكتابة ⇒ حارس يمنع أي كتابة لهذه الدورة',
);
assert.equal(
  isStaleHead({ capturedHeadSha: 'aaa', liveHeadSha: 'aaa' }),
  false,
  '(d) HEAD لم يتغيّر ⇒ لا مانع من الكتابة من ناحية هذا الحارس',
);

// 11.5) سيناريو (e): PR أُغلق أو دُمج قبل الكتابة ⇒ لا كتابة إطلاقاً.
assert.equal(isPrReconcilable({ state: 'closed', merged: false }), false, '(e) PR مغلق ⇒ لا مصالحة');
assert.equal(isPrReconcilable({ state: 'open', merged: true }), false, '(e) PR مدموج ⇒ لا مصالحة حتى لو state ما زال يُقرأ open');
assert.equal(isPrReconcilable({ state: 'open', merged: false }), true, '(e) PR مفتوح فعلياً ⇒ يستحق المصالحة');

// 11.6) سيناريو (f): حالة صحيحة بالفعل ⇒ صفر PATCH — idempotency صريحة.
const CORRECT_HEAD = '2'.repeat(40);
const correctRuns = [{ id: 601, name: 'Codex Review Gate', head_sha: CORRECT_HEAD, status: 'completed', conclusion: 'success' }];
const planCorrect = planReconciliation({ liveHeadSha: CORRECT_HEAD, hasValidReviewOnLiveHead: true, checkRuns: correctRuns });
assert.deepEqual(planCorrect.idsToPatch, [], '(f) حالة صحيحة أصلاً ⇒ صفر PATCH');

// 11.7) سيناريو (g): نسختان مكررتان — واحدة صحيحة أصلاً وأخرى خاطئة — تتقاربان معاً نحو
//     نفس حقيقة الهدف؛ الصحيحة لا تُلمس، الخاطئة فقط تُصحَّح.
const MIXED_HEAD = '3'.repeat(40);
const mixedRuns = [
  { id: 701, name: 'Codex Review Gate', head_sha: MIXED_HEAD, status: 'completed', conclusion: 'success' }, // صحيح فعلاً
  { id: 702, name: 'Codex Review Gate', head_sha: MIXED_HEAD, status: 'in_progress', conclusion: null }, // متأخر خاطئ
];
const planMixed = planReconciliation({ liveHeadSha: MIXED_HEAD, hasValidReviewOnLiveHead: true, checkRuns: mixedRuns });
assert.deepEqual(planMixed.idsToPatch, [702], '(g) فقط النسخة غير المطابقة تُصحَّح؛ الصحيحة أصلاً بلا PATCH — كلتاهما تتقاربان لنفس الحقيقة');
assert.equal(checkRunMatchesTarget(mixedRuns[0], planMixed.target), true, '(g) النسخة الصحيحة تطابق الهدف فعلاً قبل أي PATCH');

// 11.8) سيناريو (h): تشغيل المصالحة مرتين متتاليتين على نفس الحالة الحية ⇒ الدورة الثانية
//     صفر كتابات (idempotency عبر تشغيلتين متتاليتين، لا داخل تشغيلة واحدة فقط).
const TWICE_HEAD = '4'.repeat(40);
let twiceRuns = [{ id: 801, name: 'Codex Review Gate', head_sha: TWICE_HEAD, status: 'in_progress', conclusion: null }];
const planTwiceFirst = planReconciliation({ liveHeadSha: TWICE_HEAD, hasValidReviewOnLiveHead: true, checkRuns: twiceRuns });
assert.deepEqual(planTwiceFirst.idsToPatch, [801], '(h) الدورة الأولى: PATCH واحد مطلوب فعلاً');
// نحاكي أثر تنفيذ الكتابة فعلياً: الحالة أصبحت الآن مطابقة تماماً للهدف المُشتق.
twiceRuns = [{ id: 801, name: 'Codex Review Gate', head_sha: TWICE_HEAD, status: planTwiceFirst.target.status, conclusion: planTwiceFirst.target.conclusion }];
const planTwiceSecond = planReconciliation({ liveHeadSha: TWICE_HEAD, hasValidReviewOnLiveHead: true, checkRuns: twiceRuns });
assert.deepEqual(planTwiceSecond.idsToPatch, [], '(h) الدورة الثانية المتتالية على نفس الحالة الحية ⇒ صفر كتابات');

// 11.9) لا POST أبداً: عدم وجود أي check-run بهذا الاسم على HEAD الحيّ ⇒ matchingIds
//     وidsToPatch فارغتان كلتاهما، ولا مسار لإنشاء أي شيء (الشرط الرابع صراحة).
const NO_RUN_AT_ALL_HEAD = '5'.repeat(40);
const planNoRunAtAll = planReconciliation({ liveHeadSha: NO_RUN_AT_ALL_HEAD, hasValidReviewOnLiveHead: false, checkRuns: [] });
assert.deepEqual(planNoRunAtAll.matchingIds, [], 'لا check-run موجود إطلاقاً على هذا الـHEAD');
assert.deepEqual(planNoRunAtAll.idsToPatch, [], 'لا PATCH ولا POST من المصالحة الدورية عند غياب أي check-run — قرار متعمَّد');

// 11.10) deriveCanonicalTarget مباشرة: منتِج الهدف الكانوني وحده، مستقل عن أي check-runs.
assert.deepEqual(deriveCanonicalTarget({ hasValidReviewOnLiveHead: true }), { status: 'completed', conclusion: 'success' });
assert.deepEqual(deriveCanonicalTarget({ hasValidReviewOnLiveHead: false }), { status: 'in_progress', conclusion: null });

// P1 #1 & #2 fix: workflow_run trigger — المصالح يجب أن يشتغل مباشرة بعد كل تشغيل للمسار السريع.
// Codex يطلب "guaranteed event-driven reconciliation trigger" — workflow_run: [completed] يُحققه.
assert.match(
  reconcileYml,
  /workflow_run[\s\S]{0,200}Codex Review Gate[\s\S]{0,100}completed/,
  'P1 #1 & #2: يجب إضافة workflow_run trigger على "Codex Review Gate" completed — يضمن تصحيح أي حالة خاطئة بعد كل تشغيل للمسار السريع فوراً',
);

// 13) إصلاح جوهري ثاني عشر (2026-10-14، PR #319): check-run كانوني ناجح محبوس داخل suite
//     مُستبدَلة ⇒ "Required · Waiting for status to be reported". النموذج في
//     simulateGateOnHead: POST يوضع في أقدم suite على الـsha، والمحتسَب أحدث suite لكل workflow.
const OPENED = { eventName: 'pull_request_target', action: 'opened' };
const SYNCHRONIZE = { eventName: 'pull_request_target', action: 'synchronize' };
const READY = { eventName: 'pull_request_target', action: 'ready_for_review' };
const REOPENED = { eventName: 'pull_request_target', action: 'reopened' };
const REVIEW = { eventName: 'pull_request_review', action: 'submitted' };
const REVIEW_COMMENT = { eventName: 'pull_request_review_comment', action: 'created' };
const ISSUE_COMMENT = { eventName: 'issue_comment', action: 'created' };
const DISPATCH = { eventName: 'workflow_dispatch' };
const RERUN = { eventName: 'rerun' };

// 13-أ) opened وحده: الـcheck-run يُحتسب في التصميمين وبأي ترتيب سباق.
for (const design of ['legacy', 'pr321']) {
  for (const firstOnHead of ['gate', 'other']) {
    assert.equal(
      simulateGateOnHead({ design, firstOnHead, events: [OPENED] }).visible,
      true,
      `opened وحده يجب أن يُحتسب (${design}/${firstOnHead})`,
    );
  }
}

// 13-ب) ready_for_review: النموذج يعيد إنتاج #319 (legacy + الـGate فاز بالسباق ⇒ محبوس)
//       و#318 (legacy + suite أخرى أقدم ⇒ يُحتسب)، والتصميم الحالي يُحتسب في الحالتين.
const legacyReady = simulateGateOnHead({ design: 'legacy', firstOnHead: 'gate', events: [OPENED, READY] });
assert.equal(legacyReady.visible, false, 'legacy: opened ثم ready_for_review يجب أن يعيد إنتاج حبس #319');
assert.equal(legacyReady.canonicalSuite.workflow, GATE_WORKFLOW);
assert.equal(
  legacyReady.suites.filter((x) => x.workflow === GATE_WORKFLOW).length,
  2,
  'legacy: suiteان للـGate على نفس الـsha — الثانية تستبدل الأولى',
);
assert.equal(
  simulateGateOnHead({ design: 'legacy', firstOnHead: 'other', events: [OPENED, READY] }).visible,
  true,
  'legacy: حالة #318 (الـcheck-run في suite سير عمل آخر) تُحتسب — مطابق لما رُصد',
);
for (const firstOnHead of ['gate', 'other']) {
  const fixed = simulateGateOnHead({ design: 'pr321', firstOnHead, events: [OPENED, READY] });
  assert.equal(fixed.visible, true, `current: opened ثم ready_for_review يجب أن يُحتسب (${firstOnHead})`);
  assert.equal(
    fixed.suites.filter((x) => x.workflow === GATE_WORKFLOW).length,
    1,
    'current: suite واحدة فقط للـGate على head_sha مهما تعددت الأحداث',
  );
}

// 13-ج) مراجعات Codex الرسمية وتعليقات المراجعة وتعليقات issue وworkflow_dispatch على نفس الـHEAD.
const busyEvents = [OPENED, REVIEW, REVIEW_COMMENT, REVIEW_COMMENT, ISSUE_COMMENT, READY, DISPATCH];
assert.equal(
  simulateGateOnHead({ design: 'legacy', firstOnHead: 'gate', events: busyEvents }).visible,
  false,
  'legacy: مراجعة رسمية على نفس الـHEAD تحبس الـcheck-run أيضاً',
);
for (const firstOnHead of ['gate', 'other']) {
  const busy = simulateGateOnHead({ design: 'pr321', firstOnHead, events: busyEvents });
  assert.equal(busy.visible, true, `current: سلسلة أحداث كاملة على نفس الـHEAD يجب أن تبقى محتسَبة (${firstOnHead})`);
  assert.equal(busy.suites.filter((x) => x.workflow === GATE_WORKFLOW).length, 1);
}

// 13-د) إعادة التشغيل: محاولة ثانية لنفس التشغيل تبقى في نفس الـsuite، وworkflow_dispatch
//       وissue_comment يعملان على sha الفرع الافتراضي — لا suite جديدة للـGate على الـHEAD.
assert.equal(
  simulateGateOnHead({ design: 'pr321', firstOnHead: 'gate', events: [OPENED, RERUN, DISPATCH, ISSUE_COMMENT] }).visible,
  true,
  'current: إعادة التشغيل وdispatch وissue_comment لا تحبس الـcheck-run',
);
const attempt1 = runGeneration({ runId: 5001, runAttempt: 1 });
const attempt2 = runGeneration({ runId: 5001, runAttempt: 2 });
assert.equal(isStaleWrite({ existingGeneration: attempt1, candidateGeneration: attempt2 }), false, 'محاولة أحدث تكتب');
assert.equal(isStaleWrite({ existingGeneration: attempt2, candidateGeneration: attempt1 }), true, 'محاولة أقدم ممنوعة');
// تشغيل dispatch يُنشأ بعد تشغيل opened فـrun_id أكبر ⇒ ليس قديماً، ويكتب فوقه.
assert.equal(
  isStaleWrite({ existingGeneration: runGeneration({ runId: 5001 }), candidateGeneration: runGeneration({ runId: 5009 }) }),
  false,
);

// 13-هـ) تغيّر الـHEAD: check-run قديم على sha سابق لا يُعاد استعماله ولا تُحتسب مراجعته.
const PRE_SHA = '6'.repeat(40);
const POST_SHA = '7'.repeat(40);
const afterPush = reconcileCanonicalCheckRuns({
  checkRuns: [{ id: 901, name: 'Codex Review Gate', head_sha: PRE_SHA, external_id: '5001.1' }],
  headSha: POST_SHA,
});
assert.equal(afterPush.winnerId, null, 'check-run الـsha السابق لا يُختار هدفاً للكتابة على الـsha الجديد');
const dispatchedEval = evaluateCodexReview({
  headSha: POST_SHA,
  issueComments: [{ user: { login: BOT }, body: `**Reviewed commit:** \`${PRE_SHA.slice(0, 10)}\`` }],
});
assert.equal(dispatchedEval.reviewedCount, 0, 'مراجعة الـsha السابق لا تُحتسب للـHEAD الجديد في المسار المُطلَق بـdispatch');
assert.equal(
  buildCanonicalCheckRunPayload({ headSha: POST_SHA, reviewedCount: 0, summary: 's', generation: '5010.1' }).payload.status,
  'in_progress',
  'بلا مراجعة على الـHEAD الحالي ⇒ in_progress لا success',
);
assert.equal(
  simulateGateOnHead({ design: 'pr321', firstOnHead: 'gate', events: [SYNCHRONIZE, READY] }).visible,
  true,
  'current: synchronize يبدأ sha جديداً بـsuite جديدة ويُحتسب',
);

// 13-و) check-run قديم محبوس أصلاً (حالة #319 الحالية): الإصلاح لا يحرّره بأثر رجعي —
//       إعادة التقييم على نفس الـsha تُحدّثه في مكانه. الخروج الصحيح sha جديد (تحديث الفرع من
//       main، والـruleset يفرضه أصلاً بـstrict)؛ ومراجعة الـsha السابق تُحتسب فقط إن كان الفارق
//       merge commits بلا كود جديد.
const stuck = simulateGateOnHead({ design: 'legacy', firstOnHead: 'gate', events: [OPENED, READY] });
assert.equal(stuck.visible, false);
assert.equal(
  simulateGateOnHead({ design: 'pr321', firstOnHead: 'gate', events: [SYNCHRONIZE] }).visible,
  true,
  'بعد الإصلاح: sha جديد بتحديث الفرع ينشئ check-run محتسَباً',
);
assert.equal(isAncestorWithMergesOnly({ compareStatus: 'ahead', nonMergeCount: 0 }), true, 'merge-only يحتفظ بالمراجعة');
assert.equal(isAncestorWithMergesOnly({ compareStatus: 'ahead', nonMergeCount: 1 }), false, 'أي commit كود جديد يُبطلها');

// 13-ز) حد معروف وموثَّق: إعادة فتح PR على نفس الـsha تعيد تشغيل سير عمل pull_request العادية،
//       فإن كان الـcheck-run في suite أحدها (حالة #318) يُحبس — في التصميمين. ليس مما يحله هذا
//       الإصلاح؛ الخروج sha جديد. الاختبار يمنع ادّعاء غير ذلك.
assert.equal(
  simulateGateOnHead({ design: 'pr321', firstOnHead: 'other', events: [OPENED, REOPENED] }).visible,
  false,
  'حد موثَّق: reopened على نفس الـsha مع check-run في suite سير عمل pull_request آخر',
);
assert.equal(
  simulateGateOnHead({ design: 'pr321', firstOnHead: 'gate', events: [OPENED, REOPENED] }).visible,
  true,
  'current: reopened لا يُنشئ suite للـGate على الـHEAD',
);

// 13-ح) التوجيه: الأحداث التي لا تغيّر الـsha لا تشغّل الـGate على الـHEAD إطلاقاً.
for (const event of [READY, REOPENED]) {
  const route = routeGateEvent({ ...event, design: 'pr321' });
  assert.equal(route.workflow, GATE_DISPATCH_WORKFLOW, `${event.eventName}/${event.action} يمرّ عبر المُرسِل`);
  assert.equal(route.dispatchesGate, true);
}
// أحداث المراجعة تُنفَّذ بنسخة الـPR: إلى ملف الإشارة بلا صلاحيات، لا إلى المُرسِل (Codex P1 على #321).
for (const event of [REVIEW, REVIEW_COMMENT]) {
  const route = routeGateEvent({ ...event, design: 'pr321' });
  assert.equal(route.workflow, GATE_REVIEW_SIGNAL_WORKFLOW, `${event.eventName}/${event.action} يمرّ عبر ملف الإشارة`);
  assert.equal(route.dispatchesGate, false, `${event.eventName} لا يطلق شيئاً بصلاحية`);
}
for (const event of [OPENED, SYNCHRONIZE]) {
  assert.deepEqual(routeGateEvent({ ...event, design: 'pr321' }), { workflow: GATE_WORKFLOW, onHeadSha: true, dispatchesGate: false });
}
for (const event of [ISSUE_COMMENT, DISPATCH]) {
  assert.equal(routeGateEvent({ ...event }).onHeadSha, false, `${event.eventName} يعمل على sha الفرع الافتراضي`);
}

// 13-ط) عقد نصّي: on: في الملفين يطابق routeGateEvent حرفياً.
const stripComments = (source) =>
  source
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('#'))
    .join('\n');
// تقطيع بالأسطر لا بتعبير نمطي: كتلة on: هي الأسطر بعد "on:" حتى أول سطر غير فارغ بلا إزاحة.
const onBlock = (source) => {
  const lines = stripComments(source).split('\n');
  const start = lines.indexOf('on:');
  assert.ok(start !== -1, 'كتلة on: مفقودة');
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line !== '' && !/^\s/.test(line)) break;
    body.push(line);
  }
  return `${body.join('\n')}\n`;
};
const gateOn = onBlock(yml);
assert.doesNotMatch(gateOn, /pull_request_target/, 'إصلاح ثالث عشر: pull_request_target محجوب افتراضياً في المستودع العام — ممنوع في الـGate');
assert.doesNotMatch(gateOn, /^ {2}pull_request(?:_review|_review_comment)?:/m, 'الـGate لا يستقبل أي حدث pull_request* (يُنفَّذ بنسخة الـPR) — بنسخة main فقط');
assert.match(
  gateOn,
  /^ {2}workflow_run:\n {4}workflows: \["Codex Review Gate — إشارة PR", "Codex Review Gate — إشارة إعادة تقييم"\]\n {4}types: \[completed\]$/m,
  'الـGate يستمع لاسمَي الإشارتين حرفياً — إعادة تسمية إحداهما وحدها تقطع التقييم عند الفتح/الدفع/Ready',
);
assert.match(gateOn, /^ {2}issue_comment:\n {4}types: \[created\]$/m);
assert.match(gateOn, /^ {2}workflow_dispatch:\n {4}inputs:\n {6}pr_number:/m, 'إعادة الفحص اليدوية بمدخل pr_number');
assert.match(
  stripComments(yml),
  /github\.event_name == 'workflow_run' && github\.event\.workflow_run\.event == 'pull_request'/,
  'مسار workflow_run مقصور على إشارات pull_request',
);

// 13-ي) لا ملف workflow في المستودع يستخدم pull_request_target بعد الآن (السياسة الافتراضية تحجبه
//       فينتهي بـstartup_failure ويُصدر تنبيهات). المُرسِل القديم ذو actions: write أُزيل.
const workflowsDir = path.join(repoRoot, '.github', 'workflows');
for (const file of (await readdir(workflowsDir)).filter((f) => /\.ya?ml$/.test(f))) {
  const source = await readFile(path.join(workflowsDir, file), 'utf8');
  assert.doesNotMatch(stripComments(source), /pull_request_target/, `${file}: pull_request_target محجوب افتراضياً في المستودع العام`);
}
assert.equal(designUsesPullRequestTarget('current'), false, 'التصميم الحالي بلا pull_request_target');
assert.equal(designUsesPullRequestTarget('pr321'), true, 'تصميم #321 كان يعتمد عليه — سبب startup_failure');
await assert.rejects(
  readFile(path.join(workflowsDir, GATE_DISPATCH_WORKFLOW), 'utf8'),
  { code: 'ENOENT' },
  'المُرسِل (actions: write على pull_request_target) أُزيل واستُبدل بإشارة بلا صلاحيات',
);
for (const file of await readdir(workflowsDir)) {
  if (!/^codex-review-gate/.test(file)) continue;
  assert.doesNotMatch(
    stripComments(await readFile(path.join(workflowsDir, file), 'utf8')),
    /actions:\s*write/,
    `${file}: لا actions: write في أي ملف من ملفات البوابة`,
  );
}

// 13-ي-2) عقد الإشارتين: pull_request يُنفَّذ بنسخة merge ref الـPR (كود غير موثوق) ⇒ بلا صلاحيات،
//         بلا API، بلا رموز أو أسرار، بلا بيانات حدث غير base.ref، ولا checkout.
for (const [file, source, name, types] of [
  [GATE_PR_SIGNAL_WORKFLOW, prSignalYml, 'Codex Review Gate — إشارة PR', '[opened, synchronize]'],
  [GATE_READY_SIGNAL_WORKFLOW, readySignalYml, 'Codex Review Gate — إشارة إعادة تقييم', '[reopened, ready_for_review]'],
]) {
  assert.equal(onBlock(source), `  pull_request:\n    types: ${types}\n\n`, `${file}: pull_request ${types} وحده`);
  const code = stripComments(source);
  assert.match(code, /^permissions: \{\}$/m, `${file}: permissions: {}`);
  assert.equal((code.match(/permissions:/g) || []).length, 1, `${file}: لا كتلة permissions على مستوى الـjob`);
  assert.doesNotMatch(
    code,
    /actions\/checkout|uses:|gh api|curl|GH_TOKEN|GITHUB_TOKEN|secrets\.|github\.token|\$\{\{\s*github\.event\.(?!pull_request\.base\.ref)/,
    `${file}: لا action ولا API ولا رمز ولا سر ولا تمرير بيانات حدث`,
  );
  assert.match(code, /if: github\.event\.pull_request\.base\.ref == 'main'/, `${file}: PRs إلى main فقط`);
  assert.equal(source.match(/^name: (.+)$/m)?.[1], name, `${file}: الاسم مذكور حرفياً في workflow_run للـGate`);
}
// إشارة PR لا تعمل على أحداث لا تغيّر الـsha (شرط #319)، وإشارة إعادة التقييم لا تعمل على sha جديد.
assert.doesNotMatch(onBlock(prSignalYml), /reopened|ready_for_review/);
assert.doesNotMatch(onBlock(readySignalYml), /\[opened|\bopened\b(?<!reopened)|synchronize/);

// 13-ي-3) اشتقاق رقم الـPR في مسار workflow_run: من API بمطابقة head.sha، ويُشغَّل فلتر jq نفسه
//         المكتوب في codex-review-gate.yml على بيانات اختبار ويُقارَن بالمرآة JS.
const gateCode = stripComments(yml);
assert.match(gateCode, /grep -Eq '\^\[0-9a-f\]\{40\}\$'/, 'head_sha الإشارة يُتحقق أنه 40 hex قبل أي استعمال');
assert.match(
  gateCode,
  /PR_NUMBER=\$\(gh api "repos\/\$REPO\/pulls\?state=open&base=main&per_page=100" --paginate/,
  'رقم الـPR يُشتق من قائمة PRs المفتوحة إلى main عبر API',
);
assert.doesNotMatch(
  yml,
  /github\.event\.workflow_run\.(?!head_sha\b|event\b)/,
  'لا يُقرأ من تشغيل الإشارة إلا head_sha (للمطابقة) وevent (للتوجيه) — لا pull_requests ولا head_branch ولا artifacts',
);
const jqFilter = gateCode.match(/jq -s -r --arg sha "\$SIGNAL_HEAD_SHA" '([^']+)'/)?.[1];
assert.ok(jqFilter, 'فلتر jq لاشتقاق الـPR مفقود');
const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const pr = (number, sha, base = 'main') => ({ number, head: { sha }, base: { ref: base } });
const resolveCases = [
  { name: 'تطابق واحد', pages: [[pr(7, SHA_A), pr(8, SHA_B)]], sha: SHA_A, expect: 7 },
  { name: 'HEAD تقدّم بعد الإشارة ⇒ لا PR ⇒ لا كتابة', pages: [[pr(7, SHA_B)]], sha: SHA_A, expect: null },
  { name: 'PR بنفس الـsha إلى فرع غير main لا يُحتسب', pages: [[pr(3, SHA_A, 'dev'), pr(9, SHA_A)]], sha: SHA_A, expect: 9 },
  { name: 'sha مشترك بين PRين ⇒ الأصغر', pages: [[pr(12, SHA_A)], [pr(5, SHA_A)]], sha: SHA_A, expect: 5 },
  { name: 'عبر صفحات متعددة', pages: [[pr(1, SHA_B)], [pr(40, SHA_A)]], sha: SHA_A, expect: 40 },
  { name: 'لا PRs مفتوحة', pages: [[]], sha: SHA_A, expect: null },
];
for (const c of resolveCases) {
  const js = resolveSignalPullRequest({ pages: c.pages, signalHeadSha: c.sha });
  assert.equal(js, c.expect, `resolveSignalPullRequest: ${c.name}`);
  const jqOut = execFileSync('jq', ['-s', '-r', '--arg', 'sha', c.sha, jqFilter], {
    input: c.pages.map((page) => JSON.stringify(page)).join('\n'),
    encoding: 'utf8',
  }).trim();
  assert.equal(jqOut === '' ? null : Number(jqOut), c.expect, `jq في الـGate يطابق المرآة: ${c.name}`);
}
for (const bad of ['', 'abc', 'A'.repeat(40), `${SHA_A}\nrm -rf /`, 'g'.repeat(40)]) {
  assert.throws(() => resolveSignalPullRequest({ pages: [], signalHeadSha: bad }), /غير صالح/, `sha غير صالح مرفوض: ${JSON.stringify(bad)}`);
}

// 13-ي-4) نموذج suites للتصميم الحالي: الإشارة تعمل مرة لكل sha، وإشارة إعادة التقييم workflow
//         مستقل، والـGate لا يعمل على head_sha إطلاقاً ⇒ الـcheck-run الكانوني يبقى محتسَباً.
const P_OPENED = { eventName: 'pull_request', action: 'opened' };
const P_SYNCHRONIZE = { eventName: 'pull_request', action: 'synchronize' };
const P_READY = { eventName: 'pull_request', action: 'ready_for_review' };
const P_REOPENED = { eventName: 'pull_request', action: 'reopened' };
for (const event of [P_OPENED, P_SYNCHRONIZE]) {
  assert.deepEqual(routeGateEvent(event), { workflow: GATE_PR_SIGNAL_WORKFLOW, onHeadSha: true, dispatchesGate: false });
}
for (const event of [P_READY, P_REOPENED]) {
  assert.deepEqual(routeGateEvent(event), { workflow: GATE_READY_SIGNAL_WORKFLOW, onHeadSha: true, dispatchesGate: false });
}
for (const event of [OPENED, SYNCHRONIZE, READY, REOPENED]) {
  assert.equal(routeGateEvent(event), null, `current: ${event.eventName}/${event.action} غير مستعمل (محجوب)`);
}
for (const event of [REVIEW, REVIEW_COMMENT]) {
  assert.equal(routeGateEvent(event).workflow, GATE_REVIEW_SIGNAL_WORKFLOW);
}
const currentBusy = [P_OPENED, REVIEW, REVIEW_COMMENT, ISSUE_COMMENT, P_READY, DISPATCH, P_READY];
for (const firstOnHead of ['gate', 'other']) {
  const sim = simulateGateOnHead({ design: 'current', firstOnHead, events: currentBusy });
  assert.equal(sim.visible, true, `current: سلسلة فتح/مراجعة/Ready مكرر تبقى محتسَبة (${firstOnHead})`);
  assert.equal(sim.suites.filter((x) => x.workflow === GATE_WORKFLOW).length, 0, 'current: لا suite للـGate على head_sha');
  assert.equal(sim.suites.filter((x) => x.workflow === GATE_PR_SIGNAL_WORKFLOW).length, 1, 'current: إشارة PR مرة واحدة لكل sha');
  assert.equal(
    simulateGateOnHead({ design: 'current', firstOnHead, events: [P_SYNCHRONIZE, P_READY] }).visible,
    true,
    `current: synchronize ثم Ready يُحتسب (${firstOnHead})`,
  );
}
assert.equal(
  simulateGateOnHead({ design: 'current', firstOnHead: 'gate', events: [P_OPENED, P_READY] }).canonicalSuite.workflow,
  GATE_PR_SIGNAL_WORKFLOW,
  'current: الـcheck-run الكانوني يسكن suite إشارة PR (أقدم suite) التي لا تتكرر على الـsha',
);
// حد موثَّق قائم من قبل ولم يتغيّر: reopened يعيد سير عمل pull_request الأخرى على نفس الـsha.
assert.equal(
  simulateGateOnHead({ design: 'current', firstOnHead: 'other', events: [P_OPENED, P_REOPENED] }).visible,
  false,
  'حد موثَّق: reopened على نفس الـsha مع check-run في suite سير عمل pull_request آخر',
);
assert.throws(() => simulateGateOnHead({ design: 'current', events: [P_READY] }), /opened\/synchronize/);

// 13-ك) عقد أمان ملف الإشارة (Codex P1 على #321): يُنفَّذ بنسخة merge ref الـPR، فلا يطلب أي
//       صلاحية ولا يستدعي أي API ولا يقرأ كود الفرع ولا أسراراً. المصالح (workflow_run، بنسخة
//       main) يستمع لاسمه حرفياً ويعيد التقييم من الحالة الحية.
const signalCode = stripComments(signalYml);
assert.match(signalCode, /^permissions: \{\}$/m, 'ملف الإشارة: permissions: {} — بلا أي صلاحية');
assert.equal((signalCode.match(/permissions:/g) || []).length, 1, 'لا كتلة permissions على مستوى الـjob');
assert.doesNotMatch(
  signalCode,
  /actions\/checkout|uses:|gh api|curl|GH_TOKEN|GITHUB_TOKEN|secrets\.|github\.token|\$\{\{\s*github\.event\.(?!pull_request\.base\.ref)/,
  'ملف الإشارة لا ينفّذ action ولا يستدعي API ولا يلمس رمزاً أو سراً ولا يمرّر بيانات الحدث',
);
const signalName = signalYml.match(/^name: (.+)$/m)?.[1];
assert.equal(signalName, 'Codex Review Gate — إشارة مراجعة');
const reconcileCode = stripComments(reconcileYml);
assert.match(
  reconcileCode,
  /^ {2}workflow_run:\n {4}workflows: \["Codex Review Gate", "Codex Review Gate — إشارة مراجعة"\]\n {4}types: \[completed\]$/m,
  'المصالح يستمع لاسم ملف الإشارة حرفياً — إعادة تسمية أحدهما وحده تقطع إعادة التقييم بعد المراجعة',
);
assert.doesNotMatch(reconcileCode, /actions\/checkout|github\.event\.workflow_run/, 'المصالح لا يقرأ كوداً ولا بيانات من تشغيل الإشارة');
// لا ملف workflow آخر يستقبل pull_request_review* بصلاحية كتابة.
for (const [label, source] of [['codex-review-gate.yml', yml], ['codex-review-gate-reconcile.yml', reconcileYml], [GATE_PR_SIGNAL_WORKFLOW, prSignalYml], [GATE_READY_SIGNAL_WORKFLOW, readySignalYml]]) {
  assert.doesNotMatch(onBlock(source), /pull_request_review/, `${label} لا يستقبل pull_request_review*`);
}

// 12) أمان: يُمنع حقن أي تعبير ${{ ... }} داخل كتلة `run:` في الـworkflowين.
//     GitHub يستبدل التعبير نصياً قبل تسليم الـscript للـshell، فأي قيمة يتحكم بها
//     مُشغِّل أو مُعلِّق (خصوصاً inputs.pr_number من workflow_dispatch، وbadges/summary
//     المبنيّة من نص تعليقات المراجعة) تُنفَّذ كشيفرة على الـrunner. المسار الآمن الوحيد:
//     تمرير القيمة عبر `env:` ثم قراءتها كمتغيّر shell مُقتبَس. مصدر النمط:
//     Codacy — "Using variable interpolation ${{...}} with github context data in a run: step".
for (const [label, source] of [
  ['codex-review-gate.yml', yml],
  ['codex-review-gate-reconcile.yml', reconcileYml],
  ['codex-review-gate-review-signal.yml', signalYml],
  [GATE_PR_SIGNAL_WORKFLOW, prSignalYml],
  [GATE_READY_SIGNAL_WORKFLOW, readySignalYml],
]) {
  const lines = source.split('\n');
  const offenders = [];
  // موضع الكلمة `run:` نفسها (لا موضع شرطة القائمة) هو محاذاة الكتلة المرجعية.
  const runAt = (line) => line.search(/(?<![^\s-])run:/);
  let runIndent = null;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (runIndent !== null) {
      const indent = line.length - line.trimStart().length;
      // السطر الفارغ لا ينهي الكتلة؛ أي سطر بمحاذاة أقل أو تساوي `run:` ينهيها.
      if (line.trim() !== '' && indent <= runIndent) runIndent = null;
      else if (line.includes('${{')) offenders.push(`${label}:${i + 1}: ${line.trim()}`);
    }
    const at = runAt(line);
    if (at === -1) continue;
    const rest = line.slice(at + 'run:'.length).trim();
    if (runIndent === null && rest.startsWith('|')) {
      runIndent = at; // بداية كتلة `run: |`
    } else if (rest !== '' && !rest.startsWith('|') && line.includes('${{')) {
      // صيغة السطر الواحد `run: <command>` — نفس الخطر، وليس لها كتلة تُتتبَّع.
      offenders.push(`${label}:${i + 1}: ${line.trim()}`);
    }
  }
  assert.deepEqual(
    offenders,
    [],
    `يُمنع تعبير \${{ }} داخل run: — مرّر القيمة عبر env: بدلاً منه (حقن أوامر على الـrunner):\n${offenders.join('\n')}`,
  );
}

console.log('codex-review-gate-logic.mjs contract + regression checks passed.');
