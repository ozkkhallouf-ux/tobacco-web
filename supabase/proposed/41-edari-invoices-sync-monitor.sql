-- Migration 41: مراقبة مزامنة فواتير الزبائن من الإداري (invoices/edari) وتنبيهات تيليغرام بلا تكرار.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
--
-- السياق: عامل النشر على OZK2026 (accounting-provider/workers/edari-report-publisher.js) يدور كل دقيقة، ينشر
-- التقرير فقط عند تغيّر فعلي، ويبلّغ في كل دورة accounting_provider_report_status('invoices','edari', ok|error).
-- الدورة «بلا تغيير» نجاح: تحدّث last_sync_at (مؤشر آخر مزامنة ناجحة) بلا إعادة نشر.
--
-- ما يضيفه (لا يغيّر أي جدول أو دالة قائمة، ولا يكتب على الأمين ولا الإداري):
--   • private.edari_sync_monitor: صف حالة واحد لكل (domain, provider): عدّاد الأعطال المتتالية، وقت آخر نجاح،
--     ووقت التنبيه المفتوح (عطل أو تقادم). RLS مفعّل وبلا أي صلاحية لـ anon/authenticated.
--   • trigger بعد الإدراج/التحديث على public.accounting_provider_status لصف (invoices, edari) وحده:
--     error ⇒ العدّاد +1، ok ⇒ تصفير العدّاد وتسجيل آخر نجاح. مغلَّف باستثناء: لا يكسر تبليغ العامل أبداً.
--   • private.edari_sync_monitor_tick(p_now) عبر pg_cron كل دقيقة، فعّال فقط إن كان المزوّد الأساسي
--     للفواتير هو الإداري (accounting_provider_modes.primary_provider = 'edari'):
--       1) ثلاثة أعطال متتالية فأكثر ⇒ تنبيه واحد «🚨 تعطّل مزامنة الفواتير».
--       2) أكثر من عشر دقائق بلا مزامنة ناجحة (العامل متوقف أو لا يبلّغ) ⇒ تنبيه واحد «⏱️» — إلا إن كان
--          تنبيه العطل مفتوحاً للحادثة نفسها (لا تنبيهان لحادثة واحدة).
--       3) عودة العمل (لا أعطال + مزامنة ناجحة خلال عشر دقائق) بعد تنبيه مرسَل ⇒ إشعار واحد «✅» ثم تُغلق الحادثة.
--     لا تنبيه يتكرر: الحالة تُسجَّل فقط إن نجح notify_telegram، وإلا تعاد المحاولة في الدقيقة التالية (نمط 06).
-- المخزون والأرصدة يبقيان على الأمين كما هما؛ هذا الملف لا يمسّ مجالاتهما.

begin;

do $$
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261212090000')
     or to_regclass('private.edari_sync_monitor') is not null then
    raise exception 'migration 41 guard: already applied';
  end if;
  if to_regclass('public.accounting_provider_status') is null or to_regclass('public.accounting_provider_modes') is null then
    raise exception 'migration 41 guard: accounting_provider_status/modes missing (migration 32)';
  end if;
  if to_regprocedure('public.notify_telegram(text, text, text, integer)') is null then
    raise exception 'migration 41 guard: public.notify_telegram(text, text, text, integer) missing';
  end if;
  if not exists (select 1 from public.accounting_provider_modes where domain = 'invoices') then
    raise exception 'migration 41 guard: invoices domain missing';
  end if;
end $$;

create schema if not exists private;

create table private.edari_sync_monitor (
  domain text not null,
  provider text not null,
  consecutive_failures integer not null default 0 check (consecutive_failures >= 0),
  last_failure_at timestamptz,
  last_ok_at timestamptz,
  failure_alerted_at timestamptz,
  stale_alerted_at timestamptz,
  updated_at timestamptz not null default now(),
  primary key (domain, provider)
);
alter table private.edari_sync_monitor enable row level security;
revoke all on table private.edari_sync_monitor from public, anon, authenticated;

-- الحالة الابتدائية من الصف القائم (إن وُجد): لا عدّ لأعطال سابقة للتطبيق.
insert into private.edari_sync_monitor (domain, provider, last_ok_at)
select 'invoices', 'edari', (select s.last_sync_at from public.accounting_provider_status s
                              where s.domain = 'invoices' and s.provider = 'edari');

-- ---------------------------------------------------------------------------
-- العدّاد: كل استدعاء لـ accounting_provider_report_status = دورة واحدة للعامل.
-- ---------------------------------------------------------------------------
create function private.edari_sync_monitor_on_status()
returns trigger language plpgsql security definer set search_path = '' as $$
begin
  begin
    if new.connection = 'error' then
      insert into private.edari_sync_monitor as m (domain, provider, consecutive_failures, last_failure_at, updated_at)
      values (new.domain, new.provider, 1, now(), now())
      on conflict (domain, provider) do update
        set consecutive_failures = m.consecutive_failures + 1, last_failure_at = now(), updated_at = now();
    elsif new.connection = 'ok' then
      insert into private.edari_sync_monitor as m (domain, provider, consecutive_failures, last_ok_at, updated_at)
      values (new.domain, new.provider, 0, coalesce(new.last_sync_at, now()), now())
      on conflict (domain, provider) do update
        set consecutive_failures = 0, last_ok_at = coalesce(new.last_sync_at, now()), updated_at = now();
    end if;
  exception when others then
    -- المراقبة لا تُسقط تبليغ العامل أبداً.
    raise warning 'edari_sync_monitor_on_status: %', sqlerrm;
  end;
  return null;
end; $$;

create trigger edari_sync_monitor_on_status
after insert or update on public.accounting_provider_status
for each row when (new.domain = 'invoices' and new.provider = 'edari')
execute function private.edari_sync_monitor_on_status();

-- ---------------------------------------------------------------------------
-- الدورة: تنبيه العطل، تنبيه التقادم، إشعار العودة — مرة واحدة لكل حادثة.
-- ---------------------------------------------------------------------------
create function private.edari_sync_monitor_tick(p_now timestamptz default now())
returns text language plpgsql security definer set search_path = '' as $$
declare
  c_stale constant interval := interval '10 minutes';
  c_fail_threshold constant integer := 3;
  m private.edari_sync_monitor;
  v_primary text;
  v_last_sync timestamptz;
  v_last_error text;
  v_fresh boolean;
  v_stamp text := to_char(p_now at time zone 'UTC', 'YYYYMMDDHH24MI');
  v_since text;
begin
  select md.primary_provider into v_primary from public.accounting_provider_modes md where md.domain = 'invoices';
  if v_primary is distinct from 'edari' then
    return 'inactive';
  end if;

  select * into m from private.edari_sync_monitor where domain = 'invoices' and provider = 'edari' for update;
  if not found then
    insert into private.edari_sync_monitor (domain, provider) values ('invoices', 'edari') returning * into m;
  end if;
  select s.last_sync_at, s.last_error into v_last_sync, v_last_error
    from public.accounting_provider_status s where s.domain = 'invoices' and s.provider = 'edari';
  v_fresh := v_last_sync is not null and v_last_sync >= p_now - c_stale;
  v_since := coalesce(to_char(v_last_sync at time zone 'Asia/Damascus', 'YYYY-MM-DD HH24:MI'), 'لا يوجد');

  -- 3) العودة: تُفحص أولاً كي لا يُرسَل تنبيه جديد في دقيقة التعافي نفسها.
  if (m.failure_alerted_at is not null or m.stale_alerted_at is not null) and m.consecutive_failures = 0 and v_fresh then
    begin
      perform public.notify_telegram('edari_sync_recovered',
        '✅ عادت مزامنة فواتير الزبائن من الإداري للعمل.' || chr(10) || 'آخر مزامنة ناجحة: ' || v_since || ' (دمشق)',
        'edari-sync-recovered:invoices:' || v_stamp, 10);
      update private.edari_sync_monitor set failure_alerted_at = null, stale_alerted_at = null, updated_at = p_now
       where domain = 'invoices' and provider = 'edari';
      return 'recovered';
    exception when others then
      raise warning 'edari_sync_monitor_tick: notify recovered failed: %', sqlerrm;
      return 'notify_failed';
    end;
  end if;

  -- 1) ثلاثة أعطال متتالية.
  if m.consecutive_failures >= c_fail_threshold and m.failure_alerted_at is null then
    begin
      perform public.notify_telegram('edari_sync_failure',
        '🚨 تعطّل مزامنة فواتير الزبائن من الإداري: ' || m.consecutive_failures || ' دورات فاشلة متتالية.' || chr(10)
          || 'آخر مزامنة ناجحة: ' || v_since || ' (دمشق)' || chr(10)
          || 'السبب: ' || coalesce(left(v_last_error, 200), 'غير محدد') || chr(10)
          || 'المخزون والأرصدة على الأمين غير متأثرة.',
        'edari-sync-failure:invoices:' || v_stamp, 10);
      update private.edari_sync_monitor set failure_alerted_at = p_now, updated_at = p_now
       where domain = 'invoices' and provider = 'edari';
      return 'failure_alerted';
    exception when others then
      raise warning 'edari_sync_monitor_tick: notify failure failed: %', sqlerrm;
      return 'notify_failed';
    end;
  end if;

  -- 2) عشر دقائق بلا مزامنة ناجحة، ولا تنبيه عطل مفتوح للحادثة نفسها.
  if not v_fresh and m.failure_alerted_at is null and m.stale_alerted_at is null then
    begin
      perform public.notify_telegram('edari_sync_stale',
        '⏱️ لا مزامنة ناجحة لفواتير الزبائن من الإداري منذ أكثر من 10 دقائق.' || chr(10)
          || 'آخر مزامنة ناجحة: ' || v_since || ' (دمشق)' || chr(10)
          || 'تحقّق من مهمة النشر على OZK2026 ومن تشغيل الإداري.',
        'edari-sync-stale:invoices:' || v_stamp, 10);
      update private.edari_sync_monitor set stale_alerted_at = p_now, updated_at = p_now
       where domain = 'invoices' and provider = 'edari';
      return 'stale_alerted';
    exception when others then
      raise warning 'edari_sync_monitor_tick: notify stale failed: %', sqlerrm;
      return 'notify_failed';
    end;
  end if;

  return case when m.failure_alerted_at is not null or m.stale_alerted_at is not null then 'incident_open' else 'ok' end;
end; $$;

revoke all on function private.edari_sync_monitor_on_status() from public, anon, authenticated;
revoke all on function private.edari_sync_monitor_tick(timestamptz) from public, anon, authenticated;

do $schedule$
begin
  if to_regnamespace('cron') is not null then
    if exists (select 1 from cron.job where jobname = 'edari-sync-monitor') then
      perform cron.unschedule('edari-sync-monitor');
    end if;
    perform cron.schedule('edari-sync-monitor', '* * * * *', 'select private.edari_sync_monitor_tick();');
  end if;
end
$schedule$;

do $$
begin
  if has_table_privilege('anon', 'private.edari_sync_monitor', 'select')
     or has_table_privilege('authenticated', 'private.edari_sync_monitor', 'select') then
    raise exception 'migration 41 verify: monitor table readable by client roles';
  end if;
  if has_function_privilege('authenticated', 'private.edari_sync_monitor_tick(timestamptz)', 'execute') then
    raise exception 'migration 41 verify: tick executable by authenticated';
  end if;
  if to_regnamespace('cron') is not null and not exists (select 1 from cron.job where jobname = 'edari-sync-monitor') then
    raise exception 'migration 41 verify: cron job edari-sync-monitor missing';
  end if;
end $$;

insert into supabase_migrations.schema_migrations (version, name)
values ('20261212090000', 'edari_invoices_sync_monitor');

notify pgrst, 'reload schema';

commit;
