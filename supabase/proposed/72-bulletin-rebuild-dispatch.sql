-- Migration 72: تحديث ملفات PDF للنشرة تلقائياً بعد إخفاء/إظهار صنف.
-- الحالة: وافق عمر على تطبيقها 2026-12-27 (بطاقة 12:20Z). المطبَّق فعلاً يُعرف من schema_migrations؛ لا تُطبَّق مرتين.
-- الاختبار: scripts/check-bulletin-rebuild.mjs. العودة: 72-bulletin-rebuild-dispatch-rollback.sql.
--
-- كل تغيير فعلي في item_bulletin_visibility لصنف متوفر يعلّم «النشرة تحتاج تحديثاً». مهمة كل دقيقة تنتظر
-- هدوءاً 30 ثانية (أو 3 دقائق كحد أقصى لتعديلات متواصلة) ثم تطلب نشراً واحداً من GitHub (pages.yml على main).
-- الرمز في Vault باسم github_bulletin_deploy_token (صلاحية Actions على هذا المستودع وحده). بلا رمز: لا طلب.
-- ثلاث محاولات فاشلة ⇒ تنبيه تيليغرام، ويبقى التوليد الدوري احتياطاً.
-- لا تمسّ: approved_price_items، الأسعار، المخزون، الإداري، دوال الإخفاء، سياسات RLS.

begin;

do $$
begin
  if exists (select 1 from supabase_migrations.schema_migrations where version = '20261227140000') then
    raise exception 'migration 72 guard: version 20261227140000 already registered';
  end if;
  if to_regprocedure('price_feed_private.bulletin_rule_matches(text,text,text,text)') is null then
    raise exception 'migration 72 guard: migration 70 is not applied';
  end if;
end $$;

create table private.bulletin_rebuild_state (
  id boolean primary key default true check (id),
  dirty_since timestamptz,
  last_change_at timestamptz,
  request_id bigint,
  requested_at timestamptz,
  attempts integer not null default 0,
  last_ok_at timestamptz,
  last_error text
);
alter table private.bulletin_rebuild_state enable row level security;
revoke all on private.bulletin_rebuild_state from public, anon, authenticated, service_role;
insert into private.bulletin_rebuild_state default values;

create function private.mark_bulletin_rebuild() returns trigger
language plpgsql security definer set search_path = '' as $$
declare
  v_guid text := case when tg_op = 'DELETE' then old.item_guid else new.item_guid end;
  v_key text := case when tg_op = 'DELETE' then old.item_key else new.item_key end;
begin
  -- صنف غير متوفر ليس في النشرة أصلاً: لا شيء يتغيّر فيها.
  if exists (select 1 from public.approved_price_items as p
             where coalesce(p.stock_qty, 0) > 0
               and price_feed_private.bulletin_rule_matches(v_guid, v_key, p.item_guid, p.item_key)) then
    update private.bulletin_rebuild_state
      set dirty_since = coalesce(dirty_since, now()), last_change_at = now();
  end if;
  return null;
exception when others then
  -- حفظ الإخفاء أهم من تحديث الملف: لا يفشل الزر بسبب هذه الخطوة أبداً.
  raise warning 'mark_bulletin_rebuild: %', sqlerrm;
  return null;
end; $$;
revoke all on function private.mark_bulletin_rebuild() from public, anon, authenticated, service_role;

create trigger bulletin_rebuild_after_visibility_change
  after insert or delete on public.item_bulletin_visibility
  for each row execute function private.mark_bulletin_rebuild();

create function private.dispatch_bulletin_rebuild(p_now timestamptz default now()) returns text
language plpgsql security definer set search_path = '' as $$
declare
  s private.bulletin_rebuild_state%rowtype;
  v_status integer;
  v_error text;
  v_token text;
  v_missing boolean := false;
begin
  select * into s from private.bulletin_rebuild_state for update skip locked;
  if not found then return 'busy'; end if;

  -- 1) نتيجة الطلب السابق قبل أي طلب جديد.
  if s.request_id is not null then
    select r.status_code, coalesce(r.error_msg, left(r.content, 200)) into v_status, v_error
      from net._http_response as r where r.id = s.request_id;
    if not found and s.requested_at > p_now - interval '2 minutes' then
      return 'waiting_reply';
    end if;
    if v_status between 200 and 299 then
      s.last_ok_at := p_now; s.last_error := null; s.attempts := 0;
    else
      s.attempts := s.attempts + 1;
      s.last_error := left(coalesce(v_status::text, 'no reply') || ' ' || coalesce(v_error, ''), 300);
      if s.attempts >= 3 then
        perform private.notify_telegram_dispatch('automation_failure',
          '🚨 تعذّر تحديث ملفات PDF للنشرة بعد إخفاء/إظهار صنف (3 محاولات، آخر رد من GitHub: '
          || coalesce(v_status::text, 'لا رد') || '). صفحات النشرة تُخفي الصنف مباشرة، والملفات تتحدّث مع التوليد الدوري.',
          'automation-failure:bulletin-rebuild', 360, null);
        s.attempts := 0;
      else
        s.dirty_since := coalesce(s.dirty_since, s.requested_at);
        s.last_change_at := coalesce(s.last_change_at, s.requested_at);
      end if;
    end if;
    s.request_id := null;
  end if;

  -- 2) طلب واحد بعد هدوء التعديلات.
  if s.dirty_since is not null
     and (s.last_change_at <= p_now - interval '30 seconds' or s.dirty_since <= p_now - interval '3 minutes') then
    select d.decrypted_secret into v_token from vault.decrypted_secrets as d where d.name = 'github_bulletin_deploy_token';
    if coalesce(v_token, '') = '' then
      s.last_error := 'no_token';
      v_missing := true;
    else
      s.request_id := net.http_post(
        url := 'https://api.github.com/repos/ozkkhallouf-ux/tobacco-web/actions/workflows/pages.yml/dispatches',
        headers := jsonb_build_object('Authorization', 'Bearer ' || v_token, 'Accept', 'application/vnd.github+json',
          'Content-Type', 'application/json', 'User-Agent', 'ozk-bulletin-rebuild'),
        body := jsonb_build_object('ref', 'main'),
        timeout_milliseconds := 15000);
      s.requested_at := p_now; s.dirty_since := null; s.last_change_at := null;
    end if;
  end if;

  update private.bulletin_rebuild_state set dirty_since = s.dirty_since, last_change_at = s.last_change_at,
    request_id = s.request_id, requested_at = s.requested_at, attempts = s.attempts,
    last_ok_at = s.last_ok_at, last_error = s.last_error;
  return case when s.request_id is not null then 'requested'
              when s.dirty_since is null then 'idle'
              when v_missing then 'no_token'
              else 'waiting_quiet' end;
end; $$;
revoke all on function private.dispatch_bulletin_rebuild(timestamptz) from public, anon, authenticated, service_role;

select cron.schedule('bulletin-rebuild', '* * * * *', 'select private.dispatch_bulletin_rebuild();');

insert into supabase_migrations.schema_migrations (version, name, statements)
values ('20261227140000', 'bulletin_rebuild_dispatch', array['-- applied from supabase/proposed/72-bulletin-rebuild-dispatch.sql (atomic paste)']);

commit;
