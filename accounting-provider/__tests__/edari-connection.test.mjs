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
  assert.match(src, /embedded sandbox mode is only supported by the odbc provider/);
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
