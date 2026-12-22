-- العودة عن Migration 64 من private.ameen_retirement_snapshot (التعريفات والمهام حرفياً كما كانت). لصق ذرّي بموافقة عمر.
-- ملاحظة: يعيد التقرير الصباحي وإنذارات الأمين القديمة كما كانت، بعيوبها.
-- لا يعيد فتح الحوادث التي أُغلقت (سجل تاريخي)، والأعمدة الثلاثة المضافة إلى collection_followups تُحذف.

begin;

do $$
begin
  if to_regclass('private.ameen_retirement_snapshot') is null
     or not exists (select 1 from supabase_migrations.schema_migrations where version = '20261222140000') then
    raise exception 'rollback 64 guard: migration 64 is not applied';
  end if;
end $$;

do $$
declare r record;
begin
  for r in select name, body from private.ameen_retirement_snapshot where kind = 'function' loop
    execute r.body->>'def';
    if md5((select prosrc from pg_proc where oid = to_regprocedure(r.name))) is distinct from r.body->>'md5' then
      raise exception 'rollback 64: % was not restored exactly', r.name;
    end if;
  end loop;
end $$;
-- الدالة المحذوفة تعود بصلاحيات افتراضية ⇒ تُضبط كما كانت (service_role وحده).
revoke all on function public.send_morning_report() from public, anon, authenticated;
grant execute on function public.send_morning_report() to service_role;

select cron.schedule(s.name, s.body->>'schedule', s.body->>'command')
  from private.ameen_retirement_snapshot s where s.kind = 'cron';
alter table public.inventory_reports enable trigger trg_notify_inventory_report;

update private.project_task_monitors m
   set enabled = (s.body->>'enabled')::boolean, task_label = s.body->>'task_label', impact_note = s.body->>'impact_note', provider_domain = s.body->>'provider_domain'
  from private.ameen_retirement_snapshot s where s.kind = 'monitor' and s.name = m.task_key;
update private.sync_outage_config c set enabled = (s.body->>'enabled')::boolean, label = s.body->>'label'
  from private.ameen_retirement_snapshot s where s.kind = 'outage_config' and s.name = c.device;
update public.collection_followups f set status = s.body->>'status', balance = (s.body->>'balance')::numeric
  from private.ameen_retirement_snapshot s where s.kind = 'collection_status' and s.name = f.id::text;

alter table public.collection_followups drop column currency, drop column balance_native, drop column last_payment_usd;
drop function private.edari_customer_balances();
drop function private.fmt_customer(numeric, text);
drop function private.fmt_ccy(numeric, text);
drop function private.edari_unavailable_text(text);
drop function private.edari_is_fresh(text);
drop function private.edari_last_sync(text);
drop table private.ameen_retirement_snapshot;
delete from supabase_migrations.schema_migrations where version = '20261222140000';

commit;
