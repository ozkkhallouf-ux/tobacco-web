-- Migration 68: تقريرا المساء والصناديق يعرضان آخر أرقام اليوم مع وقتها إذا توقفت مزامنة الإداري قبل موعدهما.
-- الحالة: **مقترح، غير مطبَّق**. لا يُطبَّق إلا بموافقة عمر الصريحة (لصق ذرّي وحده).
-- الاختبار: scripts/check-retire-ameen-reports-sql.mjs. العودة: 68-evening-last-synced-rollback.sql.
--
-- السبب: OZK2026 يُطفأ عادة قبل 23:00، والهجرة 64 تكتب «غير متاح» بعد 30 دقيقة من آخر مزامنة، فيصل التقرير بلا أرقام.
-- القاعدة: آخر مزامنة ناجحة في تاريخ اليوم نفسه (دمشق) ⇒ أرقام اليوم مع سطر «حتى الساعة ...». مزامنة من يوم سابق أو
-- اتصال في حالة خطأ ⇒ «غير متاح» كما هو. لا يُعرض رقم من يوم سابق أبداً، والمصدر الإداري وحده.
-- لا يمسّ: private.edari_is_fresh (تقرير التحصيل يبقى على 30 دقيقة)، ولا المواعيد، ولا أي بيانات.
-- الاستبدال نصّي محروس ببصمة قبل وبعد، فتبقى الصلاحيات والتعريفات كما هي.

begin;

do $$
declare
  r record;
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261222210000') then
    raise exception 'migration 68 guard: version 20261222210000 already registered';
  end if;
  for r in select * from (values
    ('public.send_evening_report()', '0849a033dd87735bffca265ffd227385'),
    ('public.send_evening_cash_report()', 'f64a6d12a0271b8fb936bd7702162c46')
  ) v(fn, pin) loop
    if to_regprocedure(r.fn) is null
       or md5((select prosrc from pg_proc where oid = to_regprocedure(r.fn))) is distinct from r.pin then
      raise exception 'migration 68 guard: % differs from the reviewed version', r.fn;
    end if;
  end loop;
end $$;

-- أرقام المجال صالحة لتقرير اليوم: حديثة، أو آخر مزامنة ناجحة لها في تاريخ اليوم.
create function private.edari_day_usable(p_domain text)
returns boolean language sql stable security definer set search_path = '' as $$
  select private.edari_is_fresh(p_domain)
      or coalesce((private.edari_last_sync(p_domain) at time zone 'Asia/Damascus')::date
                  = (now() at time zone 'Asia/Damascus')::date, false)
$$;

-- سطر الوقت: أقدم مزامنة بين المجالات المعروضة غير الحديثة، أو نص فارغ إن كانت كلها حديثة.
create function private.edari_asof_note(p_domains text[])
returns text language sql stable security definer set search_path = '' as $$
  select coalesce('⏱ أرقام الإداري حتى الساعة '
      || to_char(min(private.edari_last_sync(d)) at time zone 'Asia/Damascus', 'HH24:MI')
      || ' (آخر مزامنة ناجحة)، وما سُجّل بعدها غير ظاهر.' || chr(10), '')
    from unnest(p_domains) d
   where private.edari_day_usable(d) and not private.edari_is_fresh(d)
$$;

revoke all on function private.edari_day_usable(text), private.edari_asof_note(text[]) from public, anon, authenticated;

do $mig$
declare
  r record;
  v_def text;
begin
  for r in select * from (values
    ('public.send_evening_report()', 1, 7, $o$private.edari_is_fresh($o$, $o$private.edari_day_usable($o$),
    ('public.send_evening_report()', 2, 1, $o$msg := '🌙 التقرير المسائي — ' || today || nl || nl;$o$, $o$msg := '🌙 التقرير المسائي — ' || today || nl || private.edari_asof_note(array['supabase_sync', 'reports_profit', 'stock']) || nl;$o$),
    ('public.send_evening_report()', 3, 1, $o$'📦 المخزون الآن: '$o$, $o$case when private.edari_is_fresh('stock') then '📦 المخزون الآن: ' else '📦 المخزون: ' end$o$),
    ('public.send_evening_report()', 4, 1, $o$'💵 تفاصيل دفعات اليوم (' || i || ') — ' || today || nl || nl$o$, $o$'💵 تفاصيل دفعات اليوم (' || i || ') — ' || today || nl || private.edari_asof_note(array['supabase_sync']) || nl$o$),
    ('public.send_evening_report()', 5, 1, $o$r.title || ' — ' || today || nl || nl$o$, $o$r.title || ' — ' || today || nl || private.edari_asof_note(array['receivables']) || nl$o$),
    ('public.send_evening_report()', 6, 1, $o$r.title || ' (' || i || ') — ' || today || nl || nl$o$, $o$r.title || ' (' || i || ') — ' || today || nl || private.edari_asof_note(array['receivables']) || nl$o$),
    ('public.send_evening_cash_report()', 1, 1, $o$private.edari_is_fresh($o$, $o$private.edari_day_usable($o$),
    ('public.send_evening_cash_report()', 2, 1, $o$msg := '🏦 حركة الصناديق ونهاية اليوم — ' || today || chr(10);$o$, $o$msg := '🏦 حركة الصناديق ونهاية اليوم — ' || today || chr(10) || private.edari_asof_note(array['supabase_sync']);$o$)
  ) v(fn, n, hits, old, new) order by fn, n loop
    v_def := pg_get_functiondef(r.fn::regprocedure);
    if (length(v_def) - length(replace(v_def, r.old, ''))) / length(r.old) <> r.hits then
      raise exception 'migration 68: anchor % of % not found as reviewed', r.n, r.fn;
    end if;
    execute replace(v_def, r.old, r.new);
  end loop;
  for r in select * from (values
    ('public.send_evening_report()', '5e6476ce4963f6eae53e173b45933321'),
    ('public.send_evening_cash_report()', '3a0141a9179d7f69368e53a88af1d13c')
  ) v(fn, pin) loop
    if to_regprocedure(r.fn) is null
       or md5((select prosrc from pg_proc where oid = to_regprocedure(r.fn))) is distinct from r.pin then
      raise exception 'migration 68 result: % differs from the reviewed version', r.fn;
    end if;
  end loop;
end $mig$;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261222210000', 'evening_last_synced', array['-- applied from supabase/proposed/68-evening-last-synced.sql (atomic paste)']);

commit;
