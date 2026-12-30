\set ON_ERROR_STOP 1
create role anon; create role authenticated; create role service_role;
create schema auth; create function auth.uid() returns uuid language sql as $$ select '00000000-0000-0000-0000-000000000001'::uuid $$;
create function public.is_owner() returns boolean language sql stable as $$ select coalesce(current_setting('t.owner', true), '') = '1' $$;
grant usage on schema auth to authenticated;
\i supabase/proposed/75-fiscal-year-links.sql
insert into fiscal_year_cards (year,entity,seq,name,unit,unit2,factor,currency,balance) values
(2026,'item','1','أ','كروز','كرتونة',50,null,null),(2027,'item','1','أ','كروز','كرتونة',50,null,null),
(2026,'item','2','ب','كروز','كرتونة',50,null,null),(2027,'item','2','ب','كروز','كرتونة',25,null,null),(2027,'item','3','ج','علبة',null,null,null,null),
(2026,'cashbox','1','ص1',null,null,null,'USD',1000),(2026,'cashbox','2','ص2',null,null,null,'USD',500),(2027,'cashbox','9','موحد',null,null,null,'USD',1500),
(2026,'cashbox','3','س',null,null,null,'SYP',200000),(2027,'cashbox','8','س ج',null,null,null,'SYP',1950),(2027,'cashbox','7','بلا رصيد',null,null,null,'USD',null),
(2026,'cashbox','5','د',null,null,null,'USD',300),(2027,'cashbox','5','د1',null,null,null,'USD',100),(2027,'cashbox','6','د2',null,null,null,'USD',200),
(2026,'cashbox','4','غير فارغ',null,null,null,'USD',5);
create function pg_temp.fails(q text, want text) returns void language plpgsql as $$ declare ok boolean := false; begin
  begin execute q; exception when others then if sqlerrm not like '%'||want||'%' then raise exception 'wanted % got %', want, sqlerrm; end if; ok := true; end;
  if not ok then raise exception 'did not fail: %', q; end if; end $$;
grant execute on all functions in schema pg_temp to public;
set role authenticated;
select pg_temp.fails('select * from public.fiscal_year_cards', 'permission denied');
select pg_temp.fails('select public.fiscal_links_read(2026,2027)', 'owner only');
select pg_temp.fails($q$select public.fiscal_link_approve('item',2026,2027,'{1}','{1}')$q$, 'owner only');
select pg_temp.fails($q$select public.fiscal_link_remove(gen_random_uuid())$q$, 'owner only');
set t.owner = '1';
select public.fiscal_link_approve('item',2026,2027,'{1}','{1}') is not null as ok;
select pg_temp.fails($q$select public.fiscal_link_approve('item',2026,2027,'{2}','{1}')$q$, 'already_linked');
select pg_temp.fails($q$select public.fiscal_link_approve('item',2026,2027,'{2}','{2}')$q$, 'factor_needs_review');
select pg_temp.fails($q$select public.fiscal_link_approve('item',2026,2027,'{2}','{3}', true)$q$, 'base_unit_differs');
select pg_temp.fails($q$select public.fiscal_link_approve('item',2026,2027,'{1,2}','{2}')$q$, 'merge_split_not_allowed');
select pg_temp.fails($q$select public.fiscal_link_approve('item',2027,2026,'{2}','{2}')$q$, 'years_order');
select pg_temp.fails($q$select public.fiscal_link_approve('item',2026,2027,'{2}','{99}')$q$, 'card_not_found');
select pg_temp.fails($q$select public.fiscal_link_approve('item',2026,2027,'{}','{}')$q$, 'sides_do_not_match');
select pg_temp.fails($q$select public.fiscal_link_approve('cashbox',2026,2027,'{1,1}','{9}')$q$, 'card_not_found');
select public.fiscal_link_approve('item',2026,2027,'{2}','{2}', true) is not null as ok;
select public.fiscal_link_approve('item',2026,2027,'{}','{3}') is not null as ok;
select public.fiscal_link_approve('cashbox',2026,2027,'{1,2}','{9}') is not null as merge;
select public.fiscal_link_approve('cashbox',2026,2027,'{5}','{5,6}') is not null as split;
select pg_temp.fails($q$select public.fiscal_link_approve('cashbox',2026,2027,'{3}','{8}')$q$, 'balance_difference');
select pg_temp.fails($q$select public.fiscal_link_approve('cashbox',2026,2027,'{3}','{7}')$q$, 'currency_mismatch');
select pg_temp.fails($q$select public.fiscal_link_approve('cashbox',2026,2027,'{4}','{7}')$q$, 'balance_unknown');
select pg_temp.fails($q$select public.fiscal_link_approve('cashbox',2026,2027,'{4}','{}')$q$, 'balance_difference');
reset role; update fiscal_year_cards set balance = 2000 where year=2027 and seq='8' and entity='cashbox'; set role authenticated;
select public.fiscal_link_approve('cashbox',2026,2027,'{3}','{8}') is not null as syp;
do $$ declare j jsonb := public.fiscal_links_read(2026,2027); i uuid; begin
  if jsonb_array_length(j->'links') <> 6 or jsonb_array_length(j->'log') <> 6 or j::text like '%approved_by%' or j::text like '%"actor"%' then raise exception 'read %', j; end if;
  i := (j->'links'->0->>'id')::uuid;
  if not public.fiscal_link_remove(i) or public.fiscal_link_remove(i) then raise exception 'remove'; end if;
  perform public.fiscal_link_approve('item',2026,2027,'{1}','{1}');
  if jsonb_array_length(public.fiscal_links_read(2026,2027)->'log') <> 8 then raise exception 'log'; end if;
end $$;
reset role;
select pg_temp.fails('do $d$ begin if exists (select 1 from public.fiscal_year_links) then raise exception ''rollback 75 guard''; end if; end $d$', 'rollback 75 guard');
delete from fiscal_year_links;
\i supabase/proposed/75-fiscal-year-links-rollback.sql
select to_regclass('public.fiscal_years') is null as rolled_back;
\echo SQL_OK
