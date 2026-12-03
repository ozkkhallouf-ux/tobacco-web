// Regression + guard tests for the Edari full price-sync runbooks.
//
// Bug (phase T, 2026-12-02): RUN.ps1 / ROLLBACK.ps1 ran under `Set-StrictMode -Version 2.0` and read
// `$LASTEXITCODE` right after `& child.ps1`. A .ps1 that ends without `exit N` never sets it, so in a fresh
// session the read threw "The variable '$LASTEXITCODE' cannot be retrieved because it has not been set."
// (and in a reused session it would return a STALE code). Fix: every child call goes through
// Invoke-ChildScript, which resets $global:LASTEXITCODE = 0 first and reads the global afterwards.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const dir = join(root, 'tools', 'edari-write');
const read = (n) => readFileSync(join(dir, n), 'utf8');
const sync = read('edari-price-full-sync.ps1');
const rollback = read('edari-price-full-rollback.ps1');
const lib = read('edari-full-sync-lib.ps1');
const files = { 'edari-price-full-sync.ps1': sync, 'edari-price-full-rollback.ps1': rollback, 'edari-full-sync-lib.ps1': lib };

// strip comment lines so comments that describe the bug do not trip the pattern checks
const code = (s) => s.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s#\s.*$/, '')).join('\n');

test('bug pattern: no direct $LASTEXITCODE read in the runbooks', () => {
  for (const [name, src] of [['sync', sync], ['rollback', rollback]]) {
    const c = code(src);
    assert.doesNotMatch(c, /\$LASTEXITCODE/i, `${name}: must not read $LASTEXITCODE (use Invoke-ChildScript)`);
    assert.doesNotMatch(c, /^\s*&\s*\$Writer\b/m, `${name}: writer must be called through Invoke-ChildScript`);
    assert.doesNotMatch(c, /&\s*\(Join-Path[^)]*validate/i, `${name}: no child validator call`);
    assert.match(c, /Invoke-ChildScript\s+\$Writer\s+@\{/, `${name}: writer goes through Invoke-ChildScript`);
  }
});

test('Invoke-ChildScript resets $global:LASTEXITCODE before the call and returns the global', () => {
  const m = code(lib).match(/function Invoke-ChildScript[^{]*\{([\s\S]*?)\n\}/);
  assert.ok(m, 'Invoke-ChildScript defined in the lib');
  const body = m[1];
  const reset = body.indexOf('$global:LASTEXITCODE = 0');
  const call = body.search(/&\s*\$Path\s+@Params/);
  assert.ok(reset >= 0 && call > reset, 'reset happens before the & call');
  assert.match(body.slice(call), /\[int\]\$global:LASTEXITCODE/, 'returns the global exit code');
  assert.doesNotMatch(code(lib), /\$LASTEXITCODE/i, 'lib never reads the bare $LASTEXITCODE');
  assert.equal((code(lib).match(/LASTEXITCODE/gi) || []).length, (body.match(/\$global:LASTEXITCODE/g) || []).length,
    'lib touches LASTEXITCODE only inside Invoke-ChildScript, always as $global:');
});

test('strict mode, PS7 and ASCII-only, no secrets', () => {
  for (const [name, src] of Object.entries(files)) {
    assert.ok(/^[\x00-\x7F]*$/.test(src), `${name}: ASCII only`);
    assert.doesNotMatch(src, /sb_publishable|sb_secret|apikey|service_role|password\s*=/i, `${name}: no secrets`);
  }
  for (const src of [sync, rollback]) {
    assert.match(src, /^#Requires -Version 7\.0/m);
    assert.match(src, /Set-StrictMode -Version 2\.0/);
    assert.match(src, /\$ErrorActionPreference = 'Stop'/);
  }
});

test('guard: backup refused while Edari is open or the server has sessions', () => {
  const c = code(sync);
  assert.match(c, /if \(\$s\.edari\.Count -gt 0\) \{ Stop-Run 'Edari client \(nprog\*\) is running/);
  assert.match(c, /if \(\$s\.sessions -ne 0\) \{ Stop-Run/);
  assert.match(code(lib), /ProcessName -like 'nprog\*'/);
  assert.match(code(sync), /function Stop-Run[\s\S]*?exit 4/);
});

test('guard: live writes need -IUnderstandThisWritesLive', () => {
  assert.match(code(sync), /if \(-not \$IUnderstandThisWritesLive\) \{ throw/);
  assert.match(code(rollback), /if \(\$Prepare -or -not \$IUnderstandThisWritesLive\) \{[^}]*exit 0 \}/);
  // the throw is before the first writer call
  const c = code(sync);
  assert.ok(c.indexOf('if (-not $IUnderstandThisWritesLive)') < c.indexOf('Invoke-ChildScript $Writer'));
});

test('guard: levels 1/2 only (SellPr1 wholesale, SellPr2 retail)', () => {
  for (const src of [sync, rollback]) {
    assert.match(code(src), /\$AllowedLevels = @\(1, 2\)/);
    assert.match(code(src), /LiveLevels = \$AllowedLevels/);
    assert.match(code(src), /\$AllowedLevels -notcontains \[int\]\$l\.level/);
  }
  assert.match(code(lib), /\$l\.level -ne 1 -and \$l\.level -ne 2/);
});

test('guard: STOP on any mismatch', () => {
  const c = code(sync);
  assert.match(c, /if \(\$code -ne 0 -or \$null -eq \$r -or \$r\.status -ne 'committed' -or -not \$r\.allVerified\) \{ Stop-Run/);
  assert.match(c, /if \(\$problems\.Count\) \{ Stop-Run "post-batch check failed/);
  assert.match(c, /if \(\$pre\.Count\) \{ Stop-Run/);
  assert.match(code(rollback), /if \(\$conflict\.Count\) \{ Log 'STOP:.*exit 4 \}/);
  assert.match(code(lib), /UNEXPECTED change/);
});

test('guard: exclusions honoured (default 240023, 19008, 1006)', () => {
  assert.match(sync, /\[string\[\]\]\$Excluded = @\('240023', '19008', '1006'\)/);
  assert.match(code(sync), /if \(\$Excluded -contains \[string\]\$l\.num\)/);
  assert.match(code(sync), /FS-CheckBatches \$plan \$PlanDir \$Excluded/);
  assert.match(code(lib), /\$Excluded -contains \[string\]\$l\.num\) \{ \$errs\.Add/);
});

// behavioural check of the fix (skipped when pwsh is not installed, e.g. in CI)
const pwsh = spawnSync('pwsh', ['-NoProfile', '-Command', '$PSVersionTable.PSVersion.Major'], { encoding: 'utf8' });
const hasPwsh = pwsh.status === 0;

test('behaviour: helper returns 0 for a child without exit; old pattern throws', { skip: !hasPwsh && 'pwsh not found' }, () => {
  const tmp = mkdtempSync(join(tmpdir(), 'edari-fs-'));
  try {
    writeFileSync(join(tmp, 'child-ok.ps1'), "param([string]$X)\n'ok'\n");
    writeFileSync(join(tmp, 'child-fail.ps1'), "exit 2\n");
    const libPath = join(dir, 'edari-full-sync-lib.ps1').replace(/'/g, "''");
    const ok = join(tmp, 'child-ok.ps1').replace(/'/g, "''");
    const fail = join(tmp, 'child-fail.ps1').replace(/'/g, "''");
    const run = (script) => spawnSync('pwsh', ['-NoProfile', '-NonInteractive', '-Command', script], { encoding: 'utf8' });

    const fixed = run(`$ErrorActionPreference='Stop'; Set-StrictMode -Version 2.0; . '${libPath}'; ` +
      `$a = Invoke-ChildScript '${ok}' @{ X = 'y' }; $b = Invoke-ChildScript '${fail}' @{}; $c = Invoke-ChildScript '${ok}' @{}; "$a,$b,$c"`);
    assert.equal(fixed.status, 0, fixed.stderr);
    assert.equal(fixed.stdout.trim(), '0,2,0', 'fresh=0, failure=2, no stale code after a failure');

    const old = run(`$ErrorActionPreference='Stop'; Set-StrictMode -Version 2.0; & '${ok}' | Out-Null; $code = $LASTEXITCODE; "code=$code"`);
    assert.notEqual(old.status, 0, 'old pattern must throw in a fresh strict session');
    assert.match(old.stderr + old.stdout, /LASTEXITCODE/);
  } finally { rmSync(tmp, { recursive: true, force: true }); }
});

test('the three scripts parse under pwsh', { skip: !hasPwsh && 'pwsh not found' }, () => {
  for (const n of Object.keys(files)) {
    const p = join(dir, n).replace(/'/g, "''");
    const r = spawnSync('pwsh', ['-NoProfile', '-Command',
      `$e=$null; [void][System.Management.Automation.Language.Parser]::ParseFile('${p}',[ref]$null,[ref]$e); if ($e) { $e | % { $_.ToString() }; exit 1 }`], { encoding: 'utf8' });
    assert.equal(r.status, 0, `${n}: ${r.stdout}${r.stderr}`);
  }
});
