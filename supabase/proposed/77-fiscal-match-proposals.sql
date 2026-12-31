-- Migration 77: مقترحات مطابقة المواد بين سنتين ماليتين (تحليل ذكي)، والاعتماد الجماعي لعالية الثقة. للمالك وحده.
-- الحالة: **مقترح، غير مطبَّق**. يتبع الهجرتين 75 و76. ملف لصق ذرّي.
--
-- طلب المالك 2026-12-31. المقترح للعرض: لا يُستعمل في أي حساب، ولا يصير ربطاً إلا بضغطة المالك عبر fiscal_link_approve
-- بكل شروطها. لا كتابة في الإداري، ولا نقل كميات.
--   fiscal_match_proposals      زوج مقترح، أو بطاقة بلا مقابل، مع نسبة الثقة والسبب والاسمين كما كانا وقت التحليل.
--   fiscal_match_read           قراءة المالك.
--   fiscal_links_approve_high   يعتمد أزواجاً عالية الثقة دفعة واحدة: كلها أو لا شيء. اسم تغيّر بعد التحليل ⇒ رفض.
--   fiscal_link_approve         تعديل واحد: وحدة تغيّر اسمها والعامل نفسه (علبة/20 ← كروز/20) تُربط بتأكيد ثانٍ
--                               (unit_name_needs_review). عامل مختلف أو مجهول، أو وحدة صغرى صارت كبرى: مرفوضة كما كانت.
-- التراجع: 77-fiscal-match-proposals-rollback.sql.

begin;

do $$
declare v_src text; v_old text; v_new text;
begin
  if to_regclass('public.fiscal_match_proposals') is not null then raise exception 'migration 77 guard: already applied'; end if;
  if to_regclass('public.fiscal_settlements') is null then raise exception 'migration 77 guard: migration 76 missing'; end if;
  select prosrc into v_src from pg_proc where oid = 'public.fiscal_link_approve(text,int,int,text[],text[],boolean)'::regprocedure;
  if md5(v_src) <> '0e9bc5dddede8312b656cb8ab0a2d2e1' then raise exception 'migration 77 guard: unexpected fiscal_link_approve'; end if;
  v_old := $x$if coalesce(btrim(fc->0->>'unit'), '') = '' or btrim(fc->0->>'unit') is distinct from btrim(tc->0->>'unit') then raise exception 'base_unit_differs'; end if;$x$;
  v_new := $x$if coalesce(btrim(fc->0->>'unit'), '') = '' or coalesce(btrim(tc->0->>'unit'), '') = '' then raise exception 'base_unit_differs'; end if;
    if btrim(fc->0->>'unit') <> btrim(tc->0->>'unit') then
      if (fc->0->>'factor')::numeric is null or (fc->0->>'factor')::numeric is distinct from (tc->0->>'factor')::numeric
        or btrim(fc->0->>'unit') = btrim(coalesce(tc->0->>'unit2', '')) or btrim(tc->0->>'unit') = btrim(coalesce(fc->0->>'unit2', '')) then raise exception 'base_unit_differs'; end if;
      if not coalesce(p_factor_ok, false) then raise exception 'unit_name_needs_review'; end if;
    end if;$x$;
  if position(v_old in v_src) = 0 then raise exception 'migration 77 guard: unit check not found'; end if;
  execute format('create or replace function public.fiscal_link_approve(p_entity text, p_from_year int, p_to_year int, p_from text[], p_to text[], p_factor_ok boolean default false) returns uuid language plpgsql security definer set search_path = public, pg_temp as %L', replace(v_src, v_old, v_new));
end $$;

create table public.fiscal_match_proposals (
  id bigint generated always as identity primary key,
  from_year int not null, to_year int not null references public.fiscal_years (year), entity text not null check (entity in ('item', 'party', 'account')),
  from_seq text, to_seq text, from_name text, to_name text,
  class text not null check (class in ('high', 'review', 'conflict', 'old_only', 'new_only')),
  confidence int check (confidence between 0 and 100), reason text not null check (btrim(reason) <> ''),
  made_at timestamptz not null default now(),
  check (from_year < to_year),
  check ((from_seq is null) = (class = 'new_only')), check ((to_seq is null) = (class = 'old_only')),
  check ((from_seq is null) = (from_name is null)), check ((to_seq is null) = (to_name is null)),
  check ((confidence is null) = (class in ('old_only', 'new_only'))), check (class <> 'high' or confidence >= 90)
);
create unique index fiscal_match_new_once on public.fiscal_match_proposals (from_year, to_year, entity, to_seq) where to_seq is not null;
-- بطاقة قديمة عالية الثقة أو بلا مقابل لا تظهر في مقترح ثانٍ من نوعه. التعارض وحده يكرر البطاقة.
create unique index fiscal_match_old_once on public.fiscal_match_proposals (from_year, to_year, entity, from_seq) where from_seq is not null and class <> 'conflict';
alter table public.fiscal_match_proposals enable row level security;
revoke all on public.fiscal_match_proposals from public, anon, authenticated;

create function public.fiscal_match_read(p_from int, p_to int) returns jsonb
language plpgsql stable security definer set search_path = public, pg_temp as $$
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  return (select coalesce(jsonb_agg(to_jsonb(m) - 'id' - 'from_year' - 'to_year' order by m.id), '[]') from fiscal_match_proposals m where m.from_year = p_from and m.to_year = p_to);
end $$;

-- p_pairs: [{"from":"1","to":"11"}]، وp_expected = العدد الذي رآه المالك وأكّده.
create function public.fiscal_links_approve_high(p_entity text, p_from_year int, p_to_year int, p_pairs jsonb, p_expected int) returns int
language plpgsql security definer set search_path = public, pg_temp as $$
declare x jsonb; n int := 0;
begin
  if not public.is_owner() then raise exception 'owner only' using errcode = '42501'; end if;
  if p_pairs is null or jsonb_typeof(p_pairs) <> 'array' or jsonb_array_length(p_pairs) not between 1 and 2000 or jsonb_array_length(p_pairs) is distinct from p_expected then raise exception 'bad_pairs'; end if;
  for x in select value from jsonb_array_elements(p_pairs) loop
    if not exists (select 1 from fiscal_match_proposals m
        join fiscal_year_cards f on f.year = m.from_year and f.entity = m.entity and f.seq = m.from_seq and f.name = m.from_name
        join fiscal_year_cards t on t.year = m.to_year and t.entity = m.entity and t.seq = m.to_seq and t.name = m.to_name
        where m.from_year = p_from_year and m.to_year = p_to_year and m.entity = p_entity and m.class = 'high' and m.from_seq = x->>'from' and m.to_seq = x->>'to') then
      raise exception 'proposal_changed';
    end if;
    perform public.fiscal_link_approve(p_entity, p_from_year, p_to_year, array[x->>'from'], array[x->>'to'], false);
    n := n + 1;
  end loop;
  return n;
end $$;

revoke all on function public.fiscal_match_read(int, int), public.fiscal_links_approve_high(text, int, int, jsonb, int) from public, anon;
grant execute on function public.fiscal_match_read(int, int), public.fiscal_links_approve_high(text, int, int, jsonb, int) to authenticated;

commit;
