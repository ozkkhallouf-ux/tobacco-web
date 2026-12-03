// حارس تخويل claude-assistant (بروكسي Claude API في supabase/functions/claude-assistant).
//
// الثغرة (2026-12-01): الدالة كانت تقبل أي جلسة مسجّلة، فأي حساب (موظف، عدّاد جرد،
// حساب بلا دور، وعامل المحاسبة المقترح) يستطيع استنزاف رصيد Claude بنداء مباشر.
// المطلوب: المالك وحده (app_metadata.role = owner)، والدور من app_metadata لا من
// user_metadata، والرفض قبل أي نداء خارجي.
//
// المنهج: يشغّل الملف الحقيقي بعد شطب الأنواع واستبدال استيراد jsr بعميل وهمي،
// مع Deno وfetch وهميين. لا شبكة ولا أسرار.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import ts from "typescript";
import { fileURLToPath, pathToFileURL } from "node:url";

const FILE = fileURLToPath(new URL("../supabase/functions/claude-assistant/index.ts", import.meta.url));
const source = fs.readFileSync(FILE, "utf8");

const USERS = {
  owner: { id: "u-owner", app_metadata: { role: "owner" } },
  ownerCase: { id: "u-owner2", app_metadata: { role: "Owner" } },
  // مطابقة public.is_owner(): lower(role) = 'owner' بلا قص مسافات.
  ownerPadded: { id: "u-owner3", app_metadata: { role: " owner " } },
  employee: { id: "u-emp", app_metadata: { role: "employee" } },
  counter: { id: "u-cnt", app_metadata: { role: "inventory_counter" } },
  worker: { id: "u-wrk", app_metadata: { role: "accounting_worker" } },
  roleless: { id: "u-none", app_metadata: {} },
  // دور مزوّر في user_metadata: يعدّله المستخدم بنفسه، فلا يُقرأ.
  spoofed: { id: "u-spoof", app_metadata: { role: "employee" }, user_metadata: { role: "owner" } }
};

const importLine = /^import\s+\{\s*createClient\s*\}\s+from\s+"jsr:@supabase\/supabase-js@2";$/m;
assert.match(source, importLine, "استيراد createClient تغيّر؛ حدّث الحارس");
const stubbed = source
  .replace(/^import\s+"jsr:[^"]+";$/m, "")
  .replace(importLine, "const { createClient } = globalThis.__stub;");
const js = ts.transpileModule(stubbed, {
  compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }
}).outputText;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "claude-assistant-guard-"));

let handler = null;
let anthropicCalls = 0;
globalThis.Deno = {
  serve: (fn) => { handler = fn; },
  env: { get: (k) => ({ SUPABASE_URL: "http://stub", SUPABASE_ANON_KEY: "anon", ANTHROPIC_API_KEY: "test-key" })[k] }
};
globalThis.__stub = {
  createClient: (_url, _key, opts) => ({
    auth: {
      getUser: async () => {
        const token = String(opts?.global?.headers?.Authorization ?? "").replace(/^Bearer\s+/i, "");
        const user = USERS[token];
        return user ? { data: { user }, error: null } : { data: { user: null }, error: { message: "invalid" } };
      }
    }
  })
};
globalThis.fetch = async () => {
  anthropicCalls += 1;
  return new Response(JSON.stringify({ content: [{ type: "text", text: "ok" }] }), { status: 200 });
};

const file = path.join(tmp, "index.mjs");
fs.writeFileSync(file, js);
await import(pathToFileURL(file).href);
assert.equal(typeof handler, "function", "الدالة لم تسجّل Deno.serve");

const call = (token) => handler(new Request("http://stub/claude-assistant", {
  method: "POST",
  headers: { Authorization: token ? `Bearer ${token}` : "", "content-type": "application/json" },
  body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] })
}));

let passed = 0;
const ok = (label) => { passed += 1; console.log(`  ✓ ${label}`); };

for (const [token, label] of [["owner", "role=owner"], ["ownerCase", "role=Owner (حالة الأحرف كـis_owner)"]]) {
  const before = anthropicCalls;
  const res = await call(token);
  assert.equal(res.status, 200, `المالك (${label}) رُفض`);
  assert.equal(anthropicCalls, before + 1, "لم يصل نداء المالك إلى Claude");
  ok(`المالك يمرّ (${label})`);
}

for (const token of ["employee", "counter", "worker", "roleless", "spoofed", "ownerPadded"]) {
  const before = anthropicCalls;
  const res = await call(token);
  assert.equal(res.status, 403, `${token} لم يُرفض بـ403`);
  assert.equal(anthropicCalls, before, `${token} وصل إلى Claude قبل الرفض`);
  ok(`${token} مرفوض بـ403 بلا أي نداء خارجي`);
}

{
  const before = anthropicCalls;
  const res = await call("");
  assert.equal(res.status, 401);
  assert.equal(anthropicCalls, before);
  ok("بلا جلسة: 401");
}

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`check-claude-assistant-authorization: ${passed} passed`);
