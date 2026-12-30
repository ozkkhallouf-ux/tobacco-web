-- تراجع الهجرة 75. يحذف ربط السنوات وسجله وحدهما؛ لا يمسّ أي جدول قائم. يرفض إن وُجد ربط معتمد (صدّره أولاً ثم احذفه بقرار المالك).
begin;
do $$ begin
  if exists (select 1 from public.fiscal_year_links) then raise exception 'rollback 75 guard: approved links exist; export them first'; end if;
end $$;
drop function public.fiscal_links_read(int, int), public.fiscal_link_approve(text, int, int, text[], text[], boolean), public.fiscal_link_remove(uuid);
drop function public.accounting_fiscal_cards_publish(int, jsonb), public.accounting_fiscal_links_approved();
do $$
declare v_src text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  v_src := replace(v_src, ',' || chr(10) || '      ''/rpc/accounting_fiscal_cards_publish'', ''/rpc/accounting_fiscal_links_approved''', '');
  if position('/rpc/accounting_fiscal_' in v_src) > 0 then raise exception 'rollback 75: worker guard not restored'; end if;
  execute format('create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '''' as %L', v_src);
end $$;
drop table public.fiscal_year_link_log, public.fiscal_year_link_sides, public.fiscal_year_links, public.fiscal_year_cards, public.fiscal_years;
commit;
