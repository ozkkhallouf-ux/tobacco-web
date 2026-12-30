\set ON_ERROR_STOP 1
create role anon; create role authenticated; create role service_role;
create schema auth; create function auth.uid() returns uuid language sql as $$ select '00000000-0000-0000-0000-000000000001'::uuid $$;
create function public.is_owner() returns boolean language sql stable as $$ select coalesce(current_setting('t.owner', true), '') = '1' $$;
grant usage on schema auth to authenticated;
create function public.accounting_provider_assert_worker() returns void language plpgsql as $$ begin if coalesce(current_setting('t.worker', true), '') <> '1' then raise exception 'worker only'; end if; end $$;
create function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '' as $$ begin perform array['/rpc/accounting_edari_publish_report', '/rpc/control_ingest_batch']; end $$;
\i supabase/proposed/75-fiscal-year-links.sql
create table public.before76 as select proname, prosrc from pg_proc where proname in ('accounting_worker_request_guard', 'accounting_fiscal_cards_publish');
\i supabase/proposed/76-fiscal-settlements.sql
insert into fiscal_year_cards (year,entity,seq,name,currency,nature,balance) values
(2026,'party','1','أ','USD','balance',500),(2027,'party','11','أ','USD','balance',0),(2026,'party','2','ب','USD','balance',300.25),(2026,'party','3','ج','SYP','balance',200000),(2027,'party','13','ج','USD','balance',0),
(2026,'party','4','د','USD','balance',-80),(2026,'party','5','ه','USD','balance',null),(2026,'party','6','و','USD','balance',0),(2026,'account','7','مصروف','USD','nominal',null),(2026,'account','8','سلفة','USD','balance',40),(2027,'party','14','س','SYP','balance',0);
create function pg_temp.fails(q text, want text) returns void language plpgsql as $$ declare ok boolean := false; begin
  begin execute q; exception when others then if sqlerrm not like '%'||want||'%' then raise exception 'wanted % got %', want, sqlerrm; end if; ok := true; end;
  if not ok then raise exception 'did not fail: %', q; end if; end $$;
grant execute on all functions in schema pg_temp to public;
set role authenticated;
select pg_temp.fails('select * from public.fiscal_settlements', 'permission denied');
select pg_temp.fails('select public.fiscal_settlements_read(2026,2027)', 'owner only');
select pg_temp.fails($q$select public.fiscal_settlement_decide(2026,2027,'[]','{}')$q$, 'owner only');
select pg_temp.fails($q$select public.fiscal_settlements_approve(2026,2027,'[]','{}')$q$, 'owner only');
select pg_temp.fails($q$select public.fiscal_stock_finalize(1,true)$q$, 'owner only');
set t.owner = '1';
create function pg_temp.d(items text, expected text default '{}') returns int language sql as $$ select public.fiscal_settlement_decide(2026, 2027, items::jsonb, expected::jsonb) $$;
-- كل رفض من الخادم.
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"1","action":"close","balance":500,"kind":"dead_debt"}]')$q$, 'reason_required');
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"1","action":"close","balance":500,"reason":"س"}]')$q$, 'kind_required');
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"1","action":"close","balance":500,"reason":"س","kind":"waive_credit"}]')$q$, 'kind_does_not_match');
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"4","action":"close","balance":-80,"reason":"س","kind":"dead_debt"}]')$q$, 'kind_does_not_match');
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"1","action":"carry_adjusted","opening":600,"balance":500,"reason":"س","kind":"dead_debt"}]')$q$, 'kind_does_not_match');
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"1","action":"carry_adjusted","opening":500,"balance":500}]')$q$, 'opening_same');
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"1","action":"carry_adjusted","balance":500}]')$q$, 'opening_required');
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"1","action":"carry_full","balance":499}]')$q$, 'balance_changed');
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"5","action":"carry_full","balance":null}]')$q$, 'balance_unknown');
select pg_temp.fails($q$select pg_temp.d('[{"entity":"account","seq":"7","action":"hold","balance":null}]')$q$, 'nominal_account');
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"99","action":"hold"}]')$q$, 'card_not_found');
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"1","action":"hold","balance":500},{"entity":"party","seq":"1","action":"hold","balance":500}]')$q$, 'bad_items');
-- جماعي: المجموع لكل عملة يجب أن يطابق ما رآه المالك، والكل أو لا شيء.
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"2","action":"close","balance":300.25,"reason":"س","kind":"dead_debt"},{"entity":"party","seq":"3","action":"close","balance":200000,"reason":"س","kind":"dead_debt"}]','{"USD":{"count":2,"settlement":200300.25,"opening":0}}')$q$, 'totals_changed');
do $$ begin if jsonb_array_length(public.fiscal_settlements_read(2026,2027)->'decisions') <> 0 or jsonb_array_length(public.fiscal_settlements_read(2026,2027)->'log') <> 0 then raise exception 'partial save'; end if; end $$;
select pg_temp.d('[{"entity":"party","seq":"2","action":"close","balance":300.25,"reason":"س","kind":"dead_debt"},{"entity":"party","seq":"3","action":"close","balance":200000,"reason":"س","kind":"dead_debt"}]','{"USD":{"count":1,"settlement":300.25,"opening":0},"SYP":{"count":1,"settlement":200000,"opening":0}}') = 2 as bulk;
select pg_temp.fails($q$select public.fiscal_link_approve('party',2026,2027,'{3}','{14}')$q$, 'party_closed');
select pg_temp.fails($q$select public.fiscal_link_approve('party',2026,2027,'{1}','{}')$q$, 'use_close');
select public.fiscal_link_approve('party',2026,2027,'{6}','{}') is not null as retire_zero;
select pg_temp.d('[{"entity":"party","seq":"1","action":"carry_adjusted","opening":200,"balance":500,"reason":"تسوية","kind":"dead_debt"}]','{"USD":{"count":1,"settlement":300,"opening":200}}') as adjusted;
select pg_temp.d('[{"entity":"party","seq":"4","action":"hold","balance":-80}]','{"USD":{"count":1,"settlement":0,"opening":0}}') as hold;
select pg_temp.fails($q$select public.fiscal_settlements_approve(2026,2027,'[{"entity":"party","seq":"4"}]','{}')$q$, 'on_hold');
select pg_temp.fails($q$select public.fiscal_settlements_approve(2026,2027,'[{"entity":"account","seq":"8"}]','{}')$q$, 'no_decision');
select pg_temp.fails($q$select public.fiscal_settlements_approve(2026,2027,'[{"entity":"party","seq":"1"}]','{}')$q$, 'not_linked');
select public.fiscal_link_approve('party',2026,2027,'{1}','{11}') is not null as linked;
select pg_temp.fails($q$select pg_temp.d('[{"entity":"party","seq":"1","action":"close","balance":500,"reason":"س","kind":"dead_debt"}]')$q$, 'linked_unlink_first');
select pg_temp.fails($q$select public.fiscal_settlements_approve(2026,2027,'[{"entity":"party","seq":"1"}]','{"USD":{"count":1,"settlement":299,"opening":200}}')$q$, 'totals_changed');
select public.fiscal_settlements_approve(2026,2027,'[{"entity":"party","seq":"1"},{"entity":"party","seq":"2"}]','{"USD":{"count":2,"settlement":600.25,"opening":200}}') = 2 as approved;
select pg_temp.fails($q$select public.fiscal_settlements_approve(2026,2027,'[{"entity":"party","seq":"1"}]','{}')$q$, 'already_approved');
-- فك الربط يُلغي الاعتماد النهائي للترحيل ويُسجَّل، ولا يمحو القرار.
do $$ declare j jsonb := public.fiscal_links_read(2026,2027); r jsonb; begin
  perform public.fiscal_link_remove((select (l->>'id')::uuid from jsonb_array_elements(j->'links') l where l->>'relation' = 'one_to_one'));
  r := public.fiscal_settlements_read(2026,2027);
  if (select d->>'approved_at' from jsonb_array_elements(r->'decisions') d where d->>'seq' = '1') is not null or (select d->>'approved_at' from jsonb_array_elements(r->'decisions') d where d->>'seq' = '2') is null then raise exception 'unapprove'; end if;
  if r->'log'->0->>'action' <> 'unapprove' or r::text like '%decided_by%' or r::text like '%"actor"%' then raise exception 'log %', r->'log'->0; end if;
end $$;
reset role;
update fiscal_year_cards set balance = 150000 where year = 2026 and entity = 'party' and seq = '3';
select pg_temp.fails('delete from public.fiscal_settlement_log', 'log_is_permanent');
select pg_temp.fails('update public.fiscal_settlement_log set action = ''clear''', 'log_is_permanent');
select pg_temp.fails('truncate public.fiscal_settlement_log', 'log_is_permanent');
set role authenticated;
select pg_temp.fails($q$select public.fiscal_settlements_approve(2026,2027,'[{"entity":"party","seq":"3"}]','{"SYP":{"count":1,"settlement":200000,"opening":0}}')$q$, 'balance_changed');
-- ربط بعملة أخرى لا يُرحَّل عليه رصيد.
select pg_temp.d('[{"entity":"party","seq":"3","action":"clear"}]') as cleared;
select public.fiscal_link_approve('party',2026,2027,'{3}','{13}', true) is not null as cross_currency;
select pg_temp.d('[{"entity":"party","seq":"3","action":"carry_full","balance":150000}]','{"SYP":{"count":1,"settlement":0,"opening":150000}}') as carry;
select pg_temp.fails($q$select public.fiscal_settlements_approve(2026,2027,'[{"entity":"party","seq":"3"}]','{"SYP":{"count":1,"settlement":0,"opening":150000}}')$q$, 'currency_differs');
-- لقطات المخزون.
select pg_temp.fails($q$select public.accounting_fiscal_stock_publish(2026, now(), '[]', '[{"seq":"1","qty":5}]')$q$, 'worker only');
set t.worker = '1';
select pg_temp.fails($q$select public.accounting_fiscal_stock_publish(2026, now(), '[]', '[{"seq":"1","qty":null}]')$q$, 'bad_stock');
select pg_temp.fails($q$select public.accounting_fiscal_stock_publish(2026, now(), '[]', '[{"seq":"1","qty":1},{"seq":"1","qty":1}]')$q$, 'bad_stock');
do $$ declare a jsonb; b jsonb; begin
  a := public.accounting_fiscal_stock_publish(2026, now(), '[]', '[{"seq":"1","qty":5}]'); b := public.accounting_fiscal_stock_publish(2026, now(), '[]', '[{"seq":"1","qty":5}]');
  if a->>'status' <> 'saved' or b->>'status' <> 'unchanged' then raise exception 'stock % %', a, b; end if;
  b := public.accounting_fiscal_stock_publish(2026, now(), '[]', '[{"seq":"1","qty":6}]');
  perform pg_temp.fails(format('select public.fiscal_stock_finalize(%s,true)', a->>'id'), 'snapshot_not_latest');
  if not public.fiscal_stock_finalize((b->>'id')::bigint, true) then raise exception 'finalize'; end if;
  if public.accounting_fiscal_stock_publish(2026, now(), '[]', '[{"seq":"1","qty":9}]')->>'status' <> 'final_kept' or (public.fiscal_settlements_read(2026,2027)#>>'{stock,2026,rows,0,qty}') <> '6' then raise exception 'final'; end if;
  if not public.fiscal_stock_finalize((b->>'id')::bigint, false) then raise exception 'reopen'; end if;
end $$;
-- النشر يحفظ الطبيعة والنشاط، ولا يحذف بطاقة عليها قرار.
do $$ declare r jsonb; begin
  r := public.accounting_fiscal_cards_publish(2026, '[{"entity":"party","seq":"1","name":"أ","currency":"USD","nature":"balance","balance":500,"activity":{"last_move":"2026-05-01"}},{"entity":"account","seq":"7","name":"مصروف","currency":"USD","nature":"nominal"}]');
  if (public.fiscal_links_read(2026,2027)->'cards') @> '[{"seq":"1","activity":{"last_move":"2026-05-01"},"nature":"balance"},{"seq":"2","missing":true}]' is not true then raise exception 'publish %', r; end if;
end $$;
reset role;
select pg_temp.fails('do $d$ begin if exists (select 1 from public.fiscal_settlements) then raise exception ''rollback 76 guard''; end if; end $d$', 'rollback 76 guard');
delete from fiscal_settlements;
\i supabase/proposed/76-fiscal-settlements-rollback.sql
do $$ begin if exists (select 1 from before76 b join pg_proc p using (proname) where p.prosrc <> b.prosrc) then raise exception 'rollback differs'; end if; end $$;
delete from fiscal_year_links;
\i supabase/proposed/75-fiscal-year-links-rollback.sql
\echo SQL_OK
