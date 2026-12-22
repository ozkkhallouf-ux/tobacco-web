import "jsr:@supabase/functions-js/edge-runtime.d.ts";
// ============================================================================
// stock-bot — بوت المستودعات «OZK STOCK» (استعلام المخزون واقتراح المناقلات المسائي، قراءة فقط). غير منشورة؛ النشر بموافقة المالك.
// المنطق والتوثيق في ../_shared/stock-bot.js، والبحث وتحليل المناقلة في ../_shared/stock-bot-text.js.
// verify_jwt=false في config.toml: تيليغرام يستدعيها بلا JWT ويحمل STOCK_WEBHOOK_SECRET، ومسار المالك يتحقق من جلسته ودوره.
// ============================================================================
import { createStockBot } from "../_shared/stock-bot.js";

const handle = createStockBot({ env: (k: string) => Deno.env.get(k), fetchImpl: fetch, log: (m: string) => console.error(m) });

Deno.serve(async (req: Request) => {
  const { status, body } = await handle(req);
  return new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" } });
});
