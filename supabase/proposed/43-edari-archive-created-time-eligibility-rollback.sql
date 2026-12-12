-- تراجع Migration 43: يعيد شرط التاريخ المحاسبي على كل المُصدِرين كما في الهجرة 32 حرفياً.
-- ملف لصق ذرّي. لا بيانات تُمسّ؛ ما أُرسل بعد 43 يبقى مسجّلاً في الدفتر فلا يُعاد إرساله.

begin;

do $$
declare
  fn constant regprocedure := 'public.accounting_emitter_claim(text,text,text,text,text,date,timestamptz,boolean,text,text,integer)'::regprocedure;
  old_txt constant text := $q$    if p_doc_date < (v_cutover at time zone 'Asia/Damascus')::date then$q$;
  new_txt constant text := $q$    if p_emitter not in ('archive', 'telegram') and p_doc_date < (v_cutover at time zone 'Asia/Damascus')::date then$q$;
  d text := pg_get_functiondef(fn);
begin
  if (length(d) - length(replace(d, new_txt, ''))) / length(new_txt) <> 1 then
    raise exception 'rollback 43 guard: migration 43 condition not found exactly once';
  end if;
  execute replace(d, new_txt, old_txt);
end $$;

do $$
begin
  if position($q$p_emitter not in ('archive', 'telegram')$q$ in pg_get_functiondef('public.accounting_emitter_claim(text,text,text,text,text,date,timestamptz,boolean,text,text,integer)'::regprocedure)) > 0 then
    raise exception 'rollback 43 self-check failed';
  end if;
end $$;

commit;
