"use strict";
// ورقة استيراد الأسعار (مسار P1 المؤقت): ملف CSV يولّده النظام من الدفعة
// المخططة، يستورده المستخدم يدوياً بأداة الاستيراد الرسمية في الإداري، ثم
// يُقرأ ملف تصدير الإداري بعدها للتحقق بالقيمة (verifyReadBack).
//
// تخطيط الأعمدة هنا محايد ومقصود: لا نعرف قالب استيراد الإداري الرسمي بعد
// (اختبار 28/11 لاستيراد المواد فشل). عند وصول القالب من المطوّر يتغير فقط
// COLUMNS وmapping؛ الخطة والتحقق والتدقيق لا تتغير. لا يُعتمد الملف قبل ذلك.

const { ProviderError } = require("./contract");

const COLUMNS = Object.freeze(["batch_id", "item_id", "level", "unit1_price", "unit2_price", "old_unit1_price", "old_unit2_price"]);
const LEVELS = new Set(["wholesale", "retail"]);

function cell(v) {
  const s = v == null ? "" : String(v);
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

// entries/audit من runPriceWrite (dry_run). ينتج نصاً بترميز UTF-8 مع BOM (Excel العربي).
function buildImportSheet(batchId, audit) {
  if (!/^[0-9a-f]{64}$/.test(String(batchId || ""))) throw new ProviderError("BAD_BATCH", "batchId must be a sha256 hex");
  const rows = [...audit].sort((a, b) => (a.itemId + a.level).localeCompare(b.itemId + b.level));
  const lines = [COLUMNS.join(",")];
  for (const a of rows) {
    if (!LEVELS.has(a.level)) throw new ProviderError("BAD_LEVEL", `level ${a.level}`);
    lines.push([batchId, a.itemId, a.level, a.new.unit1, a.new.unit2, a.old ? a.old.unit1 : "", a.old ? a.old.unit2 : ""].map(cell).join(","));
  }
  return "﻿" + lines.join("\r\n") + "\r\n";
}

// قراءة ملف تصدير بنفس الأعمدة للتحقق: [{itemId, level, unit1, unit2}]
function parseSheet(text) {
  const body = String(text || "").replace(/^﻿/, "");
  const rows = body.split(/\r?\n/).filter((l) => l.trim().length);
  if (!rows.length) return [];
  const header = rows[0].split(",");
  const idx = (name) => {
    const i = header.indexOf(name);
    if (i < 0) throw new ProviderError("BAD_SHEET", `missing column ${name}`);
    return i;
  };
  const iItem = idx("item_id"), iLevel = idx("level"), iU1 = idx("unit1_price"), iU2 = idx("unit2_price");
  return rows.slice(1).map((line, n) => {
    const c = line.split(",");
    const u1 = Number(c[iU1]);
    const u2 = Number(c[iU2]);
    if (!Number.isFinite(u1) || !Number.isFinite(u2)) throw new ProviderError("BAD_SHEET", `row ${n + 2}: non-numeric price`);
    return { itemId: c[iItem], level: c[iLevel], unit1: u1, unit2: u2 };
  });
}

module.exports = { COLUMNS, buildImportSheet, parseSheet };
