// ============================================================================
// ربط المعرّفات بين الموقع (item_key) والنظام المحاسبي (أمين/إداري).
//
// القاعدة: لا ربط بالتخمين. كل صف ربط يجب أن يكون صريحاً، فريداً في الاتجاهين،
// وبصيغة معرّف يقبلها المزوّد. ما لا يُربط يُبلَّغ عنه ولا يُكتب.
// ============================================================================

export function createIdMap(rows, { provider } = {}) {
  if (!Array.isArray(rows)) throw new TypeError('rows يجب أن تكون مصفوفة');
  const validate = typeof provider?.validateExternalId === 'function'
    ? (id) => provider.validateExternalId('item', id)
    : () => true;

  const bySite = new Map();
  const byExternal = new Map();
  const errors = [];

  rows.forEach((row, i) => {
    const siteKey = typeof row?.siteKey === 'string' ? row.siteKey.trim() : '';
    const externalId = typeof row?.externalId === 'string' ? row.externalId.trim() : '';
    if (!siteKey) { errors.push({ row: i, code: 'missing-site-key' }); return; }
    if (!externalId) { errors.push({ row: i, code: 'missing-external-id', siteKey }); return; }
    if (!validate(externalId)) { errors.push({ row: i, code: 'invalid-external-id', siteKey, externalId }); return; }
    if (bySite.has(siteKey)) { errors.push({ row: i, code: 'duplicate-site-key', siteKey }); return; }
    if (byExternal.has(externalId.toLowerCase())) {
      errors.push({ row: i, code: 'duplicate-external-id', siteKey, externalId }); return;
    }
    bySite.set(siteKey, externalId);
    byExternal.set(externalId.toLowerCase(), siteKey);
  });

  return Object.freeze({
    size: bySite.size,
    errors: Object.freeze(errors),
    ok: errors.length === 0,
    toExternal: (siteKey) => bySite.get(siteKey) ?? null,
    toSite: (externalId) => byExternal.get(String(externalId).toLowerCase()) ?? null,
    unmapped(siteKeys) {
      return siteKeys.filter((k) => !bySite.has(k));
    },
  });
}

// خطة مزامنة الأسعار — dry-run دائماً: تُرجع ما سيتغيّر ولا تكتب شيئاً.
// sitePrices / providerPrices: [{ siteKey | externalId, price }]
export function planPriceSync(sitePrices, providerPrices, idMap) {
  const current = new Map(providerPrices.map((p) => [String(p.externalId).toLowerCase(), p.price]));
  const plan = { updates: [], unchanged: [], unmapped: [], missingInProvider: [], invalid: [] };

  for (const sp of sitePrices) {
    if (typeof sp.price !== 'number' || !Number.isFinite(sp.price) || sp.price < 0) {
      plan.invalid.push({ siteKey: sp.siteKey, price: sp.price });
      continue;
    }
    const ext = idMap.toExternal(sp.siteKey);
    if (!ext) { plan.unmapped.push(sp.siteKey); continue; }
    const key = ext.toLowerCase();
    if (!current.has(key)) { plan.missingInProvider.push({ siteKey: sp.siteKey, externalId: ext }); continue; }
    const before = current.get(key);
    if (Math.abs(before - sp.price) < 0.0001) plan.unchanged.push(sp.siteKey);
    else plan.updates.push({ siteKey: sp.siteKey, externalId: ext, before, after: sp.price });
  }
  return plan;
}
