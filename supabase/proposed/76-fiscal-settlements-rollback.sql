-- تراجع الهجرة 76. يرفض إن وُجد قرار تسوية أو لقطة مخزون مثبّتة (صدّرها أولاً ثم احذفها بقرار المالك). لا يمسّ الربط (75).
begin;
do $$ begin
  if exists (select 1 from public.fiscal_settlements) or exists (select 1 from public.fiscal_stock_snapshots where final_at is not null) then raise exception 'rollback 76 guard: decisions exist; export them first'; end if;
end $$;
create or replace function public.accounting_fiscal_cards_publish(p_year int, p_cards jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_gone text; v_changed int; v_deleted int; v_missing int;
begin
  perform public.accounting_provider_assert_worker();
  if not exists (select 1 from fiscal_years where year = p_year) then raise exception 'unknown_year'; end if;
  if p_cards is null or jsonb_typeof(p_cards) <> 'array' or jsonb_array_length(p_cards) not between 1 and 20000 then raise exception 'bad_cards'; end if;
  perform pg_advisory_xact_lock(hashtext('fiscal_year_cards'), p_year);
  select string_agg(distinct c.entity, ',') into v_gone from fiscal_year_cards c
    where c.year = p_year and not c.missing and not exists (select 1 from jsonb_array_elements(p_cards) x where x->>'entity' = c.entity);
  if v_gone is not null then raise exception 'entity_vanished: %', v_gone; end if;

  insert into fiscal_year_cards as c (year, entity, seq, code, name, grp, unit, unit2, factor, currency, balance)
    select p_year, x->>'entity', x->>'seq', x->>'code', x->>'name', x->>'grp', x->>'unit', x->>'unit2', (x->>'factor')::numeric, x->>'currency',
      case when x ? 'balance' then (x->>'balance')::numeric else (select o.balance from fiscal_year_cards o where o.year = p_year and o.entity = x->>'entity' and o.seq = x->>'seq') end
    from jsonb_array_elements(p_cards) x
  on conflict (year, entity, seq) do update set code = excluded.code, name = excluded.name, grp = excluded.grp, unit = excluded.unit, unit2 = excluded.unit2,
    factor = excluded.factor, currency = excluded.currency, balance = excluded.balance, missing = false, updated_at = now()
    where (c.code, c.name, c.grp, c.unit, c.unit2, c.factor, c.currency, c.balance, c.missing)
      is distinct from (excluded.code, excluded.name, excluded.grp, excluded.unit, excluded.unit2, excluded.factor, excluded.currency, excluded.balance, false);
  get diagnostics v_changed = row_count;

  create temp table if not exists pg_temp.fiscal_seen (entity text, seq text) on commit drop;
  truncate pg_temp.fiscal_seen;
  insert into pg_temp.fiscal_seen select x->>'entity', x->>'seq' from jsonb_array_elements(p_cards) x;
  delete from fiscal_year_cards c where c.year = p_year
    and not exists (select 1 from pg_temp.fiscal_seen s where s.entity = c.entity and s.seq = c.seq)
    and not exists (select 1 from fiscal_year_link_sides l where l.year = c.year and l.entity = c.entity and l.seq = c.seq);
  get diagnostics v_deleted = row_count;
  update fiscal_year_cards c set missing = true, updated_at = now() where c.year = p_year and not c.missing
    and not exists (select 1 from pg_temp.fiscal_seen s where s.entity = c.entity and s.seq = c.seq);
  select count(*) into v_missing from fiscal_year_cards c where c.year = p_year and c.missing;
  return jsonb_build_object('changed', v_changed, 'deleted', v_deleted, 'linked_missing', v_missing);
end $$;
drop trigger fiscal_link_side_settlement on public.fiscal_year_link_sides;
drop function public.fiscal_link_side_settlement(), public.fiscal_settlements_read(int, int), public.fiscal_settlement_decide(int, int, jsonb, jsonb), public.fiscal_settlements_approve(int, int, jsonb, jsonb),
  public.fiscal_stock_finalize(bigint, boolean), public.accounting_fiscal_stock_publish(int, timestamptz, jsonb, jsonb), public.fiscal_settlement_check_totals(jsonb, jsonb);
drop table public.fiscal_settlements, public.fiscal_settlement_log, public.fiscal_stock_snapshots;
drop function public.fiscal_log_is_permanent();
alter table public.fiscal_year_cards drop column nature, drop column activity;
do $$
declare v_src text;
begin
  select replace(p.prosrc, '''/rpc/accounting_fiscal_stock_publish'', ', '') into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if position('/rpc/accounting_fiscal_stock_publish' in v_src) > 0 then raise exception 'rollback 76: worker guard not restored'; end if;
  execute format('create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '''' as %L', v_src);
end $$;
commit;
