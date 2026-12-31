-- تراجع الهجرة 77: يحذف المقترحات ودالتيها، ويعيد فحص الوحدة كما كان في 75. الربط المعتمد لا يُمس.
begin;
do $$
declare v_src text; a int; b int; v_old text;
begin
  select prosrc into v_src from pg_proc where oid = 'public.fiscal_link_approve(text,int,int,text[],text[],boolean)'::regprocedure;
  a := position('if coalesce(btrim(fc->0->>''unit''), '''') = ''''' in v_src);
  b := position('if (fc->0->>''factor'')::numeric is distinct from (tc->0->>''factor'')::numeric and not coalesce' in v_src);
  if a = 0 or b <= a or position('unit_name_needs_review' in v_src) = 0 then raise exception 'rollback 77 guard'; end if;
  v_old := $x$if coalesce(btrim(fc->0->>'unit'), '') = '' or btrim(fc->0->>'unit') is distinct from btrim(tc->0->>'unit') then raise exception 'base_unit_differs'; end if;
    $x$;
  v_src := left(v_src, a - 1) || v_old || substr(v_src, b);
  if md5(v_src) <> '0e9bc5dddede8312b656cb8ab0a2d2e1' then raise exception 'rollback 77 guard: body'; end if;
  execute format('create or replace function public.fiscal_link_approve(p_entity text, p_from_year int, p_to_year int, p_from text[], p_to text[], p_factor_ok boolean default false) returns uuid language plpgsql security definer set search_path = public, pg_temp as %L', v_src);
end $$;
drop function public.fiscal_links_approve_high(text, int, int, jsonb, int);
drop function public.fiscal_match_read(int, int);
drop table public.fiscal_match_proposals;
commit;
