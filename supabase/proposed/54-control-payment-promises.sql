-- Migration 54: منظومة الرقابة — تعهدات السداد والتحصيل (المشروع 3).
-- الحالة: **مقترح، غير مطبَّق**. يتطلب 52 مطبّقة (53 اختيارية). التطبيق بأمر منفصل من المالك فقط.
-- اختباره: scripts/check-control-sql.mjs على Postgres مؤقت معزول (بلا بيانات إنتاج).
--
-- ما ينشئه:
--   control_parties               لقطة حسابات الزبائن/الموردين من الإداري (المعرّف، الاسم، عملة الحساب، الرصيد) — للقراءة
--                                 فقط؛ يكتبها العامل. تخدم اختيار الزبون (م3) والذمم (م4) والربحية (م5).
--   control_receipts              سندات القبض الفعلية من وحدة سندات الإداري (لا تعديل محاسبي؛ نسخة رقابية).
--   control_promises              رأس التعهد (الزبون، العملة، المسؤول، الملاحظة). التعهد ليس قبضاً ولا يمسّ أي رصيد.
--   control_promise_installments  الأقساط: الموعد والمبلغ ثابتان؛ الحالة active → cancelled | rescheduled مرة واحدة.
--                                 إعادة الجدولة = قسط جديد، والقديم يبقى بموعده السابق.
--   control_promise_events        سجل الاتصالات والملاحظات والقرارات. append-only.
--   دوال المالك: control_promise_create / _reschedule / _cancel / _note / control_promises_data / control_parties_list
--   دوال العامل (عبر control_ingest_batch): parties, receipts, receipts_scope, promises_pull, promise_alerts
--
-- الحالة (مدفوع/جزئي/متأخر/غير ملتزم...) تُحسب بمحرك واحد src/control-collections.js من الأقساط والسندات، لا تُخزَّن.
-- ما لا يمسّه: أرصدة الزبائن، customer_credit_limits، الحد الذكي، الإداري، الأمين.
-- العودة: 54-control-payment-promises-rollback.sql.

begin;

do $$
begin
  if not exists (select 1 from supabase_migrations.schema_migrations where version = '20261217120000') then
    raise exception 'migration 54 guard: migration 52 (20261217120000) must be applied first';
  end if;
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261217140000') then
    raise exception 'migration 54 guard: version 20261217140000 already registered';
  end if;
  if to_regclass('public.control_promises') is not null then
    raise exception 'migration 54 guard: control_promises already exists';
  end if;
end $$;

create table public.control_parties (
  party_id text primary key check (length(party_id) between 1 and 40),
  code text,
  name text not null,
  kind text not null check (kind in ('customer','supplier')),
  account_currency text check (account_currency in ('USD','SYP')),
  balance_usd numeric,
  balance_native numeric,
  observed_at timestamptz not null
);
alter table public.control_parties enable row level security;
create policy control_parties_owner_read on public.control_parties for select to authenticated using (public.is_owner());

create table public.control_receipts (
  receipt_key text primary key check (length(receipt_key) between 3 and 120),
  voucher_key text not null,
  voucher_no text,
  party_id text not null,
  party_name text,
  receipt_date date not null,
  currency text not null check (currency in ('USD','SYP')),
  amount numeric not null,
  amount_usd numeric,
  posted boolean not null default true,
  status text not null default 'active' check (status in ('active','gone')),
  first_seen_at timestamptz not null,
  last_seen_at timestamptz not null,
  gone_at timestamptz
);
create index control_receipts_party_idx on public.control_receipts (party_id, currency, receipt_date);
alter table public.control_receipts enable row level security;
create policy control_receipts_owner_read on public.control_receipts for select to authenticated using (public.is_owner());
create function public.control_no_delete()
returns trigger language plpgsql set search_path = '' as $$
begin
  raise exception 'control_record_immutable: DELETE on % is not allowed', tg_table_name using errcode = '42501';
end; $$;
create trigger control_receipts_no_delete before delete on public.control_receipts for each row execute function public.control_no_delete();
create trigger control_receipts_no_truncate before truncate on public.control_receipts for each statement execute function public.control_forbid_mutation();

create table public.control_promises (
  id bigserial primary key,
  party_id text not null check (length(party_id) between 1 and 40),
  party_name text not null,
  currency text not null check (currency in ('USD','SYP')),
  responsible text check (responsible is null or length(responsible) <= 120),
  note text not null default '' check (length(note) <= 2000),
  created_by uuid not null,
  created_at timestamptz not null default now()
);
create index control_promises_party_idx on public.control_promises (party_id);
alter table public.control_promises enable row level security;
create policy control_promises_owner_read on public.control_promises for select to authenticated using (public.is_owner());
create trigger control_promises_immutable before update or delete on public.control_promises for each row execute function public.control_forbid_mutation();
create trigger control_promises_no_truncate before truncate on public.control_promises for each statement execute function public.control_forbid_mutation();

create table public.control_promise_installments (
  id bigserial primary key,
  promise_id bigint not null references public.control_promises (id),
  due_date date not null,
  amount numeric not null check (amount > 0),
  state text not null default 'active' check (state in ('active','cancelled','rescheduled')),
  rescheduled_to bigint references public.control_promise_installments (id),
  rescheduled_from bigint references public.control_promise_installments (id),
  created_at timestamptz not null default now(),
  state_changed_at timestamptz
);
create index control_promise_installments_promise_idx on public.control_promise_installments (promise_id);
alter table public.control_promise_installments enable row level security;
create policy control_promise_installments_owner_read on public.control_promise_installments for select to authenticated using (public.is_owner());
-- الموعد والمبلغ لا يتغيّران أبداً؛ الحالة تنتقل من active مرة واحدة فقط.
create function public.control_installment_guard()
returns trigger language plpgsql set search_path = '' as $$
begin
  if tg_op = 'DELETE' then raise exception 'control_record_immutable: DELETE on control_promise_installments is not allowed' using errcode = '42501'; end if;
  if old.state <> 'active' or new.state = 'active'
     or (to_jsonb(new) - 'state' - 'rescheduled_to' - 'state_changed_at') is distinct from (to_jsonb(old) - 'state' - 'rescheduled_to' - 'state_changed_at') then
    raise exception 'control_record_immutable: installment can only leave the active state once' using errcode = '42501';
  end if;
  return new;
end; $$;
create trigger control_installment_guard before update or delete on public.control_promise_installments for each row execute function public.control_installment_guard();
create trigger control_installments_no_truncate before truncate on public.control_promise_installments for each statement execute function public.control_forbid_mutation();

create table public.control_promise_events (
  id bigserial primary key,
  promise_id bigint not null references public.control_promises (id),
  installment_id bigint references public.control_promise_installments (id),
  kind text not null check (kind in ('created','contact','note','rescheduled','cancelled')),
  outcome text check (outcome in ('reached','no_answer','promised_again','refused','paid_claimed','other')),
  note text not null default '' check (length(note) <= 2000),
  created_by uuid not null,
  created_at timestamptz not null default now()
);
create index control_promise_events_promise_idx on public.control_promise_events (promise_id, created_at desc);
alter table public.control_promise_events enable row level security;
create policy control_promise_events_owner_read on public.control_promise_events for select to authenticated using (public.is_owner());
create trigger control_promise_events_immutable before update or delete on public.control_promise_events for each row execute function public.control_forbid_mutation();
create trigger control_promise_events_no_truncate before truncate on public.control_promise_events for each statement execute function public.control_forbid_mutation();

-- ---------------------------------------------------------------------------
-- العامل.
-- ---------------------------------------------------------------------------
create function public.control_ingest_parties(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare p jsonb; v_at timestamptz := (p_batch ->> 'observedAt')::timestamptz; n integer := 0;
begin
  if v_at is null or jsonb_typeof(p_batch -> 'parties') is distinct from 'array' or jsonb_array_length(p_batch -> 'parties') > 500 then
    raise exception 'bad_batch: observedAt and parties[] (≤500) required' using errcode = '22023';
  end if;
  for p in select * from jsonb_array_elements(p_batch -> 'parties') loop
    insert into public.control_parties as t (party_id, code, name, kind, account_currency, balance_usd, balance_native, observed_at)
    values (p ->> 'partyId', p ->> 'code', coalesce(nullif(p ->> 'name', ''), p ->> 'partyId'), p ->> 'kind', nullif(p ->> 'accountCurrency', ''),
            nullif(p ->> 'balanceUsd', '')::numeric, nullif(p ->> 'balanceNative', '')::numeric, v_at)
    on conflict (party_id) do update set code = excluded.code, name = excluded.name, kind = excluded.kind,
      account_currency = excluded.account_currency, balance_usd = excluded.balance_usd, balance_native = excluded.balance_native,
      observed_at = excluded.observed_at
    where t.observed_at <= excluded.observed_at;
    n := n + 1;
  end loop;
  return jsonb_build_object('upserted', n);
end; $$;

create function public.control_ingest_receipts(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare r jsonb; v_at timestamptz := (p_batch ->> 'observedAt')::timestamptz; n_in integer := 0; n_up integer := 0; v_new boolean;
begin
  if v_at is null or jsonb_typeof(p_batch -> 'receipts') is distinct from 'array' or jsonb_array_length(p_batch -> 'receipts') > 500 then
    raise exception 'bad_batch: observedAt and receipts[] (≤500) required' using errcode = '22023';
  end if;
  for r in select * from jsonb_array_elements(p_batch -> 'receipts') loop
    insert into public.control_receipts as t (receipt_key, voucher_key, voucher_no, party_id, party_name, receipt_date, currency, amount, amount_usd, posted, first_seen_at, last_seen_at)
    values (r ->> 'receiptKey', r ->> 'voucherKey', r ->> 'voucherNo', r ->> 'partyId', r ->> 'partyName', (r ->> 'date')::date,
            r ->> 'currency', (r ->> 'amount')::numeric, nullif(r ->> 'amountUsd', '')::numeric, coalesce((r ->> 'posted')::boolean, true), v_at, v_at)
    on conflict (receipt_key) do update set party_id = excluded.party_id, party_name = excluded.party_name, receipt_date = excluded.receipt_date,
      currency = excluded.currency, amount = excluded.amount, amount_usd = excluded.amount_usd, posted = excluded.posted,
      status = 'active', gone_at = null, last_seen_at = greatest(t.last_seen_at, excluded.last_seen_at)
    returning (xmax = 0) into v_new;
    if v_new then n_in := n_in + 1; else n_up := n_up + 1; end if;
  end loop;
  return jsonb_build_object('inserted', n_in, 'updated', n_up);
end; $$;

-- سند اختفى من مرور كامل ضمن النافذة ⇒ gone (لا يُحتسب، لا يُحذف). مرور ناقص ⇒ لا شيء.
create function public.control_ingest_receipts_scope(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare v_at timestamptz := (p_batch ->> 'observedAt')::timestamptz; v_from date := (p_batch ->> 'fromDay')::date; n integer;
begin
  if v_at is null or v_from is null then raise exception 'bad_batch: observedAt and fromDay required' using errcode = '22023'; end if;
  if coalesce((p_batch ->> 'complete')::boolean, false) is not true then return jsonb_build_object('gone', 0, 'reason', 'incomplete_pass'); end if;
  update public.control_receipts set status = 'gone', gone_at = v_at where status = 'active' and receipt_date >= v_from and last_seen_at < v_at;
  get diagnostics n = row_count;
  return jsonb_build_object('gone', n);
end; $$;

-- الأقساط النشطة والمحسومة للتقييم على جهاز العامل بالمحرك نفسه (قراءة عبر المدخل الوحيد المسموح للعامل).
-- beforeDay (اختياري): يعيد أيضاً السندات المحفوظة الأقدم من نافذة المرور (نشطة، لزبائن لهم تعهدات، منذ أقدم تعهد)،
-- و receiptsSince = أقدم سند محفوظ. بدونها يُعاد توزيع سند حديث على قسط قديم سُدّد بسند خرج من النافذة.
create function public.control_ingest_promises_pull(p_batch jsonb)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_before date; v_from date; v_out jsonb;
begin
  v_out := jsonb_build_object('installments', coalesce((
    select jsonb_agg(jsonb_build_object('id', i.id::text, 'promiseId', p.id::text, 'partyId', p.party_id, 'partyName', p.party_name,
             'currency', p.currency, 'amount', i.amount, 'dueDate', i.due_date, 'createdAt', i.created_at, 'state', i.state,
             'rescheduledTo', i.rescheduled_to::text, 'rescheduledFrom', i.rescheduled_from::text, 'responsible', p.responsible, 'accountCurrency', pa.account_currency) order by i.id)
      from public.control_promise_installments i join public.control_promises p on p.id = i.promise_id
      left join public.control_parties pa on pa.party_id = p.party_id), '[]'::jsonb));
  if coalesce(p_batch ->> 'beforeDay', '') = '' then return v_out; end if;
  if (p_batch ->> 'beforeDay') !~ '^\d{4}-\d{2}-\d{2}$' then
    raise exception 'bad_batch: beforeDay must be YYYY-MM-DD' using errcode = '22023';
  end if;
  v_before := (p_batch ->> 'beforeDay')::date;
  select min(created_at)::date into v_from from public.control_promises;
  return v_out || jsonb_build_object(
    'receipts', coalesce((
      select jsonb_agg(jsonb_build_object('receiptKey', r.receipt_key, 'partyId', r.party_id, 'date', r.receipt_date, 'currency', r.currency,
               'amount', r.amount, 'amountUsd', r.amount_usd, 'posted', r.posted) order by r.receipt_date, r.receipt_key)
        from public.control_receipts r
       where r.status = 'active' and v_from is not null and r.receipt_date >= v_from and r.receipt_date < v_before
         and r.party_id in (select party_id from public.control_promises)), '[]'::jsonb),
    'receiptsSince', (select min(receipt_date)::text from public.control_receipts));
end; $$;

create function public.control_ingest_promise_alerts(p_batch jsonb)
returns jsonb language plpgsql security definer set search_path = '' as $$
declare a jsonb; n integer := 0;
begin
  if jsonb_typeof(p_batch -> 'alerts') is distinct from 'array' or jsonb_array_length(p_batch -> 'alerts') > 500 then
    raise exception 'bad_batch: alerts[] (≤500) required' using errcode = '22023';
  end if;
  for a in select * from jsonb_array_elements(p_batch -> 'alerts') loop
    if coalesce(a ->> 'dedupeKey', '') !~ '^promise:[0-9]+:(due_today|overdue|not_kept)$' then
      raise exception 'bad_alert_key' using errcode = '22023';
    end if;
    if public.control_enqueue_alert(a ->> 'dedupeKey', 'promises', a ->> 'severity', a ->> 'title', a ->> 'body', a -> 'ref') then n := n + 1; end if;
  end loop;
  return jsonb_build_object('alertsQueued', n);
end; $$;

-- ---------------------------------------------------------------------------
-- المالك.
-- ---------------------------------------------------------------------------
create function public.control_promise_create(p_promise jsonb)
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.control_assert_owner(); x jsonb := coalesce(p_promise, '{}'::jsonb); v_id bigint; it jsonb; n integer := 0;
  v_name text;
begin
  if coalesce(x ->> 'partyId', '') = '' or coalesce(x ->> 'currency', '') not in ('USD','SYP') then raise exception 'bad_promise: partyId and currency required' using errcode = '22023'; end if;
  if jsonb_typeof(x -> 'installments') is distinct from 'array' or jsonb_array_length(x -> 'installments') not between 1 and 60 then
    raise exception 'bad_promise: 1..60 installments required' using errcode = '22023';
  end if;
  select name into v_name from public.control_parties where party_id = x ->> 'partyId';
  v_name := coalesce(v_name, nullif(x ->> 'partyName', ''));
  if v_name is null then raise exception 'bad_promise: unknown party (name required)' using errcode = '22023'; end if;
  insert into public.control_promises (party_id, party_name, currency, responsible, note, created_by)
  values (x ->> 'partyId', v_name, x ->> 'currency', nullif(left(coalesce(x ->> 'responsible', ''), 120), ''), left(coalesce(x ->> 'note', ''), 2000), v_uid)
  returning id into v_id;
  for it in select * from jsonb_array_elements(x -> 'installments') loop
    if (it ->> 'dueDate') is null or coalesce((it ->> 'amount')::numeric, 0) <= 0 then raise exception 'bad_installment' using errcode = '22023'; end if;
    insert into public.control_promise_installments (promise_id, due_date, amount) values (v_id, (it ->> 'dueDate')::date, (it ->> 'amount')::numeric);
    n := n + 1;
  end loop;
  insert into public.control_promise_events (promise_id, kind, note, created_by) values (v_id, 'created', n || ' قسط', v_uid);
  return v_id;
end; $$;

create function public.control_promise_reschedule(p_installment_id bigint, p_due_date date, p_amount numeric default null, p_note text default '')
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.control_assert_owner(); i public.control_promise_installments; v_new bigint;
begin
  select * into i from public.control_promise_installments where id = p_installment_id for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if i.state <> 'active' then raise exception 'not_active' using errcode = '22023'; end if;
  if p_due_date is null or coalesce(p_amount, i.amount) <= 0 then raise exception 'bad_installment' using errcode = '22023'; end if;
  insert into public.control_promise_installments (promise_id, due_date, amount, rescheduled_from)
  values (i.promise_id, p_due_date, coalesce(p_amount, i.amount), i.id) returning id into v_new;
  update public.control_promise_installments set state = 'rescheduled', rescheduled_to = v_new, state_changed_at = now() where id = i.id;
  insert into public.control_promise_events (promise_id, installment_id, kind, note, created_by)
  values (i.promise_id, i.id, 'rescheduled', 'من ' || i.due_date || ' إلى ' || p_due_date || coalesce(' — ' || nullif(p_note, ''), ''), v_uid);
  return v_new;
end; $$;

create function public.control_promise_cancel(p_installment_id bigint, p_note text default '')
returns boolean language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.control_assert_owner(); i public.control_promise_installments;
begin
  select * into i from public.control_promise_installments where id = p_installment_id for update;
  if not found then raise exception 'not_found' using errcode = 'P0002'; end if;
  if i.state <> 'active' then return false; end if;
  update public.control_promise_installments set state = 'cancelled', state_changed_at = now() where id = i.id;
  insert into public.control_promise_events (promise_id, installment_id, kind, note, created_by) values (i.promise_id, i.id, 'cancelled', left(coalesce(p_note, ''), 2000), v_uid);
  return true;
end; $$;

create function public.control_promise_note(p_promise_id bigint, p_outcome text, p_note text default '')
returns bigint language plpgsql security definer set search_path = '' as $$
declare v_uid uuid := public.control_assert_owner(); v_id bigint;
begin
  if not exists (select 1 from public.control_promises where id = p_promise_id) then raise exception 'not_found' using errcode = 'P0002'; end if;
  insert into public.control_promise_events (promise_id, kind, outcome, note, created_by)
  values (p_promise_id, case when p_outcome is null then 'note' else 'contact' end, p_outcome, left(coalesce(p_note, ''), 2000), v_uid)
  returning id into v_id;
  return v_id;
end; $$;

-- كل ما يحتاجه المحرك في المتصفح: الأقساط، وسندات قبض الزبائن المعنيين منذ أقدم تعهد، والأحداث الأخيرة.
create function public.control_promises_data()
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare v_inst jsonb; v_rec jsonb; v_ev jsonb; v_from date;
begin
  perform public.control_assert_owner();
  v_inst := (public.control_ingest_promises_pull('{}'::jsonb)) -> 'installments';
  select min(created_at)::date into v_from from public.control_promises;
  select coalesce(jsonb_agg(jsonb_build_object('receiptKey', r.receipt_key, 'partyId', r.party_id, 'date', r.receipt_date, 'currency', r.currency,
           'amount', r.amount, 'amountUsd', r.amount_usd, 'posted', r.posted, 'voucherNo', r.voucher_no) order by r.receipt_date, r.receipt_key), '[]'::jsonb)
    into v_rec
    from public.control_receipts r
   where r.status = 'active' and v_from is not null and r.receipt_date >= v_from
     and r.party_id in (select party_id from public.control_promises);
  select coalesce(jsonb_agg(to_jsonb(e) order by e.created_at desc), '[]'::jsonb) into v_ev
    from (select * from public.control_promise_events order by created_at desc, id desc limit 300) e;
  return jsonb_build_object('installments', v_inst, 'receipts', v_rec, 'events', v_ev,
    'receiptsObservedAt', (select max(last_seen_at) from public.control_receipts));
end; $$;

create function public.control_parties_list(p_query text default '', p_limit integer default 50)
returns jsonb language plpgsql stable security definer set search_path = '' as $$
declare q text := replace(replace(replace(coalesce(p_query, ''), '\', ''), '%', ''), '_', '');
begin
  perform public.control_assert_owner();
  return coalesce((select jsonb_agg(jsonb_build_object('partyId', party_id, 'code', code, 'name', name, 'kind', kind,
            'accountCurrency', account_currency, 'balanceUsd', balance_usd, 'balanceNative', balance_native) order by name)
    from (select * from public.control_parties where kind = 'customer' and (q = '' or name ilike '%' || q || '%' or code = q or party_id = q)
          order by name limit least(greatest(coalesce(p_limit, 50), 1), 200)) x), '[]'::jsonb);
end; $$;

insert into public.control_rpc_registry (proname) values
  ('control_promise_create'), ('control_promise_reschedule'), ('control_promise_cancel'), ('control_promise_note'),
  ('control_promises_data'), ('control_parties_list');
select public.control_apply_grants();

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261217140000', 'control_payment_promises', array['-- applied from supabase/proposed/54-control-payment-promises.sql (atomic paste)']);

commit;

notify pgrst, 'reload schema';
