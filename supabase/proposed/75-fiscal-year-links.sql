-- Migration 75: ربط بطاقات سنتين ماليتين (مواد، زبائن وحسابات، صناديق، مستودعات) باعتماد المالك.
-- الحالة: **مقترح، غير مطبَّق**. التطبيق بأمر منفصل من المالك فقط. ملف لصق ذرّي.
--
-- طلب المالك 2026-12-30. الهوية (السنة + النوع + المعرّف الداخلي في الإداري) لا الاسم ولا الرمز: الإداري يعيد استعمال
-- الاثنين لكيانات أخرى كل سنة. كل شيء هنا جديد: لا يُقرأ ولا يُعدَّل جدول قائم، ولا يُكتب شيء في الإداري.
--   fiscal_years            السنوات ومعامل حذف الأصفار لليرة عن السنة السابقة (2027 = 100).
--   fiscal_year_cards       نسخة قراءة من بطاقات كل سنة، يكتبها عامل المحاسبة عبر accounting_fiscal_cards_publish وحدها.
--   fiscal_year_links       القرارات المعتمدة وحدها. الاقتراح يُحسب للعرض ولا يُحفظ، فلا يُستعمل بالخطأ.
--   fiscal_year_link_sides  طرف واحد لكل بطاقة في كل اتجاه، يفرضه مفتاح فريد (لا بطاقة في ربطين).
--   fiscal_year_link_log    سجل دائم: من ومتى وماذا، ولا يُحذف عند فك الربط.
-- التراجع: 75-fiscal-year-links-rollback.sql.

begin;

do $$
begin
  if to_regclass('public.fiscal_years') is not null then raise exception 'migration 75 guard: already applied'; end if;
  if to_regprocedure('public.accounting_provider_assert_worker()') is null or to_regprocedure('public.accounting_worker_request_guard()') is null then raise exception 'migration 75 guard: accounting worker functions missing'; end if;
  if to_regprocedure('public.is_owner()') is null then raise exception 'migration 75 guard: public.is_owner() missing'; end if;
end $$;

create table public.fiscal_years (
  year int primary key check (year between 2026 and 2100),
  syp_divisor numeric not null default 1 check (syp_divisor > 0)
);
insert into public.fiscal_years values (2026, 1), (2027, 100);

create table public.fiscal_year_cards (
  year int not null references public.fiscal_years (year),
  entity text not null check (entity in ('item', 'party', 'account', 'cashbox', 'store')),
  seq text not null check (seq ~ '^[0-9]+$'),
  code text, name text not null, grp text,
  unit text, unit2 text, factor numeric check (factor > 0),
  currency text check (currency in ('USD', 'SYP')),
  -- إقفال السنة الأقدم أو افتتاحي الأحدث بعملة البطاقة نفسها. NULL = غير معروف، ولا يُعامل كصفر.
  balance numeric,
  -- مرتبطة ثم حُذفت من شركة السنة: تبقى للسجل وتظهر للمالك، ولا تُربط من جديد.
  missing boolean not null default false,
  updated_at timestamptz not null default now(),
  primary key (year, entity, seq)
);

create table public.fiscal_year_links (
  id uuid primary key default gen_random_uuid(),
  entity text not null check (entity in ('item', 'party', 'account', 'cashbox', 'store')),
  relation text not null check (relation in ('one_to_one', 'merge', 'split', 'new', 'retired')),
  from_year int not null references public.fiscal_years (year),
  to_year int not null references public.fiscal_years (year),
  -- لقطة البطاقات لحظة الاعتماد: تغيّر الوحدة أو العامل أو العملة بعدها يظهر للمالك.
  from_cards jsonb not null, to_cards jsonb not null,
  approved_by uuid not null, approved_at timestamptz not null default now(),
  check (from_year < to_year)
);

create table public.fiscal_year_link_sides (
  link_id uuid not null references public.fiscal_year_links (id) on delete cascade,
  direction text not null check (direction in ('from', 'to')),
  year int not null, entity text not null, seq text not null,
  primary key (direction, year, entity, seq),
  foreign key (year, entity, seq) references public.fiscal_year_cards (year, entity, seq)
);

create table public.fiscal_year_link_log (
  id bigint generated always as identity primary key,
  at timestamptz not null default now(),
  actor uuid not null,
  action text not null check (action in ('approve', 'unlink')),
  link jsonb not null
);

alter table public.fiscal_years enable row level security;
alter table public.fiscal_year_cards enable row level security;
alter table public.fiscal_year_links enable row level security;
alter table public.fiscal_year_link_sides enable row level security;
alter table public.fiscal_year_link_log enable row level security;
-- بلا سياسات: القراءة والكتابة عبر دوال المالك أدناه وحدها (أرصدة الصناديق لا تتسرب لأي حساب آخر).
revoke all on public.fiscal_years, public.fiscal_year_cards, public.fiscal_year_links, public.fiscal_year_link_sides, public.fiscal_year_link_log from public, anon, authenticated;
grant select on public.fiscal_years, public.fiscal_year_links to service_role;

create function public.fiscal_links_read(p_from int, p_to int) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  return jsonb_build_object(
    'from_year', p_from, 'to_year', p_to,
    'syp_divisor', (select syp_divisor from fiscal_years where year = p_to),
    'cards', (select coalesce(jsonb_agg(to_jsonb(c) - 'updated_at' order by c.name, c.seq), '[]') from fiscal_year_cards c where c.year in (p_from, p_to)),
    'links', (select coalesce(jsonb_agg(to_jsonb(l) - 'approved_by' order by l.approved_at), '[]') from fiscal_year_links l where l.from_year = p_from and l.to_year = p_to),
    'log', (select coalesce(jsonb_agg(to_jsonb(x) - 'actor'), '[]') from (select * from fiscal_year_link_log order by id desc limit 100) x));
end $$;

-- يعتمد ربطاً واحداً. العلاقة تُشتق من عدد الأطراف ولا تُؤخذ من الطالب. كل شرط هنا، لا في الصفحة.
-- p_factor_ok: المالك راجع اختلاف عامل التحويل بين البطاقتين.
create function public.fiscal_link_approve(p_entity text, p_from_year int, p_to_year int, p_from text[], p_to text[], p_factor_ok boolean default false) returns uuid
language plpgsql security definer set search_path = public, pg_temp as $$
declare
  f text[] := coalesce(p_from, '{}'); t text[] := coalesce(p_to, '{}');
  nf int := cardinality(f); nt int := cardinality(t);
  rel text; fc jsonb; tc jsonb; v_id uuid; n int; div numeric; bf numeric; bt numeric; missing int; cur text;
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  if p_from_year is null or p_to_year is null or p_from_year >= p_to_year then raise exception 'years_order'; end if;
  rel := case when nf = 1 and nt = 1 then 'one_to_one' when nf > 1 and nt = 1 then 'merge' when nf = 1 and nt > 1 then 'split'
              when nf = 0 and nt = 1 then 'new' when nf = 1 and nt = 0 then 'retired' end;
  if rel is null then raise exception 'sides_do_not_match_relation'; end if;
  if rel in ('merge', 'split') and p_entity not in ('cashbox', 'store') then raise exception 'merge_split_not_allowed'; end if;

  -- قفل بطاقات الطرفين: ناشر متزامن لا يغيّر العامل أو الرصيد بين الفحص والحفظ.
  perform 1 from fiscal_year_cards c where c.entity = p_entity and ((c.year = p_from_year and c.seq = any (f)) or (c.year = p_to_year and c.seq = any (t))) order by year, seq for update;
  select coalesce(jsonb_agg(to_jsonb(c) - 'updated_at' order by c.seq), '[]') into fc from fiscal_year_cards c where c.year = p_from_year and c.entity = p_entity and c.seq = any (f) and not c.missing;
  select coalesce(jsonb_agg(to_jsonb(c) - 'updated_at' order by c.seq), '[]') into tc from fiscal_year_cards c where c.year = p_to_year and c.entity = p_entity and c.seq = any (t) and not c.missing;
  if jsonb_array_length(fc) <> nf or jsonb_array_length(tc) <> nt then raise exception 'card_not_found'; end if;

  if p_entity = 'item' and rel = 'one_to_one' then
    if coalesce(btrim(fc->0->>'unit'), '') = '' or btrim(fc->0->>'unit') is distinct from btrim(tc->0->>'unit') then raise exception 'base_unit_differs'; end if;
    if (fc->0->>'factor')::numeric is distinct from (tc->0->>'factor')::numeric and not coalesce(p_factor_ok, false) then raise exception 'factor_needs_review'; end if;
  end if;

  if p_entity in ('party', 'account') and rel = 'one_to_one' and fc->0->>'currency' is distinct from tc->0->>'currency' and not coalesce(p_factor_ok, false) then
    raise exception 'currency_needs_review';
  end if;

  if p_entity = 'cashbox' then
    select count(distinct c->>'currency'), count(*) filter (where c->>'currency' is null), min(c->>'currency') into n, missing, cur from jsonb_array_elements(fc || tc) c;
    if missing > 0 then raise exception 'currency_required'; end if;
    if n > 1 then raise exception 'currency_mismatch'; end if;
    if exists (select 1 from jsonb_array_elements(fc || tc) c where c->>'balance' is null) then raise exception 'balance_unknown'; end if;
    -- لا تحويل بين العملات؛ حذف أصفار الليرة وحده. صندوق متقاعد يُقفل صفراً، وصندوق جديد يبدأ صفراً.
    select case when cur = 'SYP' then exp(sum(ln(syp_divisor)))::numeric else 1 end into div from fiscal_years where year > p_from_year and year <= p_to_year;
    select coalesce(sum((c->>'balance')::numeric), 0) into bf from jsonb_array_elements(fc) c;
    select coalesce(sum((c->>'balance')::numeric), 0) into bt from jsonb_array_elements(tc) c;
    if round(bf / div, 2) <> round(bt, 2) then raise exception 'balance_difference'; end if;
  end if;

  insert into fiscal_year_links (entity, relation, from_year, to_year, from_cards, to_cards, approved_by)
    values (p_entity, rel, p_from_year, p_to_year, fc, tc, auth.uid()) returning id into v_id;
  begin
    insert into fiscal_year_link_sides select v_id, 'from', p_from_year, p_entity, s from unnest(f) s;
    insert into fiscal_year_link_sides select v_id, 'to', p_to_year, p_entity, s from unnest(t) s;
  exception when unique_violation then raise exception 'already_linked';
  end;
  insert into fiscal_year_link_log (actor, action, link) select auth.uid(), 'approve', to_jsonb(l) - 'approved_by' from fiscal_year_links l where l.id = v_id;
  return v_id;
end $$;

create function public.fiscal_link_remove(p_id uuid) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare v jsonb;
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  delete from fiscal_year_links l where l.id = p_id returning to_jsonb(l) - 'approved_by' into v;
  if v is null then return false; end if;
  insert into fiscal_year_link_log (actor, action, link) values (auth.uid(), 'unlink', v);
  return true;
end $$;

-- ينشر بطاقات سنة كاملة. يحدّث بطاقات القراءة وحدها: لا ينشئ ربطاً ولا يغيّره.
-- بطاقة بلا مفتاح balance (السنة بدأت حركاتها) تُبقي الرصيد المحفوظ. نوع كان له بطاقات وغاب كله ⇒ رفض: لقطة ناقصة.
create function public.accounting_fiscal_cards_publish(p_year int, p_cards jsonb) returns jsonb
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
revoke all on function public.accounting_fiscal_cards_publish(int, jsonb) from public, anon;
grant execute on function public.accounting_fiscal_cards_publish(int, jsonb) to authenticated;

-- الربط المعتمد واحد لواحد للمواد والأطراف، لعامل المحاسبة: معرّفات ورموز فقط، بلا أسماء ولا أرصدة.
create function public.accounting_fiscal_links_approved() returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  perform public.accounting_provider_assert_worker();
  return (select coalesce(jsonb_agg(jsonb_build_object('entity', l.entity, 'relation', l.relation, 'from_year', l.from_year, 'to_year', l.to_year,
      'from', jsonb_build_array(l.from_cards->0->>'seq'), 'to', jsonb_build_array(l.to_cards->0->>'seq'), 'to_code', c.code) order by l.entity, l.to_cards->0->>'seq'), '[]')
    from fiscal_year_links l join fiscal_year_cards c on c.year = l.to_year and c.entity = l.entity and c.seq = l.to_cards->0->>'seq'
    where l.relation = 'one_to_one' and l.entity in ('item', 'party'));
end $$;
revoke all on function public.accounting_fiscal_links_approved() from public, anon;
grant execute on function public.accounting_fiscal_links_approved() to authenticated;

-- حارس طلبات العامل: الجسم الحي نفسه بإضافة مساري السنوات وحدهما (طريقة الهجرة 52).
do $$
declare v_src text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if position('/rpc/accounting_edari_publish_report' in v_src) = 0 then raise exception 'migration 75 guard: unexpected worker guard'; end if;
  v_src := replace(v_src, '''/rpc/accounting_edari_publish_report''', '''/rpc/accounting_edari_publish_report'',' || chr(10) || '      ''/rpc/accounting_fiscal_cards_publish'', ''/rpc/accounting_fiscal_links_approved''');
  execute format('create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '''' as %L', v_src);
end $$;

revoke all on function public.fiscal_links_read(int, int), public.fiscal_link_approve(text, int, int, text[], text[], boolean), public.fiscal_link_remove(uuid) from public, anon;
grant execute on function public.fiscal_links_read(int, int), public.fiscal_link_approve(text, int, int, text[], text[], boolean), public.fiscal_link_remove(uuid) to authenticated;

commit;
