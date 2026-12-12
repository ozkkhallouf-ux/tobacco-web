-- تراجع Migration 44: يحذف accounting_emitter_claim_begin ويعيد قائمة الحارس كما كانت. لا يمسّ الدالتين الأصليتين
-- ولا الدفتر. ملف لصق ذرّي: يُلصق وحده. يرفض إن كانت الهجرة غير مطبّقة.

begin;

do $$
begin
  if current_setting('ozk.migration44_apply_ran', true) = 'yes' then
    raise exception 'migration 44 rollback: the apply file ran in this same session; run the rollback alone';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261212201500') then
    raise exception 'migration 44 rollback: migration 44 is not applied';
  end if;
end $$;

do $$
declare
  c_line constant text := E'      ''/rpc/accounting_emitter_claim_begin'',\n';
  v_src text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if (length(v_src) - length(replace(v_src, c_line, ''))) / length(c_line) <> 1 then
    raise exception 'migration 44 rollback: expected exactly one claim_begin path in the live worker guard';
  end if;
  execute format('create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '''' as %L', replace(v_src, c_line, ''));
end $$;

drop function public.accounting_emitter_claim_begin(text, text, text, text, text, date, timestamptz, boolean, text, text, integer);

select set_config('ozk.migration44_rollback_ran', 'yes', false);

delete from supabase_migrations.schema_migrations where version = '20261212201500';

commit;

notify pgrst, 'reload config';
notify pgrst, 'reload schema';
