-- Migration 66: سجل متابعة المناقلات لبوت المستودعات «OZK STOCK».
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك، قبل نشر نسخة stock-bot التي تكتب فيه.
--
-- جدول جديد واحد لا يقرأه ولا يكتبه إلا الدالة stock-bot (service_role). ورقة متابعة: لا يغيّر أي مخزون ولا قيد محاسبي، ولا يمس أي
-- جدول قائم. لا صلاحية حذف: الملغاة تبقى بحالتها. id هو رقم المناقلة الظاهر للموظفين. التراجع: 66-stock-bot-transfers-rollback.sql.

begin;

do $$
begin
  if to_regclass('public.stock_bot_transfers') is not null then raise exception 'migration 66 guard: already applied'; end if;
end $$;

create table public.stock_bot_transfers (
  id bigint generated always as identity primary key,
  chat_id bigint not null,
  source_message_id bigint not null,
  from_key text not null check (from_key in ('main', 'reserve', 'center')),
  to_key text not null check (to_key in ('main', 'reserve', 'center')),
  lines jsonb not null check (jsonb_typeof(lines) = 'array' and jsonb_array_length(lines) between 1 and 25),
  notes text,
  status text not null default 'draft' check (status in ('draft', 'pending', 'recorded', 'cancelled')),
  sender_id bigint not null,
  sender_name text not null,
  -- من فعل ماذا ومتى: [{ action, by, by_id, at }]
  events jsonb not null default '[]'::jsonb check (jsonb_typeof(events) = 'array'),
  -- يزيد مع كل تعديل؛ ضغطتان متزامنتان على الأزرار تنجح إحداهما وحدها.
  rev integer not null default 0,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  check (from_key <> to_key),
  unique (chat_id, source_message_id)
);
create index stock_bot_transfers_open_idx on public.stock_bot_transfers (id) where status in ('draft', 'pending');

alter table public.stock_bot_transfers enable row level security;
revoke all on table public.stock_bot_transfers from public, anon, authenticated, service_role;
grant select, insert, update on table public.stock_bot_transfers to service_role;

commit;
