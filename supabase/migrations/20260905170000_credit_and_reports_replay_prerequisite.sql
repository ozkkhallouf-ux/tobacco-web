-- متطلبات إعادة التشغيل على قاعدة فارغة (١): حدود الائتمان، تقارير الأمين، وأسطر المبيعات.
--
-- العطل: `supabase/migrations/` لم تكن يوماً تاريخاً كاملاً. جداول الأساس أُنشئت من لوحة Supabase
-- أو من ملفات خارج السلسلة، فأي قاعدة تُبنى من الهجرات وحدها (فرع Supabase Preview، reset محلي)
-- تتوقف عند 20260905170644: `public.customer_credit_limits` يُعدَّل ولا يُنشئه أي ملف.
--
-- كل كتلة مشروطة بغياب جدولها، فعلى الإنتاج (حيث كلها موجودة) الملف بلا أي أثر: لا DDL ولا
-- صلاحية ولا بيانات. لا يُطبَّق على الإنتاج ولا يُسجَّل فيه. الأعمدة والقيود مأخوذة من كتالوج الإنتاج
-- بحالتها قبل 20260905170644. RLS مفعّل بلا سياسات للموظفين هنا لأن `is_staff()` لا توجد بعد في
-- السلسلة (رفض افتراضي)؛ السياسات تُضاف في 20260914130100.
-- الفحص: scripts/check-migrations-fresh-replay.mjs

do $guard$
begin
  if to_regclass('public.customer_credit_limits') is not null then
    return;
  end if;
  execute $ddl$
create table public.customer_credit_limits (
  id uuid primary key default gen_random_uuid(),
  customer_key text not null,
  customer_name text not null default '',
  credit_limit numeric(18,3) not null default 0 check (credit_limit >= 0),
  notes text not null default '',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users(id),
  constraint customer_credit_limits_customer_key_key unique (customer_key)
);
create index customer_credit_limits_customer_key_idx on public.customer_credit_limits (customer_key);
create index customer_credit_limits_updated_at_idx on public.customer_credit_limits (updated_at desc);
create index idx_customer_credit_limits_updated_by on public.customer_credit_limits (updated_by);
alter table public.customer_credit_limits enable row level security;
revoke all on public.customer_credit_limits from anon;
$ddl$;
  raise notice '20260905170000: customer_credit_limits baseline created (fresh database).';
end
$guard$;

do $guard$
begin
  if to_regclass('public.inventory_reports') is not null then
    return;
  end if;
  execute $ddl$
create table public.inventory_reports (
  id uuid primary key default gen_random_uuid(),
  report_date date not null default current_date,
  source text not null default 'ameen_excel',
  summary jsonb not null default '{}'::jsonb,
  items jsonb not null default '[]'::jsonb,
  created_by uuid not null references auth.users(id) on delete restrict,
  created_at timestamptz not null default now()
);
create index inventory_reports_created_at_idx on public.inventory_reports (created_at desc);
create index inventory_reports_report_date_idx on public.inventory_reports (report_date desc);
create index idx_inventory_reports_created_by on public.inventory_reports (created_by);
create unique index inventory_reports_ameen_daily_profit_date_uidx
  on public.inventory_reports (report_date) where source = 'ameen_daily_profit';
alter table public.inventory_reports enable row level security;
revoke all on public.inventory_reports from anon;
$ddl$;
  raise notice '20260905170000: inventory_reports baseline created (fresh database).';
end
$guard$;

do $guard$
begin
  if to_regclass('public.sales_line_items') is not null then
    return;
  end if;
  execute $ddl$
create table public.sales_line_items (
  id bigserial primary key,
  bill_no text not null,
  bill_type text not null,
  sale_date date not null,
  item_key text,
  item_name text not null,
  qty numeric not null default 0,
  unit_price numeric not null default 0,
  line_total numeric not null default 0,
  unit_cost numeric,
  net_profit numeric,
  customer_name text,
  created_at timestamptz default now(),
  unit2_name text,
  unit2_factor numeric,
  source_key uuid
);
create index idx_sales_line_items_date on public.sales_line_items (sale_date desc);
create index idx_sales_line_items_item_name on public.sales_line_items (item_name);
create index idx_sales_line_items_created_at on public.sales_line_items (created_at desc);
create unique index sales_line_items_source_key_unique
  on public.sales_line_items (source_key) where source_key is not null;
alter table public.sales_line_items enable row level security;
revoke all on public.sales_line_items from public, anon, authenticated;
grant select, insert, delete on public.sales_line_items to authenticated;
revoke all on sequence public.sales_line_items_id_seq from public, anon, authenticated;
grant usage on sequence public.sales_line_items_id_seq to authenticated;

create function public.sales_line_items_is_sync_writer()
returns boolean language sql stable security invoker set search_path = ''
as $$
  select (select auth.uid()) = '9724dbe4-ecb0-49f7-a6b4-12f7f73c68f3'::uuid;
$$;
revoke all on function public.sales_line_items_is_sync_writer() from public, anon, service_role;
grant execute on function public.sales_line_items_is_sync_writer() to authenticated;

create policy "authenticated can select sales_line_items" on public.sales_line_items
  for select to authenticated using (true);
create policy "sync writer can insert sales_line_items" on public.sales_line_items
  for insert to authenticated with check ((select public.sales_line_items_is_sync_writer()));
create policy "sync writer can delete sales_line_items" on public.sales_line_items
  for delete to authenticated using ((select public.sales_line_items_is_sync_writer()));
$ddl$;
  raise notice '20260905170000: sales_line_items baseline created (fresh database).';
end
$guard$;
