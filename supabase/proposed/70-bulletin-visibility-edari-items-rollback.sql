-- عودة الهجرة 70: دوال الظهور ونافذتا النشرة ترجع إلى نص Migration 30 وprice_feeds_security_invoker.
-- لا يُطبَّق إلا بموافقة عمر الصريحة. لا تُحذف أي قاعدة إخفاء ولا سجل تدقيق.
-- انتبه: قيد الجدول يبقى موسّعاً كي لا تُحذف قواعد أصناف الإداري. بعد العودة ترفض الدالة معرّف الإداري من جديد
-- (لا إخفاء ولا إظهار لأصنافه)، وصنف إداري صف سعره على معرّف أمين قديم يرجع ظاهراً للزبائن.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261227120000') then
    raise exception 'migration 70 rollback guard: version 20261227120000 is not registered';
  end if;
end $$;

create or replace function public.set_item_bulletin_visibility(
  p_item_guid text, p_hidden boolean, p_item_key text, p_item_name text, p_reason text default ''
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_guid text := upper(btrim(coalesce(p_item_guid, ''), ' {}'));
  v_key text := left(btrim(coalesce(p_item_key, '')), 200);
  v_name text := left(btrim(coalesce(p_item_name, '')), 200);
  v_reason text := left(btrim(coalesce(p_reason, '')), 300);
  v_email text := lower(coalesce(auth.jwt() ->> 'email', ''));
  v_was_hidden boolean;
begin
  if not public.is_owner() or auth.uid() is null then
    raise exception 'not_allowed' using errcode = '42501';
  end if;
  if v_guid !~ '^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$' then
    raise exception 'invalid_item_guid';
  end if;
  if p_hidden is null then
    raise exception 'invalid_hidden';
  end if;
  if v_reason = '' then
    v_reason := case when p_hidden
      then 'إخفاء من شاشة إدارة نشرة الأسعار'
      else 'إظهار من شاشة إدارة نشرة الأسعار'
    end;
  end if;

  select true into v_was_hidden from public.item_bulletin_visibility where item_guid = v_guid for update;
  v_was_hidden := coalesce(v_was_hidden, false);

  if p_hidden then
    insert into public.item_bulletin_visibility
      (item_guid, item_key, item_name, reason, updated_by, updated_by_email, updated_at)
    values (v_guid, v_key, v_name, v_reason, auth.uid(), v_email, now())
    on conflict (item_guid) do update
      set item_key = case when excluded.item_key <> '' then excluded.item_key else public.item_bulletin_visibility.item_key end,
          item_name = case when excluded.item_name <> '' then excluded.item_name else public.item_bulletin_visibility.item_name end,
          reason = excluded.reason,
          updated_by = excluded.updated_by,
          updated_by_email = excluded.updated_by_email,
          updated_at = now();
  else
    delete from public.item_bulletin_visibility where item_guid = v_guid;
  end if;

  insert into public.item_bulletin_visibility_audit
    (item_guid, item_key, item_name, action, reason, changed_by, changed_by_email)
  values (v_guid, v_key, v_name, case when p_hidden then 'hide' else 'show' end, v_reason, auth.uid(), v_email);

  return jsonb_build_object('item_guid', v_guid, 'hidden', p_hidden, 'was_hidden', v_was_hidden);
end; $$;

create or replace function price_feed_private.bulletin_hidden_items()
returns table (item_key text)
language sql stable security definer set search_path = '' as $$
  select p.item_key
  from public.item_bulletin_visibility as v
  join public.approved_price_items as p
    on upper(p.item_guid) = v.item_guid
  where coalesce(p.stock_qty, 0) > 0
$$;

create or replace function price_feed_private.available_price_rows()
returns table (
  item_key text, item_name text, sale_price numeric, unit1_price numeric,
  unit1_name text, unit2_name text, unit2_factor numeric, unit2_price numeric,
  retail_carton_usd numeric, updated_at timestamptz, bulletin_note text,
  stock_qty numeric, stock_status text, source_synced_at timestamptz)
language sql
stable
security definer
set search_path = ''
as $fn$
  select p.item_key, p.item_name, p.sale_price, p.unit1_price,
         p.unit1_name, p.unit2_name, p.unit2_factor, p.unit2_price,
         ((p.price_payload -> 'retail') ->> 'price')::numeric,
         p.updated_at, p.notes,
         p.stock_qty, p.stock_status, p.source_synced_at
  from public.approved_price_items as p
  where coalesce(p.stock_qty, 0) > 0
$fn$;

drop function price_feed_private.bulletin_rule_matches(text, text, text, text);

delete from supabase_migrations.schema_migrations where version = '20261227120000';

commit;
