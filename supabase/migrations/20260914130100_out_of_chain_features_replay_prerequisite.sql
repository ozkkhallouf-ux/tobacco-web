-- متطلبات إعادة التشغيل على قاعدة فارغة (٢): ميزات طُبّقت على الإنتاج خارج السلسلة، وتفترض
-- هجرات لاحقة فيها أنها موجودة (وتقارن بعضها ببصمة md5). التفسير الكامل في 20260905170000.
--
-- كل كتلة مشروطة بغياب كائنها ⇒ بلا أي أثر على الإنتاج. لا بيانات ولا أسرار ولا cron. أجسام الدوال
-- والـviews كما سجّلها الإنتاج في `supabase_migrations.schema_migrations` (الإصدار مذكور فوق كل كتلة).
-- مقصود غيابه: `dispatch_web_push_outbox` ومهمتها، لأن عنوان الإنتاج مكتوب فيها ولا مكان له في معاينة.
-- الفحص: scripts/check-migrations-fresh-replay.mjs

-- قائمة الموظفين و is_staff() الحقيقية (الإنتاج: 20260609103416 بلا أي بريد). القائمة فارغة ⇒ is_staff() = false للجميع،
-- كبديل 20260914125959 الذي تحلّ محله هنا.
do $guard$
begin
  if to_regclass('public.staff_allowlist') is not null then
    return;
  end if;
  execute $ddl$
create table if not exists public.staff_allowlist (
  email text primary key,
  added_at timestamptz not null default now(),
  note text
);

alter table public.staff_allowlist enable row level security;
create or replace function public.is_staff()
returns boolean
language sql
stable
security definer
set search_path = public, pg_temp
as $$
  select exists (
    select 1
    from public.staff_allowlist s
    where lower(s.email) = lower(coalesce(
      nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'email',
      ''
    ))
  );
$$;

revoke all on function public.is_staff() from public;
grant execute on function public.is_staff() to authenticated;

drop policy if exists staff_allowlist_select on public.staff_allowlist;
create policy staff_allowlist_select on public.staff_allowlist
  for select to authenticated using (public.is_staff());;
$ddl$;
  raise notice '20260914130100: empty staff_allowlist and real is_staff() created (fresh database).';
end
$guard$;

-- سياسات الموظفين على customer_credit_limits (الإنتاج: 20260609103449).
do $guard$
begin
  if exists (select 1 from pg_policy where polrelid = 'public.customer_credit_limits'::regclass and polname = 'customer_credit_limits_staff_select') then
    return;
  end if;
  execute $ddl$
create policy customer_credit_limits_staff_select on public.customer_credit_limits for select to authenticated using (is_staff());
create policy customer_credit_limits_staff_insert on public.customer_credit_limits for insert to authenticated with check (is_staff());
create policy customer_credit_limits_staff_update on public.customer_credit_limits for update to authenticated using (is_staff()) with check (is_staff());
create policy customer_credit_limits_staff_delete on public.customer_credit_limits for delete to authenticated using (is_staff());
$ddl$;
  raise notice '20260914130100: customer_credit_limits staff policies created (fresh database).';
end
$guard$;

-- سياسات الموظفين على inventory_reports (الإنتاج: 20260609103449).
do $guard$
begin
  if exists (select 1 from pg_policy where polrelid = 'public.inventory_reports'::regclass and polname = 'inventory_reports_staff_select') then
    return;
  end if;
  execute $ddl$
create policy inventory_reports_staff_select on public.inventory_reports for select to authenticated using (is_staff());
create policy inventory_reports_staff_insert on public.inventory_reports for insert to authenticated with check (is_staff());
create policy inventory_reports_staff_update on public.inventory_reports for update to authenticated using (is_staff()) with check (is_staff());
create policy inventory_reports_staff_delete on public.inventory_reports for delete to authenticated using (is_staff());
$ddl$;
  raise notice '20260914130100: inventory_reports staff policies created (fresh database).';
end
$guard$;

-- is_owner (الإنتاج: 20260818182729).
do $guard$
begin
  if to_regprocedure('public.is_owner()') is not null then
    return;
  end if;
  execute $ddl$
create or replace function public.is_owner()
returns boolean
language sql
stable
security invoker
set search_path = public, pg_temp
as $$
  select lower(coalesce(auth.jwt() -> 'app_metadata' ->> 'role', '')) = 'owner';
$$;
revoke all on function public.is_owner() from public, anon;
grant execute on function public.is_owner() to authenticated, service_role;
$ddl$;
  raise notice '20260914130100: is_owner() created (fresh database).';
end
$guard$;

-- كلف المواد (الإنتاج: 20260613094417 بعد تسمية 20260827110325).
do $guard$
begin
  if to_regclass('public.item_costs') is not null then
    return;
  end if;
  execute $ddl$
create table public.item_costs (
  match_key text primary key,
  item_name text,
  avg_cost numeric,
  currency text default 'SYP',
  updated_at timestamptz not null default now(),
  item_guid text
);
create index idx_item_costs_item_guid on public.item_costs (item_guid) where item_guid is not null;
alter table public.item_costs enable row level security;
revoke all on public.item_costs from anon;
grant select, insert, update, delete on public.item_costs to authenticated;
create policy item_costs_select_owner on public.item_costs for select to authenticated using (public.is_owner());
create policy item_costs_insert_owner on public.item_costs for insert to authenticated with check (public.is_owner());
create policy item_costs_update_owner on public.item_costs for update to authenticated using (public.is_owner()) with check (public.is_owner());
create policy item_costs_delete_owner on public.item_costs for delete to authenticated using (public.is_owner());
$ddl$;
  raise notice '20260914130100: item_costs created (fresh database).';
end
$guard$;

-- مغذّي الأسعار (الإنتاج: 20260826082417، 20260826082650). 20260929235655 يقارن تعريفهما ببصمة ثم يغلق قراءة anon.
do $guard$
begin
  if to_regclass('public.approved_price_sync_feed') is not null
     or to_regclass('public.available_price_sync_feed') is not null then
    return;
  end if;
  execute $ddl$
create view public.approved_price_sync_feed as
select
  item_key,
  item_name,
  sale_price,
  unit1_price,
  unit1_name,
  unit2_name,
  unit2_factor,
  unit2_price,
  ((price_payload -> 'retail'::text) ->> 'price'::text)::numeric as retail_carton_usd,
  updated_at,
  notes as bulletin_note
from approved_price_items;
revoke all on public.approved_price_sync_feed from anon, authenticated;

create view public.available_price_sync_feed as
select
  feed.*,
  prices.stock_qty,
  prices.stock_status,
  prices.source_synced_at
from public.approved_price_sync_feed as feed
join public.approved_price_items as prices
  on prices.item_key = feed.item_key
where coalesce(prices.stock_qty, 0) > 0;;
grant select on public.available_price_sync_feed to anon, authenticated;
$ddl$;
  raise notice '20260914130100: price feed views created (fresh database).';
end
$guard$;

-- تقارير مخزون المستودعات (الإنتاج: 20260805123911).
do $guard$
begin
  if to_regclass('public.ameen_warehouse_stock_reports') is not null then
    return;
  end if;
  execute $ddl$
create table if not exists public.ameen_warehouse_stock_reports (
  id uuid default gen_random_uuid() primary key,
  report_date date not null default current_date,
  summary jsonb not null default '{}'::jsonb,
  items jsonb not null default '[]'::jsonb,
  created_by uuid not null default auth.uid() references auth.users(id),
  created_at timestamptz not null default now()
);

comment on table ameen_warehouse_stock_reports is 'تقرير مخزون مستودع حقيقي واحد بالأمين (dbo.st000) — تقرير مستقل لكل مستودع، كتابة فقط لحساب المزامنة الموثوق، قراءة لكل موظف مسجَّل. لا علاقة بجدول inventory_reports العام.';
comment on column ameen_warehouse_stock_reports.summary is 'ملخص التقرير: warehouseKey (GUID المستودع بالأمين)، warehouseName، item_count، generated_at.';
comment on column ameen_warehouse_stock_reports.items is 'مصفوفة أصناف المستودع: {itemKey, itemGuid, itemNumber, itemName, unitName, qty}.';
comment on column ameen_warehouse_stock_reports.created_by is 'يُختم تلقائياً بـauth.uid() الخاص بالجلسة الكاتبة عند الإدراج، وتتحقق سياسة INSERT أن هذه القيمة تطابق auth.uid() فعلاً وأن الكاتب هو حساب المزامنة الموثوق — يمنع NULL وانتحال هوية أي حساب آخر.';

create index if not exists ameen_warehouse_stock_reports_created_at_idx
  on ameen_warehouse_stock_reports (created_at desc);

alter table ameen_warehouse_stock_reports enable row level security;
revoke all on table public.ameen_warehouse_stock_reports from public, anon, authenticated;
grant select, insert, delete on table public.ameen_warehouse_stock_reports to authenticated;
drop policy if exists "authenticated can select ameen_warehouse_stock_reports" on ameen_warehouse_stock_reports;
create policy "authenticated can select ameen_warehouse_stock_reports"
  on ameen_warehouse_stock_reports for select
  to authenticated
  using (public.is_staff());
create or replace function public.ameen_warehouse_stock_reports_is_sync_writer()
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select auth.uid() = '9724dbe4-ecb0-49f7-a6b4-12f7f73c68f3'::uuid;
$$;

comment on function public.ameen_warehouse_stock_reports_is_sync_writer() is 'يطابق UUID حساب المزامنة الموثوق المستعمل في tools/push-ameen-warehouse-stock.ps1.';

revoke execute on function public.ameen_warehouse_stock_reports_is_sync_writer() from public, anon;
grant execute on function public.ameen_warehouse_stock_reports_is_sync_writer() to authenticated;
drop policy if exists "sync writer can insert ameen_warehouse_stock_reports" on ameen_warehouse_stock_reports;
create policy "sync writer can insert ameen_warehouse_stock_reports"
  on ameen_warehouse_stock_reports for insert
  to authenticated
  with check (
    public.ameen_warehouse_stock_reports_is_sync_writer()
    and created_by = auth.uid()
  );
drop policy if exists "sync writer can delete ameen_warehouse_stock_reports" on public.ameen_warehouse_stock_reports;
create policy "sync writer can delete ameen_warehouse_stock_reports"
  on public.ameen_warehouse_stock_reports for delete
  to authenticated
  using (public.ameen_warehouse_stock_reports_is_sync_writer());
--    (اختياري — لا تُقرأ بعد الآن من هذا المصدر بعد تطبيق هذا الملف والتغييرات المرتبطة).;
$ddl$;
  raise notice '20260914130100: ameen_warehouse_stock_reports created (fresh database).';
end
$guard$;

-- جلسات الجرد الشهري: الجدول وحده (الإنتاج: 20260805124027)؛ RLS بلا سياسات = مغلق. بقية الميزة في
-- supabase/inventory-reconciliation-table.sql.
do $guard$
begin
  if to_regclass('public.inventory_recon_sessions') is not null then
    return;
  end if;
  execute $ddl$
create table if not exists public.inventory_recon_sessions (
  id             uuid          default gen_random_uuid() primary key,
  session_date   date          not null default current_date,
  session_month  date          not null,
  warehouse_key  text          not null,
  warehouse_name text          not null,
  status         text          not null default 'draft' check (status in ('draft', 'reviewed', 'approved')),
  idempotency_key text         not null,
  source_report_id   uuid      references public.ameen_warehouse_stock_reports(id) on delete set null,
  source_report_date timestamptz,
  notes          text,
  created_by     uuid          references auth.users(id) on delete set null,
  created_at     timestamptz   default now(),
  updated_at     timestamptz   default now(),
  reviewed_at    timestamptz,
  reviewed_by    uuid          references auth.users(id) on delete set null,
  approved_at    timestamptz,
  approved_by    uuid          references auth.users(id) on delete set null,
  unique (created_by, idempotency_key)
);
alter table public.inventory_recon_sessions enable row level security;
revoke all on public.inventory_recon_sessions from anon, authenticated;
$ddl$;
  raise notice '20260914130100: inventory_recon_sessions table created (fresh database).';
end
$guard$;

-- إعدادات البوت: جدول فارغ (الإنتاج: 20260703062503 بلا معرّف محادثة المالك).
do $guard$
begin
  if to_regclass('public.bot_config') is not null then
    return;
  end if;
  execute $ddl$
create table public.bot_config (
  key text primary key,
  value text,
  updated_at timestamptz not null default now()
);
alter table public.bot_config enable row level security;
$ddl$;
  raise notice '20260914130100: empty bot_config created (fresh database).';
end
$guard$;

-- app_secrets فارغ (الإنتاج: 20260616213821 بلا نسخ الأسرار من Vault).
do $guard$
begin
  if to_regclass('public.app_secrets') is not null then
    return;
  end if;
  execute $ddl$
create table if not exists public.app_secrets (
  name  text primary key,
  value text not null
);
alter table public.app_secrets enable row level security;
$ddl$;
  raise notice '20260914130100: empty app_secrets created (fresh database).';
end
$guard$;

-- المُرسِل الداخلي إلى telegram_outbox (الإنتاج: 20260826060715).
do $guard$
begin
  if to_regprocedure('private.notify_telegram_dispatch(text,text,text,integer,jsonb)') is not null then
    return;
  end if;
  execute $ddl$
create schema if not exists private;
alter table public.telegram_outbox add column if not exists reply_markup jsonb;
create or replace function private.notify_telegram_dispatch(
  p_event_type text,
  p_message text,
  p_dedupe_key text default null::text,
  p_dedupe_minutes integer default 60,
  p_reply_markup jsonb default null::jsonb
)
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
begin
  if p_message is null or length(trim(p_message)) = 0 then return; end if;
  if p_dedupe_key is not null and exists (
    select 1 from public.telegram_outbox
    where dedupe_key = p_dedupe_key
      and created_at > now() - make_interval(mins => greatest(p_dedupe_minutes, 1))
  ) then
    return;
  end if;
  insert into public.telegram_outbox (event_type, message, dedupe_key, reply_markup)
  values (p_event_type, left(p_message, 3900), p_dedupe_key, p_reply_markup);
end;
$function$;

revoke all on function private.notify_telegram_dispatch(text, text, text, integer, jsonb) from public, anon, authenticated;
grant execute on function private.notify_telegram_dispatch(text, text, text, integer, jsonb) to service_role;
$ddl$;
  raise notice '20260914130100: private.notify_telegram_dispatch created (fresh database).';
end
$guard$;

-- Web Push: الجدولان ومرآة تيليغرام (الإنتاج: 20260817050839). 20261024224715 يقارن جسم المرآة ببصمة.
do $guard$
begin
  if to_regclass('public.web_push_outbox') is not null then
    return;
  end if;
  execute $ddl$
create table if not exists public.web_push_subscriptions (
  id bigint generated always as identity primary key,
  user_id uuid not null references auth.users(id) on delete cascade,
  endpoint text not null unique,
  p256dh text not null,
  auth_key text not null,
  user_agent text,
  enabled boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  last_success_at timestamptz,
  last_error text
);
alter table public.web_push_subscriptions enable row level security;
create policy "web_push_select_own" on public.web_push_subscriptions for select to authenticated using ((select auth.uid()) = user_id);
create policy "web_push_insert_own" on public.web_push_subscriptions for insert to authenticated with check ((select auth.uid()) = user_id);
create policy "web_push_update_own" on public.web_push_subscriptions for update to authenticated using ((select auth.uid()) = user_id) with check ((select auth.uid()) = user_id);
create policy "web_push_delete_own" on public.web_push_subscriptions for delete to authenticated using ((select auth.uid()) = user_id);

create table if not exists public.web_push_outbox (
  id bigint generated always as identity primary key,
  event_type text not null,
  title text not null,
  body text not null,
  tag text,
  navigate text not null default '/?route=overview',
  status text not null default 'pending' check (status in ('pending','sent','failed')),
  attempts int not null default 0,
  created_at timestamptz not null default now(),
  sent_at timestamptz,
  last_error text
);
create index if not exists web_push_outbox_pending_idx on public.web_push_outbox(status, created_at);
alter table public.web_push_outbox enable row level security;

create or replace function public.mirror_telegram_to_web_push()
returns trigger language plpgsql security definer set search_path = public
as $$
declare first_line text; rest text;
begin
  if not (
    new.event_type = 'payment' or new.event_type like 'stock_%' or new.event_type like 'credit_%'
    or new.event_type like '%limit%' or new.event_type like 'inventory%'
    or new.event_type like 'sync_%' or new.event_type like 'daily_%'
  ) then return new; end if;
  first_line := split_part(new.message, chr(10), 1);
  rest := regexp_replace(new.message, '^[^' || chr(10) || ']*' || chr(10) || '?', '');
  if rest = '' then rest := first_line; end if;
  insert into public.web_push_outbox(event_type,title,body,tag)
  values(new.event_type,left(first_line,120),left(rest,1200),left(new.event_type,80));
  return new;
end; $$;
revoke all on function public.mirror_telegram_to_web_push() from public, anon, authenticated;
drop trigger if exists trg_mirror_telegram_to_web_push on public.telegram_outbox;
create trigger trg_mirror_telegram_to_web_push after insert on public.telegram_outbox for each row execute function public.mirror_telegram_to_web_push();
$ddl$;
  raise notice '20260914130100: web push tables created (fresh database).';
end
$guard$;

-- لقطة أصناف الأمين (الإنتاج: 20260807002300، 20260818001127).
do $guard$
begin
  if to_regclass('public.ameen_item_snapshot') is not null then
    return;
  end if;
  execute $ddl$
create table if not exists public.ameen_item_snapshot (
  id uuid default gen_random_uuid() primary key,
  item_key text not null,
  item_guid text,
  item_number text,
  item_name text not null default '',
  unit1_name text default '',
  unit2_name text default '',
  unit2_factor numeric(12,4) default 1,
  stock_unit1 numeric(15,3) default 0,
  stock_unit2 numeric(15,3) default 0,
  last_purchase_price numeric(15,4),
  last_purchase_currency text,
  last_purchase_date date,
  last_purchase_unit text,
  average_cost numeric(15,4),
  average_cost_currency text,
  average_cost_basis text default '',
  last_supplier_name text,
  last_supplier_guid text,
  units_sold_30d numeric(15,3),
  movement_rank int,
  generated_at timestamptz not null default now()
);
create unique index if not exists idx_ameen_item_snapshot_item_key on public.ameen_item_snapshot(item_key);
create index if not exists idx_ameen_item_snapshot_movement_rank on public.ameen_item_snapshot(movement_rank);
alter table public.ameen_item_snapshot enable row level security;
revoke all on public.ameen_item_snapshot from anon;
grant select on public.ameen_item_snapshot to authenticated;
drop policy if exists "authenticated can select ameen_item_snapshot" on public.ameen_item_snapshot;
create policy "authenticated can select ameen_item_snapshot" on public.ameen_item_snapshot for select to authenticated using (true);

create or replace function public.ameen_item_snapshot_is_sync_writer()
returns boolean
language sql
stable
security invoker
set search_path = ''
as $$
  select (select auth.uid()) = '9724dbe4-ecb0-49f7-a6b4-12f7f73c68f3'::uuid;
$$;

revoke all on function public.ameen_item_snapshot_is_sync_writer()
  from public, anon, service_role;
grant execute on function public.ameen_item_snapshot_is_sync_writer()
  to authenticated;
drop policy if exists "authenticated can insert ameen_item_snapshot"
  on public.ameen_item_snapshot;
drop policy if exists "authenticated can delete ameen_item_snapshot"
  on public.ameen_item_snapshot;
drop policy if exists "sync writer can insert ameen_item_snapshot"
  on public.ameen_item_snapshot;
drop policy if exists "sync writer can delete ameen_item_snapshot"
  on public.ameen_item_snapshot;

create policy "sync writer can insert ameen_item_snapshot"
  on public.ameen_item_snapshot
  for insert to authenticated
  with check ((select public.ameen_item_snapshot_is_sync_writer()));

create policy "sync writer can delete ameen_item_snapshot"
  on public.ameen_item_snapshot
  for delete to authenticated
  using ((select public.ameen_item_snapshot_is_sync_writer()));
$ddl$;
  raise notice '20260914130100: ameen_item_snapshot created (fresh database).';
end
$guard$;

-- عروض الموردين (الإنتاج: 20260807004535).
do $guard$
begin
  if to_regclass('public.supplier_item_offers') is not null then
    return;
  end if;
  execute $ddl$
create table if not exists public.supplier_item_offers (
  id uuid primary key default gen_random_uuid(), supplier_key text not null, supplier_name text not null, item_key text not null, item_name text not null default '', unit_name text not null default '', price numeric(15,4) not null check (price >= 0), currency text not null default 'USD', payment_terms_days int not null default 0 check (payment_terms_days >= 0), min_qty numeric(15,3) not null default 0, available_qty numeric(15,3), is_active boolean not null default true, quoted_at timestamptz not null default now(), notes text, unique (supplier_key, item_key, unit_name, currency));
create index if not exists idx_supplier_item_offers_item on public.supplier_item_offers (item_key, is_active, price);
alter table public.supplier_item_offers enable row level security;
revoke all on public.supplier_item_offers from anon;
grant select on public.supplier_item_offers to authenticated;
drop policy if exists supplier_item_offers_read on public.supplier_item_offers;
create policy supplier_item_offers_read on public.supplier_item_offers for select to authenticated using (true);

-- الـview فوقه (الإنتاج: 20260807004603).
create view public.v_item_supplier_comparison with (security_invoker = true) as
select item_key, max(item_name) as item_name, currency,
       min(price) filter (where is_active) as best_price,
       count(*) filter (where is_active) as active_supplier_count
from public.supplier_item_offers
group by item_key, currency;
grant select on public.v_item_supplier_comparison to authenticated;
$ddl$;
  raise notice '20260914130100: supplier_item_offers created (fresh database).';
end
$guard$;

-- التأكيد التلقائي القديم (الإنتاج: 20260609120617): 20261025102151 يقارنه ببصمة ثم يزيله.
do $guard$
begin
  if to_regprocedure('public.auto_confirm_new_user()') is not null then
    return;
  end if;
  execute $ddl$
create or replace function public.auto_confirm_new_user()
returns trigger
language plpgsql
security definer
set search_path = auth, public, pg_temp
as $$
begin
  if new.email_confirmed_at is null then
    new.email_confirmed_at := now();
  end if;
  return new;
end;
$$;

drop trigger if exists auto_confirm_new_user_trg on auth.users;
create trigger auto_confirm_new_user_trg
  before insert on auth.users
  for each row
  execute function public.auto_confirm_new_user();;
$ddl$;
  raise notice '20260914130100: legacy auto-confirm trigger created; 20261025102151 removes it (fresh database).';
end
$guard$;
