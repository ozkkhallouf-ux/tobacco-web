-- تراجع الهجرة 75. يحذف ربط السنوات وسجله وحدهما؛ لا يمسّ أي جدول قائم. يرفض إن وُجد ربط معتمد (صدّره أولاً ثم احذفه بقرار المالك).
begin;
do $$ begin
  if exists (select 1 from public.fiscal_year_links) then raise exception 'rollback 75 guard: approved links exist; export them first'; end if;
end $$;
drop function public.fiscal_links_read(int, int), public.fiscal_link_approve(text, int, int, text[], text[], boolean), public.fiscal_link_remove(uuid);
drop table public.fiscal_year_link_log, public.fiscal_year_link_sides, public.fiscal_year_links, public.fiscal_year_cards, public.fiscal_years;
commit;
