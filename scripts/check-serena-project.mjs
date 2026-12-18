// فحص: إعدادات Serena (.serena/) محلية لكل جهاز، لا تُتتبَّع في Git.
//
// السبب الجذري (OZK2026، 2026-12-17/18): أُدخل `.serena/project.yml` سهواً في PR #499 (2026-12-12). Claude Code
// يشغّل Serena عبر uvx من main بلا تثبيت إصدار، فإذا وجد Serena الملف ناقصاً مفتاحاً من قالبه الأحدث أعاد
// كتابته عند بدء أي جلسة، وبنهايات CRLF على Windows. فيظهر ملف متتبَّع معدَّلاً، وترفض بوابة نشر Windows
// بـ«SKIP: uncommitted changes present». (سجلات Serena على الجهاز تُظهر إعادة الحفظ 28 مرة منذ 2026-08-05.)
// إكمال المفاتيح وحده لا يكفي: القالب يتغيّر مع كل نسخة من main. وخاصية eol في .gitattributes لا تكفي أيضاً:
// git status يعدّ الملف معدَّلاً بمجرد تغيّر حجمه على القرص.
//
// الإصلاح: إخراج .serena/ من التتبّع وتجاهلها، كما كانت قبل #499. بوابة النشر لا تتغيّر ولا تُستثنى منها
// أي ملفات متتبَّعة: هذا الفحص يتأكد أن .serena/ غير متتبَّعة ومتجاهلة، وأن البوابة ما زالت تفحص
// `git status --porcelain` كاملاً بلا أي استثناء.
import { execFileSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const git = (args) => execFileSync("git", args, { cwd: root, encoding: "utf8" });
const failures = [];

const tracked = git(["ls-files", "--", ".serena"]).trim();
if (tracked) failures.push(`.serena/ ما زالت متتبَّعة في Git:\n${tracked}`);

for (const p of [".serena/project.yml", ".serena/project.local.yml", ".serena/cache/x"]) {
  try {
    git(["check-ignore", "-q", "--no-index", "--", p]);
  } catch {
    failures.push(`${p} غير متجاهَل في .gitignore`);
  }
}

// البوابة نفسها لم تُضعَف: فحص الشجرة النظيفة ما زال git status --porcelain كاملاً، بلا تصفية مسارات.
// نسخة العمل على Windows قد تكون CRLF (core.autocrlf=true) ⇒ طبّع النهايات قبل المطابقة.
const gate = readFileSync(path.join(root, "tools/deploy-gate/deploy-gate.ps1"), "utf8").replace(/\r\n?/g, "\n");
const findDirtyEntries = (src) => src.replace(/\r\n?/g, "\n").match(/function Get-DirtyEntries[\s\S]*?\n}(?:\n|$)/);
{
  const sample = "function Get-DirtyEntries {\n  & git @('status', '--porcelain')\n}\n";
  if (!findDirtyEntries(sample.replace(/\n/g, "\r\n"))) failures.push("check-serena-project: مطابقة Get-DirtyEntries تفشل مع نهايات CRLF");
}
const dirty = findDirtyEntries(gate);
if (!dirty) failures.push("deploy-gate.ps1: لم توجد Get-DirtyEntries");
else {
  if (!/@\('status', '--porcelain'\)/.test(dirty[0])) failures.push("deploy-gate.ps1: Get-DirtyEntries لم تعد تستعمل git status --porcelain");
  if (/serena/i.test(dirty[0]) || /--\s*['"]?:\(exclude\)|--ignored|-uno/.test(dirty[0])) failures.push("deploy-gate.ps1: Get-DirtyEntries تستثني مسارات من فحص الشجرة النظيفة");
}
if (/serena/i.test(gate)) failures.push("deploy-gate.ps1 يذكر serena: لا استثناء خاص بها في البوابة");

// محاكاة نشر OZK2026: مستودع فيه .serena/project.yml متتبَّعاً (كما بعد #499)، ثم Fast-Forward إلى نسخة تُخرجه
// من التتبّع. بعدها يعيد Serena كتابة الملف بـCRLF وبمفاتيح جديدة، فيجب أن تبقى الشجرة نظيفة.
{
  const dir = mkdtempSync(path.join(tmpdir(), "serena-untrack-"));
  const env = { ...process.env, GIT_CONFIG_NOSYSTEM: "1", GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@t", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@t" };
  const g = (args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env, stdio: ["ignore", "pipe", "pipe"] });
  try {
    g(["init", "-q", "-b", "main"]);
    g(["config", "core.autocrlf", "false"]);
    mkdirSync(path.join(dir, ".serena"));
    writeFileSync(path.join(dir, ".serena/project.yml"), "project_name: \"tobacco-web\"\n");
    writeFileSync(path.join(dir, ".gitignore"), "node_modules/\n");
    g(["add", "-A"]); g(["commit", "-q", "-m", "after #499"]);
    g(["checkout", "-q", "-b", "next"]);
    writeFileSync(path.join(dir, ".gitignore"), readFileSync(path.join(root, ".gitignore"), "utf8"));
    g(["rm", "-q", "--cached", ".serena/project.yml"]);
    g(["add", ".gitignore"]); g(["commit", "-q", "-m", "untrack serena"]);
    g(["checkout", "-q", "main"]);
    g(["merge", "-q", "--ff-only", "next"]);
    if (g(["status", "--porcelain"]).trim() !== "") failures.push("محاكاة: الشجرة غير نظيفة بعد Fast-Forward");
    mkdirSync(path.join(dir, ".serena"), { recursive: true });
    writeFileSync(path.join(dir, ".serena/project.yml"), "project_name: \"tobacco-web\"\r\nincluded_apis: []\r\n");
    const st = g(["status", "--porcelain"]).trim();
    if (st !== "") failures.push(`محاكاة: إعادة كتابة Serena بعد الإصلاح ما زالت تظهر: ${st}`);
    // أي ملف متتبَّع آخر يتغيّر يبقى ظاهراً (البوابة لم تُضعَف)
    writeFileSync(path.join(dir, ".gitignore"), "changed\n");
    if (!g(["status", "--porcelain"]).includes(".gitignore")) failures.push("محاكاة: تعديل ملف متتبَّع آخر لم يظهر");
  } catch (e) {
    failures.push(`محاكاة النشر فشلت: ${String(e.stderr || e.message).trim()}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (failures.length) {
  for (const f of failures) console.error(`check-serena-project: ${f}`);
  process.exit(1);
}
console.log("check-serena-project: OK (.serena/ محلية ومتجاهَلة، وفحص الشجرة النظيفة في البوابة بلا استثناء)");
