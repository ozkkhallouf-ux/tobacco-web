"use strict";
// مصدر الأمين القديم لأداة A4 (SELECT فقط). لا يُحمَّل إلا حين يقول ملف الأوضاع صراحةً إن المصدر هو الأمين:
// طباعة الإداري لا تقرأ هذه الاستعلامات ولا تحتاج mssql، فغياب هذا الملف أو استعلاماته لا يوقفها.

const fs = require("fs");
const path = require("path");
const { assertReadOnlySql } = require("./sql-guard");

const SEARCH_SQL = assertReadOnlySql(fs.readFileSync(path.join(__dirname, "search-query.sql"), "utf8"));
const LINES_SQL = assertReadOnlySql(fs.readFileSync(path.join(__dirname, "lines-query.sql"), "utf8"));
const PRICED_LINES_SQL = assertReadOnlySql(fs.readFileSync(path.join(__dirname, "priced-lines-query.sql"), "utf8"));
const BALANCE_SQL = assertReadOnlySql(fs.readFileSync(path.join(__dirname, "..", "..", "ameen-autoprint", "ameen-customer-balance-query.sql"), "utf8"));
const PING_SQL = assertReadOnlySql("SELECT DB_NAME() AS db, SUSER_SNAME() AS login");

function parseSqlConnStr(cs) {
  const kv = {};
  String(cs || "").split(";").forEach((part) => {
    const eq = part.indexOf("=");
    if (eq > 0) {
      let val = part.slice(eq + 1).trim();
      if (val.length >= 2 && val[0] === '"' && val[val.length - 1] === '"') val = val.slice(1, -1);
      kv[part.slice(0, eq).trim().toLowerCase()] = val;
    }
  });
  let server = kv["server"] || kv["data source"] || "localhost";
  let port;
  const comma = server.match(/^(.*),(\d+)$/);
  if (comma) { server = comma[1]; port = Number(comma[2]); }
  let instanceName;
  const slash = server.match(/^([^\\]+)\\(.+)$/);
  if (slash) { server = slash[1]; instanceName = slash[2]; }
  const cfg = {
    server: server === "." ? "localhost" : server,
    database: kv["database"] || kv["initial catalog"] || "AmnDb002",
    user: kv["user id"] || kv["uid"] || "",
    password: kv["password"] || kv["pwd"] || "",
    options: {
      trustServerCertificate: true,
      encrypt: false,
      enableArithAbort: true,
      appName: "OZK-ManualA4Print",
      readOnlyIntent: true,
    },
    connectionTimeout: 15_000,
    requestTimeout: 30_000,
    pool: { max: 2, min: 0, idleTimeoutMillis: 60_000 },
  };
  if (port) cfg.port = port;
  if (instanceName) cfg.options.instanceName = instanceName;
  return cfg;
}

function createAmeenSource(connString) {
  const sql = require("mssql");
  const cfg = parseSqlConnStr(connString);
  let poolPromise = null;
  function pool() {
    if (!poolPromise) {
      poolPromise = new sql.ConnectionPool(cfg).connect().catch((err) => { poolPromise = null; throw err; });
    }
    return poolPromise;
  }
  async function q(text, bind) {
    const p = await pool();
    const req = p.request();
    if (bind) bind(req, sql);
    const r = await req.query(assertReadOnlySql(text));
    return r.recordset;
  }
  return {
    describe: () => ({ server: cfg.server, instance: cfg.options.instanceName || "", database: cfg.database, user: cfg.user }),
    ping: async () => (await q(PING_SQL))[0],
    search: (number) => q(SEARCH_SQL, (r, s) => r.input("number", s.Int, number)),
    lines: (guid) => q(LINES_SQL, (r, s) => r.input("invoiceGuid", s.UniqueIdentifier, guid)),
    pricedLines: (guid) => q(PRICED_LINES_SQL, (r, s) => r.input("invoiceGuid", s.UniqueIdentifier, guid)),
    balance: async (guid) => {
      const rows = await q(BALANCE_SQL, (r, s) => r.input("invoiceGuid", s.UniqueIdentifier, guid));
      if (!rows.length || rows[0].document_current === null || rows[0].document_current === undefined) return null;
      const v = Number(rows[0].document_current);
      return Number.isFinite(v) ? v : null;
    },
    close: async () => { if (poolPromise) (await poolPromise).close(); },
  };
}

module.exports = { SEARCH_SQL, LINES_SQL, PRICED_LINES_SQL, BALANCE_SQL, parseSqlConnStr, createAmeenSource };
