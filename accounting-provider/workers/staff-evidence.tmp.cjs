// Read-only dry evidence. Telegram and the server are in-memory fakes; any real network call throws.
const fs=require("fs"),path=require("path"),os=require("os"),{pathToFileURL}=require("url"),crypto=require("crypto");
const [code,snapDir,out]=process.argv.slice(2);
if(os.hostname().toUpperCase()!=="OZK2026")throw new Error("wrong host");
globalThis.fetch=async()=>{throw new Error("network blocked")};
const W=(f)=>require(path.join(code,"accounting-provider","workers",f));
const S=W("edari-archive-staff.js"),V=W("edari-archive-vouchers.js"),X=W("edari-expense-alerts.js");
const {edariConfig,readUserConfig}=W("edari-archive.js"),{loadSnapshot}=W("edari-shadow-sync.js"),{readNoBalanceParties}=W("edari-print-preview.js");
const DA=path.join(code,"tools","drive-invoice-archive","lib");
const {createRenderer}=require(path.join(DA,"renderer")),{paperFor}=require(path.join(code,"tools","manual-a4-print","lib","paper"));
(async()=>{
 const {createStaffBot}=await import(pathToFileURL(path.join(code,"supabase","functions","_shared","staff-bot.js")).href);
 const cfgA=edariConfig(readUserConfig()),mapping=JSON.parse(fs.readFileSync(cfgA.mappingPath||path.join(code,"accounting-provider","config","edari-odbc.mapping.json"),"utf8"));
 const noBalance=readNoBalanceParties(cfgA.noBalancePartiesPath),snap=loadSnapshot(snapDir).raw;
 const arch=path.join(out,"archive");fs.mkdirSync(path.join(arch,"jobs"),{recursive:true});fs.mkdirSync(path.join(arch,"pdf"),{recursive:true});fs.mkdirSync(path.join(out,"sent"),{recursive:true});
 const guid=(x)=>crypto.createHash("sha256").update(x).digest("hex").replace(/^(.{8})(.{4})(.{4})(.{4})(.{12}).*$/,"$1-$2-$3-$4-$5");
 // vouchers since 2026-12-10, newest first
 const nums=[...new Set(snap.ledger_raw.filter(r=>String(r.Date||"").slice(0,10)>="2026-12-10").map(r=>String(r.Num).trim()))].sort((a,b)=>b-a);
 const rep={host:os.hostname(),entries:nums.length,classified:{},eligible:{},excluded_party:0,samples:{},archiveDocs:{}};
 const used={};let n=0;const expect=new Map();
 for(const num of nums){let r;try{r=V.classify(snap,num,{cutoverAt:"2026-12-10T00:00:00Z",mapping,noBalance,ignoreCreated:true,unit:true})}catch(e){r={printable:false,blockReason:"ERR "+(e.code||e.message)}}
  const k=r.printable?`${r.docType}/${r.voucher.currencyIso}`:`-${r.blockReason||r.kind}`;rep.classified[k]=(rep.classified[k]||0)+1;
  if(!r.printable||!r.posted)continue;
  const job={jobId:`v${++n}`,provider:"edari",docType:r.docType,sourceGuid:guid("voucher"+num),edariDocId:`voucher:${num}`,number:num,version:1,date:r.voucher.date,createdAt:"2026-12-22T00:00:00Z",edariCreatedAt:"2026-12-10T00:00:00Z",voucherDoc:{voucher:r.voucher,balance:r.balance}};
  const d=S.createStaffWorker({cfg:S.staffConfig({dataDir:path.join(out,"probe")}),archiveDir:arch,client:null,check:null}).describe({guid:job.sourceGuid,job,created:Date.parse(job.edariCreatedAt)});
  if(!d){rep.excluded_party++;continue}
  rep.eligible[k]=(rep.eligible[k]||0)+1;if((used[k]=(used[k]||0)+1)>4)continue;
  // independent figure straight from the raw party line
  const raw=snap.ledger_raw.filter(l=>String(l.Num).trim()===num&&String(l.Acc).trim()===String(r.voucher.party.id??r.voucher.party.accountId??r.voucher.party.seq??"").trim());
  expect.set(job.sourceGuid,{k,raw:raw.reduce((s,l)=>s+Number(l.Am),0),rawCurr:[...new Set(raw.map(l=>String(l.Curr)))].join(),box:r.voucher.box&&r.voucher.box.name,rem:r.voucher.remarks||r.voucher.notes||"",party:r.voucher.party});
  fs.writeFileSync(path.join(arch,"jobs",job.jobId+".json"),JSON.stringify(job));
 }
 rep.voucherKeys=[...new Set([...expect.values()].flatMap(e=>Object.keys(e.party)))];
 // real archived wholesale invoices/returns: copies only
 const jd=path.join(cfgA.dataDir,"jobs");
 for(const j of fs.readdirSync(jd).filter(f=>f.endsWith(".json")).map(f=>JSON.parse(fs.readFileSync(path.join(jd,f),"utf8"))).filter(j=>["wholesale_invoice","sale_return"].includes(j.docType)&&j.provider==="edari"&&!j.catchUp&&!j.historicalEdit).sort((a,b)=>Date.parse(b.createdAt)-Date.parse(a.createdAt))){
  if((used[j.docType]=(used[j.docType]||0)+1)>4)continue;const p=path.join(cfgA.dataDir,"pdf",j.jobId+".pdf");rep.archiveDocs[j.docType+(fs.existsSync(p)?"":"-nopdf")]=(rep.archiveDocs[j.docType+(fs.existsSync(p)?"":"-nopdf")]||0)+1;if(!fs.existsSync(p))continue;
  fs.copyFileSync(p,path.join(arch,"pdf",j.jobId+".pdf"));fs.writeFileSync(path.join(arch,"jobs",j.jobId+".json"),JSON.stringify(j));}
 // fake Telegram + fake DB behind the real Edge logic
 const live=new Map(),tg=[];let id=0;
 const fake=async(url,init)=>{const u=new URL(url),J=(b)=>new Response(JSON.stringify(b),{status:200});
  if(u.hostname==="api.telegram.org"){const b=Object.fromEntries(init.body.entries());const bytes=Buffer.from(await b.document.arrayBuffer());tg.push({caption:b.caption,name:b.document.name,bytes});return J({ok:true,result:{message_id:++id}})}
  const a=JSON.parse(init.body),f=u.pathname.split("/").pop();
  if(f==="staff_bot_claim"){const g=a.p.source_guid;if(live.has(g))return J({status:"sent"});live.set(g,a.p);return J({status:"claimed",id:g,token:"t",revision:false})}
  return J(true)};
 const secret="x".repeat(40),env={SUPABASE_URL:"https://fake.invalid",SUPABASE_SERVICE_ROLE_KEY:"k",STAFF_BOT_SECRET:secret,STAFF_TELEGRAM_BOT_TOKEN:"7000000001:"+"S".repeat(35),STAFF_TELEGRAM_CHAT_ID:"-1001234567"};
 const handle=createStaffBot({env:k=>env[k],fetchImpl:fake});
 const edge=async(route,body)=>{const r=await handle(new Request("https://fake.invalid/functions/v1/staff-voucher-notify/"+route,{method:"POST",headers:{"x-ozk-staff-secret":secret},body}));if(r.status!==200)throw Object.assign(new Error(r.body.error),{code:r.body.error});return r.body};
 const fields=[];
 const client={async sync(){return{enabled:true,kinds:Object.fromEntries(S.DOC_TYPES.map(k=>[k,{on:true,since:"2026-12-01T00:00:00Z"}])),retry:[]}},
  async send(f,pdf){fields.push(f);const d=new FormData();for(const[k,v]of Object.entries(f))d.append(k,String(v));d.append("file",new Blob([pdf],{type:"application/pdf"}),"d.pdf");return edge("send",d)},
  async voidDoc(){rep.unexpectedVoid=(rep.unexpectedVoid||0)+1;return{status:"none"}}};
 const renderer=createRenderer({browserPath:cfgA.browserPath}),logs=[];
 const check=S.createChecker({snap,archiveCfg:cfgA,mapping,noBalance});
 const w=S.createStaffWorker({cfg:S.staffConfig({enabled:true,dataDir:path.join(out,"staff"),maxPerCycle:100,cycleTimeoutSeconds:600}),archiveDir:arch,client,check,renderer,paper:paperFor("A4",{papers:["A4"]}),log:e=>logs.push(e)});
 const t0=Date.now();
 try{rep.cycle1=await w.cycle();rep.ms=Date.now()-t0;rep.cycle2=await w.cycle()}finally{await renderer.close().catch(()=>{})}
 rep.logErrors=logs.filter(e=>e.error||/fail|skip/i.test(e.event)).map(e=>[e.docType,e.event,e.error]).slice(0,20);
 rep.jobs=fs.readdirSync(path.join(arch,"jobs")).length;rep.telegramFake=tg.length;
 let bad=0;const bare=t=>t.replace(/[\u200f\u2066-\u2069]/g,"");
 fields.forEach((f,i)=>{const e=expect.get(f.source_guid),c=bare(tg[i]?tg[i].caption:"");const k=e?e.k:f.doc_type;const s=rep.samples[k]||(rep.samples[k]={n:0,amountRawOk:0,captionOk:0,noInternal:0,bytes:[]});s.n++;
  if(!e||(Math.abs(e.raw-f.amount)<0.005&&(e.rawCurr==="0"?"USD":"SYP")===f.currency))s.amountRawOk++;else{bad++;s.rawInfo=[e.rawCurr,e.raw===0?"noparty":"diff"]}
  if(c.includes(f.customer_name.trim().split(/\s+/)[0])&&c.includes(f.doc_no)&&c.includes(f.doc_date))s.captionOk++;
  if(!e||!((e.box&&c.includes(e.box))||(e.rem&&String(e.rem).length>3&&c.includes(e.rem))))s.noInternal++;
  s.bytes.push(tg[i]&&tg[i].bytes.length);if(tg[i])fs.writeFileSync(path.join(out,"sent",`${i+1}-${k.replace("/","-")}.pdf`),tg[i].bytes)});
 rep.bad=bad;
 const ex=X.expenseEntries(snap,mapping),dec=[...ex.values()].filter(e=>e.date>="2026-12-10");
 rep.expenses={total:ex.size,since10Dec:dec.length,usd:dec.filter(e=>e.lines.some(l=>l.iso==="USD")).length,syp:dec.filter(e=>e.lines.some(l=>l.iso==="SYP")).length,unposted:dec.filter(e=>!e.posted).length,noFrom:dec.filter(e=>!e.from).length};
 const st=path.join(out,"exp-state.json");rep.expenseBaseline={...X.run({snap,mapping,stateFile:st,now:Date.now()}),notices:undefined};
 fs.writeFileSync(path.join(out,"summary.json"),JSON.stringify(rep,null,1));console.log(JSON.stringify(rep));process.exit(0);
})().catch(e=>{console.error(e.stack);process.exit(1)});
