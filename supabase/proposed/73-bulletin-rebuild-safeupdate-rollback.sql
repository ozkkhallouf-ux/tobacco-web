-- تراجع Migration 73: يعيد دالة 72 كما كانت. لإيقاف التحديث التلقائي كله: شغّل هذا ثم 72-rollback.
begin;
create or replace function private.mark_bulletin_rebuild() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_guid text := case when tg_op = 'DELETE' then old.item_guid else new.item_guid end;
  v_key text := case when tg_op = 'DELETE' then old.item_key else new.item_key end;
begin
  -- صنف غير متوفر ليس في النشرة أصلاً: لا شيء يتغيّر فيها.
  if exists (select 1 from public.approved_price_items as p
             where coalesce(p.stock_qty, 0) > 0
               and price_feed_private.bulletin_rule_matches(v_guid, v_key, p.item_guid, p.item_key)) then
    update private.bulletin_rebuild_state
      set dirty_since = coalesce(dirty_since, now()), last_change_at = now();
  end if;
  return null;
exception when others then
  -- حفظ الإخفاء أهم من تحديث الملف: لا يفشل الزر بسبب هذه الخطوة أبداً.
  raise warning 'mark_bulletin_rebuild: %', sqlerrm;
  return null;
end; $$;
delete from supabase_migrations.schema_migrations where version = '20261227150000';
commit;
