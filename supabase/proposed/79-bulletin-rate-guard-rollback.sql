-- عودة الهجرة 79. لا تُطبَّق إلا بموافقة عمر. السعر المحفوظ لا يتغيّر.
begin;
do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20270101170000') then
    raise exception 'migration 79 rollback guard: version 20270101170000 is not registered';
  end if;
end $$;
drop trigger bulletin_rate_guard on public.bulletin_exchange_rate;
drop function private.bulletin_rate_guard();
drop function public.bulletin_rate_redenominate(numeric, numeric);
delete from supabase_migrations.schema_migrations where version = '20270101170000';
commit;
