// ============================================================================
// فحص طبقة المزوّد المحاسبي (src/accounting).
//
// يثبت:
//  1. تطابق ثوابت الأمين في src/accounting/config/ameen.json حرفياً مع مصادرها
//     الإنتاجية الحالية (فلا تغيير في السلوك، وأي انحراف مستقبلي يُكشف هنا).
//  2. عقد المزوّد، ربط المعرّفات، تخطيط مزامنة الأسعار، وتدفق المزوّد الوهمي
//     على بيانات وهمية بالكامل (scripts/fixtures/accounting-mock-data.json).
//  3. أن الإداري مرفوض ما دام غير مُتحقَّق منه، وأن الكتابة عليه ممنوعة.
//  4. أن المزوّد الافتراضي هو الأمين، وأن لا مسار إنتاجي يستورد الطبقة بعد.
// لا اتصال بأي قاعدة بيانات ولا شبكة.
// ============================================================================

import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CAPABILITIES,
  REQUIRED_METHODS,
  DelegatedImplementationError,
  ProviderNotConfiguredError,
  WriteForbiddenError,
  assertProvider,
  validatePrintableInvoice,
} from '../src/accounting/contract.mjs';
import { createIdMap, planPriceSync } from '../src/accounting/id-mapping.mjs';
import { createAmeenProvider, loadAmeenConfig } from '../src/accounting/providers/ameen.mjs';
import { createEdariProvider, loadEdariConfig, missingEdariSettings } from '../src/accounting/providers/edari.mjs';
import { createMockProvider } from '../src/accounting/providers/mock.mjs';
import { getProvider, loadProviderSelection } from '../src/accounting/registry.mjs';

const ROOT = fileURLToPath(new URL('..', import.meta.url));
const read = (rel) => readFileSync(join(ROOT, rel), 'utf8');
const fixture = JSON.parse(read('scripts/fixtures/accounting-mock-data.json'));

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
  } catch (err) {
    console.error(`✗ ${name}`);
    throw err;
  }
}

// ── 1. تطابق ثوابت الأمين مع مصادرها ────────────────────────────────────────
const ameenConfig = loadAmeenConfig();

test('كل ثابت للأمين موجود حرفياً في مصدره الإنتاجي', () => {
  for (const [name, c] of Object.entries(ameenConfig.constants)) {
    assert.ok(Array.isArray(c.sources) && c.sources.length > 0, `${name}: بلا مصدر`);
    for (const { file, literal } of c.sources) {
      const text = read(file);
      assert.ok(text.includes(literal), `${name}: "${literal}" غير موجود في ${file}`);
      const flat = Array.isArray(c.value) ? c.value.map(String) : [String(c.value)];
      // القيمة نفسها يجب أن تظهر داخل النص الحرفي (أو عناصرها للمصفوفات)
      for (const v of flat) assert.ok(literal.includes(v), `${name}: القيمة ${v} لا تظهر في "${literal}"`);
    }
  }
});

test('إعدادات الطباعة التلقائية الفعلية تطابق الكتالوج', () => {
  const require = createRequire(import.meta.url);
  const autoprint = require('../tools/ameen-autoprint/config.js');
  const k = ameenConfig.constants;
  assert.equal(autoprint.wholesaleTypeGuid, k.wholesaleSalesTypeGuid.value);
  assert.equal(autoprint.printerName, k.autoprintPrinterName.value);
  assert.equal(autoprint.pollIntervalMs, k.autoprintPollIntervalMs.value);
  assert.equal(autoprint.singleInstancePort, k.autoprintSingleInstancePort.value);
});

test('كتالوج الأمين بلا أسرار', () => {
  const raw = read('src/accounting/config/ameen.json');
  assert.doesNotMatch(raw, /Password\s*=|User Id\s*=|service_role|sb_secret_|Bearer\s+[A-Za-z0-9]/i);
});

// ── 2. العقد ────────────────────────────────────────────────────────────────
test('الأمين والإداري والوهمي يحققون العقد', () => {
  for (const p of [createAmeenProvider(), createEdariProvider(), createMockProvider(fixture)]) {
    assertProvider(p);
    for (const m of REQUIRED_METHODS) assert.equal(typeof p[m], 'function', `${p.id}.${m}`);
    const caps = Object.keys(p.describe().capabilities);
    for (const c of CAPABILITIES) assert.ok(caps.includes(c), `${p.id} يفتقد ${c}`);
  }
});

test('assertProvider يرفض مزوّداً ناقصاً', () => {
  assert.throws(() => assertProvider({ id: 'x', describe: () => ({ capabilities: {} }) }), TypeError);
  assert.throws(() => assertProvider(null), TypeError);
});

test('الفاتورة الوهمية صالحة للطباعة، والفواتير المعطوبة تُرفض', () => {
  const { id: _id, ...good } = fixture.invoices[0];
  assert.deepEqual(validatePrintableInvoice(good), []);
  const bad = (mut) => {
    const inv = structuredClone(good);
    mut(inv);
    return validatePrintableInvoice(inv);
  };
  assert.ok(bad((i) => { i.lines[0].total = 21; }).some((e) => e.includes('qty × price')));
  assert.ok(bad((i) => { i.totals.subtotal = 40; }).some((e) => e.includes('subtotal')));
  assert.ok(bad((i) => { i.totals.net = 35; }).some((e) => e.includes('net')));
  assert.ok(bad((i) => { i.lines = []; }).some((e) => e.includes('lines')));
  assert.ok(bad((i) => { delete i.customer; }).some((e) => e.includes('customer')));
  assert.ok(bad((i) => { i.date = 'ليس تاريخاً'; }).some((e) => e.includes('date')));
  assert.ok(bad((i) => { i.lines[0].qty = 0; }).some((e) => e.includes('qty')));
});

// ── 3. الأمين: واجهة وصفية فقط ──────────────────────────────────────────────
test('الأمين لا ينفّذ أي عملية بيانات ويشير لمنفّذها الحالي', () => {
  const ameen = createAmeenProvider();
  for (const m of ['listItems', 'getPrices', 'writePrices', 'listInvoices', 'getInvoice',
    'writeInvoice', 'getPrintableInvoice', 'pullChanges', 'pushChanges']) {
    assert.throws(() => ameen[m](), (e) => e instanceof DelegatedImplementationError && e.implementation.length > 0, m);
  }
});

test('تحقق معرّفات الأمين: GUID فقط، والصفري مرفوض', () => {
  const ameen = createAmeenProvider();
  assert.equal(ameen.validateExternalId('item', '7f5b0921-61f3-4f23-a1f4-fbfae4144bf4'), true);
  assert.equal(ameen.validateExternalId('item', '00000000-0000-0000-0000-000000000000'), false);
  assert.equal(ameen.validateExternalId('item', 'MOCK-ITEM-001'), false);
  assert.equal(ameen.validateExternalId('item', 42), false);
  assert.equal(ameen.validateExternalId('unknown-kind', '7f5b0921-61f3-4f23-a1f4-fbfae4144bf4'), false);
});

// ── 4. ربط المعرّفات ────────────────────────────────────────────────────────
test('خريطة المعرّفات الوهمية سليمة', () => {
  const map = createIdMap(fixture.idMap, { provider: createMockProvider(fixture) });
  assert.equal(map.ok, true);
  assert.equal(map.size, 3);
  assert.equal(map.toExternal('site-a'), 'MOCK-ITEM-001');
  assert.equal(map.toSite('mock-item-002'), 'site-b'); // المطابقة لا تتأثر بحالة الأحرف
  assert.deepEqual(map.unmapped(['site-a', 'site-z']), ['site-z']);
});

test('خريطة المعرّفات تكشف التكرار والمعرّفات غير الصالحة', () => {
  const map = createIdMap([
    { siteKey: 'a', externalId: '7f5b0921-61f3-4f23-a1f4-fbfae4144bf4' },
    { siteKey: 'a', externalId: '91377a56-ebfc-48c0-b79e-72063e1d7e3a' },
    { siteKey: 'b', externalId: '7F5B0921-61F3-4F23-A1F4-FBFAE4144BF4' },
    { siteKey: 'c', externalId: 'not-a-guid' },
    { siteKey: '', externalId: 'c9aca8fe-f50e-46eb-91ac-29ee32acbb3e' },
    { siteKey: 'd', externalId: '' },
  ], { provider: createAmeenProvider() });
  assert.equal(map.ok, false);
  const codes = new Set(map.errors.map((e) => e.code));
  for (const c of ['duplicate-site-key', 'duplicate-external-id', 'invalid-external-id', 'missing-site-key', 'missing-external-id']) {
    assert.ok(codes.has(c), `يُتوقع الخطأ ${c}`);
  }
});

test('خريطة على الإداري ترفض كل معرّف (لا تخمين لصيغته)', () => {
  const map = createIdMap(fixture.idMap, { provider: createEdariProvider() });
  assert.equal(map.ok, false);
  assert.ok(map.errors.every((e) => e.code === 'invalid-external-id'));
});

test('تخطيط مزامنة الأسعار dry-run على البيانات الوهمية', () => {
  const mock = createMockProvider(fixture);
  const map = createIdMap(fixture.idMap, { provider: mock });
  const plan = planPriceSync(fixture.sitePrices, mock.getPrices(), map);
  assert.deepEqual(plan.updates, [{ siteKey: 'site-a', externalId: 'MOCK-ITEM-001', before: 10, after: 11 }]);
  assert.equal(plan.unchanged.length, 1);
  assert.deepEqual(plan.unmapped, ['site-z']);
});

// ── 5. تدفق المزوّد الوهمي ───────────────────────────────────────────────────
test('الكتابة الوهمية dry-run افتراضياً ولا تغيّر الحالة إلا مع apply', () => {
  const mock = createMockProvider(fixture);
  const updates = [{ externalId: 'MOCK-ITEM-001', before: 10, after: 11 }];
  assert.deepEqual(mock.writePrices(updates), { applied: false, count: 1 });
  assert.equal(mock.getPrices().find((p) => p.externalId === 'MOCK-ITEM-001').price, 10);
  assert.equal(mock.pullChanges().length, 0);
  mock.writePrices(updates, { apply: true });
  assert.equal(mock.getPrices().find((p) => p.externalId === 'MOCK-ITEM-001').price, 11);
  assert.equal(mock.pullChanges().length, 1);
  assert.throws(() => mock.writePrices([{ externalId: 'MOCK-ITEM-999', after: 1 }], { apply: true }));
});

test('الفواتير الوهمية: قراءة وطباعة وكتابة مع منع التكرار', () => {
  const mock = createMockProvider(fixture);
  assert.equal(mock.listInvoices().length, 1);
  const printable = mock.getPrintableInvoice('MOCK-INV-001');
  assert.equal(printable.totals.net, 30);
  assert.equal('id' in printable, false);
  assert.equal(mock.getPrintableInvoice('MOCK-INV-404'), null);
  const copy = { ...structuredClone(fixture.invoices[0]), id: 'MOCK-INV-002', number: '1002' };
  assert.equal(mock.writeInvoice(copy).applied, false);
  assert.equal(mock.listInvoices().length, 1);
  mock.writeInvoice(copy, { apply: true });
  assert.equal(mock.listInvoices().length, 2);
  assert.throws(() => mock.writeInvoice(copy, { apply: true }), /موجودة مسبقاً/);
  assert.throws(() => mock.writeInvoice({ ...copy, id: 'MOCK-INV-003', totals: { subtotal: 1, discount: 0, net: 1 } }), TypeError);
  const since = mock.pullChanges()[0].seq;
  assert.equal(mock.pullChanges(since).length, 0);
  assert.deepEqual(mock.pushChanges([1, 2]), { applied: false, count: 2 });
});

test('البيانات الوهمية لا تحمل معرّفات حقيقية', () => {
  const mock = createMockProvider(fixture);
  for (const i of fixture.items) assert.ok(mock.validateExternalId('item', i.id), i.id);
  assert.equal(createAmeenProvider().validateExternalId('item', fixture.items[0].id), false);
});

// ── 6. الإداري مرفوض حتى التحقق ─────────────────────────────────────────────
test('الإداري غير مُهيّأ ويسرد الناقص', () => {
  const cfg = loadEdariConfig();
  assert.equal(cfg.verified, false);
  const missing = missingEdariSettings(cfg);
  for (const m of ['connection.kind', 'connection.driver', 'verified', 'verification.vendorAnswersReceived']) {
    assert.ok(missing.includes(m), `يُتوقع ${m} ضمن الناقص`);
  }
  const edari = createEdariProvider(cfg);
  assert.equal(edari.isConfigured(), false);
  assert.throws(() => getProvider('edari'), ProviderNotConfiguredError);
  for (const m of ['listItems', 'getPrices', 'listInvoices', 'getInvoice', 'getPrintableInvoice', 'pullChanges']) {
    assert.throws(() => edari[m](), ProviderNotConfiguredError, m);
  }
  for (const m of ['writePrices', 'writeInvoice', 'pushChanges']) {
    assert.throws(() => edari[m]([], { apply: true }), WriteForbiddenError, m);
  }
  assert.equal(edari.validateExternalId('item', '7f5b0921-61f3-4f23-a1f4-fbfae4144bf4'), false);
});

test('ملف الإداري لا يفترض جداول أو حقولاً', () => {
  const cfg = loadEdariConfig();
  const nonNull = [];
  const walk = (o, p) => {
    for (const [k, v] of Object.entries(o)) {
      if (v && typeof v === 'object') walk(v, `${p}.${k}`);
      else if (v !== null) nonNull.push(`${p}.${k}`);
    }
  };
  walk(cfg.mapping, 'mapping');
  walk(cfg.idFormats, 'idFormats');
  assert.deepEqual(nonNull, [], `قيم مفترضة: ${nonNull.join(', ')}`);
  assert.notEqual(cfg.writePolicy, 'allowed');
});

test('تكوين كامل مُتحقَّق منه وحده يجعل الإداري مُهيّأً (والكتابة تبقى بالسياسة)', () => {
  const cfg = structuredClone(loadEdariConfig());
  const fill = (o) => { for (const k of Object.keys(o)) { if (o[k] === null) o[k] = 'x'; else if (typeof o[k] === 'object') fill(o[k]); } };
  cfg.connection.kind = 'x';
  cfg.connection.driver = 'x';
  fill(cfg.mapping);
  fill(cfg.idFormats);
  for (const k of Object.keys(cfg.verification)) cfg.verification[k] = true;
  assert.equal(createEdariProvider(cfg).isConfigured(), false, 'verified=false يكفي للرفض');
  cfg.verified = true;
  const p = createEdariProvider(cfg);
  assert.equal(p.isConfigured(), true);
  assert.throws(() => p.writePrices([]), WriteForbiddenError);
});

// ── 7. الافتراضي والعزل ─────────────────────────────────────────────────────
test('المزوّد الافتراضي هو الأمين', () => {
  assert.equal(loadProviderSelection().activeProvider, 'ameen');
  assert.equal(getProvider().id, 'ameen');
  assert.throws(() => getProvider('nope'), /غير معروف/);
});

test('لا مسار إنتاجي يستورد src/accounting بعد', () => {
  const allowed = new Set(['scripts/check-accounting-provider.mjs']);
  const skipDirs = new Set(['node_modules', '.git', 'reports', 'tools/logs']);
  const offenders = [];
  const walk = (dir) => {
    for (const name of readdirSync(dir)) {
      const abs = join(dir, name);
      const rel = relative(ROOT, abs).split(sep).join('/');
      if (skipDirs.has(rel) || rel.startsWith('src/accounting')) continue;
      const st = statSync(abs);
      if (st.isDirectory()) walk(abs);
      else if (/\.(m?js|cjs|ts|html|ps1)$/.test(name) && st.size < 5_000_000 && !allowed.has(rel)) {
        if (/src\/accounting\//.test(readFileSync(abs, 'utf8'))) offenders.push(rel);
      }
    }
  };
  walk(ROOT);
  assert.deepEqual(offenders, [], `ملفات تستورد الطبقة: ${offenders.join(', ')}`);
});

console.log(`✓ check-accounting-provider: ${passed} اختباراً ناجحاً`);
