-- Migration 82: كسور الأرقام في رسائل تيليغرام. الحالة: مطبَّقة على الإنتاج 2027-01-02 بموافقة المالك، لا تُعاد.
-- السبب الجذري: صيغة to_char «FM999,999,999,990.##» — «#» ليست خانة في Postgres، فتُقرَّب كل الأرقام لعدد صحيح
-- (10.5 تظهر «11»، و8.667 تظهر «9»). نطاق التعديل بقرار المالك: رسائل المواد وتسعيرها فقط (تعديل سعر، مادة جديدة).
-- الدفعات والأرصدة والمبيعات تبقى أعداداً صحيحة.
-- التعديل على جسمي الدالتين الحيّتين (التنسيق فقط).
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
            where p.pronamespace = 'public'::regnamespace and p.proname in ('tg_notify_new_price_items','tg_notify_price_changes')
  loop
    d := pg_get_functiondef(r.oid);
    d := regexp_replace(d, 'to_char\(((?:coalesce\([^()]*\)|[^(),]+)),\s+''FM999,999,(?:999,)?990\.##''\)', 'public.ozk_fmt_num(\1)', 'g');
    if position('.##''' in d) > 0 or position('ozk_fmt_num' in d) = 0 then
      raise exception 'migration 82 guard: unexpected body in %', r.proname;
    end if;
    execute d;
    n := n + 1;
  end loop;
  if n <> 2 then raise exception 'migration 82 guard: expected 2 functions, found %', n; end if;
end $$;

commit;
