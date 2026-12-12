-- Migration 41: مراقبة مزامنة فواتير الإداري (كل دقيقة) وتنبيهات تيليغرام، ومؤشر «آخر مزامنة ناجحة» للموقع.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي: يُلصق وحده في SQL Editor.
--
-- قرار المالك 2026-12-12: الفواتير من الإداري كل دقيقة، نشر عند التغيير فقط، ومؤشر آخر مزامنة ناجحة مستقل.
-- الناشر (run-edari-report-publisher.ps1) يكتب accounting_provider_status بعد كل دورة: ok مع last_sync_at
-- عند النجاح (منشور أو بلا تغيير)، وerror عند أي عطل (بما فيه عطل اللقطة قبل النشر، عبر --report-failure).
--
-- ما يضيفه (لا يمسّ أي تقرير ولا أي جدول قائم سوى trigger قراءة على accounting_provider_status):
--   • accounting_sync_alert_state: سطر لكل (مجال، مزوّد) مراقَب، **معطّل عند التطبيق** (enabled=false). التفعيل
--     سطر منفصل عند تفعيل المهمة على OZK2026 (انظر الأسفل)، فلا يصل تنبيه «تأخر» عن تقرير 10:20Z القديم.
--   • trigger بعد كل كتابة حالة: 3 أعطال متتالية ⇒ تنبيه واحد؛ أول نجاح بعد أي تنبيه ⇒ رسالة عودة واحدة.
--   • accounting_sync_watchdog() كل دقيقة (pg_cron): لا مزامنة ناجحة منذ أكثر من 10 دقائق ⇒ تنبيه واحد. هذا
--     وحده يكشف انطفاء OZK2026 أو انقطاع الإنترنت، لأن الجهاز المتوقف لا يكتب أي حالة.
--   • لا تكرار: كل حادثة تنبيه واحد (أعمدة *_alerted_at)، ومفتاح dedupe في notify_telegram احتياط ثانٍ.
--   • التنبيه فقط ما دام المجال أساسيّه الإداري في accounting_provider_modes.
--   • accounting_invoices_sync_status(): للموظفين وحدهم (is_staff())، يرجع آخر مزامنة ناجحة لمجال الفواتير،
--     فيعرضها الموقع بدل وقت آخر تقرير (التقرير لا يتجدد بلا تغيير).
-- أي خطأ داخل trigger التنبيه يُسجَّل تحذيراً ولا يُفشل كتابة الحالة من العامل.
--
-- التفعيل (بعد أن تعمل المهمة وتظهر أول دورة ناجحة):
--   update public.accounting_sync_alert_state set enabled = true, updated_at = now()
--    where domain = 'invoices' and provider = 'edari';
-- الإيقاف المؤقت: نفس السطر بـ enabled = false. التراجع الكامل: 41-edari-invoices-sync-alerts-rollback.sql.

begin;

do $$
begin
  if to_regclass('public.accounting_provider_status') is null or to_regclass('public.accounting_provider_modes') is null then
    raise exception 'migration 41 guard: accounting provider tables missing';
  end if;
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'public' and p.proname = 'notify_telegram') then
    raise exception 'migration 41 guard: public.notify_telegram missing';
  end if;
  if not exists (select 1 from pg_proc p join pg_namespace n on n.oid = p.pronamespace
                  where n.nspname = 'public' and p.proname = 'is_staff') then
    raise exception 'migration 41 guard: public.is_staff() missing';
  end if;
  if to_regprocedure('cron.schedule(text,text,text)') is null then
    raise exception 'migration 41 guard: pg_cron (cron.schedule) missing';
  end if;
  if to_regclass('public.accounting_sync_alert_state') is not null then
    raise exception 'migration 41 guard: already applied (accounting_sync_alert_state exists)';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261212120000') then
    raise exception 'migration 41 guard: already applied (version registered)';
  end if;
  if exists (select 1 from cron.job where jobname = 'accounting-sync-watchdog') then
    raise exception 'migration 41 guard: cron job accounting-sync-watchdog already exists';
  end if;
end $$;

create table public.accounting_sync_alert_state (
  domain text not null,
  provider text not null,
  enabled boolean not null default false,
  consecutive_failures integer not null default 0 check (consecutive_failures >= 0),
  failing_since timestamptz null,
  failure_alerted_at timestamptz null,
  stale_alerted_at timestamptz null,
  updated_at timestamptz not null default now(),
  primary key (domain, provider)
);
alter table public.accounting_sync_alert_state enable row level security;
revoke all on table public.accounting_sync_alert_state from public, anon, authenticated;
insert into public.accounting_sync_alert_state (domain, provider, enabled) values ('invoices', 'edari', false);

-- المجال مراقَب فعلاً: سطر مفعّل + المزوّد هو أساسيّ المجال الآن.
create function public.accounting_sync_alert_watched(p_domain text, p_provider text)
returns boolean
language sql
stable
security definer
set search_path = pg_catalog, pg_temp
as $fn$
  select exists (select 1 from public.accounting_sync_alert_state a
                  where a.domain = p_domain and a.provider = p_provider and a.enabled)
     and exists (select 1 from public.accounting_provider_modes m
                  where m.domain = p_domain and m.primary_provider = p_provider);
$fn$;

create function public.accounting_sync_alert_on_status()
returns trigger
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  st public.accounting_sync_alert_state%rowtype;
  v_label text := case new.domain when 'invoices' then 'فواتير الزبائن' else new.domain end;
  v_advanced boolean;
begin
  begin
    if not public.accounting_sync_alert_watched(new.domain, new.provider) then
      return null;
    end if;
    select * into st from public.accounting_sync_alert_state
     where domain = new.domain and provider = new.provider for update;

    if new.connection = 'error' then
      st.consecutive_failures := st.consecutive_failures + 1;
      st.failing_since := coalesce(st.failing_since, now());
      if st.consecutive_failures >= 3 and st.failure_alerted_at is null then
        perform public.notify_telegram(
          'edari_sync',
          format(E'🚨 مزامنة %s من الإداري فشلت %s مرات متتالية منذ %s (توقيت دمشق).\nآخر خطأ: %s\nالموقع ما زال يعرض آخر بيانات منشورة.',
                 v_label, st.consecutive_failures,
                 to_char(st.failing_since at time zone 'Asia/Damascus', 'YYYY-MM-DD HH24:MI'),
                 coalesce(left(new.last_error, 200), 'غير معروف')),
          format('edari-sync:fail:%s:%s:%s', new.domain, new.provider, to_char(st.failing_since, 'YYYYMMDDHH24MISS')),
          1440);
        st.failure_alerted_at := now();
      end if;
      update public.accounting_sync_alert_state
         set consecutive_failures = st.consecutive_failures, failing_since = st.failing_since,
             failure_alerted_at = st.failure_alerted_at, updated_at = now()
       where domain = new.domain and provider = new.provider;
    elsif new.connection = 'ok' then
      v_advanced := tg_op = 'INSERT' or new.last_sync_at is distinct from old.last_sync_at;
      if v_advanced then
        if st.failure_alerted_at is not null or st.stale_alerted_at is not null then
          perform public.notify_telegram(
            'edari_sync',
            format(E'✅ عادت مزامنة %s من الإداري للعمل. آخر مزامنة ناجحة: %s (توقيت دمشق).',
                   v_label, to_char(new.last_sync_at at time zone 'Asia/Damascus', 'YYYY-MM-DD HH24:MI')),
            format('edari-sync:back:%s:%s:%s', new.domain, new.provider,
                   to_char(coalesce(st.failure_alerted_at, st.stale_alerted_at), 'YYYYMMDDHH24MISS')),
            1440);
        end if;
        update public.accounting_sync_alert_state
           set consecutive_failures = 0, failing_since = null, failure_alerted_at = null,
               stale_alerted_at = null, updated_at = now()
         where domain = new.domain and provider = new.provider;
      end if;
    end if;
  exception when others then
    raise warning 'accounting_sync_alert_on_status: % (%)', sqlerrm, sqlstate;
  end;
  return null;
end;
$fn$;

create trigger accounting_sync_alert_on_status
after insert or update on public.accounting_provider_status
for each row execute function public.accounting_sync_alert_on_status();

-- كل دقيقة: لا مزامنة ناجحة منذ أكثر من 10 دقائق ⇒ تنبيه واحد للحادثة. يرجع عدد التنبيهات المرسلة.
create function public.accounting_sync_watchdog(p_max_minutes integer default 10)
returns integer
language plpgsql
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  r record;
  n integer := 0;
begin
  for r in
    select a.domain, a.provider, s.last_sync_at
      from public.accounting_sync_alert_state a
      left join public.accounting_provider_status s on s.domain = a.domain and s.provider = a.provider
     where a.enabled and a.stale_alerted_at is null
       and public.accounting_sync_alert_watched(a.domain, a.provider)
       and (s.last_sync_at is null or s.last_sync_at < now() - make_interval(mins => p_max_minutes))
     for update of a
  loop
    perform public.notify_telegram(
      'edari_sync',
      format(E'⏰ لا مزامنة ناجحة لـ%s من الإداري منذ أكثر من %s دقائق (آخرها %s بتوقيت دمشق).\nتحقق من تشغيل OZK2026 واتصاله بالإنترنت ومن مهمة الناشر.',
             case r.domain when 'invoices' then 'فواتير الزبائن' else r.domain end, p_max_minutes,
             coalesce(to_char(r.last_sync_at at time zone 'Asia/Damascus', 'YYYY-MM-DD HH24:MI'), 'لا يوجد')),
      format('edari-sync:stale:%s:%s:%s', r.domain, r.provider, coalesce(to_char(r.last_sync_at, 'YYYYMMDDHH24MISS'), 'never')),
      1440);
    update public.accounting_sync_alert_state set stale_alerted_at = now(), updated_at = now()
     where domain = r.domain and provider = r.provider;
    n := n + 1;
  end loop;
  return n;
end;
$fn$;

-- للموقع: آخر مزامنة ناجحة لمجال الفواتير من مزوّده الأساسي. موظفون فقط؛ غير الموظف يأخذ null.
create function public.accounting_invoices_sync_status()
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v jsonb;
begin
  if not public.is_staff() then
    return null;
  end if;
  select jsonb_build_object(
           'domain', s.domain, 'provider', s.provider, 'connection', s.connection,
           'lastSyncAt', s.last_sync_at, 'lastErrorAt', s.last_error_at, 'updatedAt', s.updated_at,
           'consecutiveFailures', coalesce(a.consecutive_failures, 0))
    into v
    from public.accounting_provider_modes m
    join public.accounting_provider_status s on s.domain = m.domain and s.provider = m.primary_provider
    left join public.accounting_sync_alert_state a on a.domain = s.domain and a.provider = s.provider
   where m.domain = 'invoices';
  return v;
end;
$fn$;

revoke all on function public.accounting_sync_alert_watched(text, text) from public, anon, authenticated;
revoke all on function public.accounting_sync_alert_on_status() from public, anon, authenticated;
revoke all on function public.accounting_sync_watchdog(integer) from public, anon, authenticated;
revoke all on function public.accounting_invoices_sync_status() from public, anon;
grant execute on function public.accounting_invoices_sync_status() to authenticated;

select cron.schedule('accounting-sync-watchdog', '* * * * *', $$select public.accounting_sync_watchdog(10);$$);

do $$
begin
  if (select count(*) from public.accounting_sync_alert_state where enabled) <> 0 then
    raise exception 'migration 41 verify: alerts must start disabled';
  end if;
  if has_function_privilege('anon', 'public.accounting_invoices_sync_status()', 'execute') then
    raise exception 'migration 41 verify: anon can read sync status';
  end if;
  if has_function_privilege('authenticated', 'public.accounting_sync_watchdog(integer)', 'execute') then
    raise exception 'migration 41 verify: authenticated can run the watchdog';
  end if;
end $$;

insert into supabase_migrations.schema_migrations (version, name)
values ('20261212120000', 'edari_invoices_sync_alerts');

notify pgrst, 'reload schema';

commit;
