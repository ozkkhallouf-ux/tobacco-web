-- Migration 71: رتب مبيعات النشرة العامة (طلب عمر 2026-12-27).
-- الحالة: **مطبَّقة على الإنتاج 2026-12-27** بموافقة عمر (النسخة 20261227130000). لا تُعاد.
-- الاختبار: scripts/check-bulletin-sales-rank-sql.mjs. العودة: 71-bulletin-sales-rank-feed-rollback.sql.
--
-- لماذا: مولّد النشرات المنشورة (scripts/generate-price-lists.mjs) يعمل بالمفتاح العام ولا يحق له قراءة
-- تقارير المبيعات (inventory_reports للموظفين وحدهم). بلا هذه النافذة تبقى النشرة المنشورة على التسلسل المعتمد،
-- بينما نشرة الموقع مرتبة بالمبيعات فعلاً. لا شيء يتعطّل قبل تطبيقها.
--
-- ماذا تكشف: item_key ورتبتان فقط، لأصناف available_price_sync_feed العامة أصلاً. لا كمية مبيع ولا قيمة ولا
-- عدد فواتير ولا GUID. الرتبة نفسها ظاهرة للزبون في ترتيب النشرة المطبوعة.
--
-- القاعدة مطابقة لـsalesRanks في src/bulletin-layout.js:
--   * الصافي = saleQty − returnQty من آخر تقرير ameen_item_sales للإداري (بيع ومرتجع فقط، آخر 30 يوماً).
--   * المقارنة بالعبوة الكاملة = الصافي ÷ unit2Factor. معامل ≤ 1 لا يُقارن: يأتي بعد القابل للمقارنة.
--   * الصنف بلا مبيع لا يظهر هنا، فيضعه المولّد في النهاية ولا يحذفه.
--
-- قراءة فقط: لا جدول جديد، ولا كتابة على أي صف. تعتمد على private.latest_edari_report (هجرة 69).

begin;

do $$ begin
  if to_regprocedure('private.latest_edari_report(text)') is null then
    raise exception 'migration 71 guard: private.latest_edari_report (migration 69) is missing';
  end if;
  if to_regclass('public.bulletin_sales_rank_feed') is not null then
    raise exception 'migration 71 guard: already applied';
  end if;
end $$;

create function price_feed_private.bulletin_sales_ranks()
returns table (item_key text, group_rank integer, item_rank integer)
language sql stable security definer set search_path = '' as $$
  with sales as (
    select lower(s.v ->> 'itemGuid') as guid,
           sum(coalesce((s.v ->> 'saleQty')::numeric, 0) - coalesce((s.v ->> 'returnQty')::numeric, 0)) as net,
           max(coalesce((s.v ->> 'unit2Factor')::numeric, 0)) as factor
      from jsonb_array_elements((private.latest_edari_report('ameen_item_sales')).items) as s(v)
     group by 1
  ), stock as (
    select distinct on (lower(i.v ->> 'itemGuid'))
           lower(i.v ->> 'itemGuid') as guid, i.v ->> 'name' as name, coalesce(i.v ->> 'groupName', '') as group_name
      from jsonb_array_elements((private.latest_edari_report('ameen_sql_agent')).items) as i(v)
     where coalesce(i.v ->> 'itemGuid', '') <> ''
  ), scored as (
    select k.guid, k.name, k.group_name,
           case when s.factor > 1 then s.net / s.factor else 0 end as packs,
           case when s.factor > 1 then 0 else s.net end as loose
      from stock k join sales s on s.guid = k.guid
     where s.net > 0
  ), groups as (
    select g.group_name,
           row_number() over (order by (sum(g.packs) > 0) desc, round(sum(g.packs), 3) desc,
                                       round(sum(g.loose), 3) desc, g.group_name)::integer as group_rank
      from scored g group by g.group_name
  ), items as (
    select c.guid, c.group_name,
           row_number() over (order by (c.packs > 0) desc, round(c.packs, 3) desc,
                                       round(c.loose, 3) desc, c.name, c.guid)::integer as item_rank
      from scored c
  )
  select p.item_key, g.group_rank, min(i.item_rank)
    from items i
    join groups g on g.group_name = i.group_name
    join public.approved_price_items p on lower(p.item_guid) = i.guid
   where coalesce(p.stock_qty, 0) > 0
   group by p.item_key, g.group_rank
$$;

revoke all on function price_feed_private.bulletin_sales_ranks() from public;
grant execute on function price_feed_private.bulletin_sales_ranks() to anon, authenticated, service_role;

create view public.bulletin_sales_rank_feed with (security_invoker = on) as
  select item_key, group_rank, item_rank from price_feed_private.bulletin_sales_ranks();

revoke all on table public.bulletin_sales_rank_feed from public, anon, authenticated;
grant select on table public.bulletin_sales_rank_feed to anon, authenticated;

comment on view public.bulletin_sales_rank_feed is
  'رتب ترتيب نشرة الأسعار حسب مبيعات آخر 30 يوماً (بلا كميات). security_invoker=on؛ البيانات من price_feed_private.bulletin_sales_ranks() فقط.';

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261227130000', 'bulletin_sales_rank_feed', array['-- applied from supabase/proposed/71-bulletin-sales-rank-feed.sql (atomic paste)']);

commit;
