-- Migration 64: إنهاء الاعتماد على الأمين في منظومة تيليغرام على Supabase (طلب عمر 2026-12-22).
-- الحالة: **مقترح، غير مطبَّق**. لا يُطبَّق إلا بموافقة عمر الصريحة (لصق ذرّي وحده في SQL Editor).
-- الاختبار: scripts/check-retire-ameen-reports-sql.mjs على Postgres مؤقت معزول. العودة: 64-retire-ameen-reports-rollback.sql.
--
-- أ) يُلغى:
--    1. التقرير الصباحي: مهمة send-morning-report تُزال من cron.job والدالة public.send_morning_report تُحذف. بلا بديل.
--    2. sync-outage-tick: «انقطاع/عودة مزامنة الأمين». كان يقيس تقارير صارت للإداري (تُنشر عند التغيّر فقط) بوقت
--       آخر نشر، فينذر كذباً. البديل قائم: accounting-sync-watchdog (الحدث edari_sync).
--    3. price-sync-monitor: مزامنة الأسعار إلى الأمين. البديل قائم: edari-price-sync-watch.
--    4. retry-khalil-audit-notify-failures: إعادة إشعارات تدقيق سجل الأمين (مُطلِقها معطّل أصلاً).
--    5. إشعار «وصل تقرير الجرد اليومي من الأمين»: مُطلِق trg_notify_inventory_report يُعطَّل (لا يحمل أي رقم مفيد).
--    تُزال المهام بـunschedule لا active=false: private.monitor_project_tasks يعدّ المهمة المعطّلة عطلاً.
-- ب) يُحوَّل إلى الإداري / يُصلح:
--    6. send_evening_report: المبيعات والمصاريف من تقرير الربح اليومي للإداري، الكميات من حركة اليوم، المشتريات ومرتجعاتها
--       من كشوف حسابات الإداري. (كانت من daily_sales_summary وsales_line_items وexpense_entries وتقرير مشتريات الأمين.)
--    7. send_evening_cash_report: صندوق الليرة بأرقامه بالليرة (box.native). كان يطبع معادل الدولار بلصيقة SYP.
--    8. refresh/send_collection_followups: أرصدة الإداري بعملة الحساب، زبائن فقط، بلا أصفار ولا دائنين، ومن غاب عن
--       التقرير يُغلق (كانت أسماء الأمين القديمة تبقى «مستحقة» بلا نهاية وتُرسل كل يوم).
--    9. tg_notify_daily_movement: النص «من الإداري»، والدفعة بالليرة تُعرض بالليرة ومعها معادلها.
--   10. تنبيه «بيانات المخزون قديمة» يُدمج في إنذار توقف الإداري المفتوح (بدل حادثة الأمين) فلا يصل تنبيهان.
--   11. مراقب المهام: invoice-series وitem-details على حداثة الإداري، وإيقاف price-sync وkhalil-audit وexpense-entries.
--    كل رقم مشروط بحداثة الإداري (آخر مزامنة ناجحة ≤ 30 دقيقة)، وإلا يُكتب «غير متاح» مع وقت آخر مزامنة، لا صفر.
-- لا يمسّ: أي بيانات محاسبية أو جدول تقارير أو أرشيف، ولا الطباعة ولا أرشفة المستندات ولا بوت الموظفين.
-- التعريفات والمهام السابقة تُحفظ في private.ameen_retirement_snapshot، ومنها العودة حرفياً.

begin;

do $$
declare
  r record;
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261222140000') then
    raise exception 'migration 64 guard: version 20261222140000 already registered';
  end if;
  if to_regclass('private.ameen_retirement_snapshot') is not null then
    raise exception 'migration 64 guard: snapshot table already exists';
  end if;
  for r in select * from (values
    ('public.send_morning_report()', '7571e60ef446c6a1b6170eebc22fd907'),
    ('public.send_evening_report()', 'dfe233ecf9037b08b6a0d62bd482b30a'),
    ('public.send_evening_cash_report()', '6f05296cf9cae7ed2546859602e21f37'),
    ('public.refresh_collection_followups()', 'e1f24021b94b8d5f12a5fa4192a9002d'),
    ('public.send_collection_followups()', 'f86e01a66e1c481f1a2deb9ceebfc73e'),
    ('public.tg_notify_daily_movement()', '287872ff20674cf03adb840ec48e9722'),
    ('private.sync_outage_absorb_stock_stale(text,text)', '3084157caea9fdaa684c5166af0c6866')
  ) v(fn, pin) loop
    if to_regprocedure(r.fn) is null
       or md5((select prosrc from pg_proc where oid = to_regprocedure(r.fn))) is distinct from r.pin then
      raise exception 'migration 64 guard: % differs from the reviewed version', r.fn;
    end if;
  end loop;
  -- كل ما يعتمد عليه البديل يجب أن يكون على الإداري الآن.
  if (select count(*) from public.accounting_provider_modes
       where domain in ('stock', 'receivables', 'supabase_sync', 'reports_profit', 'invoices', 'prices_write')
         and primary_provider = 'edari') <> 6 then
    raise exception 'migration 64 guard: a required domain is not on edari';
  end if;
  -- لا يُطفأ إنذار الأمين قبل أن يكون إنذار الإداري عاملاً.
  if not exists (select 1 from cron.job where jobname = 'accounting-sync-watchdog' and active)
     or not exists (select 1 from cron.job where jobname = 'edari-price-sync-watch' and active)
     or not exists (select 1 from public.accounting_sync_alert_state where domain = 'invoices' and provider = 'edari' and enabled) then
    raise exception 'migration 64 guard: the edari replacement alerts are not active';
  end if;
end $$;

-- ── النسخة المرجعية للعودة ──────────────────────────────────────────────────
create table private.ameen_retirement_snapshot (
  kind text not null,
  name text not null,
  body jsonb not null,
  taken_at timestamptz not null default now(),
  primary key (kind, name)
);
alter table private.ameen_retirement_snapshot enable row level security;
revoke all on private.ameen_retirement_snapshot from public, anon, authenticated;

insert into private.ameen_retirement_snapshot(kind, name, body)
select 'function', p.oid::regprocedure::text, jsonb_build_object('def', pg_get_functiondef(p.oid), 'md5', md5(p.prosrc))
  from pg_proc p
 where p.oid in ('public.send_morning_report()'::regprocedure, 'public.send_evening_report()'::regprocedure,
                 'public.send_evening_cash_report()'::regprocedure, 'public.refresh_collection_followups()'::regprocedure,
                 'public.send_collection_followups()'::regprocedure, 'public.tg_notify_daily_movement()'::regprocedure,
                 'private.sync_outage_absorb_stock_stale(text,text)'::regprocedure);
insert into private.ameen_retirement_snapshot(kind, name, body)
select 'cron', jobname, jsonb_build_object('schedule', schedule, 'command', command)
  from cron.job
 where jobname in ('send-morning-report', 'sync-outage-tick', 'price-sync-monitor', 'retry-khalil-audit-notify-failures');
insert into private.ameen_retirement_snapshot(kind, name, body)
select 'monitor', task_key, jsonb_build_object('enabled', enabled, 'task_label', task_label, 'impact_note', impact_note, 'provider_domain', provider_domain)
  from private.project_task_monitors;
insert into private.ameen_retirement_snapshot(kind, name, body)
select 'outage_config', device, jsonb_build_object('enabled', enabled, 'label', label) from private.sync_outage_config;
insert into private.ameen_retirement_snapshot(kind, name, body)
select 'collection_status', id::text, jsonb_build_object('status', status, 'balance', balance) from public.collection_followups;

do $$
begin
  if (select count(*) from private.ameen_retirement_snapshot where kind = 'cron') <> 4
     or (select count(*) from private.ameen_retirement_snapshot where kind = 'function') <> 7 then
    raise exception 'migration 64: snapshot is incomplete';
  end if;
end $$;

-- ── أ) الإيقاف ─────────────────────────────────────────────────────────────
select cron.unschedule(jobname) from cron.job
 where jobname in ('send-morning-report', 'sync-outage-tick', 'price-sync-monitor', 'retry-khalil-audit-notify-failures');
drop function public.send_morning_report();
alter table public.inventory_reports disable trigger trg_notify_inventory_report;

update private.sync_outage_config set enabled = false, label = 'مراقب مزامنة قديم (أُوقف 2026-12-22)';
update private.sync_outage_incidents set ended_at = now(), last_seen_at = now() where ended_at is null;
update private.price_sync_incidents set closed_at = now(), last_seen_at = now() where closed_at is null;

update private.project_task_monitors set enabled = false where task_key in ('price-sync', 'khalil-audit', 'expense-entries');
update private.project_task_monitors set provider_domain = 'invoices' where task_key = 'invoice-series';
update private.project_task_monitors set provider_domain = 'stock' where task_key = 'item-details';
update private.project_task_monitors
   set task_label = 'مخزون الإداري',
       impact_note = 'مزامنة الإداري متوقفة: مخزون الموقع لا يتحدّث (قد يكون جهاز OZK2026 مطفأً)'
 where task_key = 'ameen-main';
-- أعطال المهام المتقاعدة تُغلق خارج نافذة الـ24 ساعة كي لا تظهر في التقرير المسائي كأنها «تعافت».
update private.project_task_incidents
   set ended_at = greatest(started_at, now() - interval '25 hours'), detail = 'أُغلق بإيقاف المصدر (الأمين) — ' || coalesce(detail, '')
 where ended_at is null and task_key in ('price-sync', 'khalil-audit', 'expense-entries');

-- سطر تشغيل يتيم لـpg_cron (توقف الخادم أثناء الاتصال في 2026-10): يجعل dispatch-due-reminders تبدو «عالقة» كل يوم في
-- التقرير المسائي مع أنها تعمل كل دقيقة. يُعلَّم فاشلاً بلا حذف، وتعذّر ذلك لا يوقف الهجرة.
do $$
begin
  update cron.job_run_details d set status = 'failed', return_message = 'orphaned by server restart (closed by migration 64)'
   where d.status not in ('succeeded', 'failed') and d.start_time is null
     and exists (select 1 from cron.job_run_details n where n.jobid = d.jobid and n.status = 'succeeded' and n.start_time > now() - interval '1 hour' and n.runid > d.runid + 1000);
exception when others then
  raise warning 'migration 64: could not close the orphaned cron run (%)', sqlerrm;
end $$;

-- ── ب) أدوات مشتركة ────────────────────────────────────────────────────────
-- آخر مزامنة ناجحة لمجال أساسه الإداري الآن وحالته ok، وإلا null. لا رجوع إلى أي مصدر آخر.
create function private.edari_last_sync(p_domain text)
returns timestamptz language sql stable security definer set search_path = '' as $$
  select s.last_sync_at
    from public.accounting_provider_modes m
    join public.accounting_provider_status s on s.domain = m.domain and s.provider = m.primary_provider
   where m.domain = p_domain and m.primary_provider = 'edari' and s.connection = 'ok'
     and s.last_sync_at <= now() + interval '1 minute'
$$;

create function private.edari_is_fresh(p_domain text)
returns boolean language sql stable security definer set search_path = '' as $$
  select coalesce(private.edari_last_sync(p_domain) >= now() - interval '30 minutes', false)
$$;

-- «غير متاح» مع وقت آخر مزامنة معروفة (حتى لو كان الاتصال الآن في حالة خطأ).
create function private.edari_unavailable_text(p_domain text)
returns text language sql stable security definer set search_path = '' as $$
  select '⚠️ غير متاح: بيانات الإداري غير محدّثة (آخر مزامنة ناجحة '
      || coalesce((select to_char(s.last_sync_at at time zone 'Asia/Damascus', 'YYYY-MM-DD HH24:MI')
                     from public.accounting_provider_status s where s.domain = p_domain and s.provider = 'edari'), 'غير معروفة')
      || ' بتوقيت دمشق).'
$$;

create function private.fmt_ccy(v numeric, p_ccy text)
returns text language sql immutable set search_path = '' as $$
  select case when v is null then '—'
              when p_ccy = 'SYP' then to_char(round(v), 'FM999,999,999,999,990') || ' ل.س'
              else to_char(v, 'FM999,999,999,990.00') || ' $' end
$$;

-- مبلغ زبون في التحصيل: الدولار بلا كسور (قاعدة عمر 19/12)، إلا ما دون الدولار فبسنتاته كي لا يظهر دين حقيقي «0 $».
create function private.fmt_customer(v numeric, p_ccy text)
returns text language sql immutable set search_path = '' as $$
  select case when p_ccy = 'SYP' or v is null or abs(v) < 1 then private.fmt_ccy(v, p_ccy)
              else public.ozk_fmt_customer_usd(v) || ' $' end
$$;

-- زبائن الإداري برصيد عملة الحساب: حساب الليرة برصيده بالليرة كما هو في الإداري، بلا أي ضرب بسعر صرف.
-- is_debtor: الرصيد بعد التقريب إلى أصغر وحدة تُعرض (سنت / ليرة) أكبر من صفر. لا عتبة أخرى، فلا يسقط دين حقيقي.
-- حسابات المبيع النقدي العامة ليست ديوناً (قرار المالك 2026-12-22): بالمعرّف لا بالاسم، والقائمة نفسها في
-- src/customer-intelligence.js وedari-reports.mjs.
create function private.edari_customer_balances()
returns table(customer_key text, customer_name text, currency text, balance_native numeric, balance_usd numeric,
              last_payment_date date, last_payment_usd numeric, is_debtor boolean)
language sql stable security definer set search_path = '' as $$
  with rep as (
    select r.items from public.inventory_reports r
     where r.source = 'ameen_customer_balances' and r.summary->>'provider' = 'edari'
     order by r.created_at desc limit 1),
  c as (
    select coalesce(nullif(e->>'key', ''), e->>'name') as k, coalesce(e->>'name', '') as n,
           case when e->>'accountCurrencyIsBase' = 'false' then 'SYP' else 'USD' end as ccy,
           case when e->>'accountCurrencyIsBase' = 'false' then nullif(e->>'balanceAccountCcy', '')::numeric
                else coalesce(nullif(e->>'balance', '')::numeric, 0) end as native,
           coalesce(nullif(e->>'balance', '')::numeric, 0) as usd,
           left(nullif(e->>'lastPaymentDate', ''), 10)::date as pay_date,
           nullif(e->>'lastPaymentAmount', '')::numeric as pay_usd
      from rep, jsonb_array_elements(case when jsonb_typeof(rep.items) = 'array' then rep.items else '[]'::jsonb end) e
     where case when coalesce(e->>'accountClass', '') <> '' then e->>'accountClass' = 'customer'
                else coalesce(e->>'isSupplier', 'false') <> 'true' end
       and lower(coalesce(e->>'customerGuid', '')) not in (
         'd470d1c2-bc09-4f30-a2a0-f81bea488b70',
         '2c7f511b-1cf7-4245-9b9c-973a0cb8c79d',
         'c59375d7-488d-4f19-8f8f-26cf0da85356',
         '63102e1d-7063-4dcf-abad-37e4f94eb37f'))
  select k, n, ccy, native, usd, pay_date, case when pay_date is null then null else pay_usd end,
         coalesce(round(native, case when ccy = 'SYP' then 0 else 2 end) > 0, false)
    from c where k is not null
$$;

revoke all on function private.edari_last_sync(text), private.edari_is_fresh(text), private.edari_unavailable_text(text),
  private.fmt_ccy(numeric, text), private.fmt_customer(numeric, text), private.edari_customer_balances() from public, anon, authenticated;

-- ── 8) متابعات التحصيل ─────────────────────────────────────────────────────
alter table public.collection_followups
  add column currency text not null default 'USD' check (currency in ('USD', 'SYP')),
  add column balance_native numeric,
  add column last_payment_usd numeric;

create or replace function public.refresh_collection_followups()
returns void language plpgsql security definer set search_path = '' as $$
begin
  -- أرصدة قديمة ⇒ لا تحديث ولا إغلاق: تبقى القائمة كما هي ولا يُرسل منها شيء (send_collection_followups).
  if not private.edari_is_fresh('receivables') then return; end if;
  if not exists (select 1 from private.edari_customer_balances()) then return; end if;

  insert into public.collection_followups(customer_key, customer_name, balance, currency, balance_native,
                                          last_payment_date, last_payment_usd, status, updated_at)
  select b.customer_key, b.customer_name, b.balance_usd, b.currency, b.balance_native, b.last_payment_date, b.last_payment_usd,
         case when b.is_debtor then 'due' else 'resolved' end, now()
    from private.edari_customer_balances() b
  on conflict (customer_key) do update set
    customer_name = excluded.customer_name, balance = excluded.balance, currency = excluded.currency,
    balance_native = excluded.balance_native, last_payment_date = excluded.last_payment_date,
    last_payment_usd = excluded.last_payment_usd,
    status = case when excluded.status = 'resolved' then 'resolved'
                  when collection_followups.last_contacted_at > now() - interval '3 days' then 'contacted'
                  else 'due' end,
    updated_at = now();

  -- من ليس في تقرير الإداري الحالي (اسم قديم، حساب راتب أو سلفة، مورد) ليس ديناً مستحقاً.
  update public.collection_followups f set status = 'resolved', updated_at = now()
   where f.status <> 'resolved'
     and not exists (select 1 from private.edari_customer_balances() b where b.customer_key = f.customer_key);
end;
$$;

create or replace function public.send_collection_followups()
returns void language plpgsql security definer set search_path = '' as $$
declare r record; today text := to_char(now() at time zone 'Asia/Damascus', 'YYYY-MM-DD');
begin
  if not private.edari_is_fresh('receivables') then
    perform public.notify_telegram('collection_followup',
      '📞 لم تُرسل متابعات التحصيل اليوم' || chr(10) || private.edari_unavailable_text('receivables'),
      'collection-stale:' || today, 1200);
    return;
  end if;
  perform public.refresh_collection_followups();
  for r in select * from public.collection_followups
    where status = 'due'
      and (last_payment_date is null or last_payment_date <= (now() at time zone 'Asia/Damascus')::date - 3)
      and (last_contacted_at is null or last_contacted_at < now() - interval '3 days')
    order by balance desc limit 20
  loop
    perform public.notify_telegram('collection_followup',
      '📞 متابعة تحصيل مطلوبة' || chr(10) || 'الزبون: ' || r.customer_name || chr(10)
      || 'الرصيد: ' || private.fmt_customer(r.balance_native, r.currency) || chr(10)
      || 'آخر دفعة: ' || case when r.last_payment_date is null then 'غير مسجلة'
           else to_char(r.last_payment_date, 'DD-MM-YYYY') || coalesce(' — ' || case when r.currency = 'SYP' then 'تعادل ' else '' end
                || private.fmt_customer(r.last_payment_usd, 'USD'), '') end,
      'collection:' || r.id::text || ':' || today, 1200,
      jsonb_build_object('inline_keyboard', jsonb_build_array(jsonb_build_array(
        jsonb_build_object('text', '✅ تم التواصل', 'callback_data', 'collect|done|' || r.id::text)))));
  end loop;
end;
$$;

-- ── 7) حركة الصناديق ───────────────────────────────────────────────────────
create or replace function public.send_evening_cash_report()
returns void language plpgsql security definer set search_path = '' as $$
declare
  d date := (now() at time zone 'Asia/Damascus')::date;
  today text := to_char(d, 'YYYY-MM-DD');
  p jsonb;
  box jsonb;
  n jsonb;
  syp boolean;
  has_transfer boolean;
  msg text;
  num constant text := '^-?[0-9]+(\.[0-9]+)?$';
begin
  if not private.edari_is_fresh('supabase_sync') then
    perform public.notify_telegram('evening_cash_report',
      '🏦 حركة الصناديق — ' || today || chr(10) || private.edari_unavailable_text('supabase_sync'),
      'evening-cash-stale:' || today, 720);
    return;
  end if;
  select r.payload into p from public.daily_movement_reports r
   where r.report_date = d and r.payload->>'provider' = 'edari' order by r.created_at desc limit 1;
  if p is null or jsonb_typeof(p->'cashboxes') is distinct from 'array' or jsonb_array_length(p->'cashboxes') = 0 then
    perform public.notify_telegram('evening_cash_report',
      '⚠️ لم يصل تقرير حركة الصناديق من الإداري — ' || today, 'evening-cash-missing:' || today, 720);
    return;
  end if;

  msg := '🏦 حركة الصناديق ونهاية اليوم — ' || today || chr(10);
  for box in select value from jsonb_array_elements(p->'cashboxes') loop
    -- الأرقام الأعلى في الصندوق دولار دائماً (amountCurrency)، وأرقام صندوق الليرة الحقيقية في native.
    syp := coalesce(box->>'currency', 'USD') = 'SYP';
    n := box->'native';
    has_transfer := coalesce(nullif(box->>'transferIn', '')::numeric, 0) <> 0 or coalesce(nullif(box->>'transferOut', '')::numeric, 0) <> 0;
    msg := msg || chr(10) || coalesce(nullif(box->>'name', ''), nullif(box->>'code', ''), 'صندوق') || chr(10);
    if syp then
      if coalesce(n->>'opening', '') !~ num or coalesce(n->>'closing', '') !~ num
         or coalesce(n->>'incoming', '') !~ num or coalesce(n->>'outgoing', '') !~ num then
        msg := msg || '• ⚠️ رصيد الليرة غير متاح من الإداري' || chr(10);
        continue;
      end if;
      msg := msg || '• بداية اليوم: ' || private.fmt_ccy((n->>'opening')::numeric, 'SYP') || chr(10)
        || '• الوارد' || case when has_transfer then ' (مع المناقلات)' else '' end || ': ' || private.fmt_ccy((n->>'incoming')::numeric, 'SYP') || chr(10)
        || '• الصادر' || case when has_transfer then ' (مع المناقلات)' else '' end || ': ' || private.fmt_ccy((n->>'outgoing')::numeric, 'SYP') || chr(10)
        || '• نهاية الصندوق: ' || private.fmt_ccy((n->>'closing')::numeric, 'SYP') || chr(10);
    else
      if coalesce(box->>'opening', '') !~ num or coalesce(box->>'closing', '') !~ num
         or coalesce(box->>'externalIncoming', '') !~ num or coalesce(box->>'externalOutgoing', '') !~ num then
        msg := msg || '• ⚠️ رصيد الصندوق غير متاح من الإداري' || chr(10);
        continue;
      end if;
      msg := msg || '• بداية اليوم: ' || private.fmt_ccy((box->>'opening')::numeric, 'USD') || chr(10)
        || '• الوارد من العمل: ' || private.fmt_ccy((box->>'externalIncoming')::numeric, 'USD') || chr(10)
        || case when coalesce(nullif(box->>'transferIn', '')::numeric, 0) <> 0 then '• مناقلات داخلة: ' || private.fmt_ccy((box->>'transferIn')::numeric, 'USD') || chr(10) else '' end
        || '• الصادر للعمل: ' || private.fmt_ccy((box->>'externalOutgoing')::numeric, 'USD') || chr(10)
        || case when coalesce(nullif(box->>'transferOut', '')::numeric, 0) <> 0 then '• مناقلات خارجة: ' || private.fmt_ccy((box->>'transferOut')::numeric, 'USD') || chr(10) else '' end
        || '• نهاية الصندوق: ' || private.fmt_ccy((box->>'closing')::numeric, 'USD') || chr(10);
    end if;
  end loop;
  msg := msg || chr(10) || 'المصدر: الإداري — آخر مزامنة '
    || to_char(private.edari_last_sync('supabase_sync') at time zone 'Asia/Damascus', 'HH24:MI') || ' بتوقيت دمشق.';
  perform public.notify_telegram('evening_cash_report', msg, 'evening-cash:' || today, 720);
end;
$$;

-- ── 6) التقرير المسائي ─────────────────────────────────────────────────────
create or replace function public.send_evening_report()
returns void language plpgsql security definer set search_path = '' as $$
declare
  d date := (now() at time zone 'Asia/Damascus')::date;
  day_start timestamptz := d::timestamp at time zone 'Asia/Damascus';
  day_end timestamptz := (d + 1)::timestamp at time zone 'Asia/Damascus';
  today text := to_char(d, 'YYYY-MM-DD');
  profit jsonb;
  mov jsonb;
  units text;
  low_count int;
  out_count int;
  thr numeric;
  cnt int;
  total_amt numeric;
  msg text;
  totals text;
  r record;
  nl constant text := chr(10);

  -- أسطر قسم ⇒ رسائل من 20 سطراً، بمفاتيح منع التكرار القديمة نفسها.
  lines text[];
  i int;
begin
  msg := '🌙 التقرير المسائي — ' || today || nl || nl;

  -- المبيعات والمصاريف: تقرير الربح اليومي من الإداري لتاريخ اليوم نفسه.
  if private.edari_is_fresh('reports_profit') then
    select x.summary into profit from public.inventory_reports x
     where x.source = 'ameen_daily_profit' and x.summary->>'provider' = 'edari' and x.summary->>'report_date' = today
     order by x.created_at desc limit 1;
  end if;
  if jsonb_typeof(profit->'net_sales') = 'number' and jsonb_typeof(profit->'expenses') = 'number' then
    msg := msg || '📊 مبيعات اليوم' || nl
      || 'الصافي: ' || private.fmt_ccy((profit->>'net_sales')::numeric, 'USD') || ' — ' || coalesce(profit->>'sales_bill_count', '—') || ' فاتورة'
      || case when jsonb_typeof(profit->'returns') = 'number' and (profit->>'returns')::numeric <> 0
              then ' — مرتجعات: ' || private.fmt_ccy((profit->>'returns')::numeric, 'USD') else '' end || nl;
  elsif private.edari_is_fresh('reports_profit') then
    msg := msg || '📊 مبيعات اليوم: ⚠️ لم يصل تقرير اليوم من الإداري' || nl;
  else
    msg := msg || '📊 مبيعات اليوم: ' || private.edari_unavailable_text('reports_profit') || nl;
  end if;

  if private.edari_is_fresh('supabase_sync') then
    select x.payload into mov from public.daily_movement_reports x
     where x.report_date = d and x.payload->>'provider' = 'edari' order by x.created_at desc limit 1;
  end if;
  if jsonb_typeof(mov->'sales') = 'array' then
    select string_agg(to_char(t.q, 'FM999,999,990.##') || ' ' || t.unit, ' + ' order by t.q desc) into units
      from (select coalesce(nullif(s->>'unit', ''), 'وحدة') as unit, sum(nullif(s->>'units', '')::numeric) as q
              from jsonb_array_elements(mov->'sales') s where s->>'billType' like 'sale:%' group by 1) t
     where t.q <> 0;
    if units is not null then msg := msg || '📦 الكمية: ' || regexp_replace(units, '\.( |$)', '\1', 'g') || nl; end if;
  end if;
  msg := msg || nl;

  -- دفعات الزبائن اليوم.
  if private.edari_is_fresh('supabase_sync') and jsonb_typeof(mov->'payments') = 'array' then
    select count(*), coalesce(sum(nullif(x->>'amount', '')::numeric), 0) into cnt, total_amt
      from jsonb_array_elements(mov->'payments') x;
    msg := msg || '💵 الدفعات المستلمة اليوم: ' || cnt || ' دفعة — الإجمالي ' || public.ozk_fmt_customer_usd(total_amt) || ' $' || nl;
  else
    msg := msg || '💵 الدفعات المستلمة اليوم: '
      || case when private.edari_is_fresh('supabase_sync') then '⚠️ لم يصل تقرير اليوم من الإداري' else private.edari_unavailable_text('supabase_sync') end || nl;
  end if;

  if jsonb_typeof(profit->'expenses') = 'number' then
    msg := msg || '🧾 المصاريف اليوم: ' || coalesce(profit->>'expense_entry_count', '—') || ' حركة — الإجمالي '
      || private.fmt_ccy((profit->>'expenses')::numeric, 'USD') || nl;
  else
    msg := msg || '🧾 المصاريف اليوم: ⚠️ غير متاحة من الإداري' || nl;
  end if;

  select count(*) into cnt from public.customer_requests where created_at >= day_start and created_at < day_end;
  msg := msg || '📩 طلبات العملاء اليوم: ' || cnt;
  select count(*) into cnt from public.whatsapp_orders where created_at >= day_start and created_at < day_end;
  if cnt > 0 then msg := msg || ' — طلبات واتساب: ' || cnt; end if;
  msg := msg || nl;
  select count(*) into cnt from public.price_change_log where changed_at >= day_start and changed_at < day_end;
  msg := msg || '💰 مواد تغيّر سعرها اليوم: ' || cnt || nl || nl;

  if private.edari_is_fresh('stock') then
    begin
      select value::numeric into thr from public.bot_config where key = 'low_stock_threshold' limit 1;
    exception when others then thr := null;
    end;
    select count(*) filter (where coalesce(stock_qty, 0) > 0 and stock_qty <= coalesce(thr, 50)),
           count(*) filter (where coalesce(stock_qty, 0) <= 0) into low_count, out_count
      from public.approved_price_items;
    msg := msg || '📦 المخزون الآن: ' || case when out_count = 0 and low_count = 0 then 'كل شيء تمام ✅'
      else out_count || ' نافد ⛔ — ' || low_count || ' تحت الحد ⚠️' end;
  else
    msg := msg || '📦 المخزون: ' || private.edari_unavailable_text('stock');
  end if;

  begin
    msg := msg || nl || nl || coalesce(private.daily_open_faults_section(now(), greatest(3900 - length(msg) - 2, 200)), '');
  exception when others then
    msg := msg || nl || nl || '🛠 حالة الأنظمة والأعطال' || nl || '⚠️ تعذّر إعداد هذا القسم.';
  end;
  perform public.notify_telegram('evening_report', msg, 'evening:' || today, 720);

  -- 2) تفاصيل دفعات الزبائن: الدفعة بالليرة بمبلغها الأصلي ومعها معادلها.
  if jsonb_typeof(mov->'payments') = 'array' then
    select array_agg('• ' || coalesce(nullif(btrim(x->>'customer'), ''), 'غير محدد') || ' — '
        || case when x->>'currency' = 'SYP' and jsonb_typeof(x->'amountOriginal') = 'number'
                then private.fmt_ccy((x->>'amountOriginal')::numeric, 'SYP') || ' (' || private.fmt_ccy(nullif(x->>'amount', '')::numeric, 'USD') || ')'
                else coalesce(public.ozk_fmt_customer_usd(nullif(x->>'amount', '')::numeric), '—') || ' $' end
        || case when nullif(btrim(x->>'notes'), '') is not null then ' (' || left(btrim(x->>'notes'), 40) || ')' else '' end
        order by nullif(x->>'amount', '')::numeric desc nulls last) into lines
      from jsonb_array_elements(mov->'payments') x;
    for i in 1 .. coalesce(ceil(cardinality(lines) / 20.0)::int, 0) loop
      perform public.notify_telegram('evening_report_payments',
        '💵 تفاصيل دفعات اليوم (' || i || ') — ' || today || nl || nl || array_to_string(lines[(i - 1) * 20 + 1 : i * 20], nl),
        'evening-pay:' || today || ':' || i, 720);
    end loop;
  end if;

  -- 3) مشتريات الموردين ومرتجعاتها: فواتير اليوم المقيّدة على الحسابات في كشوف الإداري (lineKind المتحقَّق).
  begin
    if not private.edari_is_fresh('receivables') then
      perform public.notify_telegram('evening_report_purchases',
        '🛒 مشتريات الموردين اليوم — ' || today || nl || nl || private.edari_unavailable_text('receivables'),
        'evening-pur-warn:' || today || ':stale', 720);
    elsif not exists (select 1 from public.inventory_reports x where x.source = 'ameen_customer_movements'
                       and x.summary->>'provider' = 'edari' and x.summary->>'lineKinds' = 'v1') then
      perform public.notify_telegram('evening_report_purchases',
        '🛒 مشتريات الموردين اليوم — ' || today || nl || nl || '⚠️ غير متاحة: لا يوجد كشف حسابات مصنّف من الإداري.',
        'evening-pur-warn:' || today || ':missing', 720);
    else
      create temporary table if not exists ozk_evening_purchases (kind text, supplier text, amount numeric, bills int) on commit drop;
      truncate pg_temp.ozk_evening_purchases;
      insert into pg_temp.ozk_evening_purchases
      select m->>'lineKind', coalesce(nullif(btrim(c->>'name'), ''), 'غير محدد'),
             sum(case when m->>'lineKind' = 'purchase' then coalesce(nullif(m->>'credit', '')::numeric, 0) - coalesce(nullif(m->>'debit', '')::numeric, 0)
                      else coalesce(nullif(m->>'debit', '')::numeric, 0) - coalesce(nullif(m->>'credit', '')::numeric, 0) end),
             count(distinct coalesce(m->>'billGuid', m->>'notes'))::int
        from (select x.items from public.inventory_reports x
               where x.source = 'ameen_customer_movements' and x.summary->>'provider' = 'edari' and x.summary->>'lineKinds' = 'v1'
               order by x.created_at desc limit 1) rep,
             jsonb_array_elements(rep.items) c, jsonb_array_elements(coalesce(c->'movements', '[]'::jsonb)) m
       where left(m->>'date', 10) = today and m->>'lineKind' in ('purchase', 'purchase_return')
       group by 1, 2;
      for r in select * from (values
          ('purchase', 'evening_report_purchases', '🛒 مشتريات الموردين اليوم', 'evening-pur:'),
          ('purchase_return', 'evening_report_purchase_returns', '↩️ مرتجعات المشتريات اليوم', 'evening-pret:')) v(kind, ev, title, dkey)
      loop
        select array_agg('• ' || q.supplier || ' — ' || private.fmt_ccy(q.amount, 'USD')
                         || case when q.bills > 1 then ' (' || q.bills || ' فواتير)' else '' end order by q.amount desc),
               'الإجمالي: ' || private.fmt_ccy(sum(q.amount), 'USD') || ' — ' || sum(q.bills) || ' فاتورة'
          into lines, totals from pg_temp.ozk_evening_purchases q where q.kind = r.kind;
        if lines is null then
          if r.kind = 'purchase' then
            perform public.notify_telegram(r.ev, r.title || ' — ' || today || nl || nl || 'لا توجد فواتير شراء على حسابات الموردين في الإداري اليوم.',
              'evening-pur-none:' || today, 720);
          end if;
          continue;
        end if;
        for i in 1 .. ceil(cardinality(lines) / 20.0)::int loop
          perform public.notify_telegram(r.ev,
            r.title || ' (' || i || ') — ' || today || nl || nl || array_to_string(lines[(i - 1) * 20 + 1 : i * 20], nl)
            || case when i * 20 >= cardinality(lines) then nl || nl || totals else '' end,
            r.dkey || today || ':' || i, 720);
        end loop;
      end loop;
    end if;
  exception when others then
    perform public.notify_telegram('evening_report_purchases',
      '🛒 مشتريات الموردين اليوم — ' || today || nl || nl || '⚠️ تعذّرت قراءة المشتريات من تقرير الإداري (' || left(sqlerrm, 120) || ').',
      'evening-pur-warn:' || today || ':error', 720);
  end;

  -- 4) طلبات العملاء
  select array_agg('• ' || coalesce(q.customer, 'غير محدد') || case when q.request_type is not null then ' — ' || q.request_type else '' end
                   || ' — ' || case when q.status = 'closed' then 'مغلق ✅' else 'مفتوح 🟡' end order by q.created_at) into lines
    from public.customer_requests q where q.created_at >= day_start and q.created_at < day_end;
  for i in 1 .. coalesce(ceil(cardinality(lines) / 20.0)::int, 0) loop
    perform public.notify_telegram('evening_report_orders',
      '📩 تفاصيل طلبات اليوم (' || i || ') — ' || today || nl || nl || array_to_string(lines[(i - 1) * 20 + 1 : i * 20], nl),
      'evening-req:' || today || ':' || i, 720);
  end loop;

  -- 5) تغييرات الأسعار
  select array_agg('• ' || coalesce(q.item_name, 'غير معروف') || ': ' || coalesce('$ ' || to_char(q.old_price, 'FM999,999,999,990.00'), '—')
                   || ' ← ' || coalesce('$ ' || to_char(q.new_price, 'FM999,999,999,990.00'), '—') order by q.changed_at) into lines
    from public.price_change_log q where q.changed_at >= day_start and q.changed_at < day_end;
  for i in 1 .. coalesce(ceil(cardinality(lines) / 20.0)::int, 0) loop
    perform public.notify_telegram('evening_report_prices',
      '💰 تفاصيل تغييرات الأسعار (' || i || ') — ' || today || nl || nl || array_to_string(lines[(i - 1) * 20 + 1 : i * 20], nl),
      'evening-prc:' || today || ':' || i, 720);
  end loop;
end;
$$;

-- ── 9) دفعات اليوم الفورية: استبدال نصي محروس على التعريف الحي ───────────────
do $$
declare
  v_def text := pg_get_functiondef('public.tg_notify_daily_movement()'::regprocedure);
  a1 constant text := $a$'💵 دفعات جديدة من الأمين — '$a$;
  a2 constant text := $a$|| ' — ' || to_char(coalesce(nullif(p->>'amount', '')::numeric, nullif(p->>'paid', '')::numeric, 0), 'FM999,999,990.00') || ' $'$a$;
begin
  if (length(v_def) - length(replace(v_def, a1, ''))) / length(a1) <> 1 or (length(v_def) - length(replace(v_def, a2, ''))) / length(a2) <> 1 then
    raise exception 'migration 64: tg_notify_daily_movement anchors not found';
  end if;
  v_def := replace(v_def, a1, $n$'💵 دفعات جديدة من الإداري — '$n$);
  v_def := replace(v_def, a2, $n$|| ' — ' || case when p->>'currency' = 'SYP' and jsonb_typeof(p->'amountOriginal') = 'number'
             then private.fmt_ccy((p->>'amountOriginal')::numeric, 'SYP') || ' (' || private.fmt_ccy(coalesce(nullif(p->>'amount', '')::numeric, 0), 'USD') || ')'
             else private.fmt_ccy(coalesce(nullif(p->>'amount', '')::numeric, nullif(p->>'paid', '')::numeric, 0), 'USD') end$n$);
  execute v_def;
end $$;

-- ── 10) تقادم المخزون أثناء إنذار مفتوح لتوقف الإداري: لا تنبيه ثانٍ ─────────
create or replace function private.sync_outage_absorb_stock_stale(p_message text, p_key text)
returns boolean language plpgsql security definer set search_path = '' as $$
begin
  if coalesce(p_key, '') not like 'stock-priority:stale:%' then return false; end if;
  -- يُدمج فقط إن وصل المالكَ إنذارُ الإداري فعلاً ولم يُغلق بعد. غير ذلك يُرسل تنبيه المخزون كالمعتاد.
  return exists (select 1 from public.accounting_sync_alert_state a
                  where a.provider = 'edari' and a.enabled and (a.failure_alerted_at is not null or a.stale_alerted_at is not null));
exception when others then
  raise warning 'sync_outage_absorb_stock_stale failed (%), falling back to immediate delivery', sqlerrm;
  return false;
end;
$$;

-- ── تحقق ───────────────────────────────────────────────────────────────────
do $$
declare v text;
begin
  if exists (select 1 from cron.job where jobname in ('send-morning-report', 'sync-outage-tick', 'price-sync-monitor', 'retry-khalil-audit-notify-failures')) then
    raise exception 'migration 64: a retired job is still scheduled';
  end if;
  if (select count(*) from cron.job where jobname in ('send-evening-report', 'send-evening-cash-report', 'ozk-collection-followups', 'accounting-sync-watchdog', 'dispatch-telegram-outbox') and active) <> 5 then
    raise exception 'migration 64: a kept job is missing';
  end if;
  if to_regprocedure('public.send_morning_report()') is not null then raise exception 'migration 64: morning report still exists'; end if;
  foreach v in array array['public.send_evening_report()', 'public.send_evening_cash_report()', 'public.send_collection_followups()', 'public.refresh_collection_followups()', 'private.edari_customer_balances()'] loop
    if has_function_privilege('anon', v, 'execute') or has_function_privilege('authenticated', v, 'execute') then
      raise exception 'migration 64: % is callable by a client role', v;
    end if;
    if (select prosrc from pg_proc where oid = v::regprocedure) ~ 'sales_line_items|expense_entries|daily_sales_summary|ameen_purchase_invoice_reports|الأمين' then
      raise exception 'migration 64: % still reads Ameen data', v;
    end if;
  end loop;
end $$;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261222140000', 'retire_ameen_reports', array['-- applied from supabase/proposed/64-retire-ameen-reports.sql (atomic paste)']);

commit;
