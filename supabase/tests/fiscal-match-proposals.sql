\set ON_ERROR_STOP 1
create role anon; create role authenticated; create role service_role;
create schema auth; create function auth.uid() returns uuid language sql as $$ select '00000000-0000-0000-0000-000000000001'::uuid $$;
create function public.is_owner() returns boolean language sql stable as $$ select coalesce(current_setting('t.owner', true), '') = '1' $$;
grant usage on schema auth to authenticated;
create function public.accounting_provider_assert_worker() returns void language plpgsql as $$ begin raise exception 'worker only'; end $$;
create function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '' as $$ begin perform array['/rpc/accounting_edari_publish_report', '/rpc/control_ingest_batch']; end $$;
\i supabase/proposed/75-fiscal-year-links.sql
\i supabase/proposed/76-fiscal-settlements.sql
\i supabase/proposed/77-fiscal-match-proposals.sql
\i supabase/proposed/78-fiscal-match-boxes.sql
\i supabase/proposed/78-fiscal-match-boxes-rollback.sql
\i supabase/proposed/78-fiscal-match-boxes.sql
insert into fiscal_year_cards (year,entity,seq,name,unit,unit2,factor) values
(2026,'item','1','أ','كروز','كرتونة',50),(2027,'item','11','أ جديد','كروز','كرتونة',50),(2026,'item','2','ب','كروز','كرتونة',50),(2027,'item','12','ب','كروز','كرتونة',25),
(2026,'item','3','ج','علبة','كرتونة',20),(2027,'item','13','ج','كروز','كرتونة',20),(2026,'item','4','د','كروز','كرتونة',50),(2027,'item','14','د','كرتونة','كروز',50),
(2026,'item','5','ه','دزينة',null,null),(2027,'item','15','ه','علبة',null,null),(2026,'item','6','و','كروز','كرتونة',50),(2027,'item','16','و','كروز','كرتونة',50),(2026,'item','7','ز','علبة','كرتونة',20),(2027,'item','17','ز','كروز','كرتونة',25);
insert into fiscal_match_proposals (from_year,to_year,entity,from_seq,to_seq,from_name,to_name,class,confidence,reason) values
(2026,2027,'item','1','11','أ','أ جديد','high',95,'س'),(2026,2027,'item','2','12','ب','ب','high',99,'س'),(2026,2027,'item','6','16','و','و','high',99,'س'),(2026,2027,'item','3','13','ج','ج','review',60,'س');
create function pg_temp.fails(q text, want text) returns void language plpgsql as $$ declare ok boolean := false; begin
  begin execute q; exception when others then if sqlerrm not like '%'||want||'%' then raise exception 'wanted % got %', want, sqlerrm; end if; ok := true; end;
  if not ok then raise exception 'did not fail: %', q; end if; end $$;
grant execute on all functions in schema pg_temp to public;
-- الهجرة 78: صندوق ومستودع يُقبلان، ونوع مجهول يُرفض؛ والاعتماد يبقى مشروطاً بالافتتاحي.
insert into fiscal_year_cards (year,entity,seq,name,currency,balance) values (2026,'cashbox','1','ص','USD',70),(2027,'cashbox','11','ص','USD',0);
begin;
insert into fiscal_match_proposals (from_year,to_year,entity,from_seq,to_seq,from_name,to_name,class,confidence,reason) values (2026,2027,'cashbox','1','11','ص','ص','high',99,'س'),(2026,2027,'store','1','1','م','م','high',99,'س');
set local t.owner = '1';
select pg_temp.fails($q$select public.fiscal_links_approve_high('cashbox',2026,2027,'[{"from":"1","to":"11"}]',1)$q$, 'balance_difference');
rollback;
select pg_temp.fails($q$insert into fiscal_match_proposals (from_year,to_year,entity,from_seq,to_seq,from_name,to_name,class,confidence,reason) values (2026,2027,'other','1','11','ص','ص','review',80,'س')$q$, 'check');
select pg_temp.fails($q$insert into fiscal_match_proposals (from_year,to_year,entity,from_seq,to_seq,from_name,to_name,class,confidence,reason) values (2026,2027,'item','4','14','د','د','high',80,'س')$q$, 'check');
select pg_temp.fails($q$insert into fiscal_match_proposals (from_year,to_year,entity,from_seq,to_seq,from_name,to_name,class,confidence,reason) values (2026,2027,'item','1','14','أ','د','review',80,'س')$q$, 'fiscal_match_old_once');
set role authenticated;
select pg_temp.fails('select * from public.fiscal_match_proposals', 'permission denied');
select pg_temp.fails('select public.fiscal_match_read(2026,2027)', 'owner only');
select pg_temp.fails($q$select public.fiscal_links_approve_high('item',2026,2027,'[{"from":"1","to":"11"}]',1)$q$, 'owner only');
set t.owner = '1';
do $$ begin if jsonb_array_length(public.fiscal_match_read(2026,2027)) <> 4 then raise exception 'read'; end if; end $$;
select pg_temp.fails($q$select public.fiscal_links_approve_high('item',2026,2027,'[{"from":"1","to":"11"}]',2)$q$, 'bad_pairs');
select pg_temp.fails($q$select public.fiscal_links_approve_high('item',2026,2027,'[]',0)$q$, 'bad_pairs');
select pg_temp.fails($q$select public.fiscal_links_approve_high('item',2026,2027,'[{"from":"3","to":"13"}]',1)$q$, 'proposal_changed');
select pg_temp.fails($q$select public.fiscal_links_approve_high('item',2026,2027,'[{"from":"1","to":"16"}]',1)$q$, 'proposal_changed');
-- زوج يحتاج مراجعة عامل يُسقط الدفعة كلها.
select pg_temp.fails($q$select public.fiscal_links_approve_high('item',2026,2027,'[{"from":"1","to":"11"},{"from":"2","to":"12"}]',2)$q$, 'factor_needs_review');
do $$ begin if jsonb_array_length(public.fiscal_links_read(2026,2027)->'links') <> 0 then raise exception 'not atomic'; end if; end $$;
reset role; update fiscal_year_cards set name = 'و آخر' where year = 2027 and seq = '16'; set role authenticated;
select pg_temp.fails($q$select public.fiscal_links_approve_high('item',2026,2027,'[{"from":"1","to":"11"},{"from":"6","to":"16"}]',2)$q$, 'proposal_changed');
reset role; update fiscal_year_cards set name = 'و' where year = 2027 and seq = '16'; set role authenticated;
do $$ begin if public.fiscal_links_approve_high('item',2026,2027,'[{"from":"1","to":"11"},{"from":"6","to":"16"}]',2) <> 2 then raise exception 'bulk'; end if; end $$;
do $$ begin if jsonb_array_length(public.fiscal_links_read(2026,2027)->'log') <> 2 then raise exception 'log'; end if; end $$;
select pg_temp.fails($q$select public.fiscal_links_approve_high('item',2026,2027,'[{"from":"1","to":"11"}]',1)$q$, 'already_linked');
-- الوحدة: اسم تغيّر والعامل نفسه يحتاج تأكيداً؛ وحدة صغرى صارت كبرى، أو عامل مجهول أو مختلف: مرفوضة ولو بتأكيد.
select pg_temp.fails($q$select public.fiscal_link_approve('item',2026,2027,'{3}','{13}')$q$, 'unit_name_needs_review');
select public.fiscal_link_approve('item',2026,2027,'{3}','{13}',true) is not null as unit_ok;
select pg_temp.fails($q$select public.fiscal_link_approve('item',2026,2027,'{4}','{14}',true)$q$, 'base_unit_differs');
select pg_temp.fails($q$select public.fiscal_link_approve('item',2026,2027,'{5}','{15}',true)$q$, 'base_unit_differs');
select pg_temp.fails($q$select public.fiscal_link_approve('item',2026,2027,'{7}','{17}',true)$q$, 'base_unit_differs');
reset role;
\i supabase/proposed/77-fiscal-match-proposals-rollback.sql
select 1 / (case when md5(prosrc) = '0e9bc5dddede8312b656cb8ab0a2d2e1' and (select count(*) from fiscal_year_links) = 3 and to_regclass('public.fiscal_match_proposals') is null then 1 else 0 end) as rolled_back from pg_proc where proname = 'fiscal_link_approve';
\echo SQL_OK
