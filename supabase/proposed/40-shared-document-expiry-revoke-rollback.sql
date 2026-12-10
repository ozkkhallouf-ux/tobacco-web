-- Rollback 40: يعيد get_shared_document كما كان قبل 40 ويحذف دالتي الإلغاء والصلاحية والأعمدة الثلاثة.
-- تحذير: أي رابط أُلغي أو حُدّدت صلاحيته بعد 40 يعود فعّالاً بلا حد زمني بعد هذا التراجع.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261211090000') then
    raise exception 'rollback 40 guard: migration 40 is not registered';
  end if;
end $$;

create or replace function public.get_shared_document(p_token text)
returns jsonb
language plpgsql
stable
security definer
set search_path = pg_catalog, pg_temp
as $fn$
declare
  v_doc  jsonb;
  v_uuid uuid;
  c_legacy_docs_before constant timestamptz := timestamptz '2026-07-26 00:00:00+00';
  c_legacy_expires_at  constant timestamptz := timestamptz '2026-08-24 00:00:00+00';
begin
  if p_token is null or length(btrim(p_token)) < 10 then
    return null;
  end if;

  begin
    v_uuid := btrim(p_token)::uuid;
  exception when others then
    v_uuid := null;
  end;

  if v_uuid is not null then
    select d.doc into v_doc
      from public.shared_documents d
     where d.public_token = v_uuid;
    return v_doc;
  end if;

  if now() >= c_legacy_expires_at then
    return null;
  end if;

  select d.doc into v_doc
    from public.shared_documents d
   where d.id = btrim(p_token)
     and d.created_at < c_legacy_docs_before;

  return v_doc;
end;
$fn$;

drop function public.revoke_shared_document(uuid);
drop function public.set_shared_document_expiry(uuid, timestamptz);
alter table public.shared_documents drop column expires_at, drop column revoked_at, drop column revoked_by;
delete from supabase_migrations.schema_migrations where version = '20261211090000';
notify pgrst, 'reload schema';

commit;
