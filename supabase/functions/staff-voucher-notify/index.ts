import "jsr:@supabase/functions-js/edge-runtime.d.ts";
// ============================================================================
// staff-voucher-notify — بوت الموظفين «OZK STAFF» (مستندات الزبائن إلى مجموعة الموظفين). غير منشورة؛ النشر بموافقة المالك.
// المنطق والتوثيق في ../_shared/staff-bot.js. مستقلة عن document-archive-notify: أسرار ومجموعة وجداول خاصة بها.
// verify_jwt=false في config.toml: العامل بلا JWT ويحمل STAFF_BOT_SECRET، ومسارا المالك يتحققان من جلسته ودوره في الكود.
// ============================================================================
import { createStaffBot } from "../_shared/staff-bot.js";

const ORIGINS = ["https://ozktobacco.com", "https://www.ozktobacco.com"];

function cors(req: Request): Record<string, string> {
  const origin = req.headers.get("origin") ?? "";
  const local = /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin);
  return {
    "Access-Control-Allow-Origin": local || ORIGINS.includes(origin) ? origin : ORIGINS[0],
    "Access-Control-Allow-Headers": "authorization, apikey, content-type, x-client-info",
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Vary": "Origin",
    "Cache-Control": "no-store",
  };
}

const handle = createStaffBot({ env: (k: string) => Deno.env.get(k), fetchImpl: fetch, log: (m: string) => console.error(m) });

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response(null, { status: 204, headers: cors(req) });
  const { status, body } = await handle(req);
  return new Response(JSON.stringify(body), { status, headers: { ...cors(req), "Content-Type": "application/json; charset=utf-8" } });
});
