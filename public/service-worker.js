const CACHE_NAME = "web-platform-tobacco-v632";
const ASSETS = [
  "./","index.html","404.html","src/app.js","src/ozk-ui2.js","src/ozk-ui2-icons.js","src/ozk-ui2.css","src/live-invoices.js","src/sales-price-requests.js","src/daily-sales-chart.js","src/customer-usd-money.js","src/price-sync-health.js","src/bulletin-classification.js","src/bulletin-visibility.js","src/price-cost-audit.js","src/price-sync-status.js","src/accounting-provider-panel.js","src/staff-bot-panel.js","src/fiscal-settlement.js","src/fiscal-link-panel.js","src/error-monitoring.js","src/ozk-font.js","public/fonts/cairo/cairo-3.130-arabic-400.woff2","public/fonts/cairo/cairo-3.130-arabic-700.woff2","public/fonts/cairo/cairo-3.130-latin-400.woff2","public/fonts/cairo/cairo-3.130-latin-700.woff2","src/number-normalizer.js","src/icloud-archive.js","src/drive-archive-status.js","src/bulletin-layout.js","src/price-list-template.js","src/documents/invoice/ozk-invoice.js","src/config.js","src/supabase-client.js","src/smart-inventory.js","src/web-push.js","src/purchase-business-settings.js","src/purchase-recommendation.js","src/business-snapshot.js","src/business-metrics.js","src/executive-team.js","src/command-center.js","src/command-center-hotfix.js","src/customer-intelligence.js","src/customer-intelligence-view.js","src/control-core.js","src/control-audit-trail.js","src/control-collections.js","src/control-cash-forecast.js","src/control-profitability.js","src/control-integration.js","src/control-center-view.js","src/control-center-tabs.js","src/sales-analytics.js","src/sales-analytics-view.js","src/styles.css","src/decision-engine.js","src/decision-engine.css","src/command-center.css","src/customer-intelligence.css","src/control-center.css","src/sales-analytics.css","src/decision-scoring.js","src/decision-data-bridge.js","src/supplier-obligations-client.js","src/decision-supplier-overlay.js","src/purchase-invoice-calc.js","src/inventory-recon-calc.js","src/price-guid-conflict.js","public/manifest.webmanifest","public/icons/app-icon.png","public/icons/ozk-ios-full-notification-icon.png","public/icons/ozk-logo.png","public/icons/ozk-logo-2026.png","public/icons/ozk-logo-2026-lockup.png","public/icons/ozk-watermark-2026.png","public/icons/ozk-app-icon-2026-192.png","public/icons/ozk-app-icon-2026-512.png","public/icons/ozk-apple-touch-icon-2026.png","public/icons/ozk-favicon-2026.png","public/icons/workspace-pattern.svg","public/vendor/html2pdf.bundle.min.js","public/vendor/supabase.js","public/vendor/xlsx.full.min.js"
];
// `cache:"reload"` في التحميل المسبق إلزامي: بدونه يمرّ addAll عبر كاش HTTP
// (max-age=600 على GitHub Pages) فيملأ الـservice worker الجديد كاشه بملفات
// قديمة، ثم يقدّمها للصفحة بعد activate — فيبدو التحديث وكأنه لم يحدث.
// "reload" يتجاوز كاش HTTP **ويحدّثه أيضاً**، فيصير الطلب التالي من معالج
// fetch طازجاً بلا لمس ذلك المعالج ولا كسر سلوك offline.
self.addEventListener("install",(event)=>{event.waitUntil(caches.open(CACHE_NAME).then((cache)=>cache.addAll(ASSETS.map((asset)=>new Request(asset,{cache:"reload"})))));self.skipWaiting();});
// **ممنوع إعادة تنقيل التبويبات المفتوحة من هنا.** كان activate ينقّل كل
// نافذة في النطاق عبر واجهة الـclient، فيعيد تحميلها قسراً عند تفعيل أي
// service worker جديد — بما فيها تبويب لم يلمسه المستخدم. قياس بتبويبين: بعد
// نشر جديد وإعادة تحميل التبويب A وحده، أُعيد تنقيل التبويب B مرة واحدة،
// فتضيع إدخالاته غير المحفوظة. كان السلوك خاملاً فعلياً لأن الـSW لم يكن
// يُفعَّل أصلاً (عطل updateViaCache)، وإصلاح ذلك العطل كان سيجعله حيّاً.
// سلامة عمل المستخدم أهم من فرض التحديث فوراً: التبويب يبقى كما هو حتى ينتقل
// المستخدم أو يعيد التحميل بنفسه، وعندها يحصل على الأصول الجديدة.
// وبزوال التنقيل يزول سبب استثناء روابط استرداد كلمة المرور — لم يعد هناك ما
// يقاطعها. skipWaiting وclients.claim يبقيان: كلاهما لا يعيد تحميل أي صفحة.
self.addEventListener("activate",(event)=>{event.waitUntil((async()=>{await Promise.all((await caches.keys()).filter((key)=>key!==CACHE_NAME).map((key)=>caches.delete(key)));await self.clients.claim();})());});
// إشعارات Push: لكل رسالة من الخادم وسم فريد (`<النوع>-<id>`)، فالرسائل المتتالية من النوع نفسه
// تظهر مستقلة ولا يستبدل بعضها بعضاً. renotify يأتي من الحمولة وحدها، ويُطفأ إن كان إشعار بالوسم
// نفسه معروضاً مسبقاً (إعادة تسليم الرسالة نفسها): يُستبدل بصمت بدل تنبيه مكرر. لا صوت ولا اهتزاز
// ولا silent هنا: نمط العرض والصوت وعدم الإزعاج تبقى لإعدادات المتصفح والنظام. requireInteraction
// للأنواع المالية وحدها (من الخادم). النقر لا يفتح إلا عنواناً من أصل التطبيق نفسه.
// حارس الجهاز المفصول (2026-10-25): الصفحة تكتب detached=true في IndexedDB «ozk-push-guard» عند الخروج
// أو عند جلسة غير مالك، وتمسحه بجلسة المالك أو بإعادة التفعيل (src/web-push.js). إن وصلت رسالة والعلامة
// قائمة: نص عام بلا أسماء ولا مبالغ (Chrome يفرض عرض إشعار لكل رسالة)، ويُلغى الاشتراك من هنا فيرد المزود
// 410 على الإرسال التالي ويُعطَّل الصف في الخادم. Cache Storage لا يصلح: activate يحذف كل كاش غير CACHE_NAME.
// أي خطأ أو مهلة ⇒ false (يُعرض المحتوى كما كان): الحماية الأساسية إلغاء الاشتراك من الصفحة، وهذا احتياط فوقها.
const ozkPushDetached=()=>new Promise((resolve)=>{const done=(value)=>resolve(value===true);setTimeout(()=>done(false),1000);try{if(typeof indexedDB==="undefined")return done(false);const open=indexedDB.open("ozk-push-guard",1);open.onupgradeneeded=()=>{open.result.createObjectStore("state");};open.onerror=()=>done(false);open.onsuccess=()=>{try{const db=open.result;const get=db.transaction("state","readonly").objectStore("state").get("detached");get.onsuccess=()=>{db.close();done(get.result);};get.onerror=()=>{db.close();done(false);};}catch{done(false);}};}catch{done(false);}});
self.addEventListener("push",(event)=>{let payload={};try{payload=event.data?.json?.()||{};}catch{payload={notification:{body:event.data?.text?.()||""}};}const notification=payload.notification||payload;const title=String(notification.title||"OZK TOBACCO");const navigate=String(notification.navigate||"/?route=overview");const tag=String(notification.tag||"ozk-alert");event.waitUntil((async()=>{if(await ozkPushDetached()){try{await(await self.registration.pushManager?.getSubscription?.())?.unsubscribe?.();}catch{}await self.registration.showNotification("OZK TOBACCO",{body:"لديك إشعار جديد. سجّل الدخول من جهازك الشخصي للاطلاع عليه.",icon:"public/icons/ozk-ios-full-notification-icon.png",badge:"public/icons/app-icon.png",tag:"ozk-detached",dir:"rtl",lang:"ar",data:{navigate:"/?route=login"}});return;}let shownAlready=false;try{shownAlready=(await self.registration.getNotifications?.({tag})||[]).length>0;}catch{}await self.registration.showNotification(title,{body:String(notification.body||""),icon:notification.icon||"public/icons/ozk-ios-full-notification-icon.png",badge:"public/icons/app-icon.png",tag,renotify:notification.renotify===true&&!shownAlready,requireInteraction:notification.require_interaction===true,dir:"rtl",lang:"ar",data:{navigate}});})());});
self.addEventListener("notificationclick",(event)=>{event.notification.close();const fallback=new URL("/?route=overview",self.registration.scope).href;let target=fallback;try{const url=new URL(event.notification?.data?.navigate||"/?route=overview",self.registration.scope);if(url.origin===new URL(self.registration.scope).origin)target=url.href;}catch{}event.waitUntil(clients.matchAll({type:"window",includeUncontrolled:true}).then(async(list)=>{const existing=list.find((client)=>client.url.startsWith(self.registration.scope));if(existing){await existing.focus();if("navigate" in existing)await existing.navigate(target);return;}return clients.openWindow(target);}));});
// أصول التطبيق الثابتة تُطلب بمعامل نسخة (src/app.js?v=tobacco-N) بينما
// التحميل المسبق يخزّن العنوان المجرّد، وCache.match يشمل الاستعلام افتراضياً.
// فعند انقطاع الشبكة كانت المطابقة تخطئ ويرتدّ الطلب إلى index.html — أي يُعاد
// **HTML مكان سكربت** فينهار التطبيق. قِيس: مع سند كاش HTTP خرجت v2 (نجاح
// زائف مصدره كاش HTTP لا Cache Storage)، وبإزالة ذلك السند وحده صارت النتيجة
// null: السكربت لم يُحمَّل إطلاقاً.
// ignoreSearch محصور هنا في **ارتداد offline لأصول ثابتة same-origin فقط**:
// لا يمسّ مسار الشبكة الطبيعي، ولا يُطبَّق على أي طلب ديناميكي أو API حيث
// اختلاف المعامل يغيّر المعنى. المحاولة الدقيقة تسبقه دائماً، فلا يُستعمل إلا
// حين تخفق المطابقة التامة.
const STATIC_ASSET_PATH=/\/(?:src|public)\/.+\.(?:js|css|png|svg|webmanifest|woff2?)$/;
function offlineFallback(request){
  return caches.match(request).then((exact)=>{
    if(exact)return exact;
    let url;
    try{url=new URL(request.url);}catch{return caches.match("index.html");}
    // طلب خارج الأصل فاشل: لا نعيد index.html أبداً. سابقاً كان ارتداد HTML
    // يُقدَّم مكان سكربت CDN (مثل Sentry) فيرفضه المتصفح بخطأ MIME ويُفسد
    // مسار Service Worker في الفحوص والتشغيل offline.
    if(url.origin!==self.location.origin)return Response.error();
    if(!STATIC_ASSET_PATH.test(url.pathname))return caches.match("index.html");
    return caches.match(request,{ignoreSearch:true}).then((loose)=>loose||caches.match("index.html"));
  });
}
// **لا نخزّن كل استجابة GET ناجحة.** الشرط السابق كان يخزّن أي رد ناجح بلا
// فحص أصل أو مسار — يشمل طلبات REST لـ`supabase.co` (بيانات عملاء/أرصدة/
// أسعار حساسة تمرّ كـGET). ذلك يُبقي بيانات حساسة في Cache Storage على جهاز
// العميل بلا أي مسح عند تسجيل الخروج. القيد same-origin+STATIC_ASSET_PATH هو
// نفسه المستخدم أصلاً في offlineFallback؛ هنا فقط يُطبَّق **قبل** cache.put،
// لا داخل مسار fallback وحده.
// **ولا نعترض طلبات خارج الأصل.** محمّل Sentry وREST لـSupabase يمرّان عبر
// الشبكة مباشرة؛ اعتراضها ثم فشل الشبكة كان يرتدّ إلى index.html (انظر أعلاه).
self.addEventListener("fetch",(event)=>{
  if(event.request.method!=="GET")return;
  let url;
  try{url=new URL(event.request.url);}catch{return;}
  if(url.origin!==self.location.origin)return;
  event.respondWith(fetch(event.request).then((response)=>{
    if(STATIC_ASSET_PATH.test(url.pathname)){
      const copy=response.clone();
      caches.open(CACHE_NAME).then((cache)=>cache.put(event.request,copy));
    }
    return response;
  }).catch(()=>offlineFallback(event.request)));
});
