// المنطق المرجعي (reference implementation) لقاعدة مطابقة مراجعة Codex في
// .github/workflows/codex-review-gate.yml — هذا الملف لا يُنفَّذ من الـworkflow نفسه
// (الـworkflow يبقى bash/jq خالص عمداً، بلا أي actions/checkout لكود الفرع، حفاظاً على
// نفس وضع التحصين الموثّق في codex-review-gate.yml). الغرض الوحيد من وجوده هنا هو توثيق
// القاعدة بشكل قابل للاختبار الآلي (انظر scripts/check-codex-review-gate-logic.mjs)،
// بحيث أي تعديل مستقبلي لمنطق الـjq في الـworkflow يجب أن يبقى مطابقاً لهذا العقد.
//
// ⚠️ إصلاح 2026-08-31 (إغلاق ثغرة إعادة ربط commit_id تلقائياً بعد rebase):
//   GET /pulls/{n}/comments (تعليقات المراجعة على أسطر كود محددة) يحمل حقلين:
//     - commit_id: يُعاد ربطه تلقائياً بواسطة GitHub بأي commit لاحق ما زال يحتوي نفس
//       السطر دون تغيير (rebase أو merge لا يمسّان تلك الأسطر) — هذا "دليل" زائف على
//       مراجعة حقيقية للـHEAD الحالي رغم أن Codex لم يرَ هذا الـHEAD إطلاقاً.
//     - original_commit_id: ثابت أبداً — قيمة الـcommit الذي أُنشئ عليه التعليق أصلاً،
//       ولا تتغيّر بعد الإنشاء مهما تحرك تاريخ الفرع لاحقاً.
//   الحل: تُستخدم original_commit_id حصراً لمطابقة تعليقات المراجعة (pulls/comments) —
//   وليس commit_id. مراجعات Formal Review (pulls/reviews) تبقى تُطابَق عبر commit_id لأن
//   حقلها ثابت عند الإرسال أصلاً (غير مرتبط بسطر كود متحرك)، فلا ثغرة إعادة ربط هناك.
//   تعليقات Issue Comment (issues/comments) تبقى تُطابَق عبر نص "Reviewed commit:" الحرفي
//   داخل الجسم — محتوى ثابت كتبه Codex فعلياً، غير خاضع لإعادة ربط GitHub أصلاً.

/**
 * @typedef {{ user?: { login?: string }, commit_id?: string, original_commit_id?: string, body?: string }} GhComment
 */

/**
 * يطابق منطق خطوة "فحص مراجعة Codex على الـHEAD الحالي" في codex-review-gate.yml حرفياً.
 * @param {{
 *   headSha: string,
 *   botLogin?: string,
 *   formalReviews?: GhComment[],
 *   reviewComments?: GhComment[],
 *   issueComments?: GhComment[],
 * }} input
 */
export function evaluateCodexReview({
  headSha,
  botLogin = 'chatgpt-codex-connector[bot]',
  formalReviews = [],
  reviewComments = [],
  issueComments = [],
}) {
  if (!headSha) throw new Error('headSha مطلوب');
  const headShaLc = headSha.toLowerCase();

  // pulls/{n}/reviews — commit_id ثابت عند الإرسال، غير خاضع لإعادة ربط GitHub.
  const formalReviewCount = formalReviews.filter(
    (r) => r?.user?.login === botLogin && r?.commit_id === headSha,
  ).length;

  // pulls/{n}/comments — original_commit_id فقط (وليس commit_id القابل لإعادة الربط).
  const matchingReviewComments = reviewComments.filter(
    (c) => c?.user?.login === botLogin && c?.original_commit_id === headSha,
  );
  const reviewCommentCount = matchingReviewComments.length;

  // issues/{n}/comments — مطابقة prefix حرفي لنص "Reviewed commit:" فقط، لا timestamps.
  const shortShaPattern = /Reviewed commit:\*\*\s*`([0-9a-fA-F]{7,40})`/g;
  const issueCommentMatch = issueComments.some((c) => {
    if (c?.user?.login !== botLogin) return false;
    const body = String(c.body || '');
    for (const match of body.matchAll(shortShaPattern)) {
      if (headShaLc.startsWith(match[1].toLowerCase())) return true;
    }
    return false;
  });

  // طبقة معلوماتية best-effort فقط (شارات P0/P1/P2/P3) — لا تؤثر على conclusion.
  const badgeSource = matchingReviewComments.map((c) => c.body || '').join('\n');
  const badgeCounts = {};
  for (const m of badgeSource.matchAll(/badge\/P([0-3])-/g)) {
    const key = `P${m[1]}`;
    badgeCounts[key] = (badgeCounts[key] || 0) + 1;
  }

  const reviewedCount = formalReviewCount + reviewCommentCount + (issueCommentMatch ? 1 : 0);
  const conclusion = reviewedCount > 0 ? 'success' : 'failure';
  const summary =
    conclusion === 'success'
      ? `تمت مراجعة ${botLogin} لأحدث commit (${headSha}).`
      : `لا توجد مراجعة من ${botLogin} على أحدث commit (${headSha}) بعد. انتظر المراجعة التلقائية، أو علّق @codex review، ثم أعد المحاولة.`;

  return {
    conclusion,
    summary,
    reviewedCount,
    formalReviewCount,
    reviewCommentCount,
    issueCommentMatch,
    badgeCounts,
  };
}

// ⚠️ إصلاح 2026-09-01 (ancestor-merge-only fallback لتعليقات Issue Comment):
//   الحالة الشائعة: Codex يراجع أول commit حقيقي في الـPR ثم تُضاف commits دمج من main
//   بعد ذلك. المطابقة المباشرة (startsWith) تفشل رغم أن محتوى الـPR لم يتغير فعلياً.
//   isAncestorWithMergesOnly: إن كان الـsha المراجَع سلفاً للـHEAD وكل commits بينهما
//   merge commits (2+ parents حصراً)، تُعتبر المراجعة صالحة.
//   المدخلات تأتي من GitHub compare endpoint (repos/{owner}/{repo}/compare/{base}...{head}):
//     compareStatus: قيمة .status ("ahead" يعني HEAD أحدث من الـsha المراجَع — هو سلفه)
//     nonMergeCount: عدد commits في .commits ذات parent واحد فقط (commits كود جديدة)
//   الأمان: أي nonMergeCount > 0 (commit كود حقيقي بعد المراجعة) يُبطل المطابقة فوراً.
//   مُختبَر في check-codex-review-gate-logic.mjs.

/**
 * فحص "سلف مع دمج فقط": هل المراجعة صالحة رغم أن الـsha المراجَع ليس الـHEAD الحالي،
 * لأن الفارق مجرد merge commits بلا كود PR جديد؟
 * @param {{ compareStatus: string, nonMergeCount: number }} input
 */
export function isAncestorWithMergesOnly({ compareStatus, nonMergeCount }) {
  return compareStatus === 'ahead' && nonMergeCount === 0;
}

// ⚠️ إصلاح جوهري رابع بتاريخ 2026-08-31 (فصل concurrency group حسب نوع الحدث) — مُلغى
//   ومُستبدَل بالإصلاح السابع أدناه. تم إبقاء الشرح لسجل القرار فقط:
//   لوحظ حياً على PR #146 أن pull_request_target (فتح الـPR) وissue_comment
//   ("@codex review") كانا يقعان بنفس مجموعة concurrency (المفتاح يعتمد فقط على رقم
//   الـPR)، فيُلغي الأحدث الأقدم عبر cancel-in-progress: true رغم أنهما فحصان مستقلان
//   منطقياً. الحل وقتها كان إضافة github.event_name إلى مفتاح المجموعة. لكن هذا الفصل
//   بالذات هو ما فتح نافذة التشغيلات المتزامنة الفعلية التي كشفها Codex كـP1 (انظر
//   "إصلاح جوهري سابع" أدناه) — فصل concurrency وحده غير كافٍ لضمان عدم التراجع.

// concurrencyGroup() حُذفت: لم يعد في الـworkflow كتلة concurrency إطلاقاً (انظر الشرح
// المقيس في الملف نفسه). إبقاء دالة تصف ميزة أزلناها يدعو لإعادتها سهواً.

// ⚠️ إصلاح جوهري سابع بتاريخ 2026-08-31 (حارس تشغيل قديم صريح — race condition حقيقي
//   رصدها Codex كـP1 حي على PR #146، thread غير محلول وغير outdated): توحيد concurrency
//   وحده لا يضمن عدم التداخل (نافذة زمنية قصيرة بين إشارة الإلغاء واكتمال استدعاء API
//   جارٍ فعلاً)، لذا يُضاف حارس صريح لا يعتمد على ترتيب وصول/اكتمال الأحداث إطلاقاً:
//   كل تشغيل يحمل "generation" فريدة تصاعدية = run_id.run_attempt (GitHub يخصّص run_id
//   تصاعدياً وقت *إنشاء* التشغيل، لا علاقة له بترتيب الاكتمال). قبل أي كتابة نهائية،
//   يُقارَن مع الـgeneration المثبَّتة في external_id للـcheck-run الكانوني الموجود
//   حالياً — إن كانت أحدث أو مساوية، هذا التشغيل قديم/متأخر ويُمنع من الكتابة.

/**
 * يبني قيمة generation نصية من run_id + run_attempt، تُخزَّن لاحقاً في external_id
 * للـcheck-run الكانوني كحارس تشغيل قديم صريح.
 * @param {{ runId: string | number, runAttempt?: string | number }} input
 */
export function runGeneration({ runId, runAttempt = 1 }) {
  if (runId === undefined || runId === null || runId === '') throw new Error('runId مطلوب');
  return `${runId}.${runAttempt}`;
}

/**
 * مقارنة رقمية بين قيمتَي generation (كل منهما "runId.runAttempt") — موجب إن كانت a
 * أحدث من b، صفر إن تساوتا، سالب إن كانت a أقدم من b.
 * @param {string} a
 * @param {string} b
 */
function compareGenerations(a, b) {
  const [aRun, aAttempt] = String(a).split('.').map(Number);
  const [bRun, bAttempt] = String(b).split('.').map(Number);
  if (aRun !== bRun) return aRun - bRun;
  return (aAttempt || 0) - (bAttempt || 0);
}

/**
 * حارس تشغيل قديم صريح: هل يجب على تشغيل بـcandidateGeneration الامتناع عن الكتابة على
 * check-run الكانوني، لأن الموجود فعلاً (existingGeneration) أحدث أو مساوٍ له؟
 * بدون external_id مسجَّل بعد (أول كتابة على الإطلاق لهذا الـsha) ⇒ ليس قديماً.
 * @param {{ existingGeneration?: string | null, candidateGeneration: string }} input
 */
export function isStaleWrite({ existingGeneration, candidateGeneration }) {
  if (!candidateGeneration) throw new Error('candidateGeneration مطلوب');
  if (!existingGeneration) return false;
  return compareGenerations(existingGeneration, candidateGeneration) >= 0;
}

/**
 * حارس HEAD حالي: هل يجب على هذا التشغيل الامتناع عن الكتابة لأن الـPR تحرّك (push جديد)
 * أثناء تنفيذ هذا التشغيل تحديداً — أي أن capturedHeadSha لم يعد يطابق liveHeadSha؟
 * @param {{ capturedHeadSha: string, liveHeadSha: string }} input
 */
export function isStaleHead({ capturedHeadSha, liveHeadSha }) {
  if (!capturedHeadSha || !liveHeadSha) throw new Error('capturedHeadSha وliveHeadSha مطلوبان');
  return capturedHeadSha !== liveHeadSha;
}

// ⚠️ إصلاح جوهري ثامن بتاريخ 2026-08-31 (مصالحة بعد الكتابة — P1 حي رصده Codex على هذا
//   الفرع نفسه: "Make the stale-run guard atomic with publication"): isStaleWrite أعلاه
//   يمنع الكتابة *قبلها* بناءً على قراءة سابقة (lookup-then-write) — Checks API لا يوفّر
//   compare-and-swap ذرّياً، فتبقى نافذة نظرية: تشغيلان يقرآن external_id قبل أن يكتب
//   أيّهما (كلاهما يجتاز الحارس بنجاح)، ثم تصل كتابة الأقدم (generation أصغر) فعلياً على
//   شبكة GitHub بعد كتابة الأحدث، فتطمس نتيجة صحيحة بأخرى قديمة رغم اجتياز الحارس السابق.
//   الحل التكميلي: بعد كل كتابة، تحقّق فوري (GET) من أن ما استقر فعلياً على الـcheck-run
//   لا يزال generation هذا التشغيل (أو أحدث). إن ظهر أقدم، أعد الكتابة لاستعادة النتيجة
//   الصحيحة (self-heal) — بدل الاكتفاء بمنع الكتابة قبلها فقط.

/**
 * بعد كتابة generation (writtenGeneration) على check-run الكانوني، هل ما استقر فعلياً
 * حالياً هناك (observedGeneration، من GET فوري) أقدم منها — أي وقعت كتابة متأخرة من
 * تشغيل أقدم بعد كتابتنا مباشرة، فيجب إعادة الكتابة لاستعادة النتيجة الصحيحة؟
 * observedGeneration فارغة (فشل GET أو لم تُقرأ بعد) ⇒ لا مصالحة قسرية بلا دليل واضح.
 * observedGeneration مساوية أو أحدث من writtenGeneration ⇒ لا حاجة لمصالحة (كتابتنا
 * سليمة، أو كتابة أحدث شرعية سبقتنا وهذا متوقَّع وصحيح).
 * @param {{ writtenGeneration: string, observedGeneration?: string | null }} input
 */
export function needsWriteReconciliation({ writtenGeneration, observedGeneration }) {
  if (!writtenGeneration) throw new Error('writtenGeneration مطلوب');
  if (!observedGeneration) return false;
  return compareGenerations(writtenGeneration, observedGeneration) > 0;
}

// ⚠️ إصلاح جوهري خامس بتاريخ 2026-08-31 (Canonical Check Run واحد لكل PR+HEAD SHA):
//   الإصلاح الرابع (فصل concurrency group حسب نوع الحدث) أوقف الإلغاء الخاطئ، لكنه كشف
//   عن ثغرة أعمق رصدها Codex نفسه كـP1 حي على PR #146: كل تشغيل (pull_request_target عند
//   فتح الـPR، ثم issue_comment عند "@codex review") كان يُنشئ check-run **منفصلاً** جديداً
//   بنفس الاسم "Codex Review Gate" عبر POST /check-runs — فإذا اكتمل التشغيل الأول (الذي
//   لا توجد مراجعة بعد وقته، FAIL شرعي حينها) بعد اكتمال الثاني (الذي وجد مراجعة، PASS)،
//   يبقى كلا الـcheck-run موجودَين معاً على نفس head_sha، ويُقيّم rollup/ruleset الحالة
//   الإجمالية FAILURE — رغم أن الأحدث والأصح PASS. المشكلة الجذرية: عدة check-runs بنفس
//   الاسم لنفس sha، لا "آخرها يفوز".
//
//   الحل: مصدر الحقيقة الوحيد يصبح **check-run كانوني واحد** لكل زوج (PR, head_sha):
//     1. كل تشغيل يبحث أولاً (GET /commits/{sha}/check-runs?check_name=Codex Review Gate)
//        عن check-run موجود فعلاً على نفس head_sha بالضبط.
//     2. إن وُجد ⇒ PATCH لنفس الـid (تحديث في مكانه) — لا يُنشأ أبداً check-run ثانٍ بنفس
//        الاسم على نفس sha، فلا تراكم ولا تلوّث للـrollup مهما تعدّدت التشغيلات (فتح
//        الـPR، تعليق مراجعة، push، إلخ) على نفس الـHEAD.
//     3. إن لم يوجد (أول تشغيل لهذا الـsha تحديداً، أو sha جديد بعد push) ⇒ POST لإنشاء
//        check-run جديد بحالة `in_progress` (لا success ولا failure).
//     4. لا توجد مراجعة بعد ⇒ الحالة تبقى `in_progress` (pending) — **ليست** `failure`.
//        هذا يمنع الدمج بنفس فعالية الفشل الصريح (required status check غير success)، لكن
//        دون أي احتمال أن ينشر تشغيل قديم "فشلاً" ملوِّثاً لاحقاً — فما دام لا يوجد سوى
//        check-run واحد قابل للتحديث في مكانه، لا يوجد "قديم" يتنافس مع "جديد" إطلاقاً.
//     5. مراجعة صريحة على نفس الـHEAD ⇒ يُحدَّث نفس الـcheck-run الكانوني إلى
//        `completed`/`success`.
//     6. push جديد (HEAD SHA مختلف) ⇒ لا يوجد check-run بعد لهذا الـsha الجديد تحديداً
//        (حتى لو كان الـsha السابق success) ⇒ ينشأ check-run كانوني جديد بحالة `in_progress`
//        تلقائياً — لا حاجة لأي منطق خاص، لأن البحث دائماً يكون بـhead_sha الحالي حصراً.
//   مُختبَر بالكامل في scripts/check-codex-review-gate-logic.mjs (جزء من npm run check).

// ⚠️ إصلاح جوهري عاشر بتاريخ 2026-09-01 (إعادة تصميم Event-Driven — إلغاء حلقة المصالحة
//   الزمنية): الإصلاحان الثامن والتاسع أعلاه (مصالحة ما بعد الكتابة + توحيد النسخ المكررة)
//   بقيا صحيحين منطقياً لكن نُفِّذا كحلقة تُراقب نافذة زمنية فعلية (حتى 4 محاولات × 15
//   ثانية sleep، أي ~45 ثانية إضافية على كل تشغيل — عبء زمني حقيقي بلا أي ضمان رياضي أقوى
//   من فحص واحد، لأن Checks API لا يوفّر compare-and-swap ذرّياً بأي حال؛ نافذة أطول تكشف
//   فقط "نافذة زمنية أطول"، لا "ذرّية"). القرار (بتكليف صريح من المستخدم): استبدال الحلقة
//   بتصميم event-driven بحت — لا sleep ولا polling ولا نافذة زمنية:
//     1. اختيار هدف الكتابة (existing) وكشف النسخ المكررة يتمّان معاً بمسح واحد لكل
//        check-runs الحاملة هذا الاسم على هذا head_sha، والفائز بينها يُختار بالـgeneration
//        (external_id عبر compareGenerations) لا بالـid — راجع reconcileCanonicalCheckRuns
//        أدناه. اختيار بالـid وحده (كما كان سابقاً) لا يضمن أنه الأحدث فعلياً إن تسابقت
//        طلبات POST متعددة لحظة إنشاء أول check-run لهذا الـsha.
//     2. توحيد النسخ المكررة يُنفَّذ **مرة واحدة فقط** مباشرة بعد كتابتنا نحن (لا حلقة)،
//        وتُنسخ إليها حصراً نتيجتنا نحن (المحسوبة فعلياً من REVIEWED_COUNT هذا التشغيل) —
//        لا نتيجة نسخة أخرى غير مؤكدة أو مُلغاة. نسخة مكررة تظهر لاحقاً (بعد هذه اللحظة
//        بالضبط) لا تُلمس الآن؛ ستُوحَّد عند أول تشغيل لاحق غير قديم (event-driven بحت، لا
//        ادّعاء بفورية — موثَّق صراحة، لا "حتماً فوراً").
//     3. مصالحة ما بعد الكتابة تُنفَّذ **فحصاً واحداً فقط** (GET واحد على نفس check-run)،
//        وعند رصد generation أقدم من كتابتنا، **PATCH واحد فقط** لاستعادة النتيجة الصحيحة —
//        بلا حلقة وبلا sleep. كتابة متأخرة تصل بعد هذا الفحص الواحد ستُكتشَف وتُصحَّح عند
//        أول تشغيل لاحق غير قديم (isStaleWrite يحمي كل كتابة لاحقة أياً كان مصدرها)، لا
//        خلال هذا التشغيل نفسه.
//   الحارسان الأساسيان (isStaleWrite قبل أي كتابة، isStaleHead للـHEAD الحيّ) لم يتغيّرا؛
//   هما مصدر الأمان الرتيب الحقيقي، لا حلقة المراقبة الزمنية التي كانت تُخفّف فقط احتمال
//   تأخّر شبكي عرضي بلا ضمان إضافي فعلي.

/**
 * @typedef {{ id: number, name?: string, head_sha?: string, external_id?: string }} GhCheckRun
 */

/**
 * يبحث عن كل check-runs موجودة فعلاً على نفس head_sha بالضبط (وبنفس الاسم)، ويحدّد معاً:
 * (أ) هدف الكتابة (الفائز) — يُختار بالـgeneration (external_id) لا بالـid، لأن ترتيب id
 *     لا يضمن أنه الأحدث فعلياً إن تسابقت طلبات POST عدة عند أول إنشاء لنفس head_sha
 *     (سباق first-time concurrent creation)؛ عند تساوي generation (أو غيابها من الطرفين —
 *     حالة تراكم قديمة قبل إضافة external_id) يُستخدم الـid الأكبر كترجيح ثابت فقط.
 * (ب) كل النسخ الأخرى (duplicateIds) القابلة للتوحيد معه في نفس هذه الدورة — مرة واحدة،
 *     بلا حلقة (انظر تعليق "إصلاح جوهري عاشر" أعلاه).
 * @param {{ checkRuns?: GhCheckRun[], headSha: string, name?: string }} input
 * @returns {{ winnerId: number | null, winnerGeneration: string | null, duplicateIds: number[] }}
 */
export function reconcileCanonicalCheckRuns({ checkRuns = [], headSha, name = 'Codex Review Gate' }) {
  if (!headSha) throw new Error('headSha مطلوب');
  const matching = checkRuns.filter((cr) => cr?.name === name && cr?.head_sha === headSha);
  if (matching.length === 0) {
    return { winnerId: null, winnerGeneration: null, duplicateIds: [] };
  }
  let winner = matching[0];
  for (const cr of matching.slice(1)) {
    const cmp = compareGenerations(cr.external_id || '0.0', winner.external_id || '0.0');
    if (cmp > 0 || (cmp === 0 && cr.id > winner.id)) winner = cr;
  }
  const duplicateIds = matching.filter((cr) => cr.id !== winner.id).map((cr) => cr.id);
  return { winnerId: winner.id, winnerGeneration: winner.external_id || null, duplicateIds };
}

/**
 * يبني حمولة create-or-update لـcheck-run "Codex Review Gate" الكانوني، بالاعتماد حصراً
 * على نتيجة evaluateCodexReview أعلاه. لا success ولا failure طالما لا توجد مراجعة —
 * الحالة عندها in_progress (pending)، لا failure أبداً.
 * generation (إصلاح جوهري سابع): تُثبَّت في external_id لتكون حارساً لأي تشغيل لاحق عبر
 * isStaleWrite أعلاه — إلزامية هنا لضمان أن كل كتابة تحمل حارسها الخاص.
 * @param {{ headSha: string, reviewedCount: number, summary: string, badgesText?: string, existingId?: number | null, generation: string }} input
 */
export function buildCanonicalCheckRunPayload({
  headSha,
  reviewedCount,
  summary,
  badgesText = '',
  existingId = null,
  generation,
}) {
  if (!headSha) throw new Error('headSha مطلوب');
  if (!generation) throw new Error('generation مطلوب');
  const name = 'Codex Review Gate';
  const text =
    '### درجات الخطورة (best-effort، معلوماتي فقط — غير حاكم للدمج)\n```\n' +
    (badgesText || '(لا توجد شارات درجة خطورة ملحوظة على هذا الـHEAD)') +
    '\n```';

  const base = {
    method: existingId ? 'PATCH' : 'POST',
    url: existingId ? `check-runs/${existingId}` : 'check-runs',
    payload: {
      name,
      external_id: generation,
      output: { title: name, summary, text },
    },
  };

  if (!existingId) base.payload.head_sha = headSha; // POST يتطلب head_sha؛ PATCH لا يغيّره أبداً.

  if (reviewedCount > 0) {
    base.payload.status = 'completed';
    base.payload.conclusion = 'success';
  } else {
    base.payload.status = 'in_progress'; // pending — بلا conclusion إطلاقاً، ليس failure.
  }

  return base;
}

// ⚠️ إصلاح جوهري حادي عشر بتاريخ 2026-09-01 (مصالحة دورية مضمونة — Pattern A، بتكليف
//   صريح من المستخدم بعد رفض P1 #1 وP1 #2 اللذين رصدهما Codex حياً على PR #170):
//   الإصلاح العاشر أعلاه (event-driven بحت: توحيد نسخ مرة واحدة + self-heal فحص واحد)
//   يبقى صحيحاً كتحسين أفضل-جهد سريع، لكنه لا يضمن تصحيحاً لاحقاً إن لم يصل أي حدث آخر
//   إطلاقاً بعد لحظة السباق (لا push، لا تعليق، لا مراجعة) — بالضبط ما رصده Codex:
//     P1 #1: تصادم إنشاء أول check-run لنفس sha (عدة POST متزامنة) قد يُبقي نسخة مكررة
//       عالقة in_progress تحجب الدمج بلا أي ضمان تصحيح لاحق.
//     P1 #2: PATCH متأخر من تشغيل أقدم يصل بعد أن نشر تشغيل أحدث success فعلاً؛ فحص
//       self-heal يقرأ نتيجة نفس التشغيل الأحدث (الصحيحة أصلاً) فلا يكتشف شيئاً — لا
//       تشغيل لاحق مضمون الوصول ليكتشف الكتابة المتأخرة ويصلحها.
//   الحل: مصالحة دورية (schedule كل 5 دقائق، ملف منفصل codex-review-gate-reconcile.yml)
//   مصدر حقيقتها الوحيد هو **الحالة الحية**: head.sha الحيّ للـPR + وجود مراجعة Codex
//   صالحة عليه — لا generation ولا حالة check-run موجودة إطلاقاً تُستخدَم كمصدر حقيقة.
//   كل دورة تُعيد الاشتقاق من الصفر، فتُصحِّح أي حالة خاطئة عالقة تلقائياً عند أول دورة
//   لاحقة، بصرف النظر عن سبب الخطأ (سباق POST، PATCH متأخر، أو أي انحراف آخر) — لا تعتمد
//   على "حدث لاحق" مطلقاً؛ ٥ دقائق كحدّ أقصى للانتظار، مضمونة رياضياً بـcron.
//   قرار متعمَّد (شرط رابع صريح من المستخدم): لا تُنشئ المصالحة الدورية أي check-run جديد
//   إطلاقاً — PATCH فقط على الموجود فعلاً. التبرير: pull_request_target يُطلَق ضمانياً
//   عند كل فتح/تحديث PR (opened/synchronize/reopened)، فأول إنشاء لكل head_sha مضمون
//   أصلاً بحدث فوري لا ينتظر 5 دقائق؛ لو فشل ذلك التشغيل تماماً قبل الوصول لخطوة publish
//   (عطل شبكي/صلاحيات)، فهذا عطل تشغيلي منفصل يحتاج تشخيصه بذاته — لا حلاً بإنشاء
//   check-run من مسار كود مختلف قد يخلق واحداً على PR لم يُقصد تغطيته أصلاً. نطاق هذه
//   المصالحة محصور عمداً بتصحيح حالة check-runs *موجودة فعلاً*، لا ضمان إنشائها.

/**
 * هل يستحق هذا PR مصالحة الآن؟ PR أُغلق أو دُمج ⇒ لا، لا كتابة إطلاقاً (شرط سادس صريح).
 * @param {{ state?: string, merged?: boolean }} input
 */
export function isPrReconcilable({ state, merged }) {
  if (merged) return false;
  return state === 'open';
}

/**
 * الحالة الكانونية الصحيحة، مُشتقّة حصراً من وجود مراجعة Codex صالحة على الـHEAD الحيّ —
 * لا علاقة لها بأي generation أو حالة check-run موجودة إطلاقاً (شرط ثانٍ صريح).
 * @param {{ hasValidReviewOnLiveHead: boolean }} input
 */
export function deriveCanonicalTarget({ hasValidReviewOnLiveHead }) {
  return hasValidReviewOnLiveHead
    ? { status: 'completed', conclusion: 'success' }
    : { status: 'in_progress', conclusion: null };
}

/**
 * هل check-run موجود يطابق الحالة الكانونية المستهدفة بالفعل؟ تُستخدم لتفادي أي PATCH لا
 * فائدة منه — شرط idempotency الصريح: لا كتابة إن كانت الحالة صحيحة أصلاً.
 * @param {{ status?: string, conclusion?: string | null }} checkRun
 * @param {{ status: string, conclusion: string | null }} target
 */
export function checkRunMatchesTarget(checkRun, target) {
  const curStatus = checkRun?.status ?? null;
  const curConclusion = checkRun?.conclusion ?? null;
  return curStatus === target.status && curConclusion === (target.conclusion ?? null);
}

/**
 * يبني خطة المصالحة الكاملة لزوج (PR, head_sha) واحد: الحالة المستهدفة، وأي check-runs
 * كانونية موجودة فعلاً على نفس head_sha تحتاج PATCH لتطابقها (بلا PATCH لما يطابق أصلاً،
 * وبلا POST جديد أبداً — matching فارغة ⇒ idsToPatch فارغة، راجع تعليق "إصلاح جوهري حادي
 * عشر" أعلاه). توحّد كل النسخ المكررة نحو نفس الحقيقة المُشتقّة دفعة واحدة — لا "فائز"
 * يُختار، فكلها تُصحَّح نحو نفس الهدف (يحل P1 #1)، وأي كتابة متأخرة سابقة على هذه الدورة
 * تُكتشَف وتُصحَّح لأن الحقيقة تُعاد اشتقاقها من الصفر لا من generation (يحل P1 #2).
 * @param {{ liveHeadSha: string, hasValidReviewOnLiveHead: boolean, checkRuns?: GhCheckRun[], name?: string }} input
 * @returns {{ target: { status: string, conclusion: string | null }, matchingIds: number[], idsToPatch: number[] }}
 */
export function planReconciliation({
  liveHeadSha,
  hasValidReviewOnLiveHead,
  checkRuns = [],
  name = 'Codex Review Gate',
}) {
  if (!liveHeadSha) throw new Error('liveHeadSha مطلوب');
  const target = deriveCanonicalTarget({ hasValidReviewOnLiveHead });
  const matching = checkRuns.filter((cr) => cr?.name === name && cr?.head_sha === liveHeadSha);
  const idsToPatch = matching.filter((cr) => !checkRunMatchesTarget(cr, target)).map((cr) => cr.id);
  return { target, matchingIds: matching.map((cr) => cr.id), idsToPatch };
}

// ⚠️ إصلاح جوهري ثاني عشر بتاريخ 2026-10-14 (check-run كانوني محبوس داخل suite مُستبدَلة —
//   PR #319). التفاصيل في رأس codex-review-gate.yml وcodex-review-gate-dispatch.yml.
//   ما يلي نموذج قابل للاختبار لسلوك GitHub كما رُصد عبر الـAPI، لا توثيق رسمي منه:
//     (أ) POST /check-runs بـGITHUB_TOKEN يضع الـcheck-run في أقدم suite لتطبيق github-actions
//         على ذلك الـsha (أصغر id) — رُصد على #315 و#318 و#319.
//     (ب) صفحة الـPR والـruleset يعتمدان أحدث suite لكل workflow على الـsha؛ suite أقدم لنفس
//         الـworkflow مُستبدَلة وما فيها لا يُحتسب ("Waiting for status to be reported").

export const GATE_WORKFLOW = 'codex-review-gate.yml';
export const GATE_DISPATCH_WORKFLOW = 'codex-review-gate-dispatch.yml';
// pull_request_review* تُنفَّذ بنسخة merge ref الـPR، فتذهب إلى ملف بلا صلاحيات يُطلق المصالح
// (بنسخة main) بـworkflow_run — لا إلى المُرسِل الحامل لـactions: write (Codex P1 على #321).
export const GATE_REVIEW_SIGNAL_WORKFLOW = 'codex-review-gate-review-signal.yml';
// إصلاح جوهري ثالث عشر (2026-12-12): GitHub تحجب pull_request_target افتراضياً في المستودعات
// العامة منذ 2026-12-02 ⇒ الـGate والمُرسِل انتهيا بـstartup_failure. البديل: إشارتان بلا صلاحيات
// على pull_request العادي، واكتمالهما يشغّل الـGate بـworkflow_run بنسخة main.
export const GATE_PR_SIGNAL_WORKFLOW = 'codex-review-gate-pr-signal.yml';
export const GATE_READY_SIGNAL_WORKFLOW = 'codex-review-gate-ready-signal.yml';
// سير عمل pull_request عادي (check.yml وغيره): أنواعه الافتراضية opened/synchronize/reopened.
export const OTHER_PR_WORKFLOW = 'pull_request-workflow';

const OTHER_PR_ACTIONS = new Set(['opened', 'synchronize', 'reopened']);
const PR_EVENT_NAMES = new Set(['pull_request_target', 'pull_request']);

const GATE_ON_HEAD = Object.freeze({ workflow: GATE_WORKFLOW, onHeadSha: true, dispatchesGate: false });
const GATE_OFF_HEAD = Object.freeze({ workflow: GATE_WORKFLOW, onHeadSha: false, dispatchesGate: false });
const VIA_DISPATCH = Object.freeze({ workflow: GATE_DISPATCH_WORKFLOW, onHeadSha: true, dispatchesGate: true });
// المصالح يحدّث الـcheck-run الكانوني في مكانه (PATCH) ولا يُنشئ suite للـGate على head_sha.
const VIA_SIGNAL = Object.freeze({ workflow: GATE_REVIEW_SIGNAL_WORKFLOW, onHeadSha: true, dispatchesGate: false });
// الإشارتان: suite على head_sha لـworkflow الإشارة نفسه (بلا صلاحيات)، ثم الـGate بـworkflow_run
// على sha الفرع الافتراضي يُقيّم ويُنشئ/يحدّث الـcheck-run الكانوني — لا suite للـGate على الـHEAD.
const VIA_PR_SIGNAL = Object.freeze({ workflow: GATE_PR_SIGNAL_WORKFLOW, onHeadSha: true, dispatchesGate: false });
const VIA_READY_SIGNAL = Object.freeze({ workflow: GATE_READY_SIGNAL_WORKFLOW, onHeadSha: true, dispatchesGate: false });

// جدول التوجيه: المفتاح "event/action" (أو "event/*" لأي action). يطابق on: في الملفين.
const ROUTES = Object.freeze({
  legacy: {
    'pull_request_target/opened': GATE_ON_HEAD,
    'pull_request_target/synchronize': GATE_ON_HEAD,
    'pull_request_target/reopened': GATE_ON_HEAD,
    'pull_request_target/ready_for_review': GATE_ON_HEAD,
    'pull_request_review/submitted': GATE_ON_HEAD,
    'pull_request_review_comment/created': GATE_ON_HEAD,
    'issue_comment/created': GATE_OFF_HEAD,
    'workflow_dispatch/*': GATE_OFF_HEAD,
  },
  // تصميم #321 (2026-10-14 → 2026-12-12): صحيح منطقياً، لكن pull_request_target فيه محجوب الآن.
  pr321: {
    'pull_request_target/opened': GATE_ON_HEAD,
    'pull_request_target/synchronize': GATE_ON_HEAD,
    'pull_request_target/reopened': VIA_DISPATCH,
    'pull_request_target/ready_for_review': VIA_DISPATCH,
    'pull_request_review/submitted': VIA_SIGNAL,
    'pull_request_review_comment/created': VIA_SIGNAL,
    'issue_comment/created': GATE_OFF_HEAD,
    'workflow_dispatch/*': GATE_OFF_HEAD,
  },
  // التصميم الحالي (إصلاح ثالث عشر): لا pull_request_target في أي ملف.
  current: {
    'pull_request/opened': VIA_PR_SIGNAL,
    'pull_request/synchronize': VIA_PR_SIGNAL,
    'pull_request/reopened': VIA_READY_SIGNAL,
    'pull_request/ready_for_review': VIA_READY_SIGNAL,
    'pull_request_review/submitted': VIA_SIGNAL,
    'pull_request_review_comment/created': VIA_SIGNAL,
    'issue_comment/created': GATE_OFF_HEAD,
    'workflow_dispatch/*': GATE_OFF_HEAD,
  },
});

/** هل يعتمد التصميم على حدث pull_request_target (المحجوب افتراضياً في المستودعات العامة)؟ */
export function designUsesPullRequestTarget(design = 'current') {
  const table = ROUTES[design];
  if (!table) throw new Error(`design غير معروف: ${design}`);
  return Object.keys(table).some((key) => key.startsWith('pull_request_target/'));
}

/**
 * إصلاح جوهري ثالث عشر: اشتقاق رقم الـPR لتشغيل الـGate بـworkflow_run — مرآة حرفية لفلتر jq
 * في codex-review-gate.yml (يفرض فحص العقد تطابقهما بتشغيل jq نفسه على نفس البيانات).
 * المدخل: صفحات GET /pulls?state=open&base=main (مصفوفة صفحات)، وhead_sha تشغيل الإشارة.
 * لا يُؤخذ رقم PR من بيانات تشغيل الإشارة إطلاقاً. أكثر من PR بنفس الـsha ⇒ الأصغر (الـcheck-run
 * على مستوى الـsha، والمصالح يعامل الـsha المشترك). لا تطابق ⇒ null (لا كتابة).
 * @param {{ pages?: Array<Array<{ number: number, head?: { sha?: string }, base?: { ref?: string } }>>, signalHeadSha: string }} input
 * @returns {number | null}
 */
export function resolveSignalPullRequest({ pages = [], signalHeadSha }) {
  if (!/^[0-9a-f]{40}$/.test(String(signalHeadSha ?? ''))) {
    throw new Error(`head_sha إشارة غير صالح: ${signalHeadSha}`);
  }
  const numbers = pages
    .flat()
    .filter((pr) => pr?.head?.sha === signalHeadSha && pr?.base?.ref === 'main')
    .map((pr) => pr.number)
    .sort((a, b) => a - b);
  return numbers.length ? numbers[0] : null;
}

/**
 * أي workflow يستقبل الحدث، وهل ينشئ suite على head_sha للـPR.
 * design='legacy' ⇒ التوزيع قبل #321؛ 'pr321' ⇒ تصميم #321 (pull_request_target)؛ 'current' ⇒ الإصلاح الثالث عشر (يطابق on: في الملفين، ويفرضه
 * فحص العقد في check-codex-review-gate-logic.mjs).
 * @param {{ eventName: string, action?: string | null, design?: 'legacy' | 'pr321' | 'current' }} input
 * @returns {{ workflow: string, onHeadSha: boolean, dispatchesGate: boolean } | null}
 */
export function routeGateEvent({ eventName, action = null, design = 'current' }) {
  const table = ROUTES[design];
  if (!table) throw new Error(`design غير معروف: ${design}`);
  return table[`${eventName}/${action}`] || table[`${eventName}/*`] || null;
}

// suites التي ينشئها حدث واحد على head_sha، بترتيب إنشائها (السباق يحدده firstOnHead).
function suitesCreatedBy(event, route, firstOnHead) {
  const created = [];
  if (route?.onHeadSha) created.push(route.workflow);
  if (PR_EVENT_NAMES.has(event.eventName) && OTHER_PR_ACTIONS.has(event.action)) {
    if (firstOnHead === 'other') created.unshift(OTHER_PR_WORKFLOW);
    else created.push(OTHER_PR_WORKFLOW);
  }
  return created;
}

function isFreshShaEvent(event) {
  return PR_EVENT_NAMES.has(event?.eventName) && (event.action === 'opened' || event.action === 'synchronize');
}

// الـcheck-run يُحتسب فقط إن كانت suite التي يسكنها هي الأحدث لنفس الـworkflow (ب).
function isLatestSuiteOfItsWorkflow(suites, suite) {
  if (!suite) return false;
  return suites.every((s) => s.workflow !== suite.workflow || s.id <= suite.id);
}

/**
 * يحاكي suites الـsha الواحد عبر سلسلة أحداث، ويحدد أين يسكن الـcheck-run الكانوني وهل
 * يُحتسب. أول حدث يجب أن يكون opened أو synchronize (sha جديد).
 * firstOnHead: من ينشئ suite أولاً عند ذلك الحدث (سباق): 'gate' (حالة #319) أو 'other' (#318).
 * الحدث 'rerun' = إعادة تشغيل محاولة لنفس تشغيل الـGate الأول: نفس الـsuite، لا suite جديدة.
 * @param {{ design?: 'legacy' | 'pr321' | 'current', firstOnHead?: 'gate' | 'other', events: Array<{ eventName: string, action?: string }> }} input
 */
export function simulateGateOnHead({ design = 'current', firstOnHead = 'gate', events = [] }) {
  if (!isFreshShaEvent(events[0])) {
    throw new Error('أول حدث على sha جديد يجب أن يكون opened/synchronize');
  }
  const suites = [];
  let canonicalSuiteId = null;

  for (const event of events) {
    if (event.eventName === 'rerun') {
      if (canonicalSuiteId === null) throw new Error('لا تشغيل سابق لإعادته');
      continue; // نفس الـsuite ونفس الـcheck-run (PATCH في مكانه).
    }
    const route = routeGateEvent({ ...event, design });
    for (const workflow of suitesCreatedBy(event, route, firstOnHead)) {
      suites.push({ id: suites.length + 1, workflow });
    }
    // أول تقييم للـGate على هذا الـsha يُنشئ الـcheck-run في أقدم suite (أ)؛ ما بعده PATCH.
    if (route && canonicalSuiteId === null) canonicalSuiteId = suites[0].id;
  }

  const canonicalSuite = suites.find((s) => s.id === canonicalSuiteId) || null;
  return { suites, canonicalSuite, visible: isLatestSuiteOfItsWorkflow(suites, canonicalSuite) };
}
