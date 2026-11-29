// ============================================================================
// سجل المزوّدات. الافتراضي هو الأمين. لا تجاوز عبر متغيرات البيئة عمداً:
// تغيير المزوّد قرار إعدادي صريح يمرّ بمراجعة PR، لا متغير على الجهاز.
// الإداري مرفوض ما لم يكن edari.json مُعلَّماً verified=true ومكتملاً.
// ============================================================================

import { readFileSync } from 'node:fs';
import { assertProvider, ProviderNotConfiguredError } from './contract.mjs';
import { createAmeenProvider } from './providers/ameen.mjs';
import { createEdariProvider } from './providers/edari.mjs';

const PROVIDERS_URL = new URL('./config/providers.json', import.meta.url);

export function loadProviderSelection() {
  return JSON.parse(readFileSync(PROVIDERS_URL, 'utf8'));
}

const FACTORIES = Object.freeze({
  ameen: createAmeenProvider,
  edari: createEdariProvider,
});

export function getProvider(id = loadProviderSelection().activeProvider) {
  const factory = FACTORIES[id];
  if (!factory) throw new Error(`مزوّد غير معروف: ${id}`);
  const provider = assertProvider(factory());
  if (id === 'edari' && !provider.isConfigured()) {
    throw new ProviderNotConfiguredError('edari', provider.describe().missing);
  }
  return provider;
}
