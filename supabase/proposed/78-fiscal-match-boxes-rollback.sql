-- تراجع الهجرة 78. مقترحات الصناديق والمستودعات للعرض وحده فتُحذف؛ الربط المعتمد لا يُمس.
begin;
do $$ begin
  if to_regclass('public.fiscal_match_proposals') is null then raise exception 'rollback 78 guard: migration 77 missing'; end if;
end $$;
delete from public.fiscal_match_proposals where entity in ('cashbox', 'store');
alter table public.fiscal_match_proposals drop constraint fiscal_match_proposals_entity_check;
alter table public.fiscal_match_proposals add constraint fiscal_match_proposals_entity_check check (entity in ('item', 'party', 'account'));
commit;
