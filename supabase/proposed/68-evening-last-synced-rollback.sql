-- العودة عن الهجرة 68: يرجع تقريرا المساء والصناديق حرفياً إلى نسخة الهجرة 64 (بصمة قبل وبعد).
-- لا يُطبَّق إلا بموافقة عمر. يُطبَّق قبل عودة الهجرة 64 إن لزمت العودتان.

begin;

do $mig$
declare
  r record;
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261222210000') then
    raise exception 'rollback 68 guard: migration is not registered';
  end if;
  for r in select * from (values
    ('public.send_evening_report()', '5e6476ce4963f6eae53e173b45933321'),
    ('public.send_evening_cash_report()', '3a0141a9179d7f69368e53a88af1d13c')
  ) v(fn, pin) loop
    if to_regprocedure(r.fn) is null
       or md5((select prosrc from pg_proc where oid = to_regprocedure(r.fn))) is distinct from r.pin then
      raise exception 'rollback 68 guard: % differs from the reviewed version', r.fn;
    end if;
  end loop;
  for r in select * from (values
    ('public.send_evening_report()', 1, 7, $o$private.edari_is_fresh($o$, $o$private.edari_day_usable($o$),
    ('public.send_evening_report()', 2, 1, $o$msg := '🌙 التقرير المسائي — ' || today || nl || nl;$o$, $o$msg := '🌙 التقرير المسائي — ' || today || nl || private.edari_asof_note(array['supabase_sync', 'reports_profit', 'stock']) || nl;$o$),
    ('public.send_evening_report()', 3, 1, $o$'📦 المخزون الآن: '$o$, $o$case when private.edari_is_fresh('stock') then '📦 المخزون الآن: ' else '📦 المخزون: ' end$o$),
    ('public.send_evening_report()', 4, 1, $o$'💵 تفاصيل دفعات اليوم (' || i || ') — ' || today || nl || nl$o$, $o$'💵 تفاصيل دفعات اليوم (' || i || ') — ' || today || nl || private.edari_asof_note(array['supabase_sync']) || nl$o$),
    ('public.send_evening_report()', 5, 1, $o$r.title || ' — ' || today || nl || nl$o$, $o$r.title || ' — ' || today || nl || private.edari_asof_note(array['receivables']) || nl$o$),
    ('public.send_evening_report()', 6, 1, $o$r.title || ' (' || i || ') — ' || today || nl || nl$o$, $o$r.title || ' (' || i || ') — ' || today || nl || private.edari_asof_note(array['receivables']) || nl$o$),
    ('public.send_evening_cash_report()', 1, 1, $o$private.edari_is_fresh($o$, $o$private.edari_day_usable($o$),
    ('public.send_evening_cash_report()', 2, 1, $o$msg := '🏦 حركة الصناديق ونهاية اليوم — ' || today || chr(10);$o$, $o$msg := '🏦 حركة الصناديق ونهاية اليوم — ' || today || chr(10) || private.edari_asof_note(array['supabase_sync']);$o$)
  ) v(fn, n, hits, old, new) order by fn, n desc loop
    execute replace(pg_get_functiondef(r.fn::regprocedure), r.new, r.old);
  end loop;
  for r in select * from (values
    ('public.send_evening_report()', '0849a033dd87735bffca265ffd227385'),
    ('public.send_evening_cash_report()', 'f64a6d12a0271b8fb936bd7702162c46')
  ) v(fn, pin) loop
    if to_regprocedure(r.fn) is null
       or md5((select prosrc from pg_proc where oid = to_regprocedure(r.fn))) is distinct from r.pin then
      raise exception 'rollback 68 result: % differs from the reviewed version', r.fn;
    end if;
  end loop;
end $mig$;

drop function private.edari_asof_note(text[]);
drop function private.edari_day_usable(text);
delete from supabase_migrations.schema_migrations where version = '20261222210000';

commit;
