-- Migration 78: مقترحات المطابقة تقبل الصناديق والمستودعات. قيد واحد؛ لا دالة ولا ربط يتغيّر، ولا كتابة في الإداري.
-- الاعتماد يبقى عبر fiscal_link_approve بشروطها: عملة واحدة، والإقفال = الافتتاحي. التراجع: 78-fiscal-match-boxes-rollback.sql.
begin;
do $$ begin
  if to_regclass('public.fiscal_match_proposals') is null then raise exception 'migration 78 guard: migration 77 missing'; end if;
end $$;
alter table public.fiscal_match_proposals drop constraint fiscal_match_proposals_entity_check;
alter table public.fiscal_match_proposals add constraint fiscal_match_proposals_entity_check check (entity in ('item', 'party', 'account', 'cashbox', 'store'));
commit;
