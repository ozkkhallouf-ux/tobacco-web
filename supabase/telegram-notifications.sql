-- ============================================================
-- نظام إشعارات تيليغرام الشامل — OZK TOBACCO
-- نسخة مرجعية — طُبّقت على Supabase كـ migration باسم:
--   telegram_notifications_system (2026-07-03)
--
-- البنية:
--   telegram_outbox            قائمة انتظار الإشعارات
--   notify_telegram(...)       دالة إدراج إشعار (مع منع تكرار)
--   dispatch_telegram_outbox() المُرسِل — pg_cron كل دقيقة عبر pg_net
--   triggers                   على جداول كل المجالات
--
-- المتطلبات المسبقة (موجودة من نظام التذكيرات السابق):
--   vault.secrets: telegram_bot_token
--   bot_config: owner_chat_id
--   امتدادات pg_cron + pg_net مفعّلة
--
-- حد تنبيه انخفاض المخزون: القيمة الافتراضية 50 (تُزرع أدناه في bot_config).
-- لتغييره لاحقاً إلى قيمة أخرى (مثال: 30):
--   update bot_config set value = '30' where key = 'low_stock_threshold';
-- ============================================================

-- 1) جدول صادرات الإشعارات
create table if not exists public.telegram_outbox (
  id          bigint generated always as identity primary key,
  event_type  text not null,
  message     text not null,
  dedupe_key  text,
  status      text not null default 'pending' check (status in ('pending','dispatched','sent','failed')),
  attempts    int  not null default 0,
  created_at  timestamptz not null default now(),
  sent_at     timestamptz,
  -- المرحلة أ (2026-08-31، رصد فقط): معرّف طلب pg_net المقابل لهذا الصف.
  -- سببه أن status='sent' كانت تُكتب بعد net.http_post مباشرة وقبل معرفة أي
  -- نتيجة — والدالة غير متزامنة، فـ"sent" كانت تعني "سُلّم إلى pg_net" لا
  -- "تيليغرام استلمه". قياس على الإنتاج في نافذة 6 ساعات: 241 رسالة معلَّمة
  -- sent مقابل 230 رداً ناجحاً من تيليغرام — 11 بلا رد نجاح.
  -- هذا العمود وحده يجعل الربط ممكناً؛ ولا يغيّر أي سلوك (كان ذلك في المرحلة أ).
  --
  -- المرحلة ب (2026-09-14، Codex P1 على PR #220 — راجع تعليق dispatch_telegram_outbox
  -- أدناه): status='dispatched' حالة انتقالية جديدة بين الإرسال غير المتزامن
  -- وتأكيد التسليم الحقيقي. القيد أُعيد تعريفه أدناه ليقبلها.
  net_request_id bigint
);
alter table public.telegram_outbox add column if not exists net_request_id bigint;
-- المرحلة ب: توسيع قيد CHECK ليقبل 'dispatched' — الجدول موجود أصلاً في
-- الإنتاج، فـ"create table if not exists" وحده لا يكفي لتحديث قيده.
alter table public.telegram_outbox drop constraint if exists telegram_outbox_status_check;
alter table public.telegram_outbox add constraint telegram_outbox_status_check
  check (status in ('pending','dispatched','sent','failed'));
create index if not exists telegram_outbox_pending_idx on public.telegram_outbox (status, created_at);
create index if not exists telegram_outbox_dedupe_idx  on public.telegram_outbox (dedupe_key, created_at desc) where dedupe_key is not null;
create index if not exists telegram_outbox_net_request_idx on public.telegram_outbox (net_request_id) where net_request_id is not null;
alter table public.telegram_outbox enable row level security;
comment on table public.telegram_outbox is 'قائمة انتظار إشعارات تيليغرام — يرسلها dispatch_telegram_outbox كل دقيقة';

-- 2) دالة إدراج إشعار (مع منع التكرار خلال نافذة زمنية)
create or replace function public.notify_telegram(
  p_event_type     text,
  p_message        text,
  p_dedupe_key     text default null,
  p_dedupe_minutes int  default 60
) returns void
language plpgsql security definer set search_path = public
as $$
begin
  if p_message is null or length(trim(p_message)) = 0 then return; end if;
  if p_dedupe_key is not null and exists (
    select 1 from public.telegram_outbox
    where dedupe_key = p_dedupe_key
      and created_at > now() - make_interval(mins => greatest(p_dedupe_minutes, 1))
  ) then
    return;
  end if;
  insert into public.telegram_outbox (event_type, message, dedupe_key)
  values (p_event_type, left(p_message, 3900), p_dedupe_key);
end;
$$;
revoke execute on function public.notify_telegram(text, text, text, int) from public;
revoke execute on function public.notify_telegram(text, text, text, int) from anon;
grant  execute on function public.notify_telegram(text, text, text, int) to authenticated, service_role;

-- 3) المُرسِل — نفس نمط dispatch_due_reminders (Vault + pg_net)
-- 2026-08-31: كان هنا تعريف أقدم لـdispatch_telegram_outbox بلا reply_markup،
-- يسبق التعريف الكانوني أدناه في الملف نفسه. حُذف عمداً: وجود تعريفين لدالة
-- واحدة في مصدر واحد دَينٌ خطر — أي إعادة ترتيب أو اقتطاع جزئي للملف كانت
-- تُعيد السلوك القديم بصمت. التعريف الوحيد الآن هو الكانوني أدناه، ويفرض
-- scripts/check-telegram-delivery-observability.mjs بقاءه وحيداً.
-- (الجدولة أدناه تخزّن نصّ أمر فقط، ولا تتطلب وجود الدالة وقت تنفيذها.)

-- 4) الجدولة: إرسال كل دقيقة + تنظيف يومياً
-- ============================================================================
-- المرحلة أ — عدسة رصد للتسليم. READ ONLY بالكامل.
--
-- الدالة معلَّنة stable عمداً لا volatile: PostgreSQL نفسه يرفض أي كتابة داخل
-- دالة stable وقت التنفيذ، فالقيد مفروض من المحرّك لا من التوثيق وحده.
--
-- ما تفعله: تربط كل صف outbox بردّ pg_net الحقيقي وتصنّفه. ما لا تفعله: لا
-- تكتب صفاً، ولا تغيّر status، ولا تعيد إرسال شيء، ولا تلمس dedupe.
--
-- تصنيف الرد (مبني على ما رُصد فعلاً في الإنتاج، لا على افتراض):
--   no_request     الصف بلا net_request_id (أُرسل قبل المرحلة أ)
--   no_response    لا رد بعد — إمّا لم يُعالَج بعد، أو انقضى TTL ست الساعات
--   ok_true        رد 2xx وجسمه يحمل "ok":true مع result.message_id
--   ok_false       رد 2xx لكن الجسم "ok":false — تيليغرام رفض منطقياً
--   http_error     رمز حالة غير 2xx (مثبت: 405 من مِجَسّ example.com)
--   network_error  status_code is null مع error_msg — timeout/DNS/TLS
--   unparsed       رد موجود بجسم لا يُحلَّل JSON أصلاً، أو يُحلَّل ولا
--                  يطابق أياً مما سبق. لا يُسقط الاستدعاء (Codex P2)
--
-- قيد معروف: pg_net.ttl = 6 ساعات، فما هو أقدم من ذلك يظهر no_response بلا
-- أن يعني فشلاً. لقياس أيام لا ساعات يلزم جدول telemetry مستقل — مُقترح
-- ومعروض في وصف الـPR، وغير مُنفَّذ في هذه المرحلة عمداً.
-- ============================================================================
-- private.safe_jsonb — تحويل نص إلى jsonb بلا إسقاط الاستعلام.
--
-- ملاحظة Codex P2 (2026-08-31): كانت العدسة تكتب r.content::jsonb مباشرةً
-- داخل فروع CASE. ردٌّ واحد بحالة 2xx وجسم ليس JSON — صفحة عطل من proxy أو
-- WAF مثلاً — يرفع invalid_text_representation قبل أن يُبلَغ فرع 'unparsed'،
-- فيسقط الاستدعاء كله وتختفي معه كل صفوف النافذة. أي أن العدسة تنطفئ في
-- اللحظة التي تُفتح فيها للتشخيص بالذات. والأسوأ أن فرع 'unparsed' كُتب
-- أصلاً لالتقاط الأجسام غير القابلة للتحليل، وكان عاجزاً عن التقاط واحد منها:
-- التحويل ينفجر قبله، فلم يكن يلتقط إلا JSON صالحاً بلا ok=true/false.
--
-- قرارات الصلاحية، وكلها نحو الأضيق:
--   • ليست SECURITY DEFINER — لا تلمس جدولاً ولا تحتاج صلاحية أحد، فتعمل
--     بصلاحيات المستدعي ولا تفتح أي مسار تصعيد.
--   • search_path مثبت على pg_catalog وpg_temp، والتحويل مؤهَّل صراحةً
--     بـpg_catalog.jsonb — فلا يستطيع نوع أو دالة في مخطط سابق تغيير معناه.
--   • immutable وparallel safe: التحويل دالة خالصة من النص إلى القيمة.
--   • revoke من public وanon وauthenticated، على نمط private.cron_job_health.
--     telegram_delivery_audit تستدعيها وهي security definer، فتنفَّذ بصلاحيات
--     مالكها — ولا حاجة لمنح أي دور تطبيقي حق التنفيذ.
--
-- تُلتقط فئتا خطأ التحليل وحدهما، لا others: العودة بـNULL يجب أن تعني
-- «هذا النص ليس JSON»، لا أن تبتلع خطأ بنية تحتية فتُقنّعه صفاً سليماً.
--   22P02 invalid_text_representation  نص ليس JSON صالحاً (منه '' والـHTML)
--   22P05 untranslatable_character     هروب يونيكود غير مدعوم داخل سلسلة JSON
-- ============================================================================
create schema if not exists private;

create or replace function private.safe_jsonb(p_text text)
returns jsonb
language plpgsql
immutable
parallel safe
set search_path to 'pg_catalog', 'pg_temp'
as $safe$
begin
  return p_text::pg_catalog.jsonb;
exception
  when invalid_text_representation or untranslatable_character then
    return null;
end $safe$;

revoke all on function private.safe_jsonb(text) from public, anon, authenticated;

-- ============================================================================
create or replace function public.telegram_delivery_audit(p_since interval default interval '6 hours')
returns table (
  outbox_id       bigint,
  event_type      text,
  dedupe_key      text,
  created_at      timestamptz,
  sent_at         timestamptz,
  net_request_id  bigint,
  has_response    boolean,
  status_code     integer,
  timed_out       boolean,
  error_msg       text,
  delivery_class  text,
  age             interval
)
language plpgsql
stable
security definer
-- pg_temp مذكورة صراحةً وأخيراً. بدونها تُبحث أولاً ضمنياً، فيستطيع جدول
-- مؤقت باسم telegram_outbox أن يختطف القراءة داخل security definer. مثبت
-- بالقياس (2026-08-31): بلا ذكرها عاد المِجَسّ بـ"TEMP_SHADOWED_THE_REAL_TABLE"،
-- ومع ذكرها أخيراً عاد بـ"PUBLIC_WON". نفس نمط is_owner()/is_staff() في المستودع.
set search_path to 'public', 'net', 'pg_temp'
as $$
declare
  v_jwt_role text := nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role';
begin
  -- ملاحظة Codex P1 (2026-08-31): كانت الدالة ممنوحة لـauthenticated كاملاً.
  -- وهي security definer تتجاوز RLS الخاص بـtelegram_outbox، فكان أي موظف
  -- مسجَّل الدخول يقرأ تاريخ التسليم كله ومعه dedupe_key — وتلك المفاتيح تحمل
  -- بيانات زبائن حرفياً: 'creditover:' || r.name و'creditnear:' || r.name في
  -- هذا الملف نفسه، و'collection:<customer_uuid>:<date>' كما هي في الإنتاج.
  --
  -- المرحلة أ أداة خدمة داخلية بحتة: لا واجهة تستدعيها ولا مستخدم بشري
  -- يحتاجها — فلا استثناء حتى للمالك. كلما ضاقت فتحة القراءة كان أفضل.
  --
  -- لماذا ليست is_owner(): تحققتُ من تعريفها — تقرأ JWT المستدعي
  -- (auth.jwt() -> app_metadata ->> role). ومستدعي service_role أو cron أو
  -- اتصال مباشر لا يحمل JWT إطلاقاً، فتُرجع false وتحجب المستدعي الوحيد
  -- المقصود. الحارس هنا يتبع نمط notify_telegram نفسه في هذا الملف.
  --
  -- والحماية لا تعتمد على GRANT وحده: هذا الحارس يرفض حتى لو مُنح التنفيذ
  -- بالخطأ لاحقاً.
  if v_jwt_role is not null and v_jwt_role <> 'service_role' then
    raise exception 'telegram_delivery_audit: unauthorized' using errcode = '42501';
  end if;

  return query
  select
    o.id,
    o.event_type,
    o.dedupe_key,
    o.created_at,
    o.sent_at,
    o.net_request_id,
    (r.id is not null),
    r.status_code,
    r.timed_out,
    r.error_msg,
    case
      when o.net_request_id is null then 'no_request'
      when r.id is null then 'no_response'
      when r.status_code is null then 'network_error'
      when r.status_code between 200 and 299
       and b.body is not null
       and b.body ->> 'ok' = 'true'
       and jsonb_exists(b.body -> 'result', 'message_id') then 'ok_true'
      when r.status_code between 200 and 299
       and b.body is not null
       and b.body ->> 'ok' = 'false' then 'ok_false'
      when r.status_code between 200 and 299 then 'unparsed'
      else 'http_error'
    end,
    now() - o.created_at
  from public.telegram_outbox o
  left join net._http_response r on r.id = o.net_request_id
  left join lateral (select private.safe_jsonb(r.content) as body) b on true
  where o.created_at > now() - p_since
  order by o.created_at desc;
end $$;

revoke all on function public.telegram_delivery_audit(interval) from public, anon, authenticated;
grant execute on function public.telegram_delivery_audit(interval) to service_role;

select cron.schedule('dispatch-telegram-outbox', '* * * * *', 'select public.dispatch_telegram_outbox();');
select cron.schedule('cleanup-telegram-outbox', '30 0 * * *',
  $cron$delete from public.telegram_outbox where status <> 'pending' and created_at < now() - interval '14 days'$cron$);

-- 5) حد تنبيه انخفاض المخزون (قابل للتعديل من bot_config)
insert into public.bot_config (key, value)
values ('low_stock_threshold', '50')
on conflict (key) do nothing;

-- ============================================================
-- Triggers — مجال: طلبات واتساب
-- ============================================================
create or replace function public.tg_notify_whatsapp_order()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  perform public.notify_telegram(
    'whatsapp_order',
    '🛒 طلب واتساب جديد' || chr(10)
    || 'الزبون: ' || coalesce(new.customer_name, new.phone_number, 'غير معروف')
    || case when new.region is not null and new.region <> '' then chr(10) || 'المنطقة: ' || new.region else '' end
    || case when new.total_amount is not null then chr(10) || 'الإجمالي: ' || to_char(new.total_amount, 'FM999,999,999,990') else '' end
    || case when new.message_text is not null and new.message_text <> '' then chr(10) || 'الرسالة: ' || left(new.message_text, 200) else '' end,
    null, 0);
  return null;
end;
$$;
revoke execute on function public.tg_notify_whatsapp_order() from public;
revoke execute on function public.tg_notify_whatsapp_order() from anon;
revoke execute on function public.tg_notify_whatsapp_order() from authenticated;
drop trigger if exists trg_notify_whatsapp_order on public.whatsapp_orders;
create trigger trg_notify_whatsapp_order
after insert on public.whatsapp_orders
for each row execute function public.tg_notify_whatsapp_order();

-- ============================================================
-- Triggers — مجال: طلبات العملاء (من الموقع)
-- ============================================================
create or replace function public.tg_notify_customer_request()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  perform public.notify_telegram(
    'customer_request',
    '📩 طلب عميل جديد' || chr(10)
    || 'العميل: ' || coalesce(new.customer, 'غير محدد')
    || case when new.request_type is not null then chr(10) || 'النوع: ' || new.request_type else '' end
    || case when new.channel is not null then chr(10) || 'القناة: ' || new.channel else '' end
    || case when new.note is not null and new.note <> '' then chr(10) || 'ملاحظة: ' || left(new.note, 200) else '' end,
    null, 0);
  return null;
end;
$$;
revoke execute on function public.tg_notify_customer_request() from public;
revoke execute on function public.tg_notify_customer_request() from anon;
revoke execute on function public.tg_notify_customer_request() from authenticated;
drop trigger if exists trg_notify_customer_request on public.customer_requests;
create trigger trg_notify_customer_request
after insert on public.customer_requests
for each row execute function public.tg_notify_customer_request();

-- ============================================================
-- Triggers — مجال: الدفعات المالية
-- ============================================================
create or replace function public.tg_notify_payment()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  perform public.notify_telegram(
    'payment',
    '💵 دفعة جديدة' || chr(10)
    || 'العميل: ' || coalesce(new.customer_name, new.customer_key, 'غير محدد') || chr(10)
    || 'المبلغ: ' || to_char(coalesce(new.amount, 0), 'FM999,999,999,990.##')
    || case when new.payment_date is not null then chr(10) || 'التاريخ: ' || to_char(new.payment_date, 'YYYY-MM-DD') else '' end
    || case when new.notes is not null and new.notes <> '' then chr(10) || 'ملاحظة: ' || left(new.notes, 200) else '' end,
    null, 0);
  return null;
end;
$$;
revoke execute on function public.tg_notify_payment() from public;
revoke execute on function public.tg_notify_payment() from anon;
revoke execute on function public.tg_notify_payment() from authenticated;
drop trigger if exists trg_notify_payment on public.payment_records;
create trigger trg_notify_payment
after insert on public.payment_records
for each row execute function public.tg_notify_payment();

-- ============================================================
-- Triggers — مجال: تغييرات الأسعار (تجميع عند التعديل الجماعي)
-- ============================================================
-- تنسيق أرقام المواد وأسعارها بخانتين عشريتين كحد أقصى ('#' ليست خانة رقم في to_char).
create or replace function public.ozk_fmt_num(v numeric)
returns text
language sql
immutable
set search_path = ''
as $f$
  select rtrim(pg_catalog.to_char(v, 'FM999,999,999,990.99'), '.')
$f$;
revoke execute on function public.ozk_fmt_num(numeric) from public, anon, authenticated;

create or replace function public.tg_notify_price_changes()
returns trigger language plpgsql security definer set search_path = public
as $$
declare
  n int;
  r record;
  msg text;
begin
  select count(*) into n
  from new_rows nw join old_rows ow using (id)
  where nw.sale_price  is distinct from ow.sale_price
     or nw.unit1_price is distinct from ow.unit1_price
     or nw.unit2_price is distinct from ow.unit2_price;

  if n = 0 then return null; end if;

  if n > 5 then
    perform public.notify_telegram('price_change',
      '💰 تعديل أسعار جماعي: تغيّرت أسعار ' || n || ' مادة',
      'price:bulk', 30);
  else
    for r in
      select nw.item_key, coalesce(nw.item_name, nw.item_key) as item_name,
             ow.sale_price as old_price, nw.sale_price as new_price
      from new_rows nw join old_rows ow using (id)
      where nw.sale_price  is distinct from ow.sale_price
         or nw.unit1_price is distinct from ow.unit1_price
         or nw.unit2_price is distinct from ow.unit2_price
    loop
      msg := '💰 تعديل سعر: ' || r.item_name;
      if r.old_price is distinct from r.new_price then
        msg := msg || chr(10) || 'السعر: '
            || coalesce(public.ozk_fmt_num(r.old_price), '—')
            || ' ← '
            || coalesce(public.ozk_fmt_num(r.new_price), '—');
      end if;
      perform public.notify_telegram('price_change', msg, 'price:' || r.item_key, 10);
    end loop;
  end if;
  return null;
end;
$$;
revoke execute on function public.tg_notify_price_changes() from public;
revoke execute on function public.tg_notify_price_changes() from anon;
revoke execute on function public.tg_notify_price_changes() from authenticated;
drop trigger if exists trg_notify_price_changes on public.approved_price_items;
create trigger trg_notify_price_changes
after update on public.approved_price_items
referencing old table as old_rows new table as new_rows
for each statement execute function public.tg_notify_price_changes();

-- مواد جديدة تُضاف للائحة
create or replace function public.tg_notify_new_price_items()
returns trigger language plpgsql security definer set search_path = public
as $$
declare
  n int;
  r record;
begin
  select count(*) into n from new_rows;
  if n = 0 then return null; end if;
  if n > 5 then
    perform public.notify_telegram('price_item_new',
      '🆕 أُضيفت ' || n || ' مادة جديدة إلى لائحة الأسعار',
      'price-new:bulk', 30);
  else
    for r in select coalesce(item_name, item_key) as item_name, sale_price from new_rows loop
      perform public.notify_telegram('price_item_new',
        '🆕 مادة جديدة في اللائحة: ' || r.item_name
        || case when r.sale_price is not null then chr(10) || 'السعر: ' || public.ozk_fmt_num(r.sale_price) else '' end,
        null, 0);
    end loop;
  end if;
  return null;
end;
$$;
revoke execute on function public.tg_notify_new_price_items() from public;
revoke execute on function public.tg_notify_new_price_items() from anon;
revoke execute on function public.tg_notify_new_price_items() from authenticated;
drop trigger if exists trg_notify_new_price_items on public.approved_price_items;
create trigger trg_notify_new_price_items
after insert on public.approved_price_items
referencing new table as new_rows
for each statement execute function public.tg_notify_new_price_items();

-- ============================================================
-- مجال: المخزون (انخفاض/نفاد)
-- ============================================================
-- 2026-10-03: أُوقف trg_notify_stock_alerts (كان ينبّه على كل صنف يعبر
-- low_stock_threshold أو الصفر). قرار المالك: التنبيه للأصناف المهمة حسب صافي
-- مبيع آخر 30 يوماً وحدها، برسالة مرتبة بالأولوية. البديل خارج SQL:
--   src/stock-alert-priority.js + scripts/stock-priority-alerts.mjs
--   + .github/workflows/stock-priority-alerts.yml — ويكتب عبر notify_telegram.
-- الترحيل: supabase/migrations/20261003034544_retire_all_items_stock_alert_trigger.sql (مطبّق على الإنتاج 2026-10-03)
drop trigger if exists trg_notify_stock_alerts on public.approved_price_items;
drop function if exists public.tg_notify_stock_alerts();

-- ============================================================
-- Triggers — مجال: حدود الائتمان
-- ============================================================
create or replace function public.tg_notify_credit_limit()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  if tg_op = 'UPDATE' and new.credit_limit is not distinct from old.credit_limit then
    return null;
  end if;
  perform public.notify_telegram(
    'credit_limit',
    '🧾 ' || case when tg_op = 'INSERT' then 'حد ائتمان جديد' else 'تعديل حد ائتمان' end || chr(10)
    || 'العميل: ' || coalesce(new.customer_name, new.customer_key, 'غير محدد') || chr(10)
    || case when tg_op = 'UPDATE'
        then 'الحد: ' || coalesce(to_char(old.credit_limit, 'FM999,999,999,990.##'), '—') || ' ← ' || coalesce(to_char(new.credit_limit, 'FM999,999,999,990.##'), '—')
        else 'الحد: ' || coalesce(to_char(new.credit_limit, 'FM999,999,999,990.##'), '—')
       end,
    null, 0);
  return null;
end;
$$;
revoke execute on function public.tg_notify_credit_limit() from public;
revoke execute on function public.tg_notify_credit_limit() from anon;
revoke execute on function public.tg_notify_credit_limit() from authenticated;
drop trigger if exists trg_notify_credit_limit on public.customer_credit_limits;
create trigger trg_notify_credit_limit
after insert or update on public.customer_credit_limits
for each row execute function public.tg_notify_credit_limit();

-- ============================================================
-- Triggers — مجال: التقارير اليومية
-- ============================================================
create or replace function public.tg_notify_daily_sales()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  perform public.notify_telegram(
    'daily_sales',
    '📊 ملخص المبيعات اليومية' || chr(10)
    || 'المبيعات: '  || to_char(coalesce(new.total_sales, 0),  'FM999,999,999,990.##') || chr(10)
    || 'النقدي: '    || to_char(coalesce(new.total_cash, 0),   'FM999,999,999,990.##') || chr(10)
    || 'الآجل: '     || to_char(coalesce(new.total_credit, 0), 'FM999,999,999,990.##'),
    'sales:' || to_char(now(), 'YYYY-MM-DD'), 120);
  return null;
end;
$$;
revoke execute on function public.tg_notify_daily_sales() from public;
revoke execute on function public.tg_notify_daily_sales() from anon;
revoke execute on function public.tg_notify_daily_sales() from authenticated;
drop trigger if exists trg_notify_daily_sales on public.daily_sales_summary;
create trigger trg_notify_daily_sales
after insert on public.daily_sales_summary
for each row execute function public.tg_notify_daily_sales();

-- رسالة واحدة لكل تاريخ لتقريرَي الحركة والجرد (supabase/proposed/19 و20، مطبّقتان على الإنتاج
-- 2026-10-21 16:28Z و2026-10-22 02:47Z، وغير مسجلتين في schema_migrations). الدالتان أدناه مطابقتان
-- حرفياً للإنتاج (md5(prosrc): الحركة 287872ff…، الجرد 578be73e…) ويحرسهما
-- scripts/check-daily-report-once-per-date.mjs. لا تُعِد منطق النافذة الزمنية القديم (720/1200 دقيقة).
-- سجلّ المطالبة الذرّية بالتاريخ (المفتاح الأساسي يمنع رسالتين لنفس التاريخ):
create table if not exists private.daily_report_notifications (
  report_kind text not null check (report_kind in ('daily_movement', 'inventory_report')),
  report_date date not null,
  outbox_id   bigint,
  claimed_at  timestamptz not null default now(),
  primary key (report_kind, report_date)
);
revoke all on table private.daily_report_notifications from public;
do $grants$
begin
  if exists (select 1 from pg_roles where rolname = 'anon') then
    execute 'revoke all on table private.daily_report_notifications from anon, authenticated';
  end if;
end
$grants$;

CREATE OR REPLACE FUNCTION public.tg_notify_daily_movement()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  previous_payments jsonb := '[]'::jsonb;
  payment_count integer := 0;
  payment_total numeric := 0;
  payment_lines text := '';
  v_date date := coalesce(new.report_date, (now() at time zone 'Asia/Damascus')::date);
  v_key text := 'movement:' || coalesce(new.report_date, (now() at time zone 'Asia/Damascus')::date)::text;
  v_claimed integer := 0;
  v_outbox bigint;
begin
  -- once-per-date:v1 (proposed/19) — رسالة واحدة لكل تاريخ تقرير
  if v_date >= (now() at time zone 'Asia/Damascus')::date - 14 then
    insert into private.daily_report_notifications (report_kind, report_date)
    values ('daily_movement', v_date)
    on conflict do nothing;
    get diagnostics v_claimed = row_count;
    if v_claimed = 1 then
      perform public.notify_telegram(
        'daily_movement',
        '📈 وصل تقرير الحركة اليومية — ' || coalesce(to_char(new.report_date, 'YYYY-MM-DD'), 'بدون تاريخ'),
        v_key,
        20160
      );
      select o.id into v_outbox from public.telegram_outbox o where o.dedupe_key = v_key order by o.id desc limit 1;
      if v_outbox is null then
        delete from private.daily_report_notifications where report_kind = 'daily_movement' and report_date = v_date;
      else
        update private.daily_report_notifications set outbox_id = v_outbox
        where report_kind = 'daily_movement' and report_date = v_date;
      end if;
    end if;
  end if;

  select coalesce(r.payload->'payments', '[]'::jsonb)
    into previous_payments
  from public.daily_movement_reports r
  where r.report_date = new.report_date
    and r.id <> new.id
    and r.created_at < new.created_at
  order by r.created_at desc
  limit 1;

  previous_payments := coalesce(previous_payments, '[]'::jsonb);

  with new_payments as (
    select p
    from jsonb_array_elements(coalesce(new.payload->'payments', '[]'::jsonb)) p
    where not exists (
      select 1
      from jsonb_array_elements(previous_payments) old_p
      where old_p = p
    )
  )
  select
    count(*)::integer,
    coalesce(sum(coalesce(nullif(p->>'amount', '')::numeric, nullif(p->>'paid', '')::numeric, 0)), 0),
    coalesce(string_agg(
      '• ' || coalesce(nullif(trim(p->>'customer'), ''), 'زبون غير محدد')
      || ' — ' || to_char(coalesce(nullif(p->>'amount', '')::numeric, nullif(p->>'paid', '')::numeric, 0), 'FM999,999,990.00') || ' $'
      || case when nullif(trim(p->>'notes'), '') is not null then chr(10) || '  ' || left(trim(p->>'notes'), 120) else '' end,
      chr(10)
      order by coalesce(nullif(p->>'amount', '')::numeric, nullif(p->>'paid', '')::numeric, 0) desc
    ), '')
  into payment_count, payment_total, payment_lines
  from new_payments;

  if payment_count > 0 then
    perform public.notify_telegram(
      'ameen_payment',
      left(
        '💵 دفعات جديدة من الأمين — ' || coalesce(to_char(new.report_date, 'YYYY-MM-DD'), 'بدون تاريخ')
        || chr(10) || 'العدد: ' || payment_count
        || ' — الإجمالي: ' || to_char(payment_total, 'FM999,999,990.00') || ' $'
        || chr(10) || chr(10) || payment_lines,
        3900
      ),
      'ameen-payments:' || coalesce(new.report_date::text, to_char(now(), 'YYYY-MM-DD'))
        || ':' || md5(coalesce((new.payload->'payments')::text, '[]')),
      1440
    );
  end if;

  return null;
end;
$function$;
drop trigger if exists trg_notify_daily_movement on public.daily_movement_reports;
create trigger trg_notify_daily_movement
after insert on public.daily_movement_reports
for each row execute function public.tg_notify_daily_movement();

-- أول تقرير جرد في اليوم = إشارة أن مزامنة الأمين تعمل
CREATE OR REPLACE FUNCTION public.tg_notify_inventory_report()
 RETURNS trigger
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO 'public'
AS $function$
declare
  item_count int := null;
  v_date date := coalesce(new.report_date, (now() at time zone 'Asia/Damascus')::date);
  v_key text := 'inventory:' || coalesce(new.report_date, (now() at time zone 'Asia/Damascus')::date)::text;
  v_claimed integer := 0;
  v_outbox bigint;
begin
  -- once-per-date:v1 (proposed/20) — رسالة واحدة لكل تاريخ تقرير
  if v_date < (now() at time zone 'Asia/Damascus')::date - 14 then
    return null;
  end if;
  insert into private.daily_report_notifications (report_kind, report_date)
  values ('inventory_report', v_date)
  on conflict do nothing;
  get diagnostics v_claimed = row_count;
  if v_claimed = 0 then
    return null;
  end if;
  if jsonb_typeof(new.items) = 'array' then
    item_count := jsonb_array_length(new.items);
  end if;
  perform public.notify_telegram(
    'inventory_report',
    '📦 وصل تقرير الجرد اليومي من الأمين'
    || case when item_count is not null then chr(10) || 'عدد المواد: ' || item_count else '' end,
    v_key, 20160);
  select o.id into v_outbox from public.telegram_outbox o where o.dedupe_key = v_key order by o.id desc limit 1;
  if v_outbox is null then
    delete from private.daily_report_notifications where report_kind = 'inventory_report' and report_date = v_date;
  else
    update private.daily_report_notifications set outbox_id = v_outbox
    where report_kind = 'inventory_report' and report_date = v_date;
  end if;
  return null;
end;
$function$;
revoke execute on function public.tg_notify_inventory_report() from public;
revoke execute on function public.tg_notify_inventory_report() from anon;
revoke execute on function public.tg_notify_inventory_report() from authenticated;
drop trigger if exists trg_notify_inventory_report on public.inventory_reports;
create trigger trg_notify_inventory_report
after insert on public.inventory_reports
for each row execute function public.tg_notify_inventory_report();

-- ============================================================
-- Triggers — مجال: أرشفة المستندات (تجميع)
-- ============================================================
create or replace function public.tg_notify_shared_documents()
returns trigger language plpgsql security definer set search_path = public
as $$
declare n int;
begin
  select count(*) into n from new_rows;
  if n > 0 then
    perform public.notify_telegram('documents',
      '📄 أرشفة مستندات جديدة: ' || n || ' مستند',
      'docs', 30);
  end if;
  return null;
end;
$$;
revoke execute on function public.tg_notify_shared_documents() from public;
revoke execute on function public.tg_notify_shared_documents() from anon;
revoke execute on function public.tg_notify_shared_documents() from authenticated;
drop trigger if exists trg_notify_shared_documents on public.shared_documents;
create trigger trg_notify_shared_documents
after insert on public.shared_documents
referencing new table as new_rows
for each statement execute function public.tg_notify_shared_documents();

-- ============================================================
-- Triggers — مجال: تكاليف المواد (تجميع بإشعار واحد كل 12 ساعة)
-- ============================================================
create or replace function public.tg_notify_item_costs()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  perform public.notify_telegram('item_costs', '🧮 تحدّثت تكاليف المواد من الأمين', 'costs', 720);
  return null;
end;
$$;
revoke execute on function public.tg_notify_item_costs() from public;
revoke execute on function public.tg_notify_item_costs() from anon;
revoke execute on function public.tg_notify_item_costs() from authenticated;
drop trigger if exists trg_notify_item_costs on public.item_costs;
create trigger trg_notify_item_costs
after insert or update on public.item_costs
for each statement execute function public.tg_notify_item_costs();

-- ============================================================
-- Triggers — مجال: مخاطر حدود الائتمان (تجاوز/اقتراب 90%)
-- يُفحص عند وصول تقرير الأرصدة من الأمين (source=ameen_customer_balances)
-- الدالة لا ترمي استثناء أبداً كي لا تكسر إدراج تقرير المزامنة.
-- (مطبَّقة كـ migration باسم credit_limit_risk_alerts)
-- ============================================================
create or replace function public.tg_notify_credit_risk()
returns trigger language plpgsql security definer set search_path = public
as $$
declare
  r record;
  n_over int := 0;
  n_near int := 0;
begin
  if new.source is distinct from 'ameen_customer_balances'
     or jsonb_typeof(new.items) is distinct from 'array' then
    return null;
  end if;

  select
    count(*) filter (where bal >= lim) as c_over,
    count(*) filter (where bal >= lim * 0.9 and bal < lim) as c_near
  into n_over, n_near
  from (
    select coalesce(nullif(e->>'balance','')::numeric, 0) as bal,
           coalesce(nullif(e->>'creditLimit','')::numeric, 0) as lim
    from jsonb_array_elements(new.items) e
  ) t
  where lim > 0;

  if n_over > 8 then
    perform public.notify_telegram('credit_over',
      '🚫 ' || n_over || ' زبون تجاوزوا حد الائتمان — راجع تقرير الأرصدة',
      'creditover:bulk', 360);
  elsif n_over > 0 then
    for r in
      select e->>'name' as name,
             coalesce(nullif(e->>'balance','')::numeric, 0) as bal,
             coalesce(nullif(e->>'creditLimit','')::numeric, 0) as lim
      from jsonb_array_elements(new.items) e
      where coalesce(nullif(e->>'creditLimit','')::numeric, 0) > 0
        and coalesce(nullif(e->>'balance','')::numeric, 0) >= coalesce(nullif(e->>'creditLimit','')::numeric, 0)
      limit 8
    loop
      perform public.notify_telegram('credit_over',
        '🚫 تجاوز حد الائتمان' || chr(10)
        || 'الزبون: ' || coalesce(r.name, 'غير معروف') || chr(10)
        || 'الرصيد: ' || to_char(r.bal, 'FM999,999,999,990.##')
        || ' / الحد: ' || to_char(r.lim, 'FM999,999,999,990.##'),
        'creditover:' || coalesce(r.name, '?'), 360);
    end loop;
  end if;

  if n_near > 8 then
    perform public.notify_telegram('credit_near',
      '⚠️ ' || n_near || ' زبون اقتربوا من حد الائتمان (90%+)',
      'creditnear:bulk', 360);
  elsif n_near > 0 then
    for r in
      select e->>'name' as name,
             coalesce(nullif(e->>'balance','')::numeric, 0) as bal,
             coalesce(nullif(e->>'creditLimit','')::numeric, 0) as lim
      from jsonb_array_elements(new.items) e
      where coalesce(nullif(e->>'creditLimit','')::numeric, 0) > 0
        and coalesce(nullif(e->>'balance','')::numeric, 0) >= coalesce(nullif(e->>'creditLimit','')::numeric, 0) * 0.9
        and coalesce(nullif(e->>'balance','')::numeric, 0) <  coalesce(nullif(e->>'creditLimit','')::numeric, 0)
      limit 8
    loop
      perform public.notify_telegram('credit_near',
        '⚠️ اقتراب من حد الائتمان' || chr(10)
        || 'الزبون: ' || coalesce(r.name, 'غير معروف') || chr(10)
        || 'الرصيد: ' || to_char(r.bal, 'FM999,999,999,990.##')
        || ' / الحد: ' || to_char(r.lim, 'FM999,999,999,990.##'),
        'creditnear:' || coalesce(r.name, '?'), 360);
    end loop;
  end if;

  return null;
exception when others then
  -- لا نكسر إدراج التقرير أبداً بسبب خطأ في التنبيه
  return null;
end;
$$;
revoke execute on function public.tg_notify_credit_risk() from public;
revoke execute on function public.tg_notify_credit_risk() from anon;
revoke execute on function public.tg_notify_credit_risk() from authenticated;
drop trigger if exists trg_notify_credit_risk on public.inventory_reports;
create trigger trg_notify_credit_risk
after insert on public.inventory_reports
for each row execute function public.tg_notify_credit_risk();

-- ============================================================
-- إشعارات بأزرار تفاعلية (reply_markup) — أساس أزرار تجهيز/رفض الطلبات
-- (مطبَّقة كـ migration باسم morning_report_and_order_buttons)
-- ============================================================
alter table public.telegram_outbox add column if not exists reply_markup jsonb;

-- ملاحظة: الإصدار القديم notify_telegram(text,text,text,int) بلا reply_markup
-- حُذف صراحة بعد إضافة النسخة بخمسة معاملات (وإلا يصير تعارض استدعاء غامض):
--   drop function if exists public.notify_telegram(text, text, text, int);
-- الدالة الداخلية الفعلية (بلا تحقق تفويض) — بمخطط private فلا تُكشف عبر PostgREST.
-- تُستدعى مباشرة فقط من كود داخلي موثوق سبق أن حسم صلاحية المستدعي بنفسه
-- (مثال: smart_inventory_complete_session بعد التحقق من is_counter()/is_owner()).
create or replace function private.notify_telegram_dispatch(
  p_event_type     text,
  p_message        text,
  p_dedupe_key     text default null,
  p_dedupe_minutes int  default 60,
  p_reply_markup   jsonb default null
) returns void
language plpgsql security definer set search_path = public
as $$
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
$$;
revoke all on function private.notify_telegram_dispatch(text, text, text, int, jsonb) from public, anon, authenticated;
grant execute on function private.notify_telegram_dispatch(text, text, text, int, jsonb) to service_role;

-- البوابة العامة: تحقق تفويض ثم تفويض للدالة الداخلية.
-- ملاحظة: current_user داخل دالة SECURITY DEFINER يصير مالك الدالة (postgres) دائماً بغض النظر
-- عن المستدعي الفعلي، لذلك current_user لا يصلح كمعيار تمييز هنا. الاعتماد بدلاً منه على:
--  - JWT role claim (يعكس هوية المتصل الحقيقية عبر PostgREST، لا يتأثر بـ SECURITY DEFINER)
--  - غياب سياق PostgREST أصلاً (اتصال مباشر: pg_cron/postgres/migrations) = وصول موثوق أصلاً
--  - pg_trigger_depth() > 0 = استدعاء من داخل trigger شرعي على جدول أعمال
--  - is_staff() = مستخدم موظف مخوّل صراحة
create or replace function public.notify_telegram(
  p_event_type     text,
  p_message        text,
  p_dedupe_key     text default null,
  p_dedupe_minutes int  default 60,
  p_reply_markup   jsonb default null
) returns void
language plpgsql security definer set search_path = public
as $$
declare
  v_jwt_role text := nullif(current_setting('request.jwt.claims', true), '')::jsonb ->> 'role';
begin
  if not (
    v_jwt_role is null
    or v_jwt_role = 'service_role'
    or pg_trigger_depth() > 0
    or public.is_staff()
  ) then
    raise exception 'notify_telegram: unauthorized direct call' using errcode = '42501';
  end if;

  perform private.notify_telegram_dispatch(p_event_type, p_message, p_dedupe_key, p_dedupe_minutes, p_reply_markup);
end;
$$;
revoke execute on function public.notify_telegram(text, text, text, int, jsonb) from public;
revoke execute on function public.notify_telegram(text, text, text, int, jsonb) from anon;
grant  execute on function public.notify_telegram(text, text, text, int, jsonb) to authenticated, service_role;

-- المرحلة ب (2026-09-14، رد على ملاحظة Codex P1 على PR #220):
-- المرحلة أ (أعلاه في تعليق net_request_id) رصدت المشكلة فقط: status='sent'
-- كانت تُكتب فور استدعاء net.http_post غير المتزامن، بلا أي تحقق من ردّ
-- تيليغرام الفعلي — فرسالة فشل تسليمها الحقيقي كانت تُسجَّل "مُرسَلة" ولا
-- تُعاد أبداً. القياس وقتها: 241 مُعلَّمة sent مقابل 230 نجاح فعلي (11 ضائعة).
--
-- الحل هنا: حلقتا معالجة بدل حلقة واحدة.
--   ١) حلقة المطابقة (reconcile): تمرّ على الصفوف 'dispatched' من الدورة
--      السابقة، وتصنّف كل صف حسب ردّه الحقيقي في net._http_response بنفس
--      منطق تصنيف telegram_delivery_audit تماماً (استعمال private.safe_jsonb
--      لا cast مباشر): نجاح 2xx وok=true → 'sent'؛ لا ردّ بعد (لم تمرّ
--      net._http_response بعد) → تبقى 'dispatched' لدورة تالية؛ أي فشل آخر
--      (لا ردّ إطلاقاً/network_error/http_error/ok=false/unparsed) → 'pending'
--      لإعادة المحاولة إن كانت attempts < الحد الأقصى، وإلا 'failed' نهائياً.
--   ٢) حلقة الإرسال (dispatch): كما كانت تماماً، فقط status الناتج بعد
--      net.http_post صار 'dispatched' لا 'sent' — لأن الإرسال غير متزامن ولا
--      يثبت التسليم بذاته.
-- الحد الأقصى للمحاولات 5 — بعده تتوقف إعادة المحاولة الفورية (يبقى 'failed'
-- ظاهراً في telegram_delivery_audit)، لكنه ليس نهائياً: انظر خطوة الإحياء
-- أدناه (Codex P1 الثالث، PR #220).
create or replace function public.dispatch_telegram_outbox()
returns void
language plpgsql security definer
set search_path to 'public', 'net', 'vault', 'extensions'
as $$
declare
  r             record;
  tok           text;
  chat          bigint;
  body          jsonb;
  rid           bigint;
  v_delivery    text;
  max_attempts  constant int := 5;
begin
  -- ٠) إحياء الفاشل نهائياً بعد تهدئة ساعة (Codex P1 الثالث، PR #220): عطل
  --    تيليغرام/pg_net عابر أطول من دورة المحاولات الخمس (تُستهلَك خلال
  --    دقائق لأن dispatch_telegram_outbox يعمل كل دقيقة) لا يجوز أن يُسقط
  --    تنبيهاً حرجاً للأبد فقط لأن الخدمة كانت متعطلة وقت الاستنفاد —
  --    وخصوصاً أن الجهة المُنتِجة (مثل monitor_project_tasks) تعتبر تنبيهها
  --    "مُرسَلاً" فور قبول الإدراج في الطابور ولا تعيد المحاولة أبداً بنفسها.
  --    تُعاد كل صف 'failed' إلى 'pending' بمحاولات صفرية بعد ساعة من آخر
  --    محاولة، فتُمنح دورة خمس محاولات كاملة أخرى إن كانت الخدمة عادت. الحد
  --    الطبيعي الوحيد المتبقي هو تنظيف الصفوف الأقدم من 14 يوماً.
  update public.telegram_outbox
  set status = 'pending', attempts = 0
  where status = 'failed'
    and sent_at < now() - interval '1 hour';

  -- ١) حلقة المطابقة: تصنيف الصفوف المُرسَلة سابقاً حسب ردّها الحقيقي
  for r in
    select o.id, o.attempts, o.sent_at, resp.status_code, resp.timed_out, resp.error_msg, resp.content
    from public.telegram_outbox o
    left join net._http_response resp on resp.id = o.net_request_id
    where o.status = 'dispatched'
  loop
    v_delivery := case
      when r.status_code is null and r.error_msg is null and not coalesce(r.timed_out, false)
        then case
          -- لم يصل ردّ pg_net بعد وما زال ضمن الهامش الطبيعي — انتظر الدورة التالية
          when r.sent_at > now() - interval '15 minutes' then 'no_response'
          -- تجاوز الهامش بلا ردّ إطلاقاً (تعطّل pg_net أو انتهاء نافذة استبقاء
          -- رده الست ساعات): عامله كخطأ شبكة كي لا يبقى معلَّقاً بلا حدّ زمني
          else 'network_error'
        end
      when r.timed_out or r.error_msg is not null
        then 'network_error'
      when r.status_code between 200 and 299
        then case
          -- Codex P1 الرابع (PR #220): ok=true وحدها لا تثبت أن تيليغرام
          -- استلم الرسالة فعلاً — نفس شكل الجسم الذي يصنّفه
          -- telegram_delivery_audit() 'unparsed' لغياب result.message_id
          -- يجب أن يُعامَل هنا معاملة مطابقة تماماً، لا 'sent' نهائياً.
          when private.safe_jsonb(r.content) is null then 'unparsed'
          when (private.safe_jsonb(r.content) ->> 'ok') = 'true'
           and jsonb_exists(private.safe_jsonb(r.content) -> 'result', 'message_id') then 'ok_true'
          when (private.safe_jsonb(r.content) ->> 'ok') = 'false' then 'ok_false'
          else 'unparsed' -- ok=true بلا message_id، أو شكل جسم آخر غير متوقع
        end
      else 'http_error'
    end;

    if v_delivery = 'no_response' then
      continue; -- يبقى 'dispatched'، لا تغيير
    elsif v_delivery = 'ok_true' then
      update public.telegram_outbox set status = 'sent', sent_at = now() where id = r.id;
    elsif r.attempts < max_attempts then
      update public.telegram_outbox set status = 'pending' where id = r.id; -- إعادة محاولة
    else
      update public.telegram_outbox set status = 'failed' where id = r.id; -- استنفدت المحاولات الآن (تُحيا لاحقاً)
    end if;
  end loop;

  -- ٢) حلقة الإرسال: كما كانت تماماً، فقط الحالة الناتجة 'dispatched' لا 'sent'
  select decrypted_secret into tok
  from vault.decrypted_secrets where name = 'telegram_bot_token' limit 1;
  if tok is null then return; end if;

  select value::bigint into chat
  from public.bot_config where key = 'owner_chat_id' limit 1;
  if chat is null then return; end if;

  for r in
    select id, message, reply_markup from public.telegram_outbox
    where status = 'pending'
    order by created_at asc
    limit 20  -- ضمن حدود تيليغرام
  loop
    body := jsonb_build_object('chat_id', chat, 'text', r.message);
    if r.reply_markup is not null then
      body := body || jsonb_build_object('reply_markup', r.reply_markup);
    end if;
    rid := net.http_post(
      url     := 'https://api.telegram.org/bot' || tok || '/sendMessage',
      headers := jsonb_build_object('Content-Type', 'application/json'),
      body    := body
    );
    update public.telegram_outbox
    set status = 'dispatched', sent_at = now(), attempts = attempts + 1, net_request_id = rid
    where id = r.id;
  end loop;
end;
$$;

-- Codex P1 (PR #220، بعد commit 1d00f10): الدالة SECURITY DEFINER ولم تكن
-- محجوبة عن PUBLIC — أي مستدعي PostgREST مجهول قادر على استدعاء
-- /rest/v1/rpc/dispatch_telegram_outbox مباشرة، فيستهلك محاولات إعادة
-- الإرسال الخمس عمداً ويدفع تنبيهات حرجة إلى فترة تهدئة failed لساعة كاملة.
-- الحجب يقتصر على pg_cron (الذي يستدعيها كـ service/superuser بمعزل عن
-- هذه الأدوار) دون أن يمسّ تشغيلها المجدول.
revoke execute on function public.dispatch_telegram_outbox() from public, anon, authenticated;

-- طلب واتساب جديد: أزرار تجهيز/رفض مباشرة على الإشعار
-- (زر «✅ تجهيز» → whatsapp_orders.status='processing'، «❌ رفض» → 'rejected'،
--  المعالجة الفعلية بالبوت: supabase/functions/telegram-webhook/index.ts → handleOrderAction)
create or replace function public.tg_notify_whatsapp_order()
returns trigger language plpgsql security definer set search_path = public
as $$
begin
  perform public.notify_telegram(
    'whatsapp_order',
    '🛒 طلب واتساب جديد' || chr(10)
    || 'الزبون: ' || coalesce(new.customer_name, new.phone_number, 'غير معروف')
    || case when new.region is not null and new.region <> '' then chr(10) || 'المنطقة: ' || new.region else '' end
    || case when new.total_amount is not null then chr(10) || 'الإجمالي: ' || to_char(new.total_amount, 'FM999,999,999,990') else '' end
    || case when new.message_text is not null and new.message_text <> '' then chr(10) || 'الرسالة: ' || left(new.message_text, 200) else '' end,
    null, 0,
    jsonb_build_object('inline_keyboard', jsonb_build_array(jsonb_build_array(
      jsonb_build_object('text', '✅ تجهيز', 'callback_data', 'order|accept|' || new.id::text),
      jsonb_build_object('text', '❌ رفض',   'callback_data', 'order|reject|' || new.id::text)
    )))
  );
  return null;
end;
$$;
revoke execute on function public.tg_notify_whatsapp_order() from public;
revoke execute on function public.tg_notify_whatsapp_order() from anon;
revoke execute on function public.tg_notify_whatsapp_order() from authenticated;

-- ============================================================
-- التقرير الصباحي — كل يوم 8:00 صباحاً (توقيت دمشق UTC+3 = 5:00 UTC)
-- ملخص + قائمة تفصيلية كاملة بالمدينين (اسم/رصيد/تاريخ وقيمة آخر دفعة)
-- مقسّمة كل 20 زبون على رسالة كي لا تتجاوز حد تيليغرام
-- (مطبَّقة كـ migration باسم morning_report_detailed_debts)
-- ============================================================
create or replace function public.send_morning_report()
returns void
language plpgsql security definer set search_path = public
as $$
declare
  bal_report record;
  total_debt numeric := 0;
  debtor_count int := 0;
  over_limit_count int := 0;
  low_count int := 0;
  out_count int := 0;
  thr numeric := 50;
  msg text;
  today text := to_char(now(), 'YYYY-MM-DD');
  r record;
  chunk_no int := 0;
  chunk_lines text := '';
  line_no int := 0;
begin
  select summary, items, created_at into bal_report
  from public.inventory_reports
  where source = 'ameen_customer_balances'
  order by created_at desc limit 1;

  if bal_report.items is not null and jsonb_typeof(bal_report.items) = 'array' then
    select
      coalesce(sum(bal) filter (where bal > 0), 0),
      count(*) filter (where bal > 0),
      count(*) filter (where lim > 0 and bal >= lim)
    into total_debt, debtor_count, over_limit_count
    from (
      select coalesce(nullif(e->>'balance','')::numeric, 0) as bal,
             coalesce(nullif(e->>'creditLimit','')::numeric, 0) as lim
      from jsonb_array_elements(bal_report.items) e
    ) t;
  end if;

  begin
    select value::numeric into thr from public.bot_config where key = 'low_stock_threshold' limit 1;
  exception when others then thr := 50;
  end;
  thr := coalesce(thr, 50);

  select count(*) filter (where coalesce(stock_qty,0) > 0 and stock_qty <= thr),
         count(*) filter (where coalesce(stock_qty,0) <= 0)
  into low_count, out_count
  from public.approved_price_items;

  -- 1) رسالة الملخص
  msg := '☀️ التقرير الصباحي — ' || today || chr(10) || chr(10);

  msg := msg || '💰 الديون: ' || debtor_count || ' زبون مدين — الإجمالي ' || to_char(total_debt, 'FM999,999,990.00') || ' $';
  if over_limit_count > 0 then msg := msg || chr(10) || '🚫 ' || over_limit_count || ' زبون متجاوز لحد الائتمان'; end if;
  if debtor_count > 0 then msg := msg || chr(10) || '👇 قائمة المدينين التفصيلية بالرسائل التالية'; end if;
  msg := msg || chr(10) || chr(10);

  msg := msg || '📦 المخزون: ';
  if out_count = 0 and low_count = 0 then
    msg := msg || 'كل شيء تمام ✅';
  else
    msg := msg || out_count || ' نافد ⛔ — ' || low_count || ' تحت الحد ⚠️ (اكتب «شو ناقص» للتفاصيل)';
  end if;

  perform public.notify_telegram('morning_report', msg, 'morning:' || today, 720);

  -- 2) قوائم تفصيلية بالمدينين — 20 زبون بكل رسالة
  if bal_report.items is not null and jsonb_typeof(bal_report.items) = 'array' then
    for r in
      select
        row_number() over (order by bal desc) as rn,
        name, bal, last_pay_date, last_pay_amt
      from (
        select
          e->>'name' as name,
          coalesce(nullif(e->>'balance','')::numeric, 0) as bal,
          e->'recentPayments'->0->>'date' as last_pay_date,
          nullif(e->'recentPayments'->0->>'amount','')::numeric as last_pay_amt
        from jsonb_array_elements(bal_report.items) e
        where coalesce(nullif(e->>'balance','')::numeric, 0) > 0
      ) x
      order by bal desc
    loop
      if line_no = 0 then
        chunk_no := chunk_no + 1;
        chunk_lines := '💰 تفاصيل الديون (' || chunk_no || ') — ' || today || chr(10) || chr(10);
      end if;
      chunk_lines := chunk_lines || r.rn || '. ' || coalesce(r.name, 'غير معروف')
          || ' — الرصيد: ' || to_char(r.bal, 'FM999,999,990.00') || ' $';
      if r.last_pay_date is not null then
        chunk_lines := chunk_lines || chr(10) || '   آخر دفعة: '
            || coalesce(to_char(r.last_pay_amt, 'FM999,999,990.00'), '—') || ' $'
            || ' بتاريخ ' || left(r.last_pay_date, 10);
      else
        chunk_lines := chunk_lines || chr(10) || '   لا يوجد دفعات مسجّلة';
      end if;
      chunk_lines := chunk_lines || chr(10) || chr(10);

      line_no := line_no + 1;
      if line_no >= 20 then
        perform public.notify_telegram('morning_report_debts', chunk_lines, 'morning-debts:' || today || ':' || chunk_no, 720);
        line_no := 0;
      end if;
    end loop;

    if line_no > 0 then
      perform public.notify_telegram('morning_report_debts', chunk_lines, 'morning-debts:' || today || ':' || chunk_no, 720);
    end if;
  end if;
end;
$$;

select cron.schedule('send-morning-report', '0 5 * * *', 'select public.send_morning_report();');

-- ============================================================
-- سجل تغييرات الأسعار — يُغذّى من نفس trigger تغييرات الأسعار
-- (لازم لعرض قائمة "تغييرات الأسعار اليوم" بالتقرير المسائي)
-- (مطبَّق كـ migration باسم evening_report_and_price_log)
-- ============================================================
create table if not exists public.price_change_log (
  id         bigint generated always as identity primary key,
  item_key   text,
  item_name  text,
  old_price  numeric,
  new_price  numeric,
  changed_at timestamptz not null default now()
);
create index if not exists price_change_log_changed_at_idx on public.price_change_log (changed_at);
alter table public.price_change_log enable row level security;

-- تحديث trigger تغييرات الأسعار: يسجّل كل تغيير بالسجل دائماً
create or replace function public.tg_notify_price_changes()
returns trigger language plpgsql security definer set search_path = public
as $$
declare
  n int;
  r record;
  msg text;
begin
  select count(*) into n
  from new_rows nw join old_rows ow using (id)
  where nw.sale_price  is distinct from ow.sale_price
     or nw.unit1_price is distinct from ow.unit1_price
     or nw.unit2_price is distinct from ow.unit2_price;

  if n = 0 then return null; end if;

  -- تسجيل كل تغيير بالسجل التاريخي (دائماً، بغض النظر عن حجم الدفعة)
  for r in
    select nw.item_key, coalesce(nw.item_name, nw.item_key) as item_name,
           ow.sale_price as old_price, nw.sale_price as new_price
    from new_rows nw join old_rows ow using (id)
    where nw.sale_price  is distinct from ow.sale_price
       or nw.unit1_price is distinct from ow.unit1_price
       or nw.unit2_price is distinct from ow.unit2_price
  loop
    insert into public.price_change_log (item_key, item_name, old_price, new_price)
    values (r.item_key, r.item_name, r.old_price, r.new_price);
  end loop;

  if n > 5 then
    perform public.notify_telegram('price_change',
      '💰 تعديل أسعار جماعي: تغيّرت أسعار ' || n || ' مادة',
      'price:bulk', 30);
  else
    for r in
      select nw.item_key, coalesce(nw.item_name, nw.item_key) as item_name,
             ow.sale_price as old_price, nw.sale_price as new_price
      from new_rows nw join old_rows ow using (id)
      where nw.sale_price  is distinct from ow.sale_price
         or nw.unit1_price is distinct from ow.unit1_price
         or nw.unit2_price is distinct from ow.unit2_price
    loop
      msg := '💰 تعديل سعر: ' || r.item_name;
      if r.old_price is distinct from r.new_price then
        msg := msg || chr(10) || 'السعر: '
            || coalesce(public.ozk_fmt_num(r.old_price), '—')
            || ' ← '
            || coalesce(public.ozk_fmt_num(r.new_price), '—');
      end if;
      perform public.notify_telegram('price_change', msg, 'price:' || r.item_key, 10);
    end loop;
  end if;
  return null;
end;
$$;
revoke execute on function public.tg_notify_price_changes() from public;
revoke execute on function public.tg_notify_price_changes() from anon;
revoke execute on function public.tg_notify_price_changes() from authenticated;

-- ============================================================
-- التقرير المسائي — كل يوم 11:00 مساءً (توقيت دمشق UTC+3 = 20:00 UTC)
-- ملخص شامل: المبيعات، الدفعات المستلمة، الطلبات، تغييرات الأسعار، المخزون
-- + قوائم تفصيلية (كل قسم مقسّم كل 20 صف على رسالة منفصلة)
-- ============================================================
-- مشتريات الموردين (القسم 2ج) من فواتير شراء الأمين الفعلية لا من recentPayments —
-- المرجع: supabase/migrations/20260926234241_evening_report_supplier_purchases_from_bills.sql
-- هذه الكتلة (من الدالة المساعدة حتى evening-report:end) نسخة حرفية منه، يفرضها
-- scripts/check-evening-supplier-purchases.mjs.
create or replace function public.evening_supplier_purchases_digest(
  p_report_created_at timestamptz,
  p_summary jsonb,
  p_items jsonb,
  p_day date,
  p_now timestamptz,
  p_max_age interval default interval '3 hours'
)
returns table(kind text, label text, amount numeric, bills integer, currency text, synced_at timestamptz)
language plpgsql
stable
set search_path = public
as $$
declare
  v_synced timestamptz;
  v_from date;
  v_bad integer;
  v_rows integer;
begin
  -- لا تقرير إطلاقاً.
  if p_report_created_at is null then
    return query select 'missing'::text, null::text, null::numeric, null::integer, null::text, null::timestamptz;
    return;
  end if;

  -- وقت المزامنة الفعلي من الأمين (summary.syncedAt)، وإلا وقت الإدراج.
  begin
    v_synced := coalesce(nullif(p_summary->>'syncedAt', '')::timestamptz, p_report_created_at);
  exception when others then
    v_synced := p_report_created_at;
  end;
  begin
    v_from := nullif(p_summary->>'fromDate', '')::date;
  exception when others then
    v_from := null;
  end;

  -- قديم أو لا يغطي اليوم أو بنيته غير صالحة ⇒ لا حكم.
  if v_synced < p_now - p_max_age
     or v_synced > p_now + interval '10 minutes'
     or (v_from is not null and v_from > p_day)
     or p_items is null or jsonb_typeof(p_items) <> 'array' then
    return query select 'stale'::text, null::text, null::numeric, null::integer, null::text, v_synced;
    return;
  end if;

  -- فاتورة لليوم بلا إجمالي رقمي ⇒ لا نعرض رقماً ناقصاً.
  select count(*) into v_bad
  from jsonb_array_elements(p_items) s,
       jsonb_array_elements(case when jsonb_typeof(s->'invoices') = 'array' then s->'invoices' else '[]'::jsonb end) b
  where left(b->>'date', 10) = to_char(p_day, 'YYYY-MM-DD')
    and jsonb_typeof(b->'total') is distinct from 'number';
  if v_bad > 0 then
    return query select 'invalid'::text, null::text, null::numeric, v_bad, null::text, v_synced;
    return;
  end if;

  return query
  with inv as (
    -- فاتورة واحدة مرة واحدة حتى لو تكررت (المفتاح guid إن وُجد).
    select distinct on (coalesce(nullif(b->>'guid', ''), s->>'name' || '|' || (b->>'number') || '|' || (b->>'total')))
      coalesce(nullif(btrim(s->>'name'), ''), 'نقدي بلا مورد') as supplier,
      (b->>'total')::numeric as total,
      coalesce(nullif(upper(btrim(b->>'currency')), ''), 'USD') as cur,
      lower(coalesce(b->>'isReturn', 'false')) = 'true' as is_return
    from jsonb_array_elements(p_items) s,
         jsonb_array_elements(case when jsonb_typeof(s->'invoices') = 'array' then s->'invoices' else '[]'::jsonb end) b
    where left(b->>'date', 10) = to_char(p_day, 'YYYY-MM-DD')
    order by coalesce(nullif(b->>'guid', ''), s->>'name' || '|' || (b->>'number') || '|' || (b->>'total'))
  )
  select case when is_return then 'return' else 'purchase' end,
         supplier, sum(total), count(*)::integer, cur, v_synced
  from inv
  group by is_return, supplier, cur
  order by is_return, sum(total) desc, supplier;

  get diagnostics v_rows = row_count;
  if v_rows = 0 then
    return query select 'none'::text, null::text, null::numeric, 0, null::text, v_synced;
  end if;
end;
$$;

revoke execute on function public.evening_supplier_purchases_digest(timestamptz, jsonb, jsonb, date, timestamptz, interval) from public;
revoke execute on function public.evening_supplier_purchases_digest(timestamptz, jsonb, jsonb, date, timestamptz, interval) from anon;
revoke execute on function public.evening_supplier_purchases_digest(timestamptz, jsonb, jsonb, date, timestamptz, interval) from authenticated;

comment on function public.evening_supplier_purchases_digest(timestamptz, jsonb, jsonb, date, timestamptz, interval) is
  'ملخص مشتريات يوم من تقرير ameen_purchase_invoice_reports (فواتير bu000 بنوع مشتريات/مرتجع مشتريات). kind: purchase/return/none/stale/missing/invalid. القيمة إجمالي الفاتورة قبل الحسم.';

-- evening-report:begin
create or replace function public.send_evening_report()
returns void
language plpgsql
security definer
set search_path to 'public'
as $function$
declare
  today text := to_char(now(), 'YYYY-MM-DD');
  sales record;
  line_sales record;
  bal_report record;
  pur_report record;
  low_count int := 0;
  out_count int := 0;
  thr numeric := 50;
  msg text;
  r record;
  chunk_no int;
  chunk_lines text;
  line_no int;
  cnt int;
  total_amt numeric;
  total_cartons numeric;
  no_factor_cnt int;
  exp_cnt int;
  exp_total numeric;
  pur_kind text;
  pur_synced timestamptz;
  pur_bills int;
  pur_totals text;
begin
  select total_sales, total_cash, total_credit, created_at
  into sales
  from public.daily_sales_summary
  where created_at::date = current_date
  order by created_at desc limit 1;

  select count(*) as cnt, coalesce(sum(line_total),0) as rev
  into line_sales
  from public.sales_line_items
  where sale_date = current_date;

  select coalesce(sum(qty / nullif(unit2_factor, 0)), 0),
         count(*) filter (where coalesce(unit2_factor, 0) <= 0)
  into total_cartons, no_factor_cnt
  from public.sales_line_items
  where sale_date = current_date;

  begin
    select value::numeric into thr from public.bot_config where key = 'low_stock_threshold' limit 1;
  exception when others then thr := 50;
  end;
  thr := coalesce(thr, 50);

  select count(*) filter (where coalesce(stock_qty,0) > 0 and stock_qty <= thr),
         count(*) filter (where coalesce(stock_qty,0) <= 0)
  into low_count, out_count
  from public.approved_price_items;

  msg := '🌙 التقرير المسائي — ' || today || chr(10) || chr(10);

  if sales.created_at is not null then
    msg := msg || '📊 إجمالي مبيعات اليوم' || chr(10)
        || 'الإجمالي: ' || to_char(sales.total_sales, 'FM999,999,990.00') || ' $'
        || ' — نقدي: ' || to_char(sales.total_cash, 'FM999,999,990.00') || ' $'
        || ' — آجل: ' || to_char(sales.total_credit, 'FM999,999,990.00') || ' $' || chr(10);
  elsif line_sales.cnt > 0 then
    msg := msg || '📊 إجمالي مبيعات اليوم (من حركة الفواتير التفصيلية)' || chr(10)
        || 'المبيعات: ' || to_char(line_sales.rev, 'FM999,999,990.00') || ' $'
        || ' — عدد حركات البيع: ' || line_sales.cnt || chr(10);
  else
    msg := msg || '📊 لسه ما وصلت حركة مبيعات اليوم من الأمين' || chr(10) || chr(10);
  end if;

  if line_sales.cnt > 0 then
    msg := msg || '📦 الكمية: ' || to_char(total_cartons, 'FM999,999,990.##') || ' كرتونة';
    if no_factor_cnt > 0 then msg := msg || ' (+' || no_factor_cnt || ' حركة بدون عامل تحويل معروف)'; end if;
    msg := msg || chr(10) || chr(10);
  end if;

  select summary, items into bal_report
  from public.inventory_reports
  where source = 'ameen_customer_balances'
  order by created_at desc limit 1;

  -- دفعات اليوم = دفعات حسابات الزبائن فقط (نستثني حسابات الموردين حسب علامة isSupplier البنيوية)
  cnt := 0; total_amt := 0;
  if bal_report.items is not null and jsonb_typeof(bal_report.items) = 'array' then
    select count(*), coalesce(sum(amt),0) into cnt, total_amt
    from (
      select nullif(p->>'amount','')::numeric as amt
      from jsonb_array_elements(bal_report.items) e,
           jsonb_array_elements(coalesce(e->'recentPayments', '[]'::jsonb)) p
      where left(p->>'date', 10) = to_char(current_date, 'YYYY-MM-DD')
        and coalesce((e->>'isSupplier')::boolean, false) = false
    ) t;
  end if;
  msg := msg || '💵 الدفعات المستلمة اليوم: ' || cnt || ' دفعة — الإجمالي ' || to_char(total_amt, 'FM999,999,990.00') || ' $' || chr(10);

  select count(*), coalesce(sum(amount),0) into exp_cnt, exp_total
  from public.expense_entries where entry_date = current_date;
  msg := msg || '🧾 المصاريف اليوم: ' || exp_cnt || ' حركة — الإجمالي ' || to_char(exp_total, 'FM999,999,990.00') || ' $' || chr(10);

  select count(*) into cnt from public.customer_requests where created_at::date = current_date;
  msg := msg || '📩 طلبات العملاء اليوم: ' || cnt;
  select count(*) into cnt from public.whatsapp_orders where created_at::date = current_date;
  if cnt > 0 then msg := msg || ' — طلبات واتساب: ' || cnt; end if;
  msg := msg || chr(10);

  select count(*) into cnt from public.price_change_log where changed_at::date = current_date;
  msg := msg || '💰 مواد تغيّر سعرها اليوم: ' || cnt || chr(10) || chr(10);

  msg := msg || '📦 المخزون الآن: ';
  if out_count = 0 and low_count = 0 then
    msg := msg || 'كل شيء تمام ✅';
  else
    msg := msg || out_count || ' نافد ⛔ — ' || low_count || ' تحت الحد ⚠️';
  end if;

  perform public.notify_telegram('evening_report', msg, 'evening:' || today, 720);

  -- 2) دفعات الزبائن (بلا موردين)
  line_no := 0; chunk_no := 0; chunk_lines := '';
  if bal_report.items is not null and jsonb_typeof(bal_report.items) = 'array' then
    for r in
      select name, amt, notes
      from (
        select e->>'name' as name,
               nullif(p->>'amount','')::numeric as amt,
               nullif(p->>'notes', '') as notes
        from jsonb_array_elements(bal_report.items) e,
             jsonb_array_elements(coalesce(e->'recentPayments', '[]'::jsonb)) p
        where left(p->>'date', 10) = to_char(current_date, 'YYYY-MM-DD')
          and coalesce((e->>'isSupplier')::boolean, false) = false
      ) x
      order by amt desc nulls last
    loop
      if line_no = 0 then
        chunk_no := chunk_no + 1;
        chunk_lines := '💵 تفاصيل دفعات اليوم (' || chunk_no || ') — ' || today || chr(10) || chr(10);
      end if;
      chunk_lines := chunk_lines || '• ' || coalesce(r.name, 'غير محدد')
          || ' — ' || coalesce(to_char(r.amt, 'FM999,999,990.00'), '—') || ' $'
          || case when r.notes is not null then ' (' || left(r.notes, 40) || ')' else '' end
          || chr(10);
      line_no := line_no + 1;
      if line_no >= 20 then
        perform public.notify_telegram('evening_report_payments', chunk_lines, 'evening-pay:' || today || ':' || chunk_no, 720);
        line_no := 0;
      end if;
    end loop;
    if line_no > 0 then
      perform public.notify_telegram('evening_report_payments', chunk_lines, 'evening-pay:' || today || ':' || chunk_no, 720);
    end if;
  end if;

  -- supplier-purchases:begin
  -- 2ج) مشتريات الموردين = فواتير شراء الأمين الفعلية (ameen_purchase_invoice_reports)،
  -- ومرتجعات المشتريات برسالة مستقلة. تقرير قديم/مفقود ⇒ تحذير صريح لا «صفر».
  -- مفاتيح منع التكرار منفصلة لكل حالة كي لا يكتم تحذيرٌ أو «لا توجد» التقريرَ
  -- الصحيح عند إعادة التشغيل في اليوم نفسه (نافذة 720 دقيقة):
  --   evening-pur-warn:<يوم>:<missing|stale|invalid|error>  ·  evening-pur-none:<يوم>
  --   evening-pur:<يوم>:<رقم الرسالة|total> للأرقام  ·  evening-pret:<يوم>:<رقم> للمرتجعات
  -- كتلة معزولة: أي خطأ غير متوقع هنا يُبلَّغ تحذيراً ولا يُسقط بقية التقرير المسائي.
  begin
  select created_at, summary, items into pur_report
  from public.ameen_purchase_invoice_reports
  order by created_at desc limit 1;

  select d.kind, d.synced_at, d.bills into pur_kind, pur_synced, pur_bills
  from public.evening_supplier_purchases_digest(pur_report.created_at, pur_report.summary, pur_report.items, current_date, now()) d
  limit 1;

  if pur_kind in ('missing', 'stale', 'invalid') then
    perform public.notify_telegram('evening_report_purchases',
      '🛒 مشتريات الموردين اليوم — ' || today || chr(10) || chr(10)
      || '⚠️ تعذّر الحكم على مشتريات اليوم: '
      || case pur_kind
           when 'missing' then 'لا يوجد تقرير فواتير مشتريات من الأمين.'
           when 'stale' then 'تقرير فواتير المشتريات من الأمين قديم (آخر مزامنة '
                             || coalesce(to_char(pur_synced at time zone 'Asia/Damascus', 'YYYY-MM-DD HH24:MI'), 'غير معروفة') || ' بتوقيت دمشق).'
           else 'في تقرير فواتير المشتريات ' || coalesce(pur_bills, 0) || ' فاتورة لليوم بلا إجمالي صالح.'
         end
      || chr(10) || 'لم يُعرض أي رقم كي لا يُفهم خطأً أنه لا توجد مشتريات.',
      'evening-pur-warn:' || today || ':' || pur_kind, 720);
  elsif pur_kind = 'none' then
    perform public.notify_telegram('evening_report_purchases',
      '🛒 مشتريات الموردين اليوم — ' || today || chr(10) || chr(10)
      || 'لا توجد فواتير شراء في الأمين اليوم (آخر مزامنة '
      || to_char(pur_synced at time zone 'Asia/Damascus', 'HH24:MI') || ' بتوقيت دمشق).',
      'evening-pur-none:' || today, 720);
  elsif pur_kind is not null then
    -- المشتريات: سطر لكل مورد (ولكل عملة)، والإجمالي بعملته في آخر رسالة.
    line_no := 0; chunk_no := 0; chunk_lines := '';
    select string_agg(to_char(t.amt, 'FM999,999,990.00') || ' ' || case when t.cur = 'USD' then '$' else t.cur end
                      || ' — ' || t.n || ' فاتورة', ' + ' order by t.cur)
    into pur_totals
    from (
      select d.currency as cur, sum(d.amount) as amt, sum(d.bills) as n
      from public.evening_supplier_purchases_digest(pur_report.created_at, pur_report.summary, pur_report.items, current_date, now()) d
      where d.kind = 'purchase' group by d.currency
    ) t;
    for r in
      select d.label, d.amount, d.bills, d.currency
      from public.evening_supplier_purchases_digest(pur_report.created_at, pur_report.summary, pur_report.items, current_date, now()) d
      where d.kind = 'purchase'
    loop
      if line_no = 0 then
        chunk_no := chunk_no + 1;
        chunk_lines := '🛒 مشتريات الموردين اليوم (' || chunk_no || ') — ' || today || chr(10) || chr(10);
      end if;
      chunk_lines := chunk_lines || '• ' || r.label
          || ' — ' || to_char(r.amount, 'FM999,999,990.00') || ' ' || case when r.currency = 'USD' then '$' else r.currency end
          || case when r.bills > 1 then ' (' || r.bills || ' فواتير)' else '' end
          || chr(10);
      line_no := line_no + 1;
      if line_no >= 20 then
        perform public.notify_telegram('evening_report_purchases', chunk_lines, 'evening-pur:' || today || ':' || chunk_no, 720);
        line_no := 0;
      end if;
    end loop;
    if line_no > 0 then
      chunk_lines := chunk_lines || chr(10) || 'الإجمالي (قبل الحسم): ' || pur_totals;
      perform public.notify_telegram('evening_report_purchases', chunk_lines, 'evening-pur:' || today || ':' || chunk_no, 720);
    elsif pur_totals is not null then
      perform public.notify_telegram('evening_report_purchases',
        '🛒 مشتريات الموردين اليوم — الإجمالي (قبل الحسم): ' || pur_totals,
        'evening-pur:' || today || ':total', 720);
    else
      -- مرتجعات فقط بلا أي فاتورة شراء اليوم.
      perform public.notify_telegram('evening_report_purchases',
        '🛒 مشتريات الموردين اليوم — ' || today || chr(10) || chr(10)
        || 'لا توجد فواتير شراء في الأمين اليوم (آخر مزامنة '
        || to_char(pur_synced at time zone 'Asia/Damascus', 'HH24:MI') || ' بتوقيت دمشق).',
        'evening-pur-none:' || today, 720);
    end if;

    -- مرتجعات المشتريات: رسالة مستقلة، لا تُطرح من إجمالي المشتريات.
    line_no := 0; chunk_no := 0; chunk_lines := '';
    for r in
      select d.label, d.amount, d.bills, d.currency
      from public.evening_supplier_purchases_digest(pur_report.created_at, pur_report.summary, pur_report.items, current_date, now()) d
      where d.kind = 'return'
    loop
      if line_no = 0 then
        chunk_no := chunk_no + 1;
        chunk_lines := '↩️ مرتجعات المشتريات اليوم (' || chunk_no || ') — ' || today || chr(10)
            || '(منفصلة عن المشتريات ولم تُطرح من إجماليها)' || chr(10) || chr(10);
      end if;
      chunk_lines := chunk_lines || '• ' || r.label
          || ' — ' || to_char(r.amount, 'FM999,999,990.00') || ' ' || case when r.currency = 'USD' then '$' else r.currency end
          || case when r.bills > 1 then ' (' || r.bills || ' فواتير)' else '' end
          || chr(10);
      line_no := line_no + 1;
      if line_no >= 20 then
        perform public.notify_telegram('evening_report_purchase_returns', chunk_lines, 'evening-pret:' || today || ':' || chunk_no, 720);
        line_no := 0;
      end if;
    end loop;
    if line_no > 0 then
      perform public.notify_telegram('evening_report_purchase_returns', chunk_lines, 'evening-pret:' || today || ':' || chunk_no, 720);
    end if;
  end if;
  exception when others then
    perform public.notify_telegram('evening_report_purchases',
      '🛒 مشتريات الموردين اليوم — ' || today || chr(10) || chr(10)
      || '⚠️ تعذّر الحكم على مشتريات اليوم: خطأ أثناء قراءة تقرير فواتير المشتريات ('
      || left(sqlerrm, 120) || ').',
      'evening-pur-warn:' || today || ':error', 720);
  end;
  -- supplier-purchases:end

  -- 2ب) المصاريف
  line_no := 0; chunk_no := 0; chunk_lines := '';
  for r in
    select account_name, amount, notes
    from public.expense_entries
    where entry_date = current_date
    order by created_at asc
  loop
    if line_no = 0 then
      chunk_no := chunk_no + 1;
      chunk_lines := '🧾 تفاصيل المصاريف اليوم (' || chunk_no || ') — ' || today || chr(10) || chr(10);
    end if;
    chunk_lines := chunk_lines || '• ' || coalesce(r.account_name, 'غير محدد')
        || ' — ' || to_char(r.amount, 'FM999,999,990.00') || ' $'
        || case when r.notes is not null and r.notes <> '' then ' (' || left(r.notes, 50) || ')' else '' end
        || chr(10);
    line_no := line_no + 1;
    if line_no >= 20 then
      perform public.notify_telegram('evening_report_expenses', chunk_lines, 'evening-exp:' || today || ':' || chunk_no, 720);
      line_no := 0;
    end if;
  end loop;
  if line_no > 0 then
    perform public.notify_telegram('evening_report_expenses', chunk_lines, 'evening-exp:' || today || ':' || chunk_no, 720);
  end if;

  -- 3) طلبات العملاء
  line_no := 0; chunk_no := 0; chunk_lines := '';
  for r in
    select customer, request_type, channel, status
    from public.customer_requests
    where created_at::date = current_date
    order by created_at asc
  loop
    if line_no = 0 then
      chunk_no := chunk_no + 1;
      chunk_lines := '📩 تفاصيل طلبات اليوم (' || chunk_no || ') — ' || today || chr(10) || chr(10);
    end if;
    chunk_lines := chunk_lines || '• ' || coalesce(r.customer, 'غير محدد')
        || case when r.request_type is not null then ' — ' || r.request_type else '' end
        || ' — ' || case when r.status = 'closed' then 'مغلق ✅' else 'مفتوح 🟡' end
        || chr(10);
    line_no := line_no + 1;
    if line_no >= 20 then
      perform public.notify_telegram('evening_report_orders', chunk_lines, 'evening-req:' || today || ':' || chunk_no, 720);
      line_no := 0;
    end if;
  end loop;
  if line_no > 0 then
    perform public.notify_telegram('evening_report_orders', chunk_lines, 'evening-req:' || today || ':' || chunk_no, 720);
  end if;

  -- 4) تغييرات الأسعار
  line_no := 0; chunk_no := 0; chunk_lines := '';
  for r in
    select item_name, old_price, new_price
    from public.price_change_log
    where changed_at::date = current_date
    order by changed_at asc
  loop
    if line_no = 0 then
      chunk_no := chunk_no + 1;
      chunk_lines := '💰 تفاصيل تغييرات الأسعار (' || chunk_no || ') — ' || today || chr(10) || chr(10);
    end if;
    chunk_lines := chunk_lines || '• ' || coalesce(r.item_name, 'غير معروف')
        || ': ' || coalesce('$ ' || to_char(r.old_price, 'FM999,999,999,990.00'), '—')
        || ' ← ' || coalesce('$ ' || to_char(r.new_price, 'FM999,999,999,990.00'), '—')
        || chr(10);
    line_no := line_no + 1;
    if line_no >= 20 then
      perform public.notify_telegram('evening_report_prices', chunk_lines, 'evening-prc:' || today || ':' || chunk_no, 720);
      line_no := 0;
    end if;
  end loop;
  if line_no > 0 then
    perform public.notify_telegram('evening_report_prices', chunk_lines, 'evening-prc:' || today || ':' || chunk_no, 720);
  end if;
end;
$function$;
-- evening-report:end

select cron.schedule('send-evening-report', '0 20 * * *', 'select public.send_evening_report();');
