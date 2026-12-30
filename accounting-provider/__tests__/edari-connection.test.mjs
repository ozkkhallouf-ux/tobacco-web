// طبقة الاتصال بالإداري (tools/edari-read/edari-connection.ps1): مكان واحد يعرف المشغّل.
// PowerShell غير متاح في CI السحابي، فالفحص نصّي: الافتراضي ODBC كما كان، ولا أداة تبني اتصالاً بنفسها.
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");

test("edari connection layer: ASCII, ODBC by default, ADO.NET refused until configured", () => {
  const src = read("tools/edari-read/edari-connection.ps1");
  assert.ok(/^[\x00-\x7F]*$/.test(src), "PS 5.1: ASCII only");
  assert.match(src, /provider = 'odbc'; odbcDriver = 'Devart ODBC Driver for NexusDB'/);
  assert.match(src, /edari connection: adonet assemblyPath missing/);
  assert.match(src, /adonet embeddedTemplate \(\{path\}\) is not configured/);
  assert.match(src, /server must be loopback/);
  assert.doesNotMatch(src, /function Git\b/i);
});

test("edari tools open connections only through the connection layer", () => {
  for (const f of ["tools/edari-read/edari-read-lib.ps1", "tools/edari-write/edari-price-write.ps1", "tools/edari-write/edari-full-sync-lib.ps1"]) {
    const src = read(f);
    assert.match(src, /edari-connection\.ps1/, `${f} dot-sources the connection layer`);
    assert.doesNotMatch(src, /New-Object System\.Data\.Odbc\.OdbcConnection/, `${f} builds no ODBC connection itself`);
    assert.doesNotMatch(src, /Parameters\.AddWithValue/, `${f} binds parameters through Add-EdariDbParameter`);
  }
  const write = read("tools/edari-write/edari-price-write.ps1");
  assert.equal((write.match(/Convert-EdariSqlParameters/g) || []).length, 4, "every parameterised command goes through the placeholder converter");
});

test("edari provider errors are scrubbed before they can reach a log (2026-12-07 environment leak)", () => {
  const src = read("tools/edari-read/edari-connection.ps1");
  assert.match(src, /function Protect-EdariErrorText/);
  // Load, create and open of the provider all rethrow through the scrubber, never the raw message.
  assert.match(src, /adonet assembly did not load: ' \+ \(Protect-EdariErrorText/);
  assert.match(src, /adonet connection could not be created: ' \+ \(Protect-EdariErrorText/);
  assert.match(src, /\$msg = Protect-EdariErrorText \$_\.Exception\.Message/);
  assert.match(src, /throw \('edari connection: open failed: ' \+ \$msg\)/);
  // Embedded mode only for the lab: the read lib refuses it outside OZK_EDARI_LAB=1.
  const lib = read("tools/edari-read/edari-read-lib.ps1");
  assert.match(lib, /function Open-EdariSandboxConnection[\s\S]{0,200}if \(-not \(Test-EdariLabMode\)\) \{ throw/);
  // Dates as text inside CAST only when the provider config asks for it.
  assert.match(src, /'CAST\(' \+ \$mark \+ ' AS TIMESTAMP\)'/);
  assert.match(lib, /Convert-EdariSqlParameters -Sql \$Sql -Parameters \$Parameters/);
});

test("edari lab children start from an allowlisted environment, not the caller's", () => {
  const lib = read("tools/edari-lab/edari-lab-lib.ps1");
  assert.match(lib, /\$script:EdariLabChildEnvAllow = '\(\?i\)\^\(SystemRoot\|/);
  assert.match(lib, /-notmatch \$script:EdariLabChildEnvAllow\) \{ \$psi\.EnvironmentVariables\.Remove/);
  const allow = lib.match(/\$script:EdariLabChildEnvAllow = '([^']+)'/)[1];
  for (const bad of ["TOKEN", "KEY", "SECRET", "PASSWORD", "GITHUB", "ANTHROPIC", "SLACK", "AMEEN", "SUPABASE"]) {
    assert.ok(!allow.toUpperCase().includes(bad), `allowlist must not admit ${bad}`);
  }
});

test("edari lab soak worker: secret check is StrictMode-safe (0 or 1 names)", () => {
  const soak = read("tools/edari-lab/lab-soak-worker.ps1");
  assert.match(soak, /if \(@\(Get-EdariLabSecretEnvNames\)\.Count -gt 0\)/);
  assert.doesNotMatch(soak, /(?<!@)\(Get-EdariLabSecretEnvNames\)\.Count/);
});

test("edari command timeouts: one helper, milliseconds for the official ADO.NET provider", () => {
  // Build 334 reads CommandTimeout 1..30 as seconds and 31+ as milliseconds: 60 meant 60 ms ($3C65 on file14n).
  const conn = read("tools/edari-read/edari-connection.ps1");
  assert.match(conn, /function Set-EdariCommandTimeout/);
  assert.match(conn, /if \(\$cfg\.provider -eq 'adonet'\) \{ \$Command\.CommandTimeout = \$Seconds \* 1000 \}/);
  assert.match(conn, /\$Seconds -lt 0 -or \$Seconds -gt 86400/);
  for (const f of ["tools/edari-read/edari-read-lib.ps1", "tools/edari-write/edari-full-sync-lib.ps1", "tools/edari-write/edari-price-write.ps1"]) {
    assert.doesNotMatch(read(f), /\.CommandTimeout\s*=/, `${f} sets timeouts only through Set-EdariCommandTimeout`);
  }
});

test("the official provider finds its native DLL next to the assembly, for this process only (2026-12-30)", () => {
  const src = read("tools/edari-read/edari-connection.ps1");
  assert.match(src, /function Add-EdariProviderSearchPath/);
  const open = src.slice(src.indexOf("function New-EdariDbConnection"));
  assert.ok(open.indexOf("Add-EdariProviderSearchPath") < open.indexOf("LoadFrom"), "search path is set before the assembly is loaded");
  assert.doesNotMatch(src, /SetEnvironmentVariable\('PATH'[^)]*(Machine|User)/i, "never the machine or user PATH");
});
