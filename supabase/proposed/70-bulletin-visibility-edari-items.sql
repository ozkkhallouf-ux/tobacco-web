-- Migration 70: إخفاء/إظهار أصناف الإداري في نشرة الأسعار.
-- الحالة: **غير مطبَّقة**. لا تُطبَّق إلا بموافقة عمر الصريحة. لا تُطبَّق مرتين.
-- الاختبار: scripts/check-bulletin-visibility-flow.mjs. العودة: 70-bulletin-visibility-edari-items-rollback.sql.
--
-- السبب: منذ صار الإداري مصدر المخزون، البطاقة التي لا ربط معتمداً لها بالأمين تحمل item_guid = "edari-item:<Seq>".
-- دالة الإخفاء وقيد الجدول (Migration 30) يقبلان GUID الأمين وحده، فيُرفض الحفظ بـ invalid_item_guid ويبقى الصنف ظاهراً.
-- وحتى لو قُبل، فصف السعر قد يبقى على GUID الأمين القديم (مالبورو سيلفر بلو حرة بوكسات)، فلا تطابقه نافذة المخفيات بالهوية.
--
-- ماذا تفعل:
--   1) قيد item_guid ودالة set_item_bulletin_visibility يقبلان أيضاً EDARI-ITEM:<رقم>. الصلاحية كما هي: المالك وحده.
--   2) bulletin_rule_matches: الهوية أولاً؛ والمفتاح فقط إن كان أحد الطرفين بمعرّف إداري (أو صف السعر بلا هوية).
--      معرّفا أمين مختلفان لا يتوارثان. القاعدة نفسها في src/bulletin-visibility.js.
--   3) نافذة المخفيات تستعمل القاعدة نفسها، ونافذة الأسعار العامة تُسقط المخفي فلا يصل سعره إلى زائر.
-- لا تمسّ: approved_price_items، الأسعار، المخزون، الأمين، الإداري، القواعد المحفوظة، سياسات RLS.

begin;

do $$
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261227120000') then
    raise exception 'migration 70 guard: version 20261227120000 already registered';
  end if;
  if to_regclass('public.item_bulletin_visibility') is null then
    raise exception 'migration 70 guard: migration 30 is not applied';
  end if;
end $$;

alter table public.item_bulletin_visibility drop constraint item_bulletin_visibility_item_guid_check;
alter table public.item_bulletin_visibility add constraint item_bulletin_visibility_item_guid_check
  check (item_guid ~ '^([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}|EDARI-ITEM:[0-9]+)$');

create function price_feed_private.bulletin_rule_matches(
  p_rule_guid text, p_rule_key text, p_item_guid text, p_item_key text
) returns boolean language sql immutable set search_path = '' as $$
  select p_rule_guid = upper(coalesce(p_item_guid, ''))
      or (p_rule_key <> '' and p_rule_key = p_item_key
          and (p_rule_guid like 'EDARI-ITEM:%'
               or upper(coalesce(p_item_guid, '')) like 'EDARI-ITEM:%'
               or coalesce(p_item_guid, '') = ''))
$$;
revoke all on function price_feed_private.bulletin_rule_matches(text, text, text, text) from public, anon, authenticated;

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
  if v_guid !~ '^([0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}|EDARI-ITEM:[0-9]+)$' then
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

  perform 1 from public.item_bulletin_visibility as v
    where price_feed_private.bulletin_rule_matches(v.item_guid, v.item_key, v_guid, v_key) for update;
  v_was_hidden := found;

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
    -- كل قاعدة تُخفي هذا الصنف، لا قاعدة معرّفه الحالي وحدها: وإلا بقي مخفياً بعد تغيّر هويته.
    delete from public.item_bulletin_visibility as v
      where price_feed_private.bulletin_rule_matches(v.item_guid, v.item_key, v_guid, v_key);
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
  from public.approved_price_items as p
  where coalesce(p.stock_qty, 0) > 0
    and exists (select 1 from public.item_bulletin_visibility as v
                where price_feed_private.bulletin_rule_matches(v.item_guid, v.item_key, p.item_guid, p.item_key))
$$;

-- نص الإنتاج الحالي حرفياً + استبعاد المخفي. مستهلكها الوحيد مولّد النشرات؛ مزامنة الأسعار تقرأ approved_price_sync_feed.
create or replace function price_feed_private.available_price_rows()
returns table (item_key text, item_name text, sale_price numeric, unit1_price numeric, unit1_name text, unit2_name text,
  unit2_factor numeric, unit2_price numeric, retail_carton_usd numeric, updated_at timestamptz, bulletin_note text,
  stock_qty numeric, stock_status text, source_synced_at timestamptz)
language sql stable security definer set search_path = '' as $$
  select p.item_key, p.item_name, p.sale_price, p.unit1_price,
         p.unit1_name, p.unit2_name, p.unit2_factor, p.unit2_price,
         ((p.price_payload -> 'retail') ->> 'price')::numeric,
         p.updated_at, p.notes,
         p.stock_qty, p.stock_status, p.source_synced_at
  from public.approved_price_items as p
  where coalesce(p.stock_qty, 0) > 0
    and not exists (select 1 from public.item_bulletin_visibility as v
                    where price_feed_private.bulletin_rule_matches(v.item_guid, v.item_key, p.item_guid, p.item_key))
$$;

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261227120000', 'bulletin_visibility_edari_items', array['-- applied from supabase/proposed/70-bulletin-visibility-edari-items.sql (atomic paste)']);

commit;
