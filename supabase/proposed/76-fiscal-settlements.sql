-- Migration 76: تسوية الأرصدة الافتتاحية، ولقطات المخزون لتقرير فروقات الجرد السنوي. للمالك وحده.
-- الحالة: **مطبَّقة على الإنتاج 2026-12-30 = 20261230193500، لا تُعاد**. يتبع الهجرة 75. ملف لصق ذرّي.
--
-- طلب المالك 2026-12-30. قرارات ومعاينة فقط: لا شيء هنا يكتب في الإداري، ولا يُحسب شطب دفعةً أو تحصيلاً.
--   fiscal_year_cards.nature    balance = حساب ميزانية له رصيد يُرحَّل، nominal = نتيجة تُقفل بنهاية السنة ولا تُرحَّل.
--   fiscal_year_cards.activity  آخر دفعة وفاتورة وحركة، من دفتر السنة الأقدم وحده.
--   fiscal_settlements          قرار واحد لكل حساب. المبالغ كلها بعملة الحساب في السنة الأقدم (ليرة قديمة).
--   fiscal_settlement_log       سجل لا يُعدَّل ولا يُحذف: كل قرار واعتماد مع القيمة السابقة.
--   fiscal_stock_snapshots      المخزون الدفتري للسنة الأقدم وجرد السنة الجديدة، كل لقطة كما قُرئت.
-- لا مدة توقف تغيّر قراراً: كل قرار باختيار المالك. التراجع: 76-fiscal-settlements-rollback.sql.

begin;

do $$
begin
  if to_regclass('public.fiscal_settlements') is not null then raise exception 'migration 76 guard: already applied'; end if;
  if to_regclass('public.fiscal_year_links') is null then raise exception 'migration 76 guard: migration 75 missing'; end if;
end $$;

alter table public.fiscal_year_cards add column nature text check (nature in ('balance', 'nominal')), add column activity jsonb;

create table public.fiscal_settlements (
  from_year int not null, to_year int not null references public.fiscal_years (year), entity text not null check (entity in ('party', 'account')), seq text not null,
  action text not null check (action in ('carry_full', 'carry_adjusted', 'close', 'hold')),
  kind text check (kind in ('dead_debt', 'difference', 'waive_credit')),
  reason text, currency text check (currency in ('USD', 'SYP')),
  original numeric, opening numeric, settlement numeric generated always as (original - opening) stored,
  card jsonb not null,
  decided_by uuid not null, decided_at timestamptz not null default now(), approved_by uuid, approved_at timestamptz,
  primary key (from_year, entity, seq),
  check (from_year < to_year),
  check (action = 'hold' or (original is not null and opening is not null and currency is not null)),
  check (action <> 'carry_full' or opening = original), check (action <> 'close' or opening = 0),
  check (action = 'hold' or opening = original or (kind is not null and btrim(reason) <> '')),
  check (approved_at is null or action <> 'hold'),
  foreign key (from_year, entity, seq) references public.fiscal_year_cards (year, entity, seq)
);

create table public.fiscal_settlement_log (
  id bigint generated always as identity primary key, at timestamptz not null default now(), actor uuid not null,
  action text not null check (action in ('decide', 'clear', 'approve', 'unapprove', 'stock_final', 'stock_reopen')), before jsonb, after jsonb
);

create table public.fiscal_stock_snapshots (
  id bigint generated always as identity primary key, year int not null references public.fiscal_years (year),
  taken_at timestamptz not null, stores jsonb not null, rows jsonb not null, final_at timestamptz
);
create unique index fiscal_stock_one_final on public.fiscal_stock_snapshots (year) where final_at is not null;

alter table public.fiscal_settlements enable row level security;
alter table public.fiscal_settlement_log enable row level security;
alter table public.fiscal_stock_snapshots enable row level security;
revoke all on public.fiscal_settlements, public.fiscal_settlement_log, public.fiscal_stock_snapshots from public, anon, authenticated, service_role;

create function public.fiscal_log_is_permanent() returns trigger language plpgsql set search_path = public, pg_temp as $$
begin raise exception 'log_is_permanent'; end $$;
create trigger fiscal_settlement_log_permanent before update or delete or truncate on public.fiscal_settlement_log for each statement execute function public.fiscal_log_is_permanent();

-- حساب أُنهي التعامل معه لا يُربط، وحساب عليه رصيد لا يُوقف بربط «أُوقفت» لأن رصيده يضيع بلا قرار.
-- فك ربط حساب مُرحَّل يُلغي اعتماد ترحيله النهائي.
create function public.fiscal_link_side_settlement() returns trigger language plpgsql security definer set search_path = public, pg_temp as $$
declare v_old fiscal_settlements; v_new fiscal_settlements;
begin
  if tg_op = 'INSERT' then
    if new.direction = 'from' and exists (select 1 from fiscal_settlements d where d.from_year = new.year and d.entity = new.entity and d.seq = new.seq and d.action = 'close') then raise exception 'party_closed'; end if;
    if new.direction = 'from' and new.entity in ('party', 'account') and exists (select 1 from fiscal_year_links l where l.id = new.link_id and l.relation = 'retired')
      and exists (select 1 from fiscal_year_cards c where c.year = new.year and c.entity = new.entity and c.seq = new.seq and c.nature = 'balance' and c.balance is distinct from 0) then raise exception 'use_close'; end if;
    return new;
  end if;
  if old.direction = 'from' then
    select * into v_old from fiscal_settlements d where d.from_year = old.year and d.entity = old.entity and d.seq = old.seq and d.approved_at is not null and d.action in ('carry_full', 'carry_adjusted') for update;
    if found then
      update fiscal_settlements d set approved_at = null, approved_by = null where d.from_year = old.year and d.entity = old.entity and d.seq = old.seq returning * into v_new;
      insert into fiscal_settlement_log (actor, action, before, after) values (auth.uid(), 'unapprove', to_jsonb(v_old), to_jsonb(v_new));
    end if;
  end if;
  return old;
end $$;
create trigger fiscal_link_side_settlement before insert or delete on public.fiscal_year_link_sides for each row execute function public.fiscal_link_side_settlement();

create function public.fiscal_settlements_read(p_from int, p_to int) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
declare v_stock jsonb;
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  -- اللقطة المثبَّتة أولاً، وإلا أحدث لقطة.
  select coalesce(jsonb_object_agg(s.year, to_jsonb(s)), '{}') into v_stock
    from (select distinct on (year) * from fiscal_stock_snapshots where year in (p_from, p_to) order by year, (final_at is null), id desc) s;
  return jsonb_build_object(
    'decisions', (select coalesce(jsonb_agg(to_jsonb(d) - 'decided_by' - 'approved_by'), '[]') from fiscal_settlements d where d.from_year = p_from and d.to_year = p_to),
    'log', (select coalesce(jsonb_agg(jsonb_build_object('at', x.at, 'action', x.action, 'before', x.before - 'decided_by' - 'approved_by', 'after', x.after - 'decided_by' - 'approved_by') order by x.id desc), '[]')
      from (select * from fiscal_settlement_log order by id desc limit 500) x),
    'stock', v_stock);
end $$;

-- المجاميع التي رآها المالك في شاشة التأكيد يجب أن تساوي ما سيُحفظ، لكل عملة وحدها.
create function public.fiscal_settlement_check_totals(p_rows jsonb, p_expected jsonb) returns void
language plpgsql immutable set search_path = public, pg_temp as $$
declare r record; e jsonb;
begin
  for r in select cur, coalesce(sum((x->>'settlement')::numeric), 0) s, coalesce(sum((x->>'opening')::numeric), 0) o, count(x) n
    from unnest(array['USD', 'SYP']) cur left join jsonb_array_elements(p_rows) x on x->>'currency' = cur group by cur loop
    e := coalesce(p_expected->r.cur, '{}');
    if coalesce((e->>'count')::int, 0) <> r.n or abs(coalesce((e->>'settlement')::numeric, 0) - r.s) > 0.02 or abs(coalesce((e->>'opening')::numeric, 0) - r.o) > 0.02 then raise exception 'totals_changed'; end if;
  end loop;
end $$;

-- p_items: [{entity, seq, action, opening?, kind?, reason?, balance}]. balance = الرصيد الذي رآه المالك. action = clear يمحو القرار.
-- كلها معاً أو لا شيء. حفظ قرار جديد يُسقط اعتماده النهائي السابق.
create function public.fiscal_settlement_decide(p_from int, p_to int, p_items jsonb, p_expected jsonb) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare x jsonb; c fiscal_year_cards; v_old fiscal_settlements; v_new fiscal_settlements; v_saved jsonb := '[]'; n int := 0; v_open numeric; v_kind text; v_reason text; v_action text;
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  if p_from is null or p_to is null or p_from >= p_to then raise exception 'years_order'; end if;
  if p_items is null or jsonb_typeof(p_items) <> 'array' or jsonb_array_length(p_items) not between 1 and 2000 then raise exception 'bad_items'; end if;
  if (select count(distinct (i->>'entity', i->>'seq')) from jsonb_array_elements(p_items) i) <> jsonb_array_length(p_items) then raise exception 'bad_items'; end if;
  for x in select i from jsonb_array_elements(p_items) i order by i->>'entity', i->>'seq' loop
    v_action := x->>'action'; v_reason := nullif(btrim(coalesce(x->>'reason', '')), ''); v_kind := x->>'kind';
    if v_action is null or v_action not in ('carry_full', 'carry_adjusted', 'close', 'hold', 'clear') or x->>'entity' not in ('party', 'account') then raise exception 'bad_items'; end if;
    select * into c from fiscal_year_cards k where k.year = p_from and k.entity = x->>'entity' and k.seq = x->>'seq' for update;
    if not found or (c.missing and v_action <> 'clear') then raise exception 'card_not_found'; end if;
    select * into v_old from fiscal_settlements d where d.from_year = p_from and d.entity = c.entity and d.seq = c.seq;
    if v_action = 'clear' then
      delete from fiscal_settlements d where d.from_year = p_from and d.entity = c.entity and d.seq = c.seq;
      if found then insert into fiscal_settlement_log (actor, action, before) values (auth.uid(), 'clear', to_jsonb(v_old)); n := n + 1; end if;
      continue;
    end if;
    if c.nature is distinct from 'balance' then raise exception 'nominal_account'; end if;
    if c.balance is distinct from (x->>'balance')::numeric then raise exception 'balance_changed'; end if;
    v_open := case v_action when 'carry_full' then c.balance when 'close' then 0 when 'carry_adjusted' then (x->>'opening')::numeric end;
    if v_action <> 'hold' then
      if c.balance is null or c.currency is null then raise exception 'balance_unknown'; end if;
      if v_open is null then raise exception 'opening_required'; end if;
      if v_action = 'carry_adjusted' and v_open = c.balance then raise exception 'opening_same'; end if;
      if v_open = c.balance then v_kind := null;
      else
        if v_reason is null then raise exception 'reason_required'; end if;
        if v_kind is null or v_kind not in ('dead_debt', 'difference', 'waive_credit') then raise exception 'kind_required'; end if;
        -- شطب الدين يُنقص رصيداً مديناً فقط، والتنازل يُنقص رصيداً دائناً فقط. غيرهما فرق حساب.
        if v_kind = 'dead_debt' and not (v_open >= 0 and v_open < c.balance) then raise exception 'kind_does_not_match'; end if;
        if v_kind = 'waive_credit' and not (v_open <= 0 and v_open > c.balance) then raise exception 'kind_does_not_match'; end if;
      end if;
      if v_action = 'close' and exists (select 1 from fiscal_year_link_sides s where s.year = p_from and s.entity = c.entity and s.seq = c.seq) then raise exception 'linked_unlink_first'; end if;
    else v_kind := null;
    end if;
    insert into fiscal_settlements as d (from_year, to_year, entity, seq, action, kind, reason, currency, original, opening, card, decided_by)
      values (p_from, p_to, c.entity, c.seq, v_action, v_kind, v_reason, c.currency, c.balance, v_open, to_jsonb(c) - 'updated_at' - 'missing', auth.uid())
    on conflict (from_year, entity, seq) do update set to_year = excluded.to_year, action = excluded.action, kind = excluded.kind, reason = excluded.reason, currency = excluded.currency,
      original = excluded.original, opening = excluded.opening, card = excluded.card, decided_by = excluded.decided_by, decided_at = now(), approved_by = null, approved_at = null
    returning * into v_new;
    insert into fiscal_settlement_log (actor, action, before, after) values (auth.uid(), 'decide', case when v_old.seq is null then null else to_jsonb(v_old) end, to_jsonb(v_new));
    v_saved := v_saved || to_jsonb(v_new); n := n + 1;
  end loop;
  if jsonb_array_length(v_saved) > 0 then perform public.fiscal_settlement_check_totals(v_saved, p_expected); end if;
  return n;
end $$;

-- الاعتماد النهائي للقرارات المحددة. لا ينفّذ قيداً: يثبّت القرار للتنفيذ اليدوي من واجهة الإداري.
create function public.fiscal_settlements_approve(p_from int, p_to int, p_keys jsonb, p_expected jsonb) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare k jsonb; c fiscal_year_cards; d fiscal_settlements; v_new fiscal_settlements; v_saved jsonb := '[]'; v_cur text;
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  if p_keys is null or jsonb_typeof(p_keys) <> 'array' or jsonb_array_length(p_keys) not between 1 and 2000 then raise exception 'bad_items'; end if;
  for k in select i from jsonb_array_elements(p_keys) i order by i->>'entity', i->>'seq' loop
    select * into c from fiscal_year_cards x where x.year = p_from and x.entity = k->>'entity' and x.seq = k->>'seq' for update;
    select * into d from fiscal_settlements x where x.from_year = p_from and x.to_year = p_to and x.entity = k->>'entity' and x.seq = k->>'seq' for update;
    if not found then raise exception 'no_decision'; end if;
    if d.action = 'hold' then raise exception 'on_hold'; end if;
    if d.approved_at is not null then raise exception 'already_approved'; end if;
    if c.missing then raise exception 'card_not_found'; end if;
    if c.balance is distinct from d.original or c.currency is distinct from d.currency then raise exception 'balance_changed'; end if;
    if d.action <> 'close' then
      select t.currency into v_cur from fiscal_year_link_sides s join fiscal_year_links l on l.id = s.link_id and l.relation = 'one_to_one' and l.to_year = p_to
        join fiscal_year_cards t on t.year = l.to_year and t.entity = l.entity and t.seq = l.to_cards->0->>'seq' and not t.missing
        where s.direction = 'from' and s.year = p_from and s.entity = d.entity and s.seq = d.seq;
      if not found then raise exception 'not_linked'; end if;
      if v_cur is distinct from d.currency then raise exception 'currency_differs'; end if;
    end if;
    update fiscal_settlements x set approved_at = now(), approved_by = auth.uid() where x.from_year = p_from and x.entity = d.entity and x.seq = d.seq returning * into v_new;
    insert into fiscal_settlement_log (actor, action, before, after) values (auth.uid(), 'approve', to_jsonb(d), to_jsonb(v_new));
    v_saved := v_saved || to_jsonb(v_new);
  end loop;
  perform public.fiscal_settlement_check_totals(v_saved, p_expected);
  return jsonb_array_length(v_saved);
end $$;

-- تثبيت لقطة كمرجع لتقرير فروقات الجرد، أو إعادة فتحها. بعد التثبيت لا يستبدلها الناشر.
create function public.fiscal_stock_finalize(p_id bigint, p_final boolean) returns boolean
language plpgsql security definer set search_path = public, pg_temp as $$
declare s fiscal_stock_snapshots; v jsonb;
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  select * into s from fiscal_stock_snapshots x where x.id = p_id;
  if not found or p_final is null then raise exception 'snapshot_not_found'; end if;
  -- القفل نفسه الذي يأخذه الناشر: لا تصل لقطة جديدة بين الفحص والتثبيت.
  perform pg_advisory_xact_lock(hashtext('fiscal_stock'), s.year);
  select * into s from fiscal_stock_snapshots x where x.id = p_id for update;
  if (s.final_at is not null) = p_final then return false; end if;
  if p_final and exists (select 1 from fiscal_stock_snapshots x where x.year = s.year and (x.final_at is not null or x.id > s.id)) then raise exception 'snapshot_not_latest'; end if;
  update fiscal_stock_snapshots set final_at = case when p_final then now() end where id = p_id;
  v := jsonb_build_object('snapshot', s.id, 'year', s.year, 'taken_at', s.taken_at);
  insert into fiscal_settlement_log (actor, action, after) values (auth.uid(), case when p_final then 'stock_final' else 'stock_reopen' end, v);
  return true;
end $$;

create function public.accounting_fiscal_stock_publish(p_year int, p_taken_at timestamptz, p_stores jsonb, p_rows jsonb) returns jsonb
language plpgsql security definer set search_path = public, pg_temp as $$
declare v_last fiscal_stock_snapshots; v_id bigint;
begin
  perform public.accounting_provider_assert_worker();
  if not exists (select 1 from fiscal_years where year = p_year) then raise exception 'unknown_year'; end if;
  if p_taken_at is null or p_taken_at > now() + interval '5 minutes' or jsonb_typeof(p_stores) is distinct from 'array' or jsonb_typeof(p_rows) is distinct from 'array' or jsonb_array_length(p_rows) not between 1 and 20000 then raise exception 'bad_stock'; end if;
  if exists (select 1 from jsonb_array_elements(p_rows) r where coalesce(r->>'seq', '') !~ '^[0-9]+$' or jsonb_typeof(r->'qty') is distinct from 'number')
    or (select count(distinct r->>'seq') from jsonb_array_elements(p_rows) r) <> jsonb_array_length(p_rows) then raise exception 'bad_stock'; end if;
  perform pg_advisory_xact_lock(hashtext('fiscal_stock'), p_year);
  if exists (select 1 from fiscal_stock_snapshots where year = p_year and final_at is not null) then return jsonb_build_object('status', 'final_kept'); end if;
  select * into v_last from fiscal_stock_snapshots where year = p_year order by id desc limit 1;
  if v_last.rows = p_rows and v_last.stores = p_stores then
    update fiscal_stock_snapshots set taken_at = greatest(taken_at, p_taken_at) where id = v_last.id;
    return jsonb_build_object('status', 'unchanged', 'id', v_last.id);
  end if;
  insert into fiscal_stock_snapshots (year, taken_at, stores, rows) values (p_year, p_taken_at, p_stores, p_rows) returning id into v_id;
  return jsonb_build_object('status', 'saved', 'id', v_id);
end $$;

-- الدالة نفسها من الهجرة 75 مع nature وactivity، ولا تحذف بطاقة عليها قرار تسوية.
create or replace function public.accounting_fiscal_cards_publish(p_year int, p_cards jsonb) returns jsonb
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

  insert into fiscal_year_cards as c (year, entity, seq, code, name, grp, unit, unit2, factor, currency, nature, activity, balance)
    select p_year, x->>'entity', x->>'seq', x->>'code', x->>'name', x->>'grp', x->>'unit', x->>'unit2', (x->>'factor')::numeric, x->>'currency', x->>'nature',
      case when x ? 'activity' then x->'activity' else (select o.activity from fiscal_year_cards o where o.year = p_year and o.entity = x->>'entity' and o.seq = x->>'seq') end,
      case when x ? 'balance' then (x->>'balance')::numeric else (select o.balance from fiscal_year_cards o where o.year = p_year and o.entity = x->>'entity' and o.seq = x->>'seq') end
    from jsonb_array_elements(p_cards) x
  on conflict (year, entity, seq) do update set code = excluded.code, name = excluded.name, grp = excluded.grp, unit = excluded.unit, unit2 = excluded.unit2,
    factor = excluded.factor, currency = excluded.currency, nature = excluded.nature, activity = excluded.activity, balance = excluded.balance, missing = false, updated_at = now()
    where (c.code, c.name, c.grp, c.unit, c.unit2, c.factor, c.currency, c.nature, c.activity, c.balance, c.missing)
      is distinct from (excluded.code, excluded.name, excluded.grp, excluded.unit, excluded.unit2, excluded.factor, excluded.currency, excluded.nature, excluded.activity, excluded.balance, false);
  get diagnostics v_changed = row_count;

  create temp table if not exists pg_temp.fiscal_seen (entity text, seq text) on commit drop;
  truncate pg_temp.fiscal_seen;
  insert into pg_temp.fiscal_seen select x->>'entity', x->>'seq' from jsonb_array_elements(p_cards) x;
  delete from fiscal_year_cards c where c.year = p_year
    and not exists (select 1 from pg_temp.fiscal_seen s where s.entity = c.entity and s.seq = c.seq)
    and not exists (select 1 from fiscal_year_link_sides l where l.year = c.year and l.entity = c.entity and l.seq = c.seq)
    and not exists (select 1 from fiscal_settlements d where d.from_year = c.year and d.entity = c.entity and d.seq = c.seq);
  get diagnostics v_deleted = row_count;
  update fiscal_year_cards c set missing = true, updated_at = now() where c.year = p_year and not c.missing
    and not exists (select 1 from pg_temp.fiscal_seen s where s.entity = c.entity and s.seq = c.seq);
  select count(*) into v_missing from fiscal_year_cards c where c.year = p_year and c.missing;
  return jsonb_build_object('changed', v_changed, 'deleted', v_deleted, 'linked_missing', v_missing);
end $$;

-- حارس طلبات العامل: مسار لقطة المخزون وحده (طريقة الهجرة 75).
do $$
declare v_src text;
begin
  select p.prosrc into v_src from pg_proc p where p.oid = 'public.accounting_worker_request_guard()'::regprocedure;
  if position('''/rpc/accounting_fiscal_cards_publish''' in v_src) = 0 then raise exception 'migration 76 guard: unexpected worker guard'; end if;
  v_src := replace(v_src, '''/rpc/accounting_fiscal_cards_publish''', '''/rpc/accounting_fiscal_stock_publish'', ''/rpc/accounting_fiscal_cards_publish''');
  execute format('create or replace function public.accounting_worker_request_guard() returns void language plpgsql stable set search_path = '''' as %L', v_src);
end $$;

revoke all on function public.fiscal_log_is_permanent(), public.fiscal_link_side_settlement(), public.fiscal_settlement_check_totals(jsonb, jsonb), public.fiscal_settlements_read(int, int), public.fiscal_settlement_decide(int, int, jsonb, jsonb),
  public.fiscal_settlements_approve(int, int, jsonb, jsonb), public.fiscal_stock_finalize(bigint, boolean), public.accounting_fiscal_stock_publish(int, timestamptz, jsonb, jsonb) from public, anon, authenticated;
grant execute on function public.fiscal_settlements_read(int, int), public.fiscal_settlement_decide(int, int, jsonb, jsonb), public.fiscal_settlements_approve(int, int, jsonb, jsonb),
  public.fiscal_stock_finalize(bigint, boolean), public.accounting_fiscal_stock_publish(int, timestamptz, jsonb, jsonb) to authenticated;

commit;
