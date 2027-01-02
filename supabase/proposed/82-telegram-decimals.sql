-- Migration 82: كسور الأرقام في رسائل تيليغرام. الحالة: مقترح — يطبَّق بموافقة المالك.
-- السبب الجذري: صيغة to_char «FM999,999,999,990.##» — «#» ليست خانة في Postgres، فتُقرَّب كل الأرقام لعدد صحيح
-- (10.5 تظهر «11»، و8.667 تظهر «9»). يشمل الأسعار والدفعات والمبيعات وحدود الائتمان والأرصدة والتقرير المسائي.
-- التعديل على أجسام الدوال الحية نفسها (التنسيق فقط). أرصدة زبائن الدولار (ozk_fmt_customer_usd) لا تتغيّر.
begin;

create or replace function public.ozk_fmt_num(v numeric) returns text
language sql immutable set search_path = '' as $f$
  select rtrim(pg_catalog.to_char(v, 'FM999,999,999,990.99'), '.')
$f$;
revoke all on function public.ozk_fmt_num(numeric) from public, anon, authenticated;

do $$
declare
  r record;
  d text;
  n int := 0;
begin
  for r in select p.oid, p.proname from pg_proc p
            where p.pronamespace = 'public'::regnamespace and p.proname in ('send_evening_report','tg_notify_credit_limit','tg_notify_credit_risk','tg_notify_daily_sales','tg_notify_new_price_items','tg_notify_payment','tg_notify_price_changes')
  loop
    d := pg_get_functiondef(r.oid);
    -- أرصدة بصيغة ممرَّرة: فرع الدولار كما هو، والباقي عبر ozk_fmt_num.
    d := regexp_replace(d, 'public\.ozk_fmt_customer_usd_if\(([^(),]+), ([^(),]+), ''FM999,999,999,990\.##''\)',
                        '(case when coalesce(\1, false) then public.ozk_fmt_customer_usd(\2) else public.ozk_fmt_num(\2) end)', 'g');
    d := regexp_replace(d, 'to_char\(((?:coalesce\([^()]*\)|[^(),]+)),\s+''FM999,999,(?:999,)?990\.##''\)', 'public.ozk_fmt_num(\1)', 'g');
    if position('.##''' in d) > 0 or position('ozk_fmt_num' in d) = 0 then
      raise exception 'migration 82 guard: unexpected body in %', r.proname;
    end if;
    execute d;
    n := n + 1;
  end loop;
  if n <> 7 then raise exception 'migration 82 guard: expected 7 functions, found %', n; end if;
end $$;

commit;
