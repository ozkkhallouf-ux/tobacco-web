-- Migration 36: مصدر الأسعار المعتمدة لعامل أسعار الإداري الآلي.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط، وبعد 32 و33 و34.
-- ملف لصق ذرّي: يُلصق وحده في SQL Editor. معاملة واحدة: حارس ← دالة ← منح ← توسيع قائمة العامل ← تسجيل ← commit.
--
-- لماذا: عامل المحاسبة معزول (33) فلا يقرأ أي جدول ولا عرض، وعرض approved_price_sync_feed لا يحمل
-- item_guid ولا item_code (رقم المادة في الإداري). هذه الدالة تعيد لكل مادة معتمدة: المعرّف، الرقم،
-- سعر الجملة للوحدة الأولى والكرتونة، العامل، وكرتونة المفرق — للقراءة فقط، للعامل المسجّل والمالك.
--
-- ما يتغيّر: دالة قراءة واحدة + سطر واحد في قائمة مسارات العامل المسموحة (حارس 33 يُعاد إنشاؤه بالقائمة
-- نفسها زائد هذا المسار). لا يغيّر أوضاع المجالات، ولا جداول، ولا أي صلاحية أخرى.

begin;

do $$ begin
  if current_setting('ozk.migration36_rollback_ran', true) = 'yes' then
    raise exception 'migration 36 guard: the rollback ran in this same session; run the apply file alone';
  end if;
  if to_regprocedure('public.accounting_worker_request_guard()') is null then
    raise exception 'migration 36 guard: migration 33 is not applied';
  end if;
  if to_regprocedure('public.accounting_provider_assert_worker()') is null then
    raise exception 'migration 36 guard: migration 32 is not applied';
  end if;
  if to_regprocedure('public.accounting_edari_price_feed()') is not null then
    raise exception 'migration 36 guard: function already exists';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261202140000') then
    raise exception 'migration 36 guard: version 20261202140000 already registered';
  end if;
end $$;

create function public.accounting_edari_price_feed()
returns table (
  item_guid text, item_code text, item_name text, unit1_name text,
  sale_price numeric, unit2_price numeric, unit2_factor numeric, retail_carton_usd numeric, updated_at timestamptz)
language plpgsql stable security definer set search_path = '' as $$
begin
  if public.is_owner() is not true then
    perform public.accounting_provider_assert_worker();
  end if;
  return query
  select p.item_guid, p.item_code, p.item_name, p.unit1_name,
         p.sale_price, p.unit2_price, p.unit2_factor,
         ((p.price_payload -> 'retail') ->> 'price')::numeric,
         p.updated_at
    from public.approved_price_items p
   where p.item_guid is not null and p.item_code is not null;
end; $$;

revoke all on function public.accounting_edari_price_feed() from public, anon, authenticated, service_role;
grant execute on function public.accounting_edari_price_feed() to authenticated;

-- حارس 33 بالقائمة نفسها حرفياً + مسار الدالة الجديدة.
create or replace function public.accounting_worker_request_guard()
returns void language plpgsql stable set search_path = '' as $$
declare
  v_claims jsonb;
  v_path text;
begin
  begin
    v_claims := nullif(current_setting('request.jwt.claims', true), '')::jsonb;
  exception when others then
    v_claims := null;
  end;
  if lower(coalesce(v_claims -> 'app_metadata' ->> 'role', '')) is distinct from 'accounting_worker' then
    return;
  end if;
  v_path := coalesce(current_setting('request.path', true), '');
  if upper(coalesce(current_setting('request.method', true), '')) = 'POST' and v_path = any (array[
      '/rpc/accounting_provider_resolve_switch',
      '/rpc/accounting_provider_report_status',
      '/rpc/accounting_shadow_record_run',
      '/rpc/accounting_provider_record_rollback_check',
      '/rpc/accounting_provider_acquire_write_lease',
      '/rpc/accounting_provider_release_write_lease',
      '/rpc/accounting_write_batch_begin',
      '/rpc/accounting_write_batch_finish',
      '/rpc/accounting_emitter_claim',
      '/rpc/accounting_emitter_begin_effect',
      '/rpc/accounting_emitter_finish',
      '/rpc/accounting_reprint_authorize',
      '/rpc/accounting_edari_price_feed']) then
    return;
  end if;
  raise exception 'accounting_worker_not_allowed' using errcode = '42501',
    hint = 'accounting worker accounts may only call their own accounting_* RPCs';
end; $$;

select set_config('ozk.migration36_apply_ran', 'yes', false);

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261202140000', 'accounting_edari_price_feed', array['-- applied from supabase/proposed/36-edari-price-feed.sql (atomic paste)']);

commit;

notify pgrst, 'reload config';
notify pgrst, 'reload schema';
