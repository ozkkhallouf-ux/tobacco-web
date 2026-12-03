"use strict";
// حارس «قراءة فقط» لاستعلامات الإداري (NexusDB عبر ODBC).
//
// لماذا حارس على مستوى الأمر: الاتصال الشبكي بالإداري يعمل بلا DatabaseReadOnly (هذا الخيار
// نفسه سبب «Unable to open table» — مثبت في Phase J على OZK2026)، فلا ضمان على مستوى الاتصال.
// الضمان الوحيد الصادق أن النص المُرسَل SELECT واحد لا غير، وهذا ما يفحصه هذا الملف.
// نسخة PowerShell المطابقة في tools/edari-read/edari-read-lib.ps1، والاختبار يتحقق أن القائمتين واحدة.
//
// الرفض أوسع من اللازم عمداً: استعلام سليم مرفوض أهون من كتابة تمرّ.

const FORBIDDEN_WORDS = Object.freeze([
  "insert", "update", "delete", "merge", "upsert", "replace", "create", "alter", "drop", "truncate",
  "rename", "restructure", "pack", "reindex", "grant", "revoke", "exec", "execute", "call", "into",
  "commit", "rollback", "savepoint", "start", "begin", "transaction", "lock", "set", "declare",
  "import", "export", "backup", "restore", "attach", "detach", "password",
]);

class SqlGuardError extends Error {
  constructor(reason, sql) {
    super(`sql guard: ${reason}`);
    this.name = "SqlGuardError";
    this.code = "SQL_NOT_READ_ONLY";
    this.reason = reason;
    this.sql = sql;
  }
}

// يحذف محتوى النصوص '...' والمعرّفات "..." و[...] ليُفحص الهيكل وحده.
function stripLiterals(sql) {
  let out = "";
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (ch === "'" || ch === '"' || ch === "[") {
      const close = ch === "[" ? "]" : ch;
      let j = i + 1;
      for (;;) {
        if (j >= sql.length) throw new SqlGuardError("unterminated quote", sql);
        if (sql[j] === close) {
          if (close !== "]" && sql[j + 1] === close) { j += 2; continue; }
          break;
        }
        j++;
      }
      out += ch === "'" ? " '' " : " _ident_ ";
      i = j + 1;
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

function assertReadOnlySelect(sql) {
  if (typeof sql !== "string" || !sql.trim()) throw new SqlGuardError("empty", sql);
  if (sql.length > 20000) throw new SqlGuardError("too long", sql);
  const body = stripLiterals(sql);
  if (/--|\/\*|\*\/|#/.test(body)) throw new SqlGuardError("comments are not allowed", sql);
  if (body.includes(";")) throw new SqlGuardError("multiple statements are not allowed", sql);
  if (!/^\s*select\b/i.test(body)) throw new SqlGuardError("must start with SELECT", sql);
  const words = body.toLowerCase().match(/[a-z_][a-z0-9_]*/g) || [];
  const bad = words.find((w) => FORBIDDEN_WORDS.includes(w));
  if (bad) throw new SqlGuardError(`forbidden word: ${bad}`, sql);
  return sql;
}

module.exports = { FORBIDDEN_WORDS, SqlGuardError, assertReadOnlySelect, stripLiterals };
