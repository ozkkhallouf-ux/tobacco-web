-- Migration 73: إصلاح الهجرة 72 — ضغطة الإخفاء/الإظهار من الموقع لم تكن تعلّم «النشرة تحتاج تحديثاً».
-- السبب (سجل الإنتاج 2026-12-27 14:32:39Z): «mark_bulletin_rebuild: UPDATE requires a WHERE clause».
-- Supabase يحمّل safeupdate لجلسات authenticator (الموقع)، فيرفض UPDATE بلا WHERE. الإخفاء نفسه حُفظ.
-- مهمة cron تعمل بدور postgres بلا safeupdate، فلا يمسّها العطل ولا تتغيّر هنا.
-- العودة: 73-bulletin-rebuild-safeupdate-rollback.sql. الاختبار: scripts/check-bulletin-rebuild.mjs.

begin;

do $$
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261227150000') then
    raise exception 'migration 73 guard: version 20261227150000 already registered';
  end if;
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261227140000') then
    raise exception 'migration 73 guard: migration 72 is not applied';
  end if;
end $$;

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
      set dirty_since = coalesce(dirty_since, now()), last_change_at = now()
      where id; -- إلزامي: safeupdate في جلسات PostgREST يرفض UPDATE بلا WHERE
  end if;
  return null;
exception when others then
  -- حفظ الإخفاء أهم من تحديث الملف: لا يفشل الزر بسبب هذه الخطوة أبداً.
  raise warning 'mark_bulletin_rebuild: %', sqlerrm;
  return null;
end; $$;

-- التعديلات التي ضاعت بين 72 و73: طلب تحديث واحد يلحقها كلها (التوليد يقرأ الحالة المحفوظة).
update private.bulletin_rebuild_state
  set dirty_since = coalesce(dirty_since, now()), last_change_at = now()
  where id;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261227150000', 'bulletin_rebuild_safeupdate', array['-- applied from supabase/proposed/73-bulletin-rebuild-safeupdate.sql (atomic paste)']);

commit;
