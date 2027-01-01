/**
 * Static CSS and JS for the hub page (ported from the hub dashboard template; all sample data removed).
 * The page fetches /hub-api/summary and renders everything with textContent / DOM nodes (no innerHTML of data).
 * Inline <style>/<script> are served with the per-request CSP nonce by renderHubHtml in hub.ts.
 */
import { EMERGENCY_FOOT, EMERGENCY_STEPS, EMERGENCY_TITLE } from "./hubEmergency";
import { QUICK_LINKS, QUICK_LINKS_NOTE } from "./hubLinks";
import { HUB_MAIL_ACTIONS_JS } from "./hubMailActionsPage";
import { PAPERCLIP_AUTH_ERROR, PAPERCLIP_KEY_REJECTED } from "./paperclipAuth";

/**
 * Pure hub logic (no DOM). Embedded into HUB_JS and also evaluated directly by tests.
 * Staleness, the top-line summary sentence, severity ordering and defensive normalising of /hub-api/summary.
 */
export const HUB_LOGIC_JS = String.raw`const STALE_MIN=15;
const ageOf=(iso,ref)=>{const t=Date.parse(iso);return isFinite(t)?Math.max(0,Math.round((ref-t)/6e4)):9999};
const isStaleAge=(age,elapsedMin,status)=>status==='stale'||(status!=='off'&&age+elapsedMin>STALE_MIN);
const WORD={working:'working',you:'waiting on you',agent:'waiting on an agent',done:'done',dropped:'dropped',paperclipKeyRejected:'${PAPERCLIP_KEY_REJECTED}'};
const HEALTH_WORD={ok:'working',warn:'agent',bad:'agent',off:'agent',info:'done',stale:'agent',need:'you'};
const statusWord=key=>Object.hasOwn(WORD,key)?WORD[key]:WORD.agent;
const taskState=s=>s==='in_progress'?'working':s==='done'?'done':s==='cancelled'?'dropped':'agent';
const taskColor=s=>s==='you'?'need':s==='agent'?'warn':s==='dropped'?'off':'ok';
const NAME={'my-sign-ins':'Check of your sign-ins','my-mail-outlook':'Your Outlook mail','my-mail-stoicable':'Your Stoicable mail','my-mail-examined-learning':'Your Examined Learning mail','my-calendar-outlook':'Your Outlook calendar','my-calendar-stoicable':'Your Stoicable calendar','my-calendar-examined-learning':'Your Examined Learning calendar','my-todoist':'Your Todoist tasks','ai-rules':'Rules publisher','paperclip-hub':'Paperclip task board','paperclip-hub-read':'Paperclip agent list','mail-mcp':'Mail tools','zotero-mcp':'Zotero library','zotero-mcp-tools':'Zotero tools','mail-mcp-tools':'Mail tool list','clinical-rag':'Clinical library','clinical-rag-tools':'Clinical library tools','clinical-rag-public-search':'Public library search','clinical-rag-search':'PC library search','clinical-rag-private-search':'Online library search','library-daily-test':'Daily library test','josh-gateway':'MCP gateway','bedchart':'BedChart','ward-flow-backend':'Ward Flow backend','openclaw-cloud':'OpenClaw Cloud','openclaw-local':'OpenClaw Local','grokbot':'Grok Bot','paperclip-vm-guard-lease':'Paperclip VM guard check-in'};
const humanName=id=>Object.hasOwn(NAME,id)?NAME[id]:String(id).replace(/[._-]+/g,' ').replace(/\b\w/g,c=>c.toUpperCase());
const perthFormat=options=>new Intl.DateTimeFormat('en-AU',{timeZone:'Australia/Perth',...options});
const perthTime=perthFormat({hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
const perthDate=perthFormat({day:'numeric',month:'short',year:'numeric'});
const fmt=(value,formatter)=>{const d=new Date(value);return value!=null&&Number.isFinite(+d)?formatter.format(d):'unknown'};
const hm=value=>fmt(value,perthTime)+' AWST';
const dmY=value=>fmt(value,perthDate);
const perthStamp=value=>dmY(value)+' '+hm(value);
const missedHeartbeat=(expires,now)=>!Number.isFinite(expires)||now>expires;
const dayFocus=(d,now,offline)=>{
  const cache=Date.parse(d?.tiles?.paperclip?.as_of);
  const current=!offline&&Number.isFinite(cache)&&now>=cache&&!missedHeartbeat(d?.decisions?.expires_at,now)
    && !d.tiles.paperclip.error && d.needs_you?.waiting?.known && d.prompts?.known && Array.isArray(d.decisions?.items);
  if(!current)return {kind:'unavailable'};
  const item=d.decisions?.items?.[0];
  return item?{kind:'decision',item}:{kind:'personal'};
};
const todoistQuickAddUri=(ua,touchPoints)=>/Android|iPhone|iPad|iPod/.test(ua)||(/Macintosh/.test(ua)&&touchPoints>1)
  ?'todoist://addtask':'todoist://openquickadd';
const nightlyBackupState=(receipt,now)=>{
  if(!receipt||missedHeartbeat(receipt.check_expires_at,now))return 'unknown';
  if(receipt.state==='observed'&&now-Date.parse(receipt.last_uploaded_at)>receipt.expected_max_age_hours*36e5)return 'awaiting';
  return receipt.state;
};
const SEV={bad:0,warn:1,stale:2,need:2,info:3,off:4,ok:5};
const sevRank=s=>s in SEV?SEV[s]:2;
const TILES=['agents','connections','rules','monitors','inbox','estop','backups','paperclip'];
function normalizeSummary(d){const x=d&&typeof d==='object'?d:{},t=x.tiles&&typeof x.tiles==='object'?x.tiles:{},miss=[],out={};
TILES.forEach(k=>{const v=t[k];if(v&&typeof v==='object')out[k]=Object.assign({},v);else{miss.push(k);out[k]={ok:false,as_of:null,error:'unavailable',missing:true}}});
['agents','connections','monitors'].forEach(k=>{if(!Array.isArray(out[k].items))out[k].items=[]});
if(!Array.isArray(out.rules.items))out.rules.items=[];
out.rules.items=out.rules.items.map(i=>Object.assign({drift:[],missing:[]},i,{drift:Array.isArray(i.drift)?i.drift:[],missing:Array.isArray(i.missing)?i.missing:[]}));
if(!out.paperclip.by_status||typeof out.paperclip.by_status!=='object')out.paperclip.by_status={};
return Object.assign({},x,{tiles:out,missing:miss,problems:Array.isArray(x.problems)?x.problems:[],generated_at:x.generated_at||null})}
function summaryProblemCount(problems,watchdog){return problems+(watchdog?1:0)}
function summarySentence(o){const n=o.problems||0,tot=o.total||0;
if(!o.loaded)return o.error?'Status unavailable: the hub could not be reached.':'Loading status…';
const base=n===0?(tot?'All good: '+tot+' systems checked.':'No heartbeat data reported.'):n+(n===1?' problem needs':' problems need')+' a look.';
return o.error?base+' Last refresh failed; showing data from '+(o.lastMin<1?'under a minute':o.lastMin+' min')+' ago.':base}
const THEME_COLOR={light:'#eceff3',dark:'#0e1217'};
const themeColor=t=>t==='dark'?THEME_COLOR.dark:THEME_COLOR.light;
function applyThemeMeta(theme,metas){const c=themeColor(theme);for(const m of metas){m.setAttribute('content',c);m.removeAttribute('media')}return c}
const freshness=(age,elapsedMin,status)=>age>=9999?'unknown':isStaleAge(age,elapsedMin,status)?'stale':'fresh';
const matchesQuery=(text,q)=>{const w=String(q||'').toLowerCase().split(/\s+/).filter(Boolean),t=String(text||'').toLowerCase();return w.every(x=>t.includes(x))};
const NEED_RANK={bad:0,need:1,warn:2};
function mergeNeeds(server,live){const m=new Map();(server||[]).forEach(i=>{if(i&&i.id)m.set(i.id,i)});(live||[]).forEach(i=>{if(i&&i.id){const p=m.get(i.id);m.set(i.id,p&&p.action?Object.assign({},i,{action:p.action}):i)}});return[...m.values()].sort((a,b)=>(a.sev in NEED_RANK?NEED_RANK[a.sev]:3)-(b.sev in NEED_RANK?NEED_RANK[b.sev]:3))}
const outsideWatchNote=ow=>{const st=ow&&typeof ow==='object'?ow.state:null;
if(st==='not_set')return'Outside watch not set up: nothing outside Cloudflare will notice if the hub stops running its 5-minute checks. Set the HEALTHCHECKS_HUB_PING_URL secret (HUB.md, Outside watch).';
if(st==='invalid')return'Outside watch not working: HEALTHCHECKS_HUB_PING_URL is set but is not an https://hc-ping.com/ check link, so no pings are sent (HUB.md, Outside watch).';
return null};
const subLabel=(...parts)=>parts.filter((x,i,a)=>x&&x!=='not reported'&&a.findIndex(y=>String(y).toLowerCase()===String(x).toLowerCase())===i).join(' · ');
`;

export const HUB_CSS = String.raw`:root{color-scheme:light;--bg:#eceff3;--s1:#f6f8fa;--s2:#fff;--s3:#e3e8ee;--ln:#d5dce4;--ln2:#e4e9ef;--ink:#18202c;--mu:#566173;--brass:#b08d57;--brassT:#7a5f26;--ok:#23704f;--warn:#8f5d0a;--bad:#a8382e;--off:#667180;--info:#3d5a80;--sh:0 1px 2px rgba(20,32,50,.05),0 10px 26px -14px rgba(20,32,50,.16);--f:ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",sans-serif;--m:ui-monospace,SFMono-Regular,"SF Mono",Menlo,Consolas,monospace;--r:12px}
[data-theme=dark]{color-scheme:dark;--bg:#0e1217;--s1:#131921;--s2:#19202a;--s3:#232c38;--ln:#2b3441;--ln2:#212a35;--ink:#e5e9ef;--mu:#9aa5b4;--brass:#c9a66b;--brassT:#d6b880;--ok:#5cc29a;--warn:#e2ac52;--bad:#ee8176;--off:#8a94a3;--info:#8fb0d8;--sh:0 1px 2px rgba(0,0,0,.3),0 12px 30px -16px rgba(0,0,0,.7)}
*{box-sizing:border-box}
html{-webkit-text-size-adjust:100%}
body{margin:0;font:14px/1.5 var(--f);color:var(--ink);background:var(--bg);-webkit-font-smoothing:antialiased;min-height:100vh;min-height:100dvh;overflow-x:hidden}
body.ovo{overflow:hidden}
.sr{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap;border:0}
.skip{position:fixed;left:8px;top:-60px;z-index:80;background:var(--ink);color:var(--bg);padding:10px 14px;border-radius:8px;font-weight:600}
.skip:focus{top:calc(8px + env(safe-area-inset-top))}
button{font:inherit;color:inherit;background:none;border:0;padding:0;cursor:pointer;text-align:inherit}
a{color:inherit}
h1,h2,h3,p,ul,dl,dd{margin:0;padding:0}ul{list-style:none}
:focus-visible{outline:2px solid var(--info);outline-offset:2px;border-radius:8px}
.ic{display:inline-flex;flex:none}.ic svg{display:block}
.mono,.n{font-family:var(--m)}
small,.sm{font-size:12.5px;color:var(--mu)}
.app{display:grid;grid-template-columns:240px minmax(0,1fr);min-height:100vh}
.side{position:sticky;top:0;height:100vh;padding:20px 14px;display:flex;flex-direction:column;gap:6px;border-right:1px solid var(--ln);background:var(--s1)}
.brand{display:flex;align-items:center;gap:10px;padding:2px 10px 16px;font-weight:600;letter-spacing:-.01em;font-size:15px}
.mark{width:28px;height:28px;border-radius:8px;border:1.5px solid var(--ink);display:grid;place-items:center;font:600 13px var(--m)}
.side nav{display:flex;flex-direction:column;gap:2px}
.nv{display:flex;align-items:center;gap:11px;min-height:40px;padding:0 10px;border-radius:9px;color:var(--mu);font-weight:500;position:relative;text-decoration:none}
.nv:hover{background:var(--s3);color:var(--ink)}
.nv[aria-current=page]{background:var(--s3);color:var(--ink)}
.nv[aria-current=page]::before{content:"";position:absolute;left:-14px;top:9px;bottom:9px;width:3px;border-radius:0 3px 3px 0;background:var(--brass)}
.nv .bdg{margin-left:auto;font:500 12px var(--m);color:var(--mu)}
.side .foot{margin-top:auto;padding:10px;font-size:12.5px;color:var(--mu);border-top:1px solid var(--ln2)}
.main{min-width:0}
.top{position:sticky;top:0;z-index:20;background:color-mix(in srgb,var(--bg) 88%,transparent);backdrop-filter:saturate(1.4) blur(14px);-webkit-backdrop-filter:saturate(1.4) blur(14px);border-bottom:1px solid var(--ln);padding:8px 24px}
.tr{display:flex;align-items:center;gap:10px;min-height:44px}
.tr h1{font-size:19px;font-weight:600;letter-spacing:-.015em;white-space:nowrap}
.tr .sp{flex:1}
.pill{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:36px;min-width:44px;padding:0 12px;border-radius:999px;border:1px solid var(--ln);background:var(--s2);font-weight:500;font-size:13px;white-space:nowrap;text-decoration:none}
.pill.need{border-color:color-mix(in srgb,var(--brass) 55%,var(--ln))}
.pill.need i{width:8px;height:8px;border-radius:50%;background:var(--brass);box-shadow:0 0 0 3px color-mix(in srgb,var(--brass) 25%,transparent)}
.ib{display:inline-flex;align-items:center;justify-content:center;gap:8px;height:36px;min-width:36px;padding:0 9px;border-radius:10px;border:1px solid var(--ln);background:var(--s2);color:var(--ink)}
.ib:hover{background:var(--s3)}
.ib kbd{font:500 12px var(--m);color:var(--mu);border:1px solid var(--ln);border-radius:5px;padding:0 5px}
.chips{display:flex;gap:6px;padding-top:6px;overflow-x:auto;scrollbar-width:none}
.chips::-webkit-scrollbar{display:none}
.chip{flex:none;display:inline-flex;align-items:center;height:32px;padding:0 13px;border-radius:999px;border:1px solid var(--ln);font-weight:500;font-size:13px;color:var(--mu)}
.chip:hover{color:var(--ink);background:var(--s3)}
.chip[aria-pressed=true]{background:var(--ink);color:var(--bg);border-color:var(--ink)}
.meta{display:flex;flex-wrap:wrap;align-items:center;gap:8px 14px;padding:16px 24px 0;font-size:12.5px;color:var(--mu)}
.tag{display:inline-flex;align-items:center;height:24px;padding:0 9px;border-radius:6px;border:1px dashed var(--mu);font-weight:500;color:var(--mu)}
.sum{flex:1 1 100%;display:flex;align-items:center;gap:8px;font-size:15px;font-weight:600;color:var(--ink);margin:0}
.sum.bad{color:var(--bad)}.sum.warn{color:var(--warn)}.sum.ok{color:var(--ok)}
.rf[aria-busy=true] .ic{animation:spin 1s linear infinite}
@keyframes spin{to{transform:rotate(360deg)}}
.rf{display:inline-flex;align-items:center;gap:7px;min-height:32px;padding:0 6px;border-radius:8px;color:var(--mu)}
.rf:hover{color:var(--ink);background:var(--s3)}
#view{padding:14px 24px 48px;display:flex;flex-direction:column;gap:16px}
.vh{display:flex;flex-direction:column;gap:2px}.vh p{color:var(--mu)}
.g{display:grid;gap:16px;grid-template-columns:repeat(auto-fit,minmax(min(100%,300px),1fr))}
.g.w{grid-template-columns:repeat(auto-fit,minmax(min(100%,360px),1fr))}
.card{background:var(--s2);border:1px solid var(--ln);border-radius:var(--r);box-shadow:var(--sh);padding:16px;min-width:0}
.card>.hd{display:flex;align-items:baseline;justify-content:space-between;gap:10px;margin-bottom:10px;flex-wrap:wrap}
.card h2{font-size:13.5px;font-weight:600}
.asof{font:400 12px var(--m);color:var(--mu);white-space:nowrap}
.asof b{font-weight:500;border:1px solid currentColor;border-radius:5px;padding:0 5px;margin-left:6px;font-family:var(--f);font-size:12px}
.card.stale>*:not(.hd){opacity:.85}
.card.stale{border-style:dashed}
.stale .asof{color:var(--warn)}
.row.stale{opacity:.85;filter:grayscale(1)}
.need-strip{border-color:color-mix(in srgb,var(--brass) 45%,var(--ln));position:relative;background:linear-gradient(90deg,color-mix(in srgb,var(--brass) 9%,var(--s2)),var(--s2) 40%)}
.need-strip::before{content:"";position:absolute;left:0;top:14px;bottom:14px;width:3px;border-radius:0 3px 3px 0;background:var(--brass)}
.need-strip h2{color:var(--brassT)}
.list{display:flex;flex-direction:column}
.row{display:grid;grid-template-columns:minmax(0,1fr) auto 16px;align-items:center;gap:12px;min-height:48px;padding:8px;margin:0 -8px;width:calc(100% + 16px);border-radius:9px;border-top:1px solid var(--ln2);color:inherit;text-decoration:none}
.list>.row:first-child{border-top:0}
.row:hover{background:var(--s1)}
.row>.ic{color:var(--off)}
.row.blk{grid-template-columns:auto minmax(0,1fr) auto 16px}
.row.blk time{font:500 13px var(--m);min-width:96px}
.busy{font-weight:600}
.rm{display:flex;flex-direction:column;min-width:0}.rm b{font-weight:500;overflow-wrap:anywhere}.rm small{overflow-wrap:anywhere}
.rt{display:flex;flex-direction:column;align-items:flex-end;gap:2px;text-align:right}
.sg{display:inline-flex;align-items:center;gap:6px;font-size:12.5px;font-weight:500;color:var(--c);white-space:nowrap}
.sg i{width:9px;height:9px;border-radius:50%;background:var(--c);flex:none}
.sg.ok{--c:var(--ok)}.sg.warn{--c:var(--warn)}.sg.bad{--c:var(--bad)}.sg.off{--c:var(--off)}.sg.info{--c:var(--info)}.sg.stale{--c:var(--off)}.sg.need{--c:var(--brassT)}
.sg.warn i{background:none;border:2px solid var(--c)}
.sg.bad i{border-radius:2px;transform:rotate(45deg);width:8px;height:8px}
.sg.off i{background:none;border:2px dashed var(--c)}
.sg.info i{background:linear-gradient(90deg,var(--c) 50%,transparent 50%);border:1.5px solid var(--c)}
.sg.stale i{background:radial-gradient(var(--c) 1.6px,transparent 2px);border:1.5px solid var(--c)}
.sg.need i{background:var(--brass);box-shadow:0 0 0 3px color-mix(in srgb,var(--brass) 28%,transparent)}
.stat-row{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(120px,1fr))}
.stat{display:flex;flex-direction:column;gap:2px;padding:12px 14px;border:1px solid var(--ln);border-radius:10px;background:var(--s1);min-height:64px}
button.stat:hover{background:var(--s3)}
.stat[aria-pressed=true]{border-color:var(--ink);background:var(--s2)}
.stat .n{font-size:22px;font-weight:500;line-height:1.1}
.ring{display:flex;gap:18px;align-items:center;flex-wrap:wrap}
.ring .lg{display:flex;flex-direction:column;gap:6px;flex:1;min-width:140px}
.lg div{display:flex;justify-content:space-between;gap:10px}
.cnt{font-family:var(--m);color:var(--mu)}
.mini{margin-top:12px;border-top:1px solid var(--ln2);padding-top:6px}
.lane{font-size:12px;color:var(--mu);border:1px solid var(--ln);border-radius:5px;padding:0 6px;white-space:nowrap}
.acard{display:flex;flex-direction:column;gap:10px;width:100%;transition:transform .15s,box-shadow .15s}
.acard:hover{transform:translateY(-1px);box-shadow:0 1px 2px rgba(20,32,50,.06),0 14px 28px -14px rgba(20,32,50,.28)}
.acard.stale{opacity:.85;filter:grayscale(1);border-style:dashed}
.ah{display:flex;justify-content:space-between;gap:8px;align-items:flex-start}
.ah b{font-size:15px;font-weight:600;letter-spacing:-.01em}
.kv{display:grid;grid-template-columns:auto 1fr;gap:4px 12px;font-size:13px}
.kv dt{color:var(--mu)}.kv dd{min-width:0;overflow-wrap:anywhere}
.meter{height:6px;border-radius:99px;background:var(--s3);overflow:hidden}
.meter i{display:block;height:100%;background:var(--ink);border-radius:99px}
.meter.warn i{background:var(--warn)}.meter.bad i{background:var(--bad)}
.note{display:flex;gap:10px;align-items:flex-start;color:var(--mu);font-size:13px}
.note .ic{margin-top:2px}
.cn{grid-template-columns:minmax(0,1.3fr) minmax(0,1.2fr) auto 16px;gap:14px}
.cn .rt{align-items:flex-start;text-align:left}
.cn .r2{align-items:flex-end;text-align:right}
.mx{width:100%;border-collapse:separate;border-spacing:0}
.mx th{font-size:12px;font-weight:500;color:var(--mu);text-align:left;padding:6px 8px;border-bottom:1px solid var(--ln);white-space:nowrap}
.mx td{padding:0;border-bottom:1px solid var(--ln2)}
.mx .cell{display:flex;align-items:center;min-height:44px;padding:0 8px;width:100%;border-radius:6px}
.mx .cell:hover{background:var(--s1)}
.mx td.ag .cell{font-weight:500}
.rules-matrix{overflow-x:auto}
.rules-matrix .cell{gap:8px}
.rules-matrix time{display:block;font-size:12px;font-weight:400;color:var(--mu)}
.map{display:flex;flex-direction:column}
.tier{display:flex;flex-wrap:wrap;gap:8px;justify-content:center}
.tl{text-align:center;font-size:12px;color:var(--mu);margin:2px 0 8px;letter-spacing:.05em;text-transform:uppercase}
.node{display:inline-flex;align-items:center;gap:9px;min-height:44px;padding:6px 12px;border-radius:10px;border:1px solid var(--ln);background:var(--s1);font-weight:500;font-size:13px}
.node:hover{border-color:var(--ink);background:var(--s2)}
.node.dim{opacity:.35}
.node.hubn{background:var(--s2)}
.cloud{border:1.5px solid var(--ink);border-radius:16px;padding:14px;margin:0 auto;max-width:680px;width:100%;background:var(--s2)}
.cloud .tl{margin-top:0}
.lk{display:flex;flex-direction:column;align-items:center;margin:6px 0;color:var(--mu);font-size:12px;gap:2px;text-align:center}
.lk::before,.lk::after{content:"";width:1px;height:14px;background:var(--off)}
.homes{display:grid;gap:10px;grid-template-columns:repeat(auto-fit,minmax(min(100%,200px),1fr))}
.home{border:1px solid var(--ln);border-radius:12px;padding:10px;background:var(--s1);display:flex;flex-direction:column;gap:8px}
.home>small{font-size:12px;text-transform:uppercase;letter-spacing:.05em}
.home .node{background:var(--s2);justify-content:space-between}
.mb{display:grid;grid-template-columns:repeat(3,1fr);gap:8px}
.mb div{background:var(--s1);border:1px solid var(--ln2);border-radius:9px;padding:8px 10px}
.mb .n{display:block;font-size:20px;font-weight:500}
.tabs{display:none}
.more-i{display:flex;align-items:center;gap:14px;min-height:56px;padding:0 14px;border-radius:12px;border:1px solid var(--ln);background:var(--s2);width:100%}
.more-i .t{flex:1;font-weight:500}
#ov{position:fixed;inset:0;z-index:60;display:flex;align-items:center;justify-content:center;padding:16px}
#ov[hidden]{display:none}
#ov .bd{position:absolute;inset:0;background:rgba(10,14,20,.5);backdrop-filter:blur(3px);-webkit-backdrop-filter:blur(3px)}
.dlg{position:relative;width:min(660px,100%);max-height:min(88vh,860px);display:flex;flex-direction:column;background:var(--s2);border:1px solid var(--ln);border-radius:16px;box-shadow:0 30px 80px -20px rgba(0,0,0,.5);animation:pop .18s ease-out;outline:none}
.dlg.pal{align-self:flex-start;margin-top:10vh;width:min(600px,100%)}
@keyframes pop{from{opacity:0;transform:translateY(8px) scale(.985)}}
@keyframes up{from{transform:translateY(40px);opacity:.4}}
.grab{display:none;width:40px;height:4px;border-radius:9px;background:var(--ln);margin:8px auto 0;flex:none}
.dh{display:flex;gap:10px;align-items:flex-start;padding:16px 16px 12px 18px}
.dh .tt{flex:1;min-width:0}
.dh .ey{font-size:12px;color:var(--mu);text-transform:uppercase;letter-spacing:.06em}
.dh h2{font-size:19px;font-weight:600;letter-spacing:-.015em;line-height:1.25;overflow-wrap:anywhere;margin:2px 0 6px}
.dh .meta2{display:flex;gap:6px 12px;flex-wrap:wrap;align-items:center}
.db{overflow:auto;overscroll-behavior:contain;min-height:0;padding:0 18px 16px;display:flex;flex-direction:column;gap:16px;-webkit-overflow-scrolling:touch}
.db h3{font-size:12px;font-weight:600;color:var(--mu);text-transform:uppercase;letter-spacing:.06em;margin-bottom:6px}
.facts{display:grid;grid-template-columns:repeat(auto-fit,minmax(170px,1fr));gap:10px 16px}
.facts dt{font-size:12px;color:var(--mu)}.facts dd{font-weight:500;overflow-wrap:anywhere}
.spark{display:flex;align-items:flex-end;gap:3px;height:34px;margin-bottom:4px}
.spark i{flex:1;border-radius:2px;background:var(--ok);min-width:3px}
.spark i.warn{background:var(--warn)}.spark i.bad{background:var(--bad)}.spark i.off{background:var(--off)}
.ev li{display:grid;grid-template-columns:70px 1fr;gap:10px;padding:5px 0;border-top:1px solid var(--ln2);font-size:13px}
.ev li:first-child{border-top:0}.ev time{font:400 12px var(--m);color:var(--mu);padding-top:1px}
.chs{display:flex;flex-wrap:wrap;gap:6px}
.pc{display:inline-flex;align-items:center;min-height:36px;padding:0 12px;border-radius:999px;border:1px solid var(--ln);background:var(--s1);font-size:13px;font-weight:500}
button.pc:hover{border-color:var(--ink)}
.errb{font:12.5px/1.5 var(--m);background:var(--s1);border:1px solid var(--ln2);border-radius:8px;padding:8px 10px;overflow-wrap:anywhere}
.df{display:flex;gap:10px;align-items:center;justify-content:space-between;padding:12px 18px;border-top:1px solid var(--ln);flex-wrap:wrap}
.act-bar{display:flex;flex-wrap:wrap;align-items:center;gap:8px;padding:6px 4px 2px}.act-btn{min-height:44px;padding:0 14px;border-radius:10px;border:1px solid var(--line,#8886);background:transparent;color:inherit;font:inherit;font-weight:600}.act-btn:disabled{opacity:.5}.act-msg{flex-basis:100%}
.btn{display:inline-flex;align-items:center;gap:8px;min-height:44px;padding:0 16px;border-radius:10px;background:var(--ink);color:var(--bg);font-weight:600;text-decoration:none}
.btn:hover{opacity:.9}
.pi{display:flex;align-items:center;gap:10px;padding:0 10px 0 16px;border-bottom:1px solid var(--ln);color:var(--mu)}
.pi input{flex:1;height:52px;border:0;background:none;color:var(--ink);font:inherit;font-size:16px;outline:none;min-width:0}
.pi:focus-within{box-shadow:inset 0 -2px 0 var(--info)}
.pl{overflow:auto;padding:6px}
.po{display:flex;align-items:center;gap:10px;min-height:44px;padding:6px 10px;border-radius:9px;width:100%}
.po[aria-selected=true]{background:var(--s3)}
.po .rm{flex:1}.po .k{font-size:12px;color:var(--mu)}
.empty{padding:14px;text-align:center;color:var(--mu)}
@media(min-width:960px){.vh h1{display:none}}
details>summary{cursor:pointer;min-height:44px;padding:10px 0;line-height:24px}
@media(max-width:959px){
.app{display:block}.side{display:none}
.top{padding:6px 12px}.tr h1{display:none}.tr{gap:6px}
.meta{padding:12px 12px 0}#view{padding:12px 12px calc(96px + env(safe-area-inset-bottom));gap:14px}
.tabs{display:grid;grid-template-columns:repeat(5,1fr);position:fixed;left:0;right:0;bottom:0;z-index:30;background:color-mix(in srgb,var(--s1) 94%,transparent);backdrop-filter:blur(14px);-webkit-backdrop-filter:blur(14px);border-top:1px solid var(--ln);padding:4px 4px calc(4px + env(safe-area-inset-bottom))}
.tabs a{min-width:0;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:2px;min-height:52px;border-radius:10px;color:var(--mu);font-size:12px;font-weight:500;text-decoration:none;position:relative}
.tabs a[aria-current=page]{color:var(--ink)}
.tabs a[aria-current=page]::before{content:"";position:absolute;top:0;width:22px;height:3px;border-radius:0 0 3px 3px;background:var(--brass)}
.ib kbd{display:none}
.chip{height:44px;padding:0 16px}.ib,.rf{min-height:44px;min-width:44px}.pill{height:44px;padding:0 10px;gap:6px}
.row{min-height:52px}
.pc{min-height:44px}.po{min-height:48px}
.tabs{padding-left:max(4px,env(safe-area-inset-left));padding-right:max(4px,env(safe-area-inset-right))}
}
@media(max-width:700px){
#ov{align-items:flex-end;padding:0}
.df{padding-bottom:calc(12px + env(safe-area-inset-bottom))}
.dlg{width:100%;max-height:90dvh;border-radius:20px 20px 0 0;border-bottom:0;animation:up .22s ease-out}
.dlg.pal{align-self:flex-start;margin:8px;width:calc(100% - 16px);border-radius:16px;max-height:calc(100dvh - 16px);border-bottom:1px solid var(--ln)}
.grab{display:block}.pal .grab{display:none}
.cn{grid-template-columns:minmax(0,1fr) 16px}.cn .rt,.cn .r2{align-items:flex-start;text-align:left;grid-column:1}
.cn>.ic{grid-row:1;grid-column:2}
.mx thead{display:none}.mx,.mx tbody,.mx tr,.mx td{display:block}
.mx tr{border:1px solid var(--ln);border-radius:10px;margin-bottom:10px;padding:4px 8px;background:var(--s1)}
.mx td{border:0;border-top:1px solid var(--ln2)}.mx td.ag{border-top:0}
.mx .cell{justify-content:space-between}
.mx .cell[data-l]::before{content:attr(data-l);color:var(--mu);font-size:13px}
.card{padding:14px}
.pill .hx{display:none}
.row.blk{grid-template-columns:auto minmax(0,1fr) 16px}.row.blk .rt{display:none}
.row.blk time{min-width:84px}
}
/* phone polish: shorter Today, tap targets, no overflow */
.more-t{display:flex;align-items:center;justify-content:center;width:100%;min-height:44px;margin-top:6px;padding:0 16px;border:1px solid var(--ln);border-radius:10px;background:var(--s1);color:var(--ink);font:inherit;font-weight:500;cursor:pointer}
.more-t:hover{background:var(--s3)}
.more-t:focus-visible,.lnk:focus-visible{outline:2px solid var(--info);outline-offset:2px}
.list>[hidden]{display:none!important}
#view:not(.q) .list>.mhide{display:none!important}
.lnk{display:inline-flex;align-items:center;min-height:44px;padding:0 8px;margin:-4px 0;color:var(--info);font-weight:500}
.map,.tier,.homes,.home,.cloud{min-width:0;max-width:100%}
.node{max-width:100%;min-width:0}
.node .sg{white-space:normal}
@media(max-width:380px){.tr{gap:4px}.pill{padding:0 8px;gap:5px}.pill .hx,.pill.need span:last-child{display:none}.ib{padding:0 6px}.tabs a{font-size:12px}}
body::before{content:"";position:fixed;top:0;left:0;right:0;height:env(safe-area-inset-top);background:#0e1217;z-index:70}
.err{color:var(--bad)}
.nc{opacity:1}
/* ===== v4 design system: tokens, elevation, type scale, chips, skeletons, sheets and panels ===== */
:root{--sp1:4px;--sp2:8px;--sp3:12px;--sp4:16px;--sp5:24px;--sp6:32px;--rs:10px;--r:14px;--fs-xs:12px;--fs-sm:13px;--fs-md:14px;--fs-lg:16px;--fs-xl:20px;--fs-2xl:26px;--e1:0 1px 2px rgba(20,32,50,.06);--e2:0 1px 2px rgba(20,32,50,.05),0 10px 26px -14px rgba(20,32,50,.18);--e3:0 2px 4px rgba(20,32,50,.06),0 22px 44px -18px rgba(20,32,50,.32);--sh:var(--e2);--tc:#eceff3}
[data-theme=dark]{--e1:0 1px 2px rgba(0,0,0,.35);--e2:0 1px 2px rgba(0,0,0,.3),0 12px 30px -16px rgba(0,0,0,.7);--e3:0 2px 4px rgba(0,0,0,.4),0 26px 50px -18px rgba(0,0,0,.85);--tc:#0e1217}
body{font-size:var(--fs-md);letter-spacing:.005em}
h1,h2,h3{text-wrap:balance}
.top{padding:calc(6px + env(safe-area-inset-top)) max(24px,env(safe-area-inset-right)) var(--sp2) max(24px,env(safe-area-inset-left));box-shadow:var(--e1)}
.top .sum{font-size:var(--fs-md);font-weight:600;margin:2px 2px 0;flex:none;display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-height:22px;line-height:22px}
.qs{display:flex;align-items:center;gap:var(--sp3);padding-top:var(--sp2)}
.qs input{flex:1;min-width:0;height:44px;border-radius:12px;border:1px solid var(--ln);background:var(--s2);color:var(--ink);font:inherit;font-size:16px;padding:0 var(--sp4)}
.qs input::placeholder{color:var(--mu)}
.qs input:focus-visible{outline:2px solid var(--info);outline-offset:1px}
#qn{white-space:nowrap}
.tr{min-height:48px}
.ib,.rf,.pill,.chip{min-height:44px}.ib{min-width:44px}.pill{height:44px}.chip{height:44px}
.ib,.pill{box-shadow:var(--e1)}
.ib:active,.pill:active,.row:active,.acard:active{transform:scale(.985)}
.meta{padding:var(--sp3) 24px 0}
.card{border-radius:var(--r);box-shadow:var(--e2);padding:var(--sp4) var(--sp4) var(--sp3)}
.card>.hd{margin-bottom:var(--sp2)}
.card h2{font-size:var(--fs-sm);text-transform:uppercase;letter-spacing:.06em;color:var(--mu);font-weight:600}
.card.stale{border-style:dashed;filter:grayscale(.85)}
.card.stale>*:not(.hd){opacity:.8}
.row.stale{filter:grayscale(1);opacity:.7}
.g12{display:grid;gap:var(--sp4);grid-template-columns:repeat(12,minmax(0,1fr));align-items:start}
.g12>*{grid-column:span 12}
@media(min-width:700px){.g12>.c4,.g12>.c5,.g12>.c6{grid-column:span 6}}
@media(min-width:1100px){.g12>.c4{grid-column:span 4}.g12>.c5{grid-column:span 5}.g12>.c6{grid-column:span 6}.g12>.c7{grid-column:span 7}.g12>.c8{grid-column:span 8}}
.stack{display:flex;flex-direction:column;gap:var(--sp4);min-width:0}
#view{max-width:1480px;margin:0 auto;width:100%}
/* Today columns: independent stacks (no row gaps); the side column is pinned under the header and scrolls on its own */
.tcols{display:flex;flex-direction:column;gap:var(--sp4)}.tcols>.tcol{display:contents}
@media(min-width:700px){
.tcols{display:grid;flex-direction:initial;gap:var(--sp4);grid-template-columns:minmax(0,1.2fr) minmax(300px,1fr);align-items:start}
.tcols>.tcol{display:flex;flex-direction:column;gap:var(--sp4);min-width:0}
.tcols>.tcol>*{order:0!important}
.tcols>.tpin{position:sticky;top:calc(var(--toph,120px) + var(--sp3));max-height:calc(100vh - var(--toph,120px) - var(--sp5,24px) - var(--botb,0px));max-height:calc(100dvh - var(--toph,120px) - var(--sp5,24px) - var(--botb,0px));overflow-y:auto;overscroll-behavior:contain;scrollbar-width:thin;margin:-6px -8px;padding:6px 8px}
}
@media(min-width:700px) and (max-width:959px){.tcols{--botb:72px}}
@media(min-width:1100px){.tcols{grid-template-columns:minmax(0,2fr) minmax(300px,1fr)}}
/* Equal cards (plan phases, docs shelves): CSS columns pack them into independent stacks, so a long card never leaves a gap beside it */
.mcols{column-width:300px;column-gap:var(--sp4)}
.mcols>*{break-inside:avoid;margin-bottom:var(--sp4)}.mcols>:last-child{margin-bottom:0}
/* status chips: tinted pill with a shape-coded dot (colour is never the only signal) */
.sg{padding:2px 10px 2px 8px;border-radius:999px;background:color-mix(in srgb,var(--c) 11%,transparent);border:1px solid color-mix(in srgb,var(--c) 30%,transparent);line-height:20px}
.sg.need{--c:var(--brassT)}
.sg .sr{position:absolute}
.tag{border-radius:999px;padding:0 10px}
.tag.park{border-style:solid;border-color:var(--off);color:var(--off)}
/* needs-you */
.need-strip{border-width:1px;box-shadow:var(--e3)}
.need-strip h2{color:var(--brassT)}
.need-n{font:600 var(--fs-xs) var(--m);padding:1px 8px;border-radius:999px;background:var(--brassT);color:#fff}
[data-theme=dark] .need-n{background:var(--brass);color:#0e1217}
.row .rm small{display:block}
.row:hover{background:var(--s1)}
.list>.row.nr{cursor:default}
/* plan progress */
.ph{display:grid;grid-template-columns:32px minmax(0,1fr) auto 16px;align-items:center;gap:var(--sp3)}
.pn{width:32px;height:32px;border-radius:10px;border:1.5px solid var(--ln);display:grid;place-items:center;font:600 var(--fs-sm) var(--m);color:var(--mu)}
.pn.in_progress{border-color:var(--brass);color:var(--brassT);background:color-mix(in srgb,var(--brass) 12%,transparent)}
.pn.done{border-color:var(--ok);color:var(--ok)}
.meter{height:8px}
.meter i{background:var(--ok)}
.prog{display:flex;align-items:center;gap:var(--sp3);margin-bottom:var(--sp3)}
.prog .meter{flex:1}
@media(max-width:700px){.ph{grid-template-columns:32px minmax(0,1fr) 16px}.ph .rt{display:none}}
/* agents */
.arow{display:grid;grid-template-columns:minmax(0,1.4fr) minmax(0,1fr) auto 16px;gap:var(--sp3);align-items:center;min-height:56px}
.arow .rt{align-items:flex-start;text-align:left}
.ag-grid{display:grid;gap:var(--sp3);grid-template-columns:repeat(auto-fill,minmax(min(100%,300px),1fr))}
/* skeleton loading */
.sk{display:block;border-radius:8px;height:14px;background:linear-gradient(90deg,var(--s3) 25%,var(--s1) 50%,var(--s3) 75%);background-size:200% 100%;animation:shim 1.4s linear infinite}
.sk.w1{width:34%}.sk.w2{width:62%}.sk.w3{width:88%}.sk.t{height:22px;width:48%}.sk.b{height:44px;border-radius:10px}
.skc{display:flex;flex-direction:column;gap:var(--sp3)}
@keyframes shim{to{background-position:-200% 0}}
/* popups: bottom sheet on phone, side panel on desktop */
#ov .bd{animation:fade .2s ease-out}
@keyframes fade{from{opacity:0}}
@keyframes slide{from{transform:translateX(32px);opacity:.3}}
.dlg{box-shadow:var(--e3);border-radius:18px}
@media(min-width:961px){
#ov{justify-content:flex-end;align-items:stretch;padding:0}
.dlg{width:min(500px,100%);max-height:none;height:100%;border-radius:18px 0 0 18px;border-right:0;animation:slide .24s cubic-bezier(.2,.8,.2,1)}
.dlg.pal{height:auto;max-height:min(80vh,720px);align-self:flex-start;margin:10vh auto auto;border-radius:18px;border-right:1px solid var(--ln);width:min(620px,100%);animation:pop .18s ease-out}
.dlg.pal{position:relative}
#ov:has(.dlg.pal){justify-content:center}
}
@media(max-width:700px){.dlg{animation:up .26s cubic-bezier(.2,.8,.2,1)}}
.emg ol{display:flex;flex-direction:column;gap:var(--sp3);padding-left:0;list-style:none;counter-reset:s}
.emg li{counter-increment:s;display:grid;grid-template-columns:28px 1fr;gap:var(--sp3)}
.emg li::before{content:counter(s);width:28px;height:28px;border-radius:9px;border:1.5px solid var(--brass);display:grid;place-items:center;font:600 var(--fs-sm) var(--m);color:var(--brassT)}
.emg b{display:block}
.fh{display:none}
[hidden]{display:none!important}
.nomatch{padding:var(--sp5);text-align:center;color:var(--mu)}
.bk{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--sp3);align-items:center}
.xr{display:grid;grid-template-columns:minmax(0,1fr) auto;gap:var(--sp3);align-items:center}
.days{font:600 var(--fs-sm) var(--m)}
@media(max-width:959px){
.top{padding:calc(6px + env(safe-area-inset-top)) max(12px,env(safe-area-inset-right)) var(--sp2) max(12px,env(safe-area-inset-left))}
.meta{padding-left:max(12px,env(safe-area-inset-left));padding-right:max(12px,env(safe-area-inset-right))}
#view{padding-left:max(12px,env(safe-area-inset-left));padding-right:max(12px,env(safe-area-inset-right))}
.arow{grid-template-columns:minmax(0,1fr) auto 16px}.arow .rt.hide-s{display:none}
}
@media(max-width:380px){.tr{gap:var(--sp1)}.pill{padding:0 var(--sp2);gap:var(--sp1)}.ib{padding:0 var(--sp2)}#qn{display:none}}
body::before{background:#0e1217}
/* ===== v5 polish: quick actions, phone density, pull-to-refresh, contrast ===== */
.qa{display:grid;gap:var(--sp3);grid-template-columns:repeat(2,minmax(0,1fr))}
.qb{display:flex;align-items:center;gap:var(--sp3);min-height:56px;padding:var(--sp2) var(--sp4);border-radius:var(--r);border:1px solid var(--ln);background:var(--s2);box-shadow:var(--e1);text-decoration:none;color:var(--ink)}
.qb:hover{background:var(--s1)}.qb:active{transform:scale(.985)}
.qb span:last-child{display:flex;flex-direction:column;min-width:0}.qb b{font-weight:600}.qb small{overflow-wrap:anywhere}
.qb.warn{border-color:color-mix(in srgb,var(--brass) 55%,var(--ln))}
.stopall{grid-column:1/-1;display:flex;flex-wrap:wrap;align-items:center;gap:var(--sp3);padding:var(--sp3) var(--sp4);border-radius:var(--r);border:2px solid var(--bad);background:var(--s2)}.stopall button{min-height:48px;padding:var(--sp2) var(--sp4);border-radius:var(--r);border:2px solid var(--bad);background:var(--bad);color:#fff;font:inherit;font-weight:700;cursor:pointer}.stopall button.alt{background:transparent;color:var(--ink);border-color:var(--ln)}.stopall button:disabled{opacity:.5}.stopall .sm{flex:1 1 12rem}
.ptr{position:fixed;left:50%;top:calc(8px + env(safe-area-inset-top));transform:translate(-50%,-80px);z-index:75;padding:8px 16px;border-radius:999px;background:var(--ink);color:var(--bg);font-weight:600;font-size:var(--fs-sm);transition:transform .15s;pointer-events:none}
.ptr.on{transform:translate(-50%,0)}
.rf{border:1px solid var(--ln);background:var(--s2);padding:0 12px;color:var(--ink)}
@media(max-width:959px){
.vh p{display:none}.vh h1{font-size:var(--fs-xl)}
.qs{padding-top:6px}
.qb{padding:var(--sp2) var(--sp3);min-height:52px}.qb small{display:none}
#nxt{display:none}
.tabs{padding-bottom:max(6px,env(safe-area-inset-bottom))}
}
@media(prefers-contrast:more){:root{--mu:#3a4454}[data-theme=dark]{--mu:#c3ccd8}}
@media(display-mode:standalone){html{overscroll-behavior-y:contain}}
@media(prefers-reduced-motion:reduce){*,*::before,*::after{animation:none!important;transition:none!important;scroll-behavior:auto!important}}
@media(max-width:600px){#view{gap:10px}.card{padding:12px 12px 8px}.card>.hd{margin-bottom:var(--sp1)}}
`;

export const HUB_JS = String.raw`(()=>{'use strict';
const $=s=>document.querySelector(s);
${HUB_LOGIC_JS}
const L={pc:['Paperclip','https://paperclip.joshsimpson.me/'],edge:['ESTOP backup switch','https://edge.joshsimpson.me/dashboard/estop'],rules:['ai-rules on GitHub','https://github.com/BigSimmo/ai-rules'],drive:['Google Drive','https://drive.google.com/drive/my-drive?authuser=josh%40stoicable.com'],notion:['Notion','https://www.notion.so'],todo:['Todoist','https://todoist.com/app'],gmail:['Gmail','https://mail.google.com/'],cal:['Google Calendar','https://calendar.google.com'],cf:['Cloudflare','https://dash.cloudflare.com']};
const Q={refresh_s:60};
const LINKS=${JSON.stringify({items:QUICK_LINKS,note:QUICK_LINKS_NOTE})};
const linksCard=()=>h('section',{c:'card'},h('div',{c:'hd'},h('h2',{},'Quick links')),h('div',{c:'list'},LINKS.items.map(([t,s,u])=>h('a',{c:'row',href:u,target:'_blank',rel:'noopener noreferrer'},h('span',{c:'rm'},h('b',{t}),h('small',{t:s})),ico('ext')))),h('p',{c:'sm',t:LINKS.note,style:'margin-top:8px'}));
const EMERGENCY=${JSON.stringify({title:EMERGENCY_TITLE,steps:EMERGENCY_STEPS,foot:EMERGENCY_FOOT})};
let Tref=Date.now(),Ttry=Date.now(),S={view:'today',lane:'all',tf:'all'},D=null,ERR=null,BUSY=false,T3=0;
const A=a=>a+Math.floor((performance.now()-receivedAt)/6e4);
const tm=a=>a>=9999?'—':hm(heartbeatNow()-A(a)*6e4);
const ago=m=>m<1?'just now':m<60?m+' m ago':m<1440?Math.round(m/60)+' h ago':Math.round(m/1440)+' d ago';
const agoS=a=>a>=9999?'no data':ago(A(a));
const slug=s=>String(s).toLowerCase().replace(/[^a-z0-9]+/g,'-').replace(/^-|-$/g,'');
const h=(t,a,...k)=>{const e=document.createElement(t);for(const n in a||{}){const v=a[n];if(v==null||v===false)continue;if(n==='c')e.className=v;else if(n==='t')e.textContent=v;else if(n==='style')e.style.cssText=v;else e.setAttribute(n,v===true?'':v)}for(const c of k.flat(9))if(c!=null&&c!==false)e.append(c.nodeType?c:document.createTextNode(String(c)));return e};
function stopAll(){const w=h('div',{c:'stopall',role:'group','aria-label':'Emergency stop'}),msg=h('span',{c:'sm',role:'status','aria-live':'polite'});
function idle(focus){const b=h('button',{type:'button',t:'Stop everything'});b.addEventListener('click',ask);w.replaceChildren(b,msg);if(focus)b.focus()}
function ask(){msg.textContent='This stops ALL agents until you send /go in Telegram. Sure?';const y=h('button',{type:'button',t:'Yes, stop everything'}),n=h('button',{type:'button',c:'alt',t:'Cancel'});w.replaceChildren(y,n,msg);n.focus();n.addEventListener('click',()=>{msg.textContent='';idle(true)});y.addEventListener('click',async()=>{y.disabled=n.disabled=true;msg.textContent='Stopping...';try{const r=await fetch('/dashboard-api/estop/stop',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({reason:'Stop everything button on the hub'})});const d=await r.json().catch(()=>null);if(r.ok&&d&&d.ok){msg.setAttribute('tabindex','-1');w.replaceChildren(msg);msg.textContent='STOPPED. All agents are stopped. Send /go in Telegram to resume.';msg.focus()}else{msg.textContent='Stop failed ('+(d&&(d.detail||d.error)||r.status)+'). Use the ESTOP backup switch.';idle(true)}}catch(e){msg.textContent='Stop failed: network error. Use the ESTOP backup switch.';idle(true)}})}
idle(false);return w}
const P={alert:'<path d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z"/><path d="M12 9v4M12 17h.01"/>',cal:'<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',check:'<path d="m9 11 3 3L22 4"/><path d="M21 12v7a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11"/>',bot:'<path d="M12 8V4H8"/><rect x="4" y="8" width="16" height="12" rx="2"/><path d="M2 14h2M20 14h2M15 13v2M9 13v2"/>',plug:'<path d="M12 22v-5M9 8V2M15 8V2M18 8v5a4 4 0 0 1-4 4h-4a4 4 0 0 1-4-4V8Z"/>',more:'<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',list:'<path d="m3 17 2 2 4-4M3 7l2 2 4-4M13 6h8M13 12h8M13 18h8"/>',key:'<path d="m21 2-9.6 9.6M15.5 7.5l3 3L22 7l-3-3"/><circle cx="7.5" cy="15.5" r="5.5"/>',shield:'<path d="M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z"/>',share:'<circle cx="18" cy="5" r="3"/><circle cx="6" cy="12" r="3"/><circle cx="18" cy="19" r="3"/><path d="m8.59 13.51 6.83 3.98M15.41 6.51l-6.82 3.98"/>',mail:'<rect x="2" y="4" width="20" height="16" rx="2"/><path d="m22 7-8.97 5.7a1.94 1.94 0 0 1-2.06 0L2 7"/>',refresh:'<path d="M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8M21 3v5h-5M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16M8 16H3v5"/>',x:'<path d="M18 6 6 18M6 6l12 12"/>',ext:'<path d="M15 3h6v6M10 14 21 3M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/>',chev:'<path d="m9 18 6-6-6-6"/>',back:'<path d="m15 18-6-6 6-6"/>',lock:'<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',power:'<path d="M12 2v10M18.4 6.6a9 9 0 1 1-12.77.04"/>',sun:'<circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.93 4.93l1.41 1.41M17.66 17.66l1.41 1.41M2 12h2M20 12h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/>',moon:'<path d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/>',search:'<circle cx="11" cy="11" r="8"/><path d="m21 21-4.3-4.3"/>',db:'<ellipse cx="12" cy="5" rx="9" ry="3"/><path d="M3 5v14a9 9 0 0 0 18 0V5M3 12a9 9 0 0 0 18 0"/>',folder:'<path d="M20 20a2 2 0 0 0 2-2V8a2 2 0 0 0-2-2h-7.9a2 2 0 0 1-1.69-.9L9.6 3.9A2 2 0 0 0 7.93 3H4a2 2 0 0 0-2 2v13a2 2 0 0 0 2 2Z"/>',cloud:'<path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z"/>',file:'<path d="M15 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V7Z"/><path d="M14 2v4a2 2 0 0 0 2 2h4"/>',ok:'<circle cx="12" cy="12" r="10"/><path d="m9 12 2 2 4-4"/>',life:'<circle cx="12" cy="12" r="10"/><circle cx="12" cy="12" r="4"/><path d="m4.93 4.93 4.24 4.24M14.83 14.83l4.24 4.24M14.83 9.17l4.24-4.24M4.93 19.07l4.24-4.24"/>',route:'<circle cx="6" cy="19" r="3"/><path d="M9 19h8.5a3.5 3.5 0 0 0 0-7h-11a3.5 3.5 0 0 1 0-7H15"/><circle cx="18" cy="5" r="3"/>',clock:'<circle cx="12" cy="12" r="10"/><path d="M12 6v6l4 2"/>',archive:'<rect x="2" y="3" width="20" height="5" rx="1"/><path d="M4 8v11a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8M10 12h4"/>',msg:'<path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/>'};
const ico=(n,c)=>{const s=h('span',{c:'ic'+(c?' '+c:'')});s.innerHTML='<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.75" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">'+P[n]+'</svg>';return s};
const sg=(st,key=HEALTH_WORD[st],reason)=>h('span',{c:'sg '+st,title:reason},h('i',{'aria-hidden':'true'}),statusWord(key),reason&&h('span',{c:'sr',t:' — '+reason}));
const dot=st=>h('span',{c:'sg '+st,'aria-hidden':'true'},h('i',{}));
/* ===== registry: everything that opens a popup (rebuilt from /hub-api/summary) ===== */
const R={};
const add=(id,o)=>(R[id]=Object.assign({id,facts:[],lane:'System',status:'ok',age:9999,link:L.edge,kw:'',nx:''},o),id);
let serverTime=0,receivedAt=0,nextDeadline=Infinity;
const heartbeatNow=()=>serverTime+performance.now()-receivedAt;
const heartbeatFault=o=>o.heartbeat&&(o.status==='stale'||missedHeartbeat(o.expires,heartbeatNow()));
const nextHeartbeatDeadline=()=>Object.values(R).reduce((next,o)=>o.heartbeat&&!heartbeatFault(o)?Math.min(next,o.expires):next,Infinity);
const isStale=o=>typeof o.gray==='boolean'?o.gray:!o.heartbeat&&isStaleAge(o.age,A(0),o.status);
const es=o=>heartbeatFault(o)?'bad':o.status==='off'?'off':isStale(o)?'stale':o.status;
const gl=o=>{const color=o.un?'stale':es(o);return sg(color,o.label||o.task,heartbeatFault(o)?'Fault: no recent heartbeat':o.un?'Data unavailable':undefined)};
const G=id=>gl(R[id]);
const OS={ok:'ok',warn:'warn',fail:'bad'};
const observedStatus=s=>Object.hasOwn(OS,s)?OS[s]:'stale';
const LN=s=>s?s[0].toUpperCase()+s.slice(1):'System';
const CAP=s=>String(s).replace(/_/g,' ').replace(/^./,c=>c.toUpperCase());
const NC=[
['cal','Calendars','Calendar',L.cal,'Personal','Personal and project calendar detail (shown live, never stored). Work calendar titles and shift times.'],
['mail','Mail','Mail',L.gmail,'Personal','Screened personal mail headings are read live for the signed-in owner.'],
['todoist','Todoist to-dos','To-dos',L.todo,'Personal','Today and upcoming to-dos.'],
['suggested','Suggested tasks','Tasks',L.pc,'System','Tasks agents suggest, for you to accept, defer or dismiss.'],
['deferred','Deferred tasks','Tasks',L.pc,'System','Deferred tasks and their revisit dates.'],
['subs','Subscriptions and spend','Money',L.edge,'Personal','Subscriptions, renewal dates and spend against the monthly cap.'],
['keys','Expiry radar','Keys',L.edge,'System','Keys, cards, subscriptions, tokens and domains with days left. Appears once the registry records expiry dates.'],
['signins','Sign-in methods','Connections',L.cf,'System','How each connection signs in, and its token health.'],
['drive','Google Drive','Files',L.drive,'System','Folder links for Personal, Work, Projects, System, Library and Archive.'],
['notion','Notion','Docs',L.notion,'Projects','Workspace pages and recent changes.'],
['prompts','Pending prompts','Prompts',L.pc,'System','Prompts agents are waiting on you for, by agent, oldest first (served live in /hub-api/summary when readable).'],
['agent_cost','Tokens and cost per agent','Costs',L.pc,'System','Weekly token usage and dollar cost per agent, against the warning budget.']];
const arr=v=>Array.isArray(v)?v:[];
let ALERTS=[];
function build(d0,received=performance.now()){
for(const k in R)delete R[k];
const d=normalizeSummary(d0),M=k=>d.tiles[k].missing?1:0;
const ref=Date.parse(d.generated_at)||Date.now();serverTime=ref;receivedAt=received;
const t=d.tiles,ag=t.agents.items||[],rl=t.rules.items||[],rb={};rl.forEach(r=>rb[r.agent]=r);
const rsrc=t.rules.source_version;
const kinds={agent:'Agent',host:'Host',timer:'Scheduled job',source:'Check-in source'};
ag.forEach(a=>{const r=rb[a.agent],o={title:humanName(a.agent),agent:a.agent,kind:kinds[a.kind]||'Agent',group:'Agents',heartbeat:true,seen:a.last_seen_at,expires:a.heartbeat_expires_at,lane:LN(a.lane),status:observedStatus(a.observed),age:ageOf(a.last_seen_at,ref),link:L.pc,kw:(a.host||'')+' '+a.kind,
facts:[['Host',a.host||'not reported'],['Version',a.version||'not reported'],['Rules version',(a.rules_version||'not reported')+(rsrc&&a.rules_version?(a.rules_version===rsrc?' (canonical)':' (canonical is '+rsrc+')'):'')],['Rules state',r?CAP(r.state):'unknown'],['Expected check-in',a.last_seen_at?'every '+a.interval_min+' min':'not reported'],['Note',a.note||'none']]};
o.nx='Check the host and the latest check-in note.';add('agent-'+a.agent,o)});
(t.connections.items||[]).forEach(c=>{const id='cn-'+c.source+'-'+c.name;add(id,{title:humanName(c.name),kind:c.source==='monitor'?'Service monitor':'Connection',heartbeat:true,seen:c.as_of,expires:c.heartbeat_expires_at,lane:LN(c.lane),status:observedStatus(c.status),age:ageOf(c.as_of,ref),group:c.source==='monitor'?'Edge monitors':'Check-in connections',impact:c.impact||'Impact not recorded yet',facts:[['Route',c.via],['If this is down',c.impact||'Impact not recorded yet']],kw:c.name+' '+c.via,nx:'Check the service or its check-in job.'})});
const rst={aligned:['ok','Aligned'],drift:['warn','Differs'],missing:['bad','Missing files'],unreported:['stale','Unreported'],no_source:['off','No source']};
rl.forEach(r=>{const miss=r.missing.length,s=r.state==='drift'?['warn','Differs']:miss?['bad','Missing files']:rst[r.state]||['stale',r.state],ag1=ag.find(x=>x.agent===r.agent);
add('rules-'+r.agent,{title:humanName(r.agent)+' rules',kind:'Rules alignment',lane:LN(ag1&&ag1.lane),status:s[0]==='off'?'stale':s[0],g:s,age:ageOf(ag1&&ag1.last_seen_at,ref),link:L.rules,
facts:[['State',CAP(r.state)],['Agent rules version',r.rules_version||'not reported'],['Canonical version',rsrc||'no source yet'],['Files that differ',r.drift.join(', ')||'none'],['Files missing',r.missing.join(', ')||'none']],
nx:r.state==='aligned'&&!miss?'Aligned. No action needed.':r.state==='unreported'?'This agent does not report rule file hashes yet.':'Re-sync from ai-rules (deploy with a backup and a one-step undo).'})});
add('home-rules',{title:'ai-rules (canonical rules)',kind:'Home · rules',status:t.rules.ok?'ok':'warn',age:ageOf(t.rules.as_of,ref),link:L.rules,facts:[['Version',rsrc||'no canonical check-in yet'],['Files tracked',t.rules.source_files],['Aligned',rl.filter(i=>i.state==='aligned').length+' of '+rl.length+' agents'],['Error',t.rules.error||'none']],nx:t.rules.ok?'All agents aligned.':'See the Rules section.'});
const rawCounts=t.paperclip.by_status;
const pb={};
Object.entries(rawCounts).forEach(([key,count])=>{const state=taskState(key);pb[state]=(pb[state]||0)+count});
const wy=d.needs_you&&d.needs_you.waiting;if(wy&&wy.known)pb.you=wy.count;
t.paperclip.by_status=pb;
const rejected=t.paperclip.error_code==='${PAPERCLIP_AUTH_ERROR}';
add('paperclip',{title:'Paperclip tasks',kind:'Agent tasks',un:!rejected&&M('paperclip'),status:rejected?'bad':t.paperclip.ok?'ok':'warn',gray:rejected?false:undefined,label:rejected?'paperclipKeyRejected':undefined,age:ageOf(t.paperclip.as_of,ref),link:L.pc,facts:[['Total',t.paperclip.total==null?'unknown':t.paperclip.total]].concat(Object.keys(pb).map(k=>[statusWord(k),pb[k]])).concat(t.paperclip.error?[['Error',t.paperclip.error]]:[]),nx:rejected?'Check the hub’s Paperclip key.':(rawCounts.blocked||0)?'Unblock the blocked tasks in Paperclip.':'No action needed.'});
Object.keys(pb).forEach(k=>add('pc-'+k,{title:'Paperclip tasks',kind:'Task count',status:k==='agent'&&rawCounts.blocked?'bad':taskColor(k),task:k,age:ageOf(t.paperclip.as_of,ref),link:L.pc,facts:[['Count',pb[k]],['Blocked',k==='agent'?rawCounts.blocked||0:0]],nx:k==='agent'&&rawCounts.blocked?'Check the blocked dependencies in Paperclip.':'Open Paperclip for task detail.'}));
const bk=t.backups;add('backups',{title:'Backups',kind:'Backup',un:M('backups'),status:bk.ok?'ok':'warn',age:ageOf(bk.as_of,ref),link:L.edge,facts:[['Newest backup',bk.newest_at?perthStamp(bk.newest_at):'none found'],['Age',bk.age_hours==null?'unknown':bk.age_hours+' h'],['Policy','Backup under '+(bk.max_age_hours||36)+' h old'+(bk.max_age_hours>36?' (weekly)':'')],['Error',bk.error||'none']],nx:bk.ok?'No action needed.':'Run a backup and check the backup job.'});
const bo=d.backups_open&&typeof d.backups_open==='object'?d.backups_open:{known:false,state:'unknown',kinds:[]},boK=Array.isArray(bo.kinds)?bo.kinds:[],boSt=bo.state==='green'?'ok':bo.state==='red'?'bad':'off';
add('backups-open',{title:'Backups open',kind:'Monthly backup gate',status:boSt,gray:boSt==='off',age:bo.checked_at?ageOf(bo.checked_at,ref):9999,link:L.edge,facts:bo.known?[['Result',bo.state==='green'?'Passed':'Needs a look'],['Checked',perthStamp(bo.checked_at)],['Age',bo.age_days==null?'unknown':Math.floor(bo.age_days)+' days (red after 35)'],['Reason',bo.reason||'none']].concat(boK.map(k=>[k.kind,(k.skipped?'Skipped':k.ok?'OK':'Failed')+' · '+k.files+' files'+(k.reason?' · '+k.reason:'')])):[['Result','No backup gate result yet'],['Policy','The PC posts one result after each monthly gate']],nx:bo.state==='green'?'No action needed.':bo.state==='red'?'Open the backups on the PC, fix the failed kind, then re-run the monthly gate.':'Run the monthly backup gate on the PC once so it reports here.'});
const rd=d.real_restore_drill&&typeof d.real_restore_drill==='object'?d.real_restore_drill:{known:false,state:'never',kinds:[]},rdK=Array.isArray(rd.kinds)?rd.kinds:[],rdSt=rd.state==='green'?'ok':rd.state==='red'?'bad':'warn';
add('real-restore-drill',{title:'Real restore drill',kind:'Monthly real restore drill',status:rdSt,gray:false,age:rd.checked_at?ageOf(rd.checked_at,ref):9999,link:L.edge,facts:rd.known?[['Result',rd.state==='green'?'Passed':'Needs a look'],['Checked',perthStamp(rd.checked_at)],['Age',rd.age_days==null?'unknown':Math.floor(rd.age_days)+' days (red after 35)'],['Reason',rd.reason||'none']].concat(rdK.map(k=>[k.kind,(k.skipped?'Skipped':k.ok?'OK':'Failed')+' · '+k.files+' files'+(k.reason?' · '+k.reason:'')])):[['Result','Never run'],['Policy','The monthly real restore drill reports here once installed']],nx:rd.state==='green'?'No action needed.':rd.state==='red'?'Re-run the real restore drill and fix any failed kind.':'Not run yet. Run the real restore drill once so it reports here.'});
const e=t.estop;add('estop',{title:'ESTOP',kind:'Safety',un:M('estop'),status:e.ok?'ok':'bad',age:ageOf(e.as_of,ref),facts:[['State',M('estop')?'Unavailable: ESTOP state was not reported':e.stopped?'Stopped: agents may not act':'Clear: agents may run'],['Reason',e.reason||'none']],nx:e.ok?'Pull ESTOP only if an agent misbehaves.':'Clear the stop with /go in Telegram once the cause is fixed. If this page is broken, the backup stop switch is at edge.joshsimpson.me/dashboard/estop.'});
const ib=t.inbox;add('inbox',{title:'Edge inbox',kind:'Queue',un:M('inbox'),status:ib.ok?'ok':'warn',age:ageOf(ib.as_of,ref),facts:[['Queued',ib.queued==null?'unknown':ib.queued],['Threshold','50 queued'],['Expired TTL',ib.expired_ttl==null?'unknown':ib.expired_ttl],['Dead letter',ib.dead_letter==null?(ib.error==='queue_metrics_unavailable'?'unavailable':'not configured'):ib.dead_letter]].concat(ib.stuck&&ib.stuck.count==null?[['Stuck over 1h','unknown']]:ib.stuck&&ib.stuck.count>0?[['Stuck over 1h',ib.stuck.count+' (oldest '+ib.stuck.oldest_age_min+' min)']].concat(ib.stuck_breakdown?[['Stuck split','paperclip '+ib.stuck_breakdown.paperclip+', pc-mail '+ib.stuck_breakdown.pc_mail_cmd+', alerts '+ib.stuck_breakdown.alert_events_pending]].concat((ib.stuck_breakdown.alert_sources||[]).slice(0,5).map(function(g){return ['Alerts: '+g.source,g.count+' (oldest '+g.oldest_created_at.slice(0,16).replace('T',' ')+')'+((g.codes||[]).length?' · '+g.codes.join(', '):'')];})):[]):[]),nx:ib.dead_letter>0?'Dead-letter queue has '+ib.dead_letter+' failed job(s). Check josh-edge-intake-failed; do not replay it blindly.':ib.stuck&&ib.stuck.count>0?'Warning: '+ib.stuck.count+' item(s) have been pending over 1 hour (oldest '+ib.stuck.oldest_age_min+' min). Check the delivery job.':ib.error==='queue_metrics_unavailable'?'The failed jobs queue could not be checked. Refresh to try again.':ib.ok?'No action needed.':ib.stuck&&ib.stuck.count==null&&!(ib.queued>50)?'The check for stuck items failed, so this is not known. Refresh to try again.':'The inbox queue is long. Check the drain job.'});
add('edge-hub',{title:'Edge Hub',kind:'Cloud hub',status:d.ok?'ok':'warn',age:0,facts:[['Overall',d.ok?'All systems normal':'Needs a look'],['Problem tiles',(d.problems||[]).map(humanName).join(', ')||'none'],['Generated',perthStamp(d.generated_at)]],nx:d.ok?'No action needed.':'See the tiles marked as problems.'});
NC.forEach(n=>add(n[0],{title:n[1],kind:'Not connected yet',lane:n[4],status:'off',link:n[3],facts:[['State','Not connected yet'],['Will show',n[5]]],nx:'This source is not wired into the hub yet.',kw:n[2]}));
const lib=d.library&&typeof d.library==='object'?d.library:null;
const libMon=(t.monitors.items||[]).find(m=>m.target==='clinical-rag')||(t.connections.items||[]).find(c=>c.name==='clinical-rag');
const libDaily=lib&&lib.daily_test||(t.connections.items||[]).find(c=>c.name==='library-daily-test');
const libMonSt=lib&&lib.monitor_status||(libMon?libMon.status:null);
const libDaySt=libDaily?libDaily.status:null;
const libSt=libMonSt==='down'||libMonSt==='fail'||libDaySt==='fail'?'bad':libMonSt==='degraded'||libMonSt==='stale'||libMonSt==='unknown'||libMonSt==='warn'||libDaySt==='warn'||libDaySt==='stale'?'warn':libDaySt==='ok'||libMonSt==='up'||libMonSt==='ok'?'ok':'off';
const libDailyAt=libDaily&&(libDaily.last_seen_at||libDaily.as_of);
const libAge=libDailyAt?ageOf(libDailyAt,ref):libMon&&(libMon.last_checked_at||libMon.as_of)?ageOf(libMon.last_checked_at||libMon.as_of,ref):9999;
add('library',{title:'Library search',kind:'Library status',lane:'Projects',status:libSt,gray:libSt==='off',age:libAge,link:L.cf,facts:[['Public search binding',lib?(lib.binding_configured?'Configured':'Not configured'):'Not reported'],['Written answers',lib?(lib.written_answers_off?'Off (passages only)':'Enabled or not overridden'):'Not reported'],['Edge monitor (clinical-rag)',libMonSt||'no data'],['Daily library test',libDaily?(libDaySt+(libDaily.note?' · '+libDaily.note:'')+(libDailyAt?' · '+perthStamp(libDailyAt):'')):'no check-in yet']],nx:libSt==='bad'?'Check clinical-rag and the daily library test check-in.':libSt==='warn'?'Check the library monitor or daily test note.':'Public library status is read-only. Written answers stay off until approved.',kw:'library clinical rag search'});
add('board',{title:'Agent talk',kind:'Paperclip comments',lane:'System',status:'info',gray:false,age:0,link:L.pc,facts:[['View','Open Agent talk (#talk) to load recent non-private Paperclip comments'],['Access','Read-only via /hub-api/agent-talk; requires scoped PAPERCLIP_FEED_READ_KEY'],['Caching','Never cached; private issues and comments are filtered out']],nx:'Open the Agent talk view to read recent comments.',kw:'agent talk comments board paperclip'});
[['priv-phi','Patient-detail (PHI) guard','Patient details never leave clinical repos or reach this dashboard.'],['priv-secrets','No secrets in Git or on screen','Keys and tokens stay in Cloudflare Secrets.'],['priv-live','Mail and calendar open in their own apps','Personal and project mail and calendar detail may be shown; nothing is saved. Work calendar titles and shift times may be shown.'],['priv-wa','Personal mail boundaries','The personal Mail summary excludes work mail and forwarded copies.']].forEach(p=>add(p[0],{title:p[1],kind:'Privacy rule',age:0,task:'done',facts:[['Rule',p[2]],['Dashboard','Read-only by default (owner-only ESTOP stop, /alerts, and opt-in F72 buttons)']],nx:'Set by Josh on 19 Dec 2026.'}));
const parked=arr(d.parked_agents);
arr(d.plan).forEach(p=>{const gs=p.gate_state,st=gs==='passed'?'ok':gs==='failing'?'bad':p.status==='in_progress'?'info':'off';
add('phase-'+p.n,{title:'Phase '+p.n+' · '+p.name,kind:'Plan phase',lane:'System',status:st,age:0,pstate:p.status,link:L.edge,kw:'plan phase gate '+(p.builds||[]).join(' '),
facts:[['Goal',p.goal],['Builds',(p.builds||[]).join(', ')||'none'],['Status',p.status==='done'?'Done':p.status==='in_progress'?'In progress':'Not started'],['Gate test',p.gate],['Gate',p.gate_label||'gate: not yet passed'],['Last gate report',p.gate_as_of?perthStamp(p.gate_as_of):'none yet']],
nx:gs==='passed'?'Gate passed. No action needed.':'Passes when the check-in phase-'+p.n+' (kind source) reports ok.'})});
const nk={estop:'Safety',fault:'Agent fault',stale:'Gone quiet',waiting_you:'Waiting on you',prompt:'Pending prompt',rules:'Rules check',backup:'Backups'};
arr(d.needs_you&&d.needs_you.items).forEach(i=>{if(R[i.id])return;add(i.id,{title:i.title,kind:nk[i.kind]||'Needs you',lane:'System',status:i.sev==='bad'?'bad':i.sev==='need'?'need':'warn',task:i.kind==='waiting_you'?'you':undefined,age:0,gray:false,link:i.kind==='waiting_you'||i.kind==='prompt'?L.pc:L.edge,facts:[['Detail',i.detail],['Since',i.since?perthStamp(i.since):'unknown']],nx:i.kind==='waiting_you'||i.kind==='prompt'?'Open Paperclip and reply or approve.':'See the item it points to.'})});
arr(d.decisions&&d.decisions.items).forEach(i=>{if(!i||!i.id||R[i.id])return;add(i.id,{title:i.title,kind:nk[i.kind]||'Decision',lane:'System',status:i.sev==='bad'?'bad':i.sev==='need'?'need':'warn',task:i.kind==='waiting_you'?'you':undefined,age:0,gray:false,link:i.kind==='waiting_you'||i.kind==='prompt'?L.pc:L.edge,facts:[['Detail',i.detail||'Open in Paperclip for details'],['Since',i.since?perthStamp(i.since):'unknown']],nx:i.action||(i.kind==='waiting_you'||i.kind==='prompt'?'Open Paperclip and reply or approve.':'See the item it points to.')})});
arr(t.backups.kinds).forEach(b=>add('bk-'+slug(b.kind),{title:'Backup · '+b.kind,kind:'Backup',lane:'System',status:b.stale?'warn':'ok',gray:!!b.stale,age:ageOf(b.newest_at,ref),link:L.edge,facts:[['Newest',perthStamp(b.newest_at)],['Age',b.age_hours+' h'],['Policy','Newer than '+(b.max_age_hours||36)+' h'+(b.max_age_hours>36?' (weekly)':'')],['Size',b.size_bytes?Math.round(b.size_bytes/1024)+' KB':'not reported']],nx:b.stale?'Run this backup and check its job.':'No action needed.'}));
const xp=d.expiry&&typeof d.expiry==='object'?d.expiry:{connected:false,items:[]};
arr(xp.items).forEach(x=>add('xp-'+slug(x.id),{title:x.name,kind:'Expiry · '+x.group,lane:'System',status:x.days_left<0?'bad':x.days_left<=14?'warn':'ok',age:0,link:L.edge,facts:[['Expires',dmY(x.expires_on)],['Days left',x.days_left<0?Math.abs(x.days_left)+' days ago':x.days_left],['Group',x.group]],nx:x.days_left<=14?'Renew or rotate it before it expires.':'No action needed.'}));
const rg=d.registry_status&&typeof d.registry_status==='object'?d.registry_status:{known:false};
if(rg.known){const c=rg.counts||{};add('registry-status',{title:'Registry expiry view',kind:'Expiry · registry',lane:'System',status:rg.state==='red'?'bad':rg.state==='warn'?'warn':'ok',age:ageOf(rg.generated_at,ref),link:L.edge,facts:[['Generated',perthStamp(rg.generated_at)],['Age',Math.floor(rg.age_days||0)+' days (old after 8)'],['Expired',c.expired],['Within 14 days',c.expiring14],['Within 30 days',c.expiring30]].concat(c.renewOverdue!=null?[['Renew overdue (internal)',c.renewOverdue]]:[],c.renewDue14!=null?[['Renew within 14 days (internal)',c.renewDue14]]:[],c.renewDue30!=null?[['Renew within 30 days (internal)',c.renewDue30]]:[],[['Stale checks',c.stale],['Retired',c.retired],['Total tracked',c.total]]),nx:rg.state==='red'?'Renew or retire the expired registry items.':rg.state==='warn'?(rg.note?'Rebuild and post the registry view.':'Renew the items expiring within 14 days.'):'No action needed.'})}
const live=new Set(ag.map(a=>a.agent));
arr(d.registry&&d.registry.agents).forEach(a=>{if(live.has(a.id))return;const pk=parked.includes(a.id);add('regagent-'+a.id,{title:humanName(a.id),kind:'Registry agent',lane:'System',group:'Registry',status:'off',parked:pk,age:9999,link:L.pc,facts:[['State',pk?'Parked on purpose (not expected to check in)':'No check-in on record'],['Registry name',a.name||a.id]],nx:pk?'Nothing to do: parked on purpose.':'This agent has not checked in yet.',kw:'registry '+a.id})});
nextDeadline=nextHeartbeatDeadline();
return d}
function alerts(){const o=[],E=R.estop;if(!E)return o;
if(E.un)o.push(['estop','ESTOP state unavailable',E.lane]);else if(E.status!=='ok')o.push(['estop','ESTOP is on',E.lane]);
for(const id in R){const x=R[id];if(id==='estop')continue;
if(x.heartbeat){if(es(x)!=='ok')o.push([id,x.title+' · '+(heartbeatFault(x)?'no recent heartbeat':es(x)==='bad'?'reported a failure':'needs a look'),x.lane])}
else if(/^rules-/.test(id)){if(x.g&&x.g[0]!=='ok'&&x.g[0]!=='stale'&&x.g[0]!=='off')o.push([id,x.title+' · '+x.g[1],x.lane])}}
const tasks=R['pc-agent'];
if(R.paperclip.label==='paperclipKeyRejected')o.push(['paperclip',WORD.paperclipKeyRejected,R.paperclip.lane]);
else if(tasks&&tasks.status==='bad')o.push(['pc-agent',tasks.facts[1][1]+' blocked Paperclip task'+(tasks.facts[1][1]===1?'':'s'),tasks.lane]);
['backups','inbox'].forEach(id=>{const x=R[id];if(x&&x.status!=='ok')o.push([id,x.title+' needs a look',x.lane])});
o.sort((a,b)=>sevRank(es(R[a[0]]))-sevRank(es(R[b[0]])));return o}
function needsList(){const live=alerts().map(a=>({id:a[0],title:a[1],detail:R[a[0]]?R[a[0]].kind:'',lane:a[2],sev:es(R[a[0]])==='bad'?'bad':'warn',action:'Open the item to see what is needed'}));
const srv=((D&&D.needs_you&&Array.isArray(D.needs_you.items))?D.needs_you.items:[]).concat(X&&Array.isArray(X.needs_rules)?X.needs_rules:[]).filter(i=>R[i.id]).map(i=>Object.assign({lane:R[i.id].lane||'System'},i));
return mergeNeeds(srv,live)}
/* ===== helpers ===== */
const LF=l=>S.lane==='all'||l===S.lane;
const asof=a=>a==='nc'?h('span',{c:'asof',t:'not connected'}):h('span',{c:'asof'},a>=9999?'as of unknown':'as of '+tm(a),(a>=9999||A(a)>STALE_MIN)&&h('b',{t:a>=9999?'unavailable':'stale'}));
const card=(t,a,kids,c)=>h('section',{c:'card'+(c!=='paperclip-rejected'&&a!=='nc'&&(a==null||a>=9999||A(a)>STALE_MIN)?' stale':'')+(c?' '+c:'')},h('div',{c:'hd'},h('h2',{},t),asof(a==null?9999:a)),kids);
const lane=l=>h('span',{c:'lane',t:l});
const row=(id,main,sub,right)=>{const o=R[id];return h('button',{c:'row'+(o&&isStale(o)?' stale':''),type:'button','data-d':id},h('span',{c:'rm'},h('b',{t:main}),sub&&h('small',{t:sub})),h('span',{c:'rt'},right),ico('chev'))};
const goRow=(v,t,s,r)=>h('button',{c:'row',type:'button','data-go':v},h('span',{c:'rm'},h('b',{t}),h('small',{t:s})),h('span',{c:'rt'},r),ico('chev'));
const listOf=(a,e)=>a.length?h('div',{c:'list'},a):h('p',{c:'empty',t:e||'Nothing here for this lane.'});
const minAge=ids=>ids.length?Math.min(...ids.map(i=>R[i].age)):9999;
const bySev=(a,b)=>sevRank(es(R[a]))-sevRank(es(R[b]));
const agentIds=()=>Object.keys(R).filter(i=>R[i].group==='Agents').sort(bySev);
const connIds=()=>Object.keys(R).filter(i=>/^cn-/.test(i)).sort(bySev);
function health(){const c={ok:0,warn:0,bad:0,off:0,stale:0},ids=agentIds().concat(connIds());ids.forEach(i=>c[es(R[i])]++);return{c,n:ids.length,p:ids.length?Math.round(c.ok/ids.length*100):0}}
const personalSources={
cal:[L.cal,['Outlook Calendar','https://outlook.live.com/calendar/'],['iCloud Calendar','https://www.icloud.com/calendar/']],
todoist:[L.todo],
mail:[L.gmail,['Outlook Mail','https://outlook.live.com/mail/'],['Hostinger Mail','https://mail.hostinger.com/']]
};
const personalStamp=s=>typeof s==='string'&&Number.isFinite(Date.parse(s))?new Date(s).toLocaleString('en-AU',{timeZone:'Australia/Perth',dateStyle:'short',timeStyle:'short'})+' Perth':null;
const personalMissing=s=>s==='sign_in_needed'?'Sign in required':s==='off'?'Switched off':s==='pc_off'?'PC offline':'Unavailable';
const personalLines=(id,d)=>{
  if(id==='cal'){
    const lines=[['personal','Outlook'],['stoicable','Google · Stoicable'],['examined_learning','Google · Examinedlearning']].map(([key,label])=>{
      const source=d?.sources?.[key],at=personalStamp(source?.read_at);
      if(source?.state!=='ok'||!at||!Array.isArray(d.events))return label+' · '+personalMissing(source?.state);
      const n=d.events.filter(e=>e.source===key).length;
      return label+' · '+(source.partial?(n?n+' listed, incomplete':'Incomplete coverage'):n+' events')+' · '+at;
    });
    return ['Next 7 days, including today',...lines,'iCloud · incomplete discovery, check separately'];
  }
  const at=personalStamp(d?.read_at);
  if(id==='mail'&&d?.accounts){
    if(!Array.isArray(d.unread))return ['Unavailable'];
    return [['personal','Outlook'],['stoicable','Gmail · Stoicable'],['examined_learning','Gmail · Examinedlearning']].map(([key,label])=>{
      const a=d.accounts?.[key];
      if(a?.state!=='ok')return label+' · '+personalMissing(a?.state);
      if(d.state!=='ok'||!at)return label+' · Unavailable';
      return label+' · '+(a.partial?'Incomplete coverage':d.unread.filter(m=>m.account===key).length+' unread listed')+' · '+at;
    }).concat('Hostinger and AgentMail are not included.');
  }
  if(d?.state!=='ok'||!at)return [personalMissing(d?.state)+' · open the source app'];
  if(!Array.isArray(d.items))return ['Unavailable'];
  if(d.partial||d.truncated||d.withheld)return ['Incomplete task list · check Todoist for totals',at];
  const day=ms=>new Date(ms+8*3600000).toISOString().slice(0,10);
  const now=Date.parse(d.read_at),today=day(now),end=day(now+7*86400000);
  const count=f=>d.items.filter(f).length;
  return ['Today '+count(t=>t.due===today)+' · Overdue '+count(t=>t.due&&t.due<today&&!t.parked),
    'Next 7 days after today '+count(t=>t.due>today&&t.due<=end)+' · Recurring '+count(t=>t.recurring),
    (d.items.some(t=>!t.project)?'Inbox unknown':'Inbox '+count(t=>t.project==='Inbox'))+' · '+at];
};
const workMailLines=w=>{
  if(w?.state!=='ok')return [personalMissing(w?.state)];
  const at=personalStamp(w.read_at);
  if(!at||!Array.isArray(w.flagged)||!Array.isArray(w.unread))return ['Unavailable'];
  return ['Checked '+at,...(w.partial?['Incomplete coverage']:[]),...[
    ['Flagged',w.flagged],['Unread',w.unread]
  ].flatMap(([label,items])=>[label+' · '+(items.length?items.length+' listed':w.partial?'Incomplete coverage':'None listed'),...items.map(m=>m.subject+' · '+(personalStamp(m.at)||'Time unavailable'))])];
};
// Reuse each summary's controls so heartbeat redraws keep pending reads and display lines.
const personalControls=new Map();
${HUB_MAIL_ACTIONS_JS}// The last good work headings stay in this page's memory only (never stored), for at most a day from their read.
const WORK_KEEP_MS=86400000;
const keepWorkMail=(kept,w,now)=>{
  if(w?.state==='off')return null;
  const live=kept&&now-Date.parse(kept.read_at)<WORK_KEEP_MS?kept:null;
  if(w?.state!=='ok'||!(now-Date.parse(w.read_at)<WORK_KEEP_MS)||!Array.isArray(w.flagged)||!Array.isArray(w.unread))return live;
  if(!w.partial)return w;
  // An incomplete read never replaces a complete one, nor empties a list that had headings.
  if(!w.flagged.length&&!w.unread.length)return live;
  return !live||(live.partial&&['flagged','unread'].every(k=>w[k].length||!live[k].length))?w:live;
};
const keptWorkLines=(kept,w)=>{
  if(!kept||kept===w)return workMailLines(w);
  const why=w?.state==='ok'?'Latest check was incomplete':personalMissing(w?.state);
  return [why+' · showing headings as of '+personalStamp(kept.read_at),...workMailLines(kept).slice(1)];
};
const makePersonalControls=id=>{
  const status=h('div',{c:'sm',role:'status','aria-live':'polite',t:'Private summary · select Refresh to check.'});
  const workStatus=id==='mail'?h('div',{c:'sm',role:'status','aria-live':'polite',t:'Select Refresh above to check work mail.'}):null;
  const button=h('button',{type:'button',c:'alt',t:'Refresh'});
  const mailActions=id==='mail'?mailActionBox():null;
  let kept=null,expiry;
  const showWork=w=>{
    if(!workStatus)return;
    kept=keepWorkMail(kept,w,Date.now());
    clearTimeout(expiry);
    workStatus.replaceChildren(...keptWorkLines(kept,w).map(t=>h('p',{t})));
    if(kept)expiry=setTimeout(()=>{
      if(kept!==w)return showWork(w);
      kept=null;
      workStatus.replaceChildren(h('p',{t:'Headings expired · select Refresh above.'}));
    },Date.parse(kept.read_at)+WORK_KEEP_MS-Date.now());
  };
  button.addEventListener('click',async()=>{
    button.disabled=true;
    status.textContent='Checking…';
    if(workStatus&&!kept)workStatus.textContent='Checking…';
    try{
      const data=await getJ('/hub-api/'+({cal:'my-week?days=7',todoist:'todos',mail:'mail'})[id],16000);
      status.replaceChildren(...personalLines(id,data).map(t=>h('p',{t})));
      if(data?.stopped)kept=null;
      mailActions?.show(data);
      showWork(data?.work);
    }catch(e){
      status.textContent='Unavailable · check your Hub sign-in or open the source app.';
      mailActions?.show(null);
      // The Hub itself refused (signed out, or stopped): show no work headings. Only a slow or lost connection keeps them.
      if(/^HTTP /.test(e?.message||''))kept=null;
      showWork({state:'unavailable'});
    }finally{button.disabled=false}
  });
  return {button,status,workStatus,mailActions};
};
const personalCard=(id,title,sources)=>{
  if(!personalControls.has(id))personalControls.set(id,makePersonalControls(id));
  const {button,status}=personalControls.get(id);
  return h('section',{c:'card'},h('div',{c:'hd'},h('h2',{t:title}),button),status,h('div',{c:'list'},sources.map(([label,url])=>h('a',{c:'row',href:url,target:'_blank',rel:'noopener noreferrer'},h('b',{t:label}),ico('ext')))));
};
const ncCard=(id,title)=>{const o=R[id],sources=personalSources[id];
if(sources)return personalCard(id,title||o.title,sources);
return card(title||o.title,'nc',h('div',{c:'nc'},h('div',{c:'note'},ico('lock'),h('span',{t:'Not connected yet'})),h('p',{c:'sm',t:'Will show: '+o.facts[1][1],style:'margin:8px 0'}),h('div',{c:'list'},row(id,o.title,'Details',h('span',{c:'tag',t:'Not connected'})))))};
const pinCols=items=>{const m=h('div',{c:'tcol'}),sd=h('div',{c:'tcol tpin'});items.forEach(([k,n],i)=>{n.style.order=String(i);(k==='s'?sd:m).append(n)});return h('div',{c:'tcols'},m,sd)};
const mcols=nodes=>h('div',{c:'mcols'},...nodes);
const skel=c=>h('div',{c:'card '+c,'aria-hidden':'true'},h('div',{c:'skc'},h('span',{c:'sk t'}),h('span',{c:'sk w3'}),h('span',{c:'sk w2'}),h('span',{c:'sk b'}),h('span',{c:'sk w1'})));
const loading=()=>ERR?[h('div',{c:'card'},h('p',{c:'empty',t:'Unavailable: could not load status ('+ERR+'). Retrying every minute.',role:'alert'}))]:[h('div',{c:'g12','aria-busy':'true','aria-label':'Loading status'},skel('c8'),skel('c4'),skel('c5'),skel('c7'),skel('c4'),skel('c4'),skel('c4'))];
/* ===== views ===== */
const V=[['today','Today','cal'],['plan','Plan','route'],['tasks','Tasks','check'],['agents','Agents','bot'],['connections','Connections','plug'],['rules','Rules','list'],['rulescheck','Rules check','list'],['docs','Docs','file'],['threads','Open threads','check'],['review','Weekly review','shield'],['money','Money & keys','key'],['backups','Backups & safety','shield'],['structure','Structure','share'],['mail','Mail','mail'],['talk','Agent talk','share'],['decide','Decide','check'],['pctile','PC health','bot'],['hostmap','Host map','share'],['caps','Capabilities','plug'],['deps','Dependencies','plug'],['ledger','Ledger','file']];
const sub1={today:'What needs you, and how the system is doing',plan:'Phases 1 to 7 and the one test that closes each',tasks:'Agent task counts, suggestions, deferred work and your to-dos',agents:'Where each agent runs and when it last checked in',connections:'Every service and monitor, and how it is doing',rules:'Are all agents running the same rules?',rulescheck:'Every rule, guard, agent and tool file: present, current, working, consistent',docs:'The six documentation shelves, owners and review dates',threads:'What is in progress or blocked, and who owns it',review:'One page for the week',money:'Subscriptions, the monthly cap and anything expiring',backups:'Backups, expiry radar, ESTOP and privacy rules',structure:'The live map of how the whole system fits together',mail:'Shown live, never stored',talk:'Recent Paperclip comments',decide:'Open questions for you in one sitting, oldest first',pctile:'Disk, CPU, sleep and helper versions',hostmap:'Every registered agent and service by host',caps:'What each agent can do, and who to route to now',deps:'Outside services and tool versions, checked hourly',ledger:'Every agent and the work done on the system, read-only',more:'Everything else'};
const pchip=p=>{const st=p.status==='done'?'ok':p.gate_state==='failing'?'bad':p.status==='in_progress'?'info':'off',w=p.status==='done'?'Done':p.gate_state==='failing'?'Gate failing':p.status==='in_progress'?'In progress':'Not started';return h('span',{c:'sg '+st},h('i',{'aria-hidden':'true'}),w)};
const planRows=()=>(D.plan||[]).map(p=>h('button',{c:'row ph',type:'button','data-d':'phase-'+p.n},h('span',{c:'pn '+p.status,'aria-hidden':'true',t:p.n}),h('span',{c:'rm'},h('b',{t:p.name}),h('small',{t:p.gate_label||'gate: not yet passed'})),h('span',{c:'rt'},pchip(p)),ico('chev')));
const planCard=compact=>{const pl=D.plan||[];if(!pl.length)return card('Plan progress','nc',h('div',{c:'note'},ico('lock'),h('span',{t:'Not connected yet: the plan is not in this summary.'})));
const done=pl.filter(p=>p.status==='done').length;
return card('Plan progress',0,[h('div',{c:'prog'},h('div',{c:'meter',role:'img','aria-label':done+' of '+pl.length+' phase gates passed'},h('i',{style:'width:'+Math.round(done/pl.length*100)+'%'})),h('span',{c:'sm',t:done+' of '+pl.length+' gates passed'})),listOf(planRows()),compact?goRow('plan','Open the full plan','Goals, builds and gate tests',ico('route')):null])};
const agentRowsCompact=()=>agentIds().filter(i=>LF(R[i].lane)).slice(0,7).map(i=>{const o=R[i];return row(i,o.title,subLabel(o.lane,(o.facts.find(x=>x[0]==='Version')||[0,''])[1]),G(i))});
const needRow=i=>withActs(needRow0(i),i.id);
const needRow0=i=>{const o=R[i.id],chipEl=i.kind==='waiting_you'?sg('need','you'):G(i.id);return h('button',{c:'row'+(isStale(o)&&i.kind!=='waiting_you'&&i.kind!=='estop'?' stale':''),type:'button','data-d':i.id},h('span',{c:'rm'},h('b',{t:i.title}),h('small',{t:subLabel(i.detail,i.since&&R[i.id].heartbeat?'last seen '+hm(i.since):'')}),i.action?h('small',{c:'need-act',t:'Do this: '+i.action}):null,whyLine(i)),h('span',{c:'rt'},chipEl),ico('chev'))};
const needsCard=()=>{const n=needsList().filter(x=>LF(x.lane)),hid=D.needs_you&&D.needs_you.hidden||0;
const watchdog=LF('System')?D.switchboard_watchdog:null,count=n.length+(watchdog?1:0);
const warning=watchdog?h('div',{c:'note','data-switchboard-watchdog':'outage'},ico('alert'),h('span',{},h('b',{t:watchdog.title}),h('small',{c:'sm',t:watchdog.detail+(watchdog.last_heartbeat_at?' · last seen '+perthStamp(watchdog.last_heartbeat_at):'')}))):null;
return card(h('span',{},'Needs you ',count?h('span',{c:'need-n',t:count}):null),0,[warning,n.length?listOf(n.slice(0,12).map(needRow)):watchdog?null:h('div',{c:'note'},ico('ok'),h('span',{t:'Nothing needs you right now.'})),n.length>12||hid?h('p',{c:'sm',t:'+'+(Math.max(0,n.length-12)+hid)+' more not shown. Open the sections for the full lists.',style:'margin-top:8px'}):null],'need-strip')};
const backupRows=()=>{const ks=(D.tiles.backups.kinds||[]);if(ks.length)return ks.map(b=>{const id='bk-'+slug(b.kind);return row(id,b.kind,'as of '+perthStamp(b.newest_at)+' · '+b.age_hours+' h old',G(id))});
const bk=R.backups;return D.tiles.backups.newest_at?[row('backups','Newest backup','as of '+perthStamp(D.tiles.backups.newest_at),G('backups'))]:[]};
const promptsCard=()=>{const p=D.prompts;if(!p)return ncCard('prompts');const it=arr(p.items);return card('Pending prompts'+(p.known&&it.length?' · '+it.length:''),p.as_of?ageOf(p.as_of,serverTime):null,listOf(it.slice(0,8).map(i=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:i.agent+' is waiting for your approval'}),h('small',{t:i.kind+(i.since?' · since '+perthStamp(i.since):'')})),h('span',{c:'rt'},sg('need','you')))),p.known?'No prompts waiting on you.':'Unknown: the hub cannot read Paperclip approvals yet.'))};
const openWorkCard=()=>{
  const p=D.open_work||{};
  const known=p.known&&heartbeatNow()<=Date.parse(p.fresh_until);
  const groups=known?p.groups.map(g=>h('div',{},
    h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:(g.agent||'Withheld')+' · '+g.count}))),
    g.items.map(i=>h('div',{c:'row'},h('span',{c:'rm'},h('span',{t:i.status?i.id+' · '+i.status+' · '+g.agent:i.id}),i.title&&h('small',{t:i.title}))))
  )):[];
  return h('section',{c:'card'+(known?'':' stale')},
    h('div',{c:'hd'},h('h2',{t:'Open work'}),h('span',{c:'asof',t:'as of '+(p.as_of?perthStamp(p.as_of):'unknown')})),
    listOf(groups,known?'No open work.':'Unknown: no current Paperclip issue cache.'));
};
const MORE_OPEN=new Set(),MORE_KEEP=3,MORE_KEEP_WIDE=8,NARROW='(max-width:600px)';
function shortenLists(nodes){if(!window.matchMedia)return nodes;const narrow=matchMedia(NARROW).matches,keep=narrow?MORE_KEEP:MORE_KEEP_WIDE;
nodes.forEach(n=>{if(!n||!n.querySelectorAll)return;n.querySelectorAll('.card .list').forEach(l=>{const card=l.closest('.card');
if(l.classList.contains('mini'))return;if(!narrow&&l.children.length<MORE_KEEP_WIDE+3)return;
const key=((card.querySelector('h2')||{}).textContent||'')+'|'+[...card.querySelectorAll('.list')].indexOf(l),extra=[...l.children].slice(keep).filter(x=>!x.querySelector('.sg.bad,.sg.warn,.sg.need,.need-n')&&!x.matches('.sg.bad,.sg.warn,.sg.need')),open=MORE_OPEN.has(key),
b=h('button',{c:'more-t',type:'button','aria-expanded':String(open)});
const paint=o=>{extra.forEach(x=>{x.classList.toggle('mhide',!o)});b.setAttribute('aria-expanded',String(o));b.textContent=o?'Show fewer':'Show '+extra.length+' more'};
b.addEventListener('click',()=>{const o=b.getAttribute('aria-expanded')!=='true';o?MORE_OPEN.add(key):MORE_OPEN.delete(key);paint(o)});
if(extra.length<2)return;paint(open);l.after(b)})});return nodes}
const changesCard=()=>{const c=D.changes||{items:[]};const it=arr(c.items);return card('What changed (24 h)',0,[listOf(it.map(i=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:i.title}),h('small',{t:(i.kind==='merge'?'Merged · ':'Deployed · ')+i.repo+(i.ref?' · '+i.ref:'')+' · '+perthStamp(i.at)})),h('span',{c:'rt'},h('span',{c:'sg '+(i.kind==='merge'?'ok':'warn')},h('i',{'aria-hidden':'true'}),i.kind==='merge'?'Merge':'Deploy')))),c.error?'Change feed unavailable: '+c.error:'No merges or deploys in the last 24 h'),arr(c.events_missing).length&&!c.error?h('p',{c:'sm',t:'Webhook events not received in 7 days: '+arr(c.events_missing).join(', ')+'. If a repo should send these, add them to its GitHub webhook.'}):null])};
const deployGapCard=()=>{const g=D.deployGap||{items:[]};const it=arr(g.items);return card('Merged vs live',0,listOf(it.map(i=>{const st=i.status==='behind'?'warn':i.status==='up_to_date'?'ok':'off';const lbl=i.status==='behind'?'Behind':i.status==='up_to_date'?'Up to date':'Unknown';
const sub=i.status==='behind'?i.count+' merged since the last deploy'+(i.live_at?' · deploy start '+perthStamp(i.live_at):''):i.status==='up_to_date'?'Matches latest merge · live '+(i.live_commit||'')+(i.live_at?' · '+perthStamp(i.live_at):''):'Not proven live · '+(i.live_source||'');
return h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:i.target+(i.note?' ('+i.note+')':'')}),h('small',{t:sub}),i.status==='behind'?arr(i.merges).slice(0,3).map(m=>h('small',{t:'• '+m.title})):null),h('span',{c:'rt'},h('span',{c:'sg '+st},h('i',{'aria-hidden':'true'}),lbl)))}),g.error?'Merged vs live unavailable: '+g.error:'No deploy targets'))};
const backupsOpenRow=()=>{const bo=D.backups_open||{},o=R['backups-open'],kinds=Array.isArray(bo.kinds)?bo.kinds:[];
const r=row('backups-open','Backups open',bo.known?'gate '+perthStamp(bo.checked_at)+' · '+Math.floor(bo.age_days)+' d ago':'No backup gate result yet',G('backups-open'));
r.setAttribute('title',bo.known?kinds.map(k=>k.kind+': '+(k.skipped?'skipped':k.ok?'ok':'FAILED')+(k.reason?' ('+k.reason+')':'')).join('\n')||'No kinds reported':'No backup gate result yet');return r};
const realDrillRow=()=>{const rd=D.real_restore_drill||{},kinds=Array.isArray(rd.kinds)?rd.kinds:[];
const r=row('real-restore-drill','Real restore drill',rd.known?'drill '+perthStamp(rd.checked_at)+' · '+Math.floor(rd.age_days)+' d ago':'Never run',G('real-restore-drill'));
r.setAttribute('title',rd.known?kinds.map(k=>k.kind+': '+(k.skipped?'skipped':k.ok?'ok':'FAILED')+(k.reason?' ('+k.reason+')':'')).join('\n')||'No kinds reported':'Never run');return r};
const backupsCard=()=>card('Backups',R.backups.age,listOf([backupsOpenRow(),realDrillRow()].concat(backupRows()),'No backup record found.'));
const nightlyBackupCard=()=>{
  const receipt=D.nightly_backup, state=nightlyBackupState(receipt,heartbeatNow());
  const labels={
    observed:['ok','Upload seen'],
    awaiting:['warn','Awaiting next check'],
    missed:['bad','Missed upload'],
    suspect:['bad','Upload needs checking'],
    unknown:['warn','Unknown']
  };
  const [level,label]=labels[state]||labels.unknown;
  const evidence=[
    receipt?.checked_at?(missedHeartbeat(receipt.check_expires_at,heartbeatNow())?'Monitor overdue. Last checked ':'Monitor checked ')+perthStamp(receipt.checked_at):'No monitor check recorded',
    receipt?.last_uploaded_at?'Newest R2 upload seen '+perthStamp(receipt.last_uploaded_at):'No upload timestamp recorded'
  ];
  return h('section',{c:'card'},h('div',{c:'hd'},h('h2',{t:'Scheduled backups'})),
    h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:'Paperclip nightly backup'}),...evidence.map(t=>h('small',{t}))),h('span',{c:'rt'},stDot(level,label))),
    h('p',{c:'sm',t:'The daily monitor checks R2 for late or unusually small uploads.'+(receipt?' Upload limit: '+receipt.expected_max_age_hours+' hours.':'')}),
    h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:'Hermes backup transfer'}),h('small',{t:'The completion receipt is only available on the PC.'})),h('span',{c:'rt'},stDot('off','Unknown'))));
};
function captureCard(){
  return h('section',{c:'card'},h('div',{c:'hd'},h('h2',{t:'Quick capture'})),
    h('p',{c:'sm',t:'Add a personal task or promise. Choose your inbox and save in Todoist.'}),
    h('div',{c:'list'},
      h('a',{c:'row',href:todoistQuickAddUri(navigator.userAgent,navigator.maxTouchPoints),rel:'noreferrer'},h('b',{t:'Quick Add in Todoist app'}),ico('ext')),
      h('a',{c:'row',href:L.todo[1],target:'_blank',rel:'noopener noreferrer'},h('b',{t:'Open Todoist web'}),ico('ext'))));
}
function focusCard(){
  const focus=dayFocus(D,heartbeatNow(),ERR);
  const item=focus.item;
  if(focus.kind==='decision')return card('One thing now',0,
    goRow('decide',item.title,'Paperclip checked '+perthStamp(D.tiles.paperclip.as_of),ico('check')));
  if(focus.kind==='unavailable')return card('One thing now',0,
    h('a',{c:'row',href:L.pc[1],target:'_blank',rel:'noopener noreferrer'},
      h('span',{c:'rm'},h('b',{t:'Check decisions in Paperclip'}),h('small',{t:'The Hub does not have a current decisions list.'})),ico('ext')));
  return card('One thing now',0,h('a',{c:'row',href:'https://todoist.com/app/today',target:'_blank',rel:'noopener noreferrer'},
    h('span',{c:'rm'},h('b',{t:'Choose one task in Todoist'}),h('small',{t:'The Hub has no open decision for you.'})),ico('ext')));
}
const boardCard=()=>{const sum=talkFeed?talkFeed.comments.length+' shown · '+talkFeed.withheld+' withheld':'Recent non-private Paperclip comments';
return card('Agent talk',talkFeed?0:'nc',goRow('talk','Open Agent talk',sum,ico('msg')))};
const libraryCard=()=>{const o=R.library;if(!o)return null;const f=k=>(o.facts.find(x=>x[0]===k)||[0,''])[1];
const sub=subLabel(f('Written answers')==='Off (passages only)'?'Passages only (written answers off)':f('Written answers'),f('Daily library test'));
return card('Library search',o.age,listOf([row('library','Public clinical library',sub,G('library'))]))};
const pcAlertCard=()=>{const p=D.pc_health;if(!p||!p.known||(p.level!=='warn'&&p.level!=='bad'))return null;
const hot=arr(p.fields).filter(f=>f&&(f.level==='warn'||f.level==='bad')).map(f=>f.label+': '+f.value);
const sub=hot.join(' · ')||'Check PC disk and CPU';
return card('PC health warning',p.last_seen_at?ageOf(p.last_seen_at,serverTime):9999,goRow('pctile',arr(p.hosts).join(', ')||'PC',sub,sg(p.level==='bad'?'bad':'warn')))};
const registryRow=()=>{const r=D.registry_status;if(!r||!r.known)return null;const c=r.counts||{},st=r.state==='red'?'bad':r.state==='warn'?'warn':'ok',rn=[];if(c.renewOverdue!=null)rn.push(c.renewOverdue+' renew overdue');if(c.renewDue14!=null)rn.push(c.renewDue14+' renew ≤14 d');if(c.renewDue30!=null)rn.push(c.renewDue30+' renew ≤30 d');
return h('button',{c:'row',type:'button','data-d':'registry-status'},h('span',{c:'rm'},h('b',{t:'Registry view'}),h('small',{t:(c.expired||0)+' expired · '+(c.expiring14||0)+' within 14 d · '+(c.expiring30||0)+' within 30 d'+(rn.length?' · '+rn.join(' · '):'')+(r.note?' · '+r.note:'')})),h('span',{c:'rt'},h('span',{c:'sg '+st},h('i',{'aria-hidden':'true'}),r.state==='red'?'Expired items':r.state==='warn'?(r.note||'Renew soon'):'OK')),ico('chev'))};
const expiryCard=()=>{const x=D.expiry,rr=registryRow();if(!x||!x.connected||!((x.items||[]).length||rr))return ncCard('keys','Expiry radar');
return card('Expiry radar',0,listOf([rr].concat((x.items||[]).map(i=>{const id='xp-'+slug(i.id);return h('button',{c:'row',type:'button','data-d':id},h('span',{c:'rm'},h('b',{t:i.name}),h('small',{t:i.group+' · '+dmY(i.expires_on)})),h('span',{c:'rt'},h('span',{c:'days',t:i.days_left<0?'expired':i.days_left+' d'}),h('span',{c:'sg '+(i.days_left<0?'bad':i.days_left<=14?'warn':'ok')},h('i',{'aria-hidden':'true'}),i.days_left<0?'Expired':i.days_left<=14?'Renew soon':'OK')),ico('chev'))})).filter(Boolean)))};
function today(){if(!D)return loading();const hl=health(),k=2*Math.PI*40,dash=(hl.p/100*k).toFixed(1);
const ring=h('div',{c:'ring'}),rs=h('span');rs.innerHTML='<svg width="108" height="108" viewBox="0 0 108 108" role="img" aria-label="'+hl.p+' percent healthy"><circle cx="54" cy="54" r="40" fill="none" stroke="var(--s3)" stroke-width="9"/><circle cx="54" cy="54" r="40" fill="none" stroke="var(--ok)" stroke-width="9" stroke-linecap="round" stroke-dasharray="'+dash+' '+k.toFixed(1)+'" transform="rotate(-90 54 54)"/><text x="54" y="60" text-anchor="middle" font-family="ui-monospace,monospace" font-size="22" font-weight="500" fill="var(--ink)">'+hl.p+'%</text></svg>';
const lg=h('div',{c:'lg'});[['ok','OK'],['warn','Attention'],['bad','Faults'],['off','Offline'],['stale','Stale']].forEach(([s,w])=>lg.append(h('div',{},dot(s),h('span',{t:w}),h('span',{c:'cnt',t:hl.c[s]}))));
ring.append(rs,lg);
const ai=agentIds(),na=ai.length,on=ai.filter(i=>es(R[i])==='ok').length,cn=connIds(),cnOK=cn.filter(i=>es(R[i])==='ok').length,E=R.estop,pch=D.pc_health;
const pcRow=pch&&pch.known?goRow('pctile','PC health',arr(pch.fields).filter(f=>f&&f.value&&f.key!=='heartbeat').map(f=>f.label+': '+f.value).join(' · ')||'Checking in',sg(pch.observed==='fail'||pch.level==='bad'?'bad':pch.observed==='ok'&&pch.level!=='warn'?'ok':'warn')):null;
const hc=h('div',{},ring,h('div',{c:'mini list'},goRow('agents','Agents',on+' of '+na+' online and fresh',sg(ai.some(i=>es(R[i])==='bad')?'bad':on===na&&na?'ok':'warn')),goRow('connections','Connections',cnOK+' of '+cn.length+' responding',sg(cn.some(i=>es(R[i])==='bad')?'bad':cnOK<cn.length||!cn.length?'warn':'ok')),pcRow,goRow('backups','ESTOP',E.facts[0][1],G('estop'))));
const pcs=D.tiles.paperclip,pcRows=Object.keys(pcs.by_status||{}).map(k=>row('pc-'+k,pcs.by_status[k]+(pcs.by_status[k]===1?' task':' tasks'),null,G('pc-'+k)));
/* Today cards live in two independent column stacks so a long card never leaves blank rows beside it. Inline order keeps the one-column phone order identical to the old flat grid. */
const todayCols=items=>pinCols(items);
const agentsCard=card('Agents',minAge(agentIds()),[listOf(agentRowsCompact(),S.lane==='all'?'No agent heartbeats reported.':'No agents in this lane.'),goRow('agents','All agents','Last seen, lane, version, parked',ico('bot'))]);
return shortenLists([h('nav',{c:'qa','aria-label':'Quick actions'},h('a',{c:'qb',href:L.pc[1],target:'_blank',rel:'noopener noreferrer'},ico('check'),h('span',{},h('b',{t:'Open Paperclip'}),h('small',{t:'Tasks and approvals'}))),h('a',{c:'qb warn',href:L.edge[1],target:'_blank',rel:'noopener noreferrer'},ico('shield'),h('span',{},h('b',{t:'ESTOP backup switch'}),h('small',{t:'Stop agents if the hub is down'}))),stopAll()),todayCols([['m',focusCard()],['s',nightlyBackupCard()],['m',captureCard()],['m',needsCard()],['m',pcAlertCard()],['s',card('System health',minAge(agentIds().concat(connIds())),hc)],
['m',card('Agent help',0,goRow('caps','Ask an agent','Check which agents are available and what they can help with',ico('bot')))],['m',planCard(true)],['m',agentsCard],['s',catalogueCard()],
['s',backupsCard()],['s',expiryCard()],['m',changesCard()],['m',deployGapCard()],['s',card('Paperclip tasks',R.paperclip.age,listOf([row('paperclip','Agent tasks',(pcs.total==null?'unknown':pcs.total)+' total',G('paperclip'))].concat(pcRows)),R.paperclip.label?'paperclip-rejected':undefined)],
['s',card('Edge inbox',R.inbox.age,listOf([row('inbox','Queued items',R.inbox.facts[0][1]+' queued',G('inbox'))]))],['m',promptsCard()],['m',boardCard()],['s',libraryCard()],['s',linksCard()],
['m',openWorkCard()],
['s',ncCard('cal','Next calendar blocks')],['s',ncCard('todoist','Today’s to-dos')]].filter(x=>x[1]))])}
function plan(){if(!D)return loading();return[planCard(false),mcols((D.plan||[]).map(p=>card('Phase '+p.n+' · '+p.name,0,h('div',{c:'stack'},h('p',{t:p.goal}),h('dl',{c:'kv'},h('dt',{t:'Builds'}),h('dd',{c:'mono',t:(p.builds||[]).join(', ')}),h('dt',{t:'Gate test'}),h('dd',{t:p.gate}),h('dt',{t:'Gate'}),h('dd',{t:p.gate_label}),h('dt',{t:'Last report'}),h('dd',{t:p.gate_as_of?perthStamp(p.gate_as_of):'none yet'})),pchip(p)))))]}
function tasks(){if(!D)return loading();const bs=D.tiles.paperclip.by_status||{},ks=Object.keys(bs),tot=ks.reduce((a,k)=>a+bs[k],0),st=h('div',{c:'stat-row'});
[['all','All',tot]].concat(ks.map(k=>[k,statusWord(k),bs[k]])).forEach(([k,l,n])=>st.append(h('button',{c:'stat',type:'button','data-tf':k,'aria-pressed':String(S.tf===k)},h('span',{c:'n',t:n}),h('span',{c:'sm',t:l}))));
const g=[];
g.push(['m',card('Agent tasks (counts)',R.paperclip.age,[R.paperclip.label?G('paperclip'):null,listOf(ks.filter(k=>S.tf==='all'||k===S.tf).map(k=>row('pc-'+k,bs[k]+' task'+(bs[k]===1?'':'s'),null,G('pc-'+k))),R.paperclip.label?'Task counts unavailable.':'No tasks match this filter.'),h('p',{c:'sm',t:R.paperclip.label&&ks.length?'Showing last available counts.':'Counts only. Open Paperclip for task titles and detail.',style:'margin-top:8px'})],R.paperclip.label?'paperclip-rejected':undefined)]);
g.push(['s',ncCard('suggested')],['s',ncCard('deferred')],['s',ncCard('todoist','Personal to-dos · Todoist')]);return[st,pinCols(g)]}
const creditsOut=id=>arr(D.credits&&D.credits.out).find(x=>x.agent===String(id).toLowerCase().replace(/[-_ ]/g,''));
const creditsText=x=>x.dueBack?'Out of credits, due back':x.until?'Out of credits until '+perthStamp(x.until):'Out of credits';
function agents(){if(!D)return loading();const g=h('div',{c:'ag-grid'}),parkedIds=Array.isArray(D.parked_agents)?D.parked_agents:[];
agentIds().filter(i=>LF(R[i].lane)).forEach(id=>{const o=R[id],f=k=>(o.facts.find(x=>x[0]===k)||[0,''])[1],rr=R['rules-'+o.agent],pk=parkedIds.includes(o.agent),oc=creditsOut(o.agent);
g.append(h('button',{c:'card acard'+(isStale(o)?' stale':''),type:'button','data-d':id},h('div',{c:'ah'},h('div',{},h('b',{t:o.title}),h('div',{c:'sm',t:subLabel(o.kind,f('Host'))})),G(id)),
h('dl',{c:'kv'},h('dt',{t:'Check-in'}),h('dd',{t:heartbeatFault(o)?'No recent heartbeat':agoS(o.age)}),h('dt',{t:'Last seen'}),h('dd',{t:o.seen?perthStamp(o.seen):'Never reported'}),h('dt',{t:'Lane'}),h('dd',{t:o.lane}),h('dt',{t:'Version'}),h('dd',{c:'mono',t:f('Version')}),h('dt',{t:'Rules'}),h('dd',{},rr?rr.g[1]+' · '+f('Rules version'):'unknown'),h('dt',{t:'Note'}),h('dd',{t:f('Note')})),oc?h('span',{c:'tag park',t:creditsText(oc)}):pk?h('span',{c:'tag park',t:'Parked'}):null))});
const reg=Object.keys(R).filter(i=>/^regagent-/.test(i)).sort((a,b)=>(R[a].parked?1:0)-(R[b].parked?1:0)||R[a].title.localeCompare(R[b].title));
const out=[g.children.length?g:h('p',{c:'empty',t:S.lane==='all'?'No agent heartbeats reported.':'No agents in this lane.'})];
if(reg.length&&S.lane==='all')out.push(card('In the registry, not checking in',0,listOf(reg.map(i=>row(i,R[i].title,R[i].parked?'Parked on purpose':'No check-in on record',R[i].parked?h('span',{c:'tag park',t:'Parked'}):sg('off','agent'))))));
const cl=arr(D.credits&&D.credits.log);
if(cl.length&&S.lane==='all')out.push(card('Out of credits log',0,h('div',{c:'list'},cl.map(x=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:humanName(x.agent)+(x.event==='out'?' ran out of credits':x.event==='back'?' is working again':' ran, but failed another way')}),h('small',{t:perthStamp(x.at)+(x.event==='out'?x.until?' · credits return '+perthStamp(x.until):' · return time not given':'')})))))));
out.push(dailyVersions(),boardCard(),h('a',{c:'lnk',href:'#talk',t:'Agent talk'}));return out}
function dailyVersions(){const daily=D.daily_checks;
return h('section',{c:'card'},h('h2',{t:'Daily version check'}),h('p',{c:'sm',t:daily?'Perth date '+daily.day:'Waiting for the first configured daily check.'}),
daily&&daily.versions.map(v=>h('div',{c:'row'},h('b',{t:v.id}),h('span',{t:(v.reported||'No fresh report')+' / '+v.expectedVersion}),sg(v.state==='drift'?'warn':v.state==='current'?'ok':'off',CAP(v.state)))))}
function conns(){if(!D)return loading();const own=outsideWatchNote(D.outside_watch);const out=[h('div',{c:'card'},h('div',{c:'note'},ico('lock'),h('span',{t:'One sign-in: Cloudflare Access (passkey) covers every *.joshsimpson.me app. Recorded sign-in methods and expiry dates are listed below.'})),own?h('div',{c:'note','data-outside-watch':'off',style:'margin-top:8px'},ico('alert'),h('span',{t:own})):null)];
['Edge monitors','Check-in connections'].forEach(gr=>{const it=connIds().filter(i=>R[i].group===gr&&LF(R[i].lane));if(!it.length)return;
out.push(card(gr,minAge(it),listOf(it.map(id=>{const o=R[id];return h('button',{c:'row cn'+(isStale(o)?' stale':''),type:'button','data-d':id},h('span',{c:'rm'},h('b',{t:o.title}),h('small',{t:'via '+o.facts[0][1]+' · '+o.lane}),h('small',{c:'imp',t:'If this is down: '+o.impact})),h('span',{c:'rt'},G(id)),h('span',{c:'rt r2'},h('small',{c:'mono',t:heartbeatFault(o)?'No recent heartbeat':agoS(o.age)})),ico('chev'))}))))});
if(out.length===1)out.push(h('p',{c:'empty',t:'No connection check-ins reported yet.'}));
out.push(...estateInventory(['connections','servers','browser-routes']));
const daily=D.daily_checks,dc=arr(daily&&daily.connections),dcOk=dc.filter(v=>v.state==='ok').length,dcFail=dc.filter(v=>v.state==='failed').length,dcUnc=dc.filter(v=>v.state!=='ok'&&v.state!=='failed').length;
out.push(h('section',{c:'card'},h('h2',{t:'Daily read-only connection tests'}),h('p',{c:'sm',t:daily?'Perth date '+daily.day+' · '+dcOk+' ok, '+dcFail+' failed, '+dcUnc+' unconfigured · '+daily.expiryThresholds+' expiry reminders due · '+daily.taskErrors+' task writes unconfirmed':'Waiting for the first configured daily check.'}),
dc.length?listOf(dc.map(v=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:humanName(v.id)}),h('small',{t:v.id})),h('span',{c:'rt'},stDot(v.state==='failed'?'bad':v.state==='ok'?'ok':'off',CAP(v.state)))))):null));
if(!D.registry?.connections?.length)out.push(ncCard('signins'));return out}
function rules(){
  if(!D)return loading();
  const r=D.tiles.rules,families=r.families||[],age=R['home-rules'].age;
  const stamp=iso=>iso?h('time',{datetime:iso,t:perthStamp(iso)}):'No check-in';
  const source=card('Canonical ai-rules',age,[
    row('home-rules','ai-rules repository',r.error||(r.as_of?'As of '+perthStamp(r.as_of):'No source timestamp'),G('home-rules')),
    families.length>0&&h('details',{},h('summary',{t:'Source file fingerprints'}),
      families.map(f=>h('section',{},h('h3',{t:f.family}),h('ul',{},f.files.map(file=>h('li',{},file.path,' ',h('code',{t:file.hash})))))))
  ]);
  if(!families.length)return [source];
  const states={match:['ok','Match'],differ:['warn','Differs'],missing:['bad','Missing'],differ_and_missing:['bad','Differs and missing'],unknown:['off','Unknown']};
  const agents=(r.family_agents||[]).filter(a=>LF((R['rules-'+a.agent]||R['regagent-'+a.agent]||{}).lane||'System'));
  const rows=agents.map(a=>{
    const id='rules-'+a.agent,name=humanName(a.agent);
    const agent=R[id]?h('button',{c:'cell',type:'button','data-d':id,t:name}):h('span',{c:'cell',t:name});
    return h('tr',{},h('td',{c:'ag',role:'rowheader'},agent,stamp(a.as_of)),families.map((f,i)=>{
      const [color,label]=states[a.states[i]]||states.unknown;
      return h('td',{'aria-label':f.family+' '+label},h('span',{c:'cell','data-l':f.family},dot(color),label));
    }));
  });
  const header=h('tr',{},h('th',{scope:'col',t:'Agent · As of'}),families.map(f=>h('th',{scope:'col',t:f.family})));
  const matrix=h('div',{c:'rules-matrix'},h('table',{c:'mx','aria-label':'Rule families by agent'},h('thead',{},header),h('tbody',{},rows)));
  return [source,card('Rule families by agent',age,rows.length?matrix:h('p',{c:'empty',t:'No agents in this lane.'}))];
}
const ncWhy=(id,title,why)=>{const o=R[id];return card(title||o.title,'nc',h('div',{c:'nc'},h('div',{c:'note'},ico('lock'),h('span',{t:'Not connected yet'})),h('p',{c:'sm',t:'Reason: '+(why||'no data yet'),style:'margin:8px 0'}),h('p',{c:'sm',t:'Will show: '+o.facts[1][1],style:'margin:8px 0'})))};
const moneyAge=(m,t)=>{const ms=(t&&t.as_of)||(m&&m.built_at);return ms?ageOf(new Date(ms).toISOString(),serverTime):null};
const moneyNote=t=>{const o=[];if(t.last_error)o.push('Last refresh failed ('+t.last_error.reason+'); showing copy from '+(t.as_of?perthStamp(new Date(t.as_of).toISOString()):'an earlier read')+'.');if(t.stale)o.push('Cached copy is old.');return o.length?h('p',{c:'sm',t:o.join(' '),style:'margin-top:4px'}):null};
const fmtTok=n=>n>=1e6?(n/1e6).toFixed(1)+'M':n>=1e3?Math.round(n/1e3)+'k':String(n);
const moneyRejected=t=>t&&(t.connected?t.last_error&&t.last_error.reason:t.reason)===WORD.paperclipKeyRejected;
const spendCard=()=>{const m=D.money,s=m&&m.spend;if(moneyRejected(s))return card('Subscriptions and spend',s.connected?moneyAge(m,s):null,sg('bad','paperclipKeyRejected'),'paperclip-rejected');
if(!s||!s.connected)return ncWhy('subs','Subscriptions and spend',s&&s.reason);
const lv=s.level==='unknown'?'off':s.level,word={ok:'Under 80% of cap',warn:'80% of cap or more',bad:'At or over the cap',off:'Forecast or cap unknown'}[lv];
return card('Subscriptions and spend',moneyAge(m,s),[h('p',{c:'sm',t:s.summary,style:'margin-bottom:8px'}),h('div',{c:'list'},h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:'Forecast vs cap'}),h('small',{t:(s.forecast_aud==null?'Forecast unknown':'AUD '+s.forecast_aud.toFixed(2))+' of '+(s.cap_aud==null?'cap unknown':'AUD '+s.cap_aud.toFixed(2))+(s.pct==null?'':' · '+s.pct+'%')})),h('span',{c:'rt'},h('span',{c:'sg '+lv},h('i',{'aria-hidden':'true'}),word)))),h('p',{c:'sm',t:s.note,style:'margin-top:8px'}),h('p',{c:'sm',t:'Meter document dated '+s.date+'',style:'margin-top:4px'}),moneyNote(s)])};
const agentCostCard=()=>{const m=D.money,a=m&&m.agents;if(moneyRejected(a))return card('Tokens and cost per agent · 7 days',a.connected?moneyAge(m,a):null,sg('bad','paperclipKeyRejected'),'paperclip-rejected');
if(!a||!a.connected)return ncWhy('agent_cost','Tokens and cost per agent',a&&a.reason);
return card('Tokens and cost per agent · 7 days',moneyAge(m,a),[listOf(arr(a.rows).map(r=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:r.agent}),h('small',{t:fmtTok(r.tokens)+' tokens · '+(r.cost_usd>0?'US$'+r.cost_usd.toFixed(2):'no dollar cost')})),h('span',{c:'rt'},h('span',{c:'sg '+(r.over?'warn':'ok')},h('i',{'aria-hidden':'true'}),r.over?'Over weekly warning':'Within warning')))),'No agent usage reported in the last 7 days.'),h('p',{c:'sm',t:'Warning budget: '+fmtTok(a.budget.tokens)+' tokens or US$'+a.budget.usd+' a week (warning only, nothing stops). '+a.note,style:'margin-top:8px'}),moneyNote(a)])};
function money(){if(!D)return loading();return[pinCols([['s',spendCard()],['m',agentCostCard()],['m',expiryCard()]])]}
function backups(){if(!D)return loading();const E=R.estop,priv=['priv-phi','priv-secrets','priv-live','priv-wa'];
return[pinCols([['s',card('ESTOP',E.age,h('button',{c:'row','data-d':'estop',type:'button',style:'display:block;border:0'},h('div',{style:'display:flex;gap:12px;align-items:center'},ico('power'),h('div',{},h('b',{t:E.facts[0][1],style:'font-size:17px'}),h('div',{c:'sm',t:E.facts[1][1]==='none'?'No reason recorded':E.facts[1][1]}))),h('div',{style:'margin-top:8px'},G('estop'))))],
['m',nightlyBackupCard()],['m',backupsCard()],['m',expiryCard()],
['s',card('Privacy rules',0,listOf(priv.map(p=>row(p,R[p].title,R[p].facts[0][1],G(p)))))]])]}
const openRegistryGroups=new Set();
const CONN_ALIAS={'outlook-local':['mail-mcp'],'outlook-local-mcp':['outlook-local-mcp','mail-mcp'],zotero:['zotero-mcp'],paperclip:['paperclip-hub'],'paperclip-cloud':['paperclip-cloud','paperclip-cloud-worker','paperclip-hub'],'windows-pc':['pc-health-metrics'],'josh-gateway':['josh-mcp-gateway'],telegram:['josh-telegram-bots'],'hermes-cloud':['hermes-cloud','hermes-agent'],'edge-hub':['edge-hub'],'cloudflare-edge':['cloudflare-edge','edge-hub']};
function estateInventory(kinds=Object.keys(D.registry||{})){
  if(!D.registry)return [];
  const groups=kinds.map(kind=>{
    const items=D.registry[kind]||[];
    const rows=items.map(item=>{
      const name=item.name===item.id?humanName(item.id):item.name;
      const aliases=Object.hasOwn(CONN_ALIAS,item.id)?CONN_ALIAS[item.id]:[];
      const live=[R['agent-'+item.id],R['cn-monitor-'+item.id],R['cn-checkin-'+item.id],...aliases.flatMap(a=>[R['agent-'+a],R['cn-monitor-'+a],R['cn-checkin-'+a]])]
        .filter(Boolean).sort((a,b)=>sevRank(es(a))-sevRank(es(b)))[0];
      let detail='',fallback=sg('info','done');
      if(kind==='agents')fallback=item.status==='paused'?sg('need','you'):sg('off','agent','No check-in on record');
      if(kind==='connections'){
        detail=' · '+(item.signInMethod||'unknown')+' sign-in, expiry '+(item.expiresOn?dmY(item.expiresOn):'unknown');
        fallback=sg('off','agent');
      }
      if(kind==='browser-routes'){
        const last=item.lastTest;
        detail=' · '+item.testCadence+' test, last result '+(Number.isFinite(Date.parse(last))?perthStamp(last):last);
        fallback=sg('off','agent');
      }
      return h('li',{},name,detail,' ',live?gl(live):fallback,live&&heartbeatFault(live)?' · No recent heartbeat':null);
    });
    const title=CAP(kind.replace('-', ' '))+' ('+items.length+')';
    const group=h('details',{c:'sm',open:openRegistryGroups.has(kind)},h('summary',{t:title}),h('ul',{},rows));
    group.addEventListener('toggle',()=>{
      if(!group.isConnected)return;
      if(group.open)openRegistryGroups.add(kind);else openRegistryGroups.delete(kind);
    });
    return group;
  });
  return [h('section',{c:'card'},h('div',{c:'hd'},h('h2',{t:'Estate registry'})),groups)];
}
function structure(){if(!D)return loading();const dm=l=>l&&!LF(l)?' dim':'',nd=(id,t,ic,x)=>h('button',{c:'node'+(x||'')+dm(R[id].lane),type:'button','data-d':id},ico(ic),t,G(id)),m=h('div',{c:'map'});
m.append(h('div',{c:'tl',t:'Agents'}),h('div',{c:'tier'},agentIds().map(id=>nd(id,R[id].title,/cloud|hermes/i.test(R[id].kw)?'cloud':'bot'))),h('div',{c:'lk',t:'check in · take tasks · call tools'}),
h('div',{c:'cloud'},h('div',{c:'tl',t:'Cloud hub · behind Cloudflare Access'}),h('div',{c:'tier'},nd('paperclip','Paperclip','list',' hubn'),nd('edge-hub','Edge Hub','cloud',' hubn'),nd('inbox','Edge inbox','plug',' hubn'),nd('backups','Backups','shield',' hubn'))),h('div',{c:'lk',t:'read through hub tokens'}),h('div',{c:'tl',t:'Homes'}));
const hs=h('div',{c:'homes'}),hb=(t,k)=>hs.append(h('div',{c:'home'},h('small',{t}),k));
hb('Rules',nd('home-rules','ai-rules','file'));hb('Files',nd('drive','Google Drive','folder'));hb('Docs',nd('notion','Notion','file'));hb('Library',nd('library','Library search','db'));hb('To-dos',nd('todoist','Todoist','check'));hb('Calendar',nd('cal','Calendars','cal'));hb('Agent talk',nd('board','Agent board','share'));
m.append(hs);return[card('System map',minAge(agentIds().concat(connIds())),m),...estateInventory(),h('p',{c:'sm',t:'Every node opens its detail. Nodes outside the selected lane are dimmed. A dashed circle shows a source that is waiting for a connection.'})]}
function mail(){if(!D)return loading();
const personal=ncCard('mail','Personal mail');
return [personal,personalControls.get('mail').mailActions.el,h('section',{c:'card','aria-label':'WA Health work mail'},h('div',{c:'hd'},h('h2',{t:'WA Health work mail'})),personalControls.get('mail').workStatus)]}
function more(){const ds={plan:'Phases 1 to 7 and their gates',rules:'Agents vs canonical rules',rulescheck:'Four checks per file per agent',docs:'Six shelves, owners, review dates',threads:'Open work and owners',review:'One page for the week',money:'Subscriptions and keys',backups:'ESTOP, backups, privacy',structure:'Live system map',mail:'Shown live, never stored',talk:'Recent Paperclip comments',decide:'Open questions, oldest first',pctile:'Disk, CPU, sleep, helper versions',hostmap:'Registry by host',caps:'Who can do what, now',deps:'Outages and new versions',ledger:'Agents and all work done'};
return[h('div',{c:'list',style:'gap:10px'},['plan','rules','rulescheck','docs','threads','review','money','backups','structure','mail','talk','decide','pctile','hostmap','caps','deps','ledger'].map(k=>{const v=V.find(x=>x[0]===k);return h('button',{c:'more-i',type:'button','data-go':k},ico(v[2]),h('span',{c:'t'},v[1],h('small',{t:ds[k],style:'display:block'})),ico('chev'))}))]}
/* ===== F206 / F204 / F175 / F58: reasons, decisions, PC health, host map (text only, built with h()) ===== */
const whyOf=i=>{if(i&&typeof i.reason==='string'&&i.reason)return i.reason;const s=D&&D.needs_you&&arr(D.needs_you.items).find(x=>x.id===(i&&i.id));if(s&&s.reason)return s.reason;
const o=i&&R[i.id];if(o&&o.heartbeat)return heartbeatFault(o)?'Heartbeat rule: no recent check-in from '+o.title:es(o)==='bad'?'Check-in rule: '+o.title+' reported a failure':'Check-in rule: '+o.title+' needs a look';
return 'source: '+((i&&(i.kind||i.lane||i.id))||'unknown')};
const whyLine=i=>h('small',{c:'need-why',t:'Why: '+whyOf(i)});
const stDot=(st,w)=>h('span',{c:'sg '+st},h('i',{'aria-hidden':'true'}),w);
function decide(){if(!D)return loading();const b=D.decisions&&typeof D.decisions==='object'?D.decisions:null;
if(!b)return[h('div',{c:'card'},h('p',{c:'empty',t:'Decisions unavailable: this summary has no decision list.'}))];
const it=arr(b.items),w=D.needs_you&&D.needs_you.waiting,blind=!(w&&w.known&&D.prompts&&D.prompts.known),unk='Unknown: this list may be incomplete. Check Paperclip directly.';
return[card('Decide in one sitting · '+it.length,0,[h('p',{c:'sm',t:'Open questions for you, oldest first. Answer them in Paperclip, then refresh.'}),blind&&it.length?h('p',{c:'sm',t:unk}):null,listOf(it.map((i,n)=>{const canOpen=!!(i&&i.id&&R[i.id]);const kids=[h('span',{c:'rm'},h('b',{t:(n+1)+'. '+i.title}),h('small',{t:i.since?'waiting since '+perthStamp(i.since):'waiting since unknown'}),whyLine(i),i.action?h('small',{c:'need-act',t:'Do this: '+i.action}):null),h('span',{c:'rt'},sg('need','you')),canOpen?ico('chev'):null];return canOpen?h('button',{c:'row',type:'button','data-d':i.id},...kids):h('div',{c:'row nr'},...kids)}),blind?unk:'No open questions for you.')])]}
function pcTile(){if(!D)return loading();const p=D.pc_health&&typeof D.pc_health==='object'?D.pc_health:null;
if(!p||!p.known)return[h('div',{c:'card'},h('p',{c:'empty',t:'PC not reported: no check-in names a PC host yet.'}))];
const st=p.observed==='fail'||p.level==='bad'?'bad':p.observed==='ok'&&p.level!=='warn'?'ok':'warn',nr=arr(p.not_reported);
const kv=h('dl',{c:'kv'});arr(p.fields).forEach(f=>{kv.append(h('dt',{t:f.label}),h('dd',{t:f.value==null?'not reported':f.key==='heartbeat'?perthStamp(f.value):String(f.value)+(f.level==='bad'?' (low)':f.level==='warn'?' (watch)':'')}))});if(typeof p.uptime_hours==='number')kv.append(h('dt',{t:'Uptime'}),h('dd',{t:(Math.round(p.uptime_hours*10)/10)+' h'}));if(p.metrics_at)kv.append(h('dt',{t:'Numbers received'}),h('dd',{t:perthStamp(p.metrics_at)}));
const hv=arr(p.helpers).map(x=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:humanName(x.agent)}),h('small',{c:'mono',t:x.version||'version not reported'})),h('span',{c:'rt'},stDot(x.observed==='ok'?'ok':x.observed==='fail'?'bad':'warn',x.observed==='ok'?'OK':x.observed==='fail'?'Failed':'Check'))));
return[card('PC health',minAgeIso(p.last_seen_at),[h('div',{c:'ah'},h('b',{t:arr(p.hosts).join(', ')||'PC'}),stDot(st,st==='ok'?'Checking in':st==='bad'?(p.level==='bad'&&p.observed!=='fail'?'Disk very low':'Reported a failure'):'Needs a look')),kv,h('h3',{t:'Helper versions',style:'margin:12px 0 6px'}),listOf(hv,'No helpers report a version.'),nr.length?h('p',{c:'sm',t:'Not reported yet: '+nr.join(', ')+'. The PC sender has not reported these recently.',style:'margin-top:8px'}):null])]}
const minAgeIso=iso=>iso?ageOf(iso,serverTime):9999;
/* ===== F67/F72: capability map and acting buttons (separate functions; they only create a Paperclip task) ===== */
const ACTED={};
function actsOn(id){return !!(D&&D.actions_enabled&&((D.needs_you&&arr(D.needs_you.items)).some(x=>x&&x.id===id)||(String(id).startsWith('cap-')&&arr(D.capabilities&&D.capabilities.items).some(c=>'cap-'+c.id===id))))}
async function actPost(id,verb,msg,btns){const key=id+'|'+verb;if(ACTED[key])return;
ACTED[key]='pending';btns.forEach(b=>{b.disabled=true});msg.textContent='Creating a task…';
try{const r=await fetch('/hub-api/action',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-hub-action':'1'},body:JSON.stringify({item_id:id,verb})}),j=await r.json().catch(()=>({}));
if(r.ok&&j.ok&&j.task){ACTED[key]='confirmed';msg.textContent=j.duplicate?'A task for this was already created in the last hour.':'Task created ('+j.task+').'}
else if(j.may_have_been_created||!j.error){ACTED[key]='uncertain';msg.textContent='Task creation is unconfirmed. Check Paperclip before retrying.'}
else{delete ACTED[key];msg.textContent=j.error==='actions_disabled'?'Buttons are switched off.':j.error==='rate_limited'?'Too many tasks this hour. Try later.':j.error==='estop_active'?'ESTOP is on: no task created.':'Could not create the task ('+j.error+').';btns.forEach((b,k)=>{b.disabled=!!ACTED[id+'|'+(k?'investigate':'retry')]})}}
catch{ACTED[key]='uncertain';msg.textContent='Task creation is unconfirmed. Check Paperclip before retrying.'}}
function actBar(id){if(!actsOn(id))return null;const msg=h('small',{c:'act-msg','aria-live':'polite'}),btns=[['retry','Ask an agent to retry'],['investigate','Ask an agent to investigate']].map(v=>h('button',{c:'act-btn',type:'button',disabled:ACTED[id+'|'+v[0]]?true:null,t:v[1]})),bar=h('div',{c:'act-bar'},...btns,msg);
btns.forEach((b,k)=>b.addEventListener('click',e=>{e.stopPropagation();actPost(id,k?'investigate':'retry',msg,btns)}));return bar}
function withActs(node,id){const bar=actBar(id);return bar?h('div',{c:'act-wrap'},node,bar):node}
function caps(){if(!D)return loading();const m=D.capabilities&&typeof D.capabilities==='object'?D.capabilities:null;
if(!m)return[h('div',{c:'card'},h('p',{c:'empty',t:'Capability map unavailable: this summary has no capabilities.'}))];
const out=[h('p',{c:'sm',t:m.pc_asleep?(m.pc_known?'The PC looks asleep or off: PC agents are marked unavailable.':'No PC check-in is reported: PC agents are marked unavailable.'):'The PC is awake. Each row shows the first agent that can do it now.'})];
arr(m.items).forEach(c=>{const id='cap-'+c.id,rows=arr(c.agents).map(a=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:humanName(a.agent)}),h('small',{t:a.reason+(a.pc?' · runs on the PC':'')})),h('span',{c:'rt'},stDot(a.available?'ok':'warn',a.available?'Available':'Unavailable'))));
out.push(card(c.label,0,[h('div',{c:'ah'},h('b',{t:c.route_to?'Route to: '+humanName(c.route_to):'Route to: nobody available now'}),stDot(c.available?'ok':'bad',c.available?'Available':'Unavailable')),listOf(rows),actBar(id)]))});
return out}
function hostmap(){if(!D)return loading();const m=D.system_map&&typeof D.system_map==='object'?D.system_map:null;
if(!m)return[h('div',{c:'card'},h('p',{c:'empty',t:'System map unavailable: this summary has no registry map.'}))];
const cls={ok:['ok','OK'],warn:['warn','Attention'],bad:['bad','Fault'],off:['off','No data']};
const out=['Cloud','PC','VM','Unplaced'].map(g=>{const es2=arr(m[g]);return card(g+' · '+es2.length,0,listOf(es2.map(e=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:e.name}),h('small',{t:e.kind+' · '+e.detail})),h('span',{c:'rt'},stDot((cls[e.status]||cls.off)[0],(cls[e.status]||cls.off)[1])))),g==='Unplaced'?'Everything registered has a host.':'Nothing registered here.'))});
return[h('p',{c:'sm',t:'Every registered agent and service, placed by the host its check-in reports. Unplaced means no host is reported yet.'}),...out]}
/* ===== F96: dependency watch (text only, built with h()) ===== */
function deps(){if(!D)return loading();const w=D.dependency_watch&&typeof D.dependency_watch==='object'?D.dependency_watch:null;
if(!w)return[h('div',{c:'card'},h('p',{c:'empty',t:'Dependency watch unavailable: this summary has no dependency block.'}))];
const ic={none:['ok','Operational'],minor:['warn','Minor issue'],major:['bad','Major outage'],critical:['bad','Critical outage'],unknown:['off','Not checked yet']};
const pr=arr(w.providers).map(p=>{const i=ic[p.indicator]||ic.unknown;return h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:p.name}),h('small',{t:(p.checked_at?'Checked '+perthStamp(p.checked_at):'Not checked yet')+(p.error?' · last read failed ('+p.error+'), showing the previous status':'')})),h('span',{c:'rt'},stDot(i[0],i[1])))});
const vr=arr(w.versions).map(v=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:v.package}),h('small',{c:'mono',t:(v.current?'Latest '+v.current+(v.previous?' (was '+v.previous+(v.changed_at?', changed '+perthStamp(v.changed_at):'')+')':''):'Not read yet')+(v.checked_at?' · checked '+perthStamp(v.checked_at):'')+(v.error?' · last read failed ('+v.error+')'+(v.current?', showing the previous version':''):'')})),h('span',{c:'rt'},v.error?stDot('warn','Read failed'):v.changed_at?stDot('warn','Changed'):stDot(v.current?'ok':'off',v.current?'Steady':'No data'))));
const ch=arr(w.changes).map(c=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:c.package+' '+c.from+' to '+c.to}),h('small',{t:perthStamp(c.at)})),h('span',{c:'rt'},c.major?stDot('warn','Major'):stDot('off','Update'))));
return[h('p',{c:'sm',t:'Public status pages and the npm registry, read once an hour. A major or critical outage alerts once; a major version change goes in the daily digest.'}),
card('Outside services · '+pr.length,w.checked_at?minAgeIso(w.checked_at):0,listOf(pr,'No services watched.')),
card('Tool versions',w.checked_at?minAgeIso(w.checked_at):0,listOf(vr,'No packages watched.')),
card('Recent changes · '+ch.length,0,listOf(ch,'No version changes seen yet.'))]}
/* ===== Ledger (read-only; text only, built with h(); every string goes in with textContent) ===== */
let ledgerFeed=null,ledgerPending=false,ledgerError=false;
async function refreshLedger(){
  if(ledgerPending)return;
  ledgerPending=true;
  try{
    const r=await fetch('/hub-api/ledger',{credentials:'same-origin',cache:'no-store'});
    if(!r.ok)throw new Error('HTTP '+r.status);
    ledgerFeed=await r.json();ledgerError=false;
  }catch{ledgerError=true}
  finally{ledgerPending=false;if(S.view==='ledger'){if(ov.hidden)render();else refreshUnderOverlay=true}}
}
function ledger(){
  if(ledgerError&&!ledgerFeed)return[h('div',{c:'card'},h('p',{c:'empty',t:'The ledger could not be loaded. Pull to refresh to try again.'}))];
  if(!ledgerFeed)return loading();
  const f=ledgerFeed;
  if(f.state==='not_published')return[h('div',{c:'card'},h('p',{c:'empty',t:f.message||'Ledger not reachable yet'}))];
  if(f.state!=='ok'||!f.data)return[h('div',{c:'card'},h('p',{c:'empty',t:f.message||'The ledger could not be read.'}))];
  const d=f.data,c=d.counts||{},ag=arr(d.agents),un=arr(d.unregistered),rc=arr(d.recent),quiet=ag.filter(a=>a.quiet);
  const out=[h('p',{c:'sm',t:(d.generatedAt?'Generated '+perthStamp(d.generatedAt):'Generation time unknown')+(f.stale?' · showing the last good copy, GitHub could not be reached':'')})];
  out.push(card('Work counts',0,listOf([['Total',c.total],['Pull requests',c.pr],['Pushes',c.push],['Backups',c.backup],['Edits',c.edit],['Tasks',c.task]].map(k=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:k[0]})),h('span',{c:'rt'},h('b',{t:String(k[1]==null?0:k[1])})))))));
  if(un.length)out.push(card('Unregistered agents · '+un.length,0,[h('div',{c:'note'},ico('lock'),h('span',{t:'These names did work but are not in the registry: '+un.join(', ')})),listOf(un.map(u=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:u})),h('span',{c:'rt'},stDot('warn','Unregistered')))))]));
  out.push(card('Agents · '+ag.length+(quiet.length?' · '+quiet.length+' quiet 7 d':''),0,listOf(ag.map(a=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:a.id}),h('small',{t:a.status+' · last work '+(a.lastWork?perthStamp(a.lastWork):'never')+' · 7 d: '+a.n7+' · 30 d: '+a.n30})),h('span',{c:'rt'},a.quiet?stDot('warn','No work in 7 d'):stDot('ok','Active')))),'No agents in the ledger.')));
  out.push(card('Recent work · '+rc.length,0,listOf(rc.map(r=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:r.title}),h('small',{t:perthStamp(r.date)+' · '+r.agent+(r.where?' · '+r.where:'')}),r.ref?(r.refUrl&&/^https:/.test(r.refUrl)?h('a',{href:r.refUrl,target:'_blank',rel:'noopener noreferrer',style:'display:inline-flex;align-items:center;min-height:44px;word-break:break-all',t:r.ref}):h('small',{c:'mono',t:r.ref})):null))),'No recent work recorded.')));
  return out}
/* ===== hub v3 (JOSA-942): rules check, docs, threads, weekly review ===== */
let X=null;
const CK={pass:['ok','OK'],fail:['bad','Fails'],stale:['stale','Stale'],none:['off','No result'],na:['off','n/a']};
const ckw=v=>(CK[v]||CK.none)[1];
const durOf=iso=>{if(!iso)return 'unknown';const m=Math.max(0,Math.round((heartbeatNow()-Date.parse(iso))/6e4));return ago(m).replace(' ago','')};
const badRow=a=>!a.present||a.current==='fail'||a.working==='fail'||a.consistent==='fail';
function build3(x){X=x;const r=x.rules;
if(r)r.families.forEach(f=>f.files.forEach(file=>{const id='rf-'+slug(file.path),bad=file.agents.filter(badRow),facts=[['Family',f.label],['Source version',file.sha||'not in GitHub (reported by agents only)'],['Held by',file.holders+' of '+file.agents.length+' reporting agents']];
file.agents.forEach(a=>facts.push([humanName(a.agent),(a.present?'present':'MISSING')+' · current: '+ckw(a.current)+' · working: '+ckw(a.working)+' · consistent: '+ckw(a.consistent)+(a.differs_since?' · differing for '+durOf(a.differs_since):'')+(a.repair?' · repair under way ('+a.repair+')':'')]));
add(id,{title:file.path,kind:'Rules file · '+f.label,status:bad.length?'warn':'ok',age:ageOf(r.as_of,serverTime),link:L.rules,facts,kw:f.label,nx:bad.length?'Re-sync the listed agents from ai-rules (deploy with a backup and a one-step undo).':'No action needed.'})}));
const dc=x.docs;
if(dc)dc.shelves.forEach(s=>s.docs.forEach(d=>add('doc-'+slug(d.id),{title:d.title,kind:'Doc · '+s.label,status:d.state==='overdue'?'bad':d.state==='due_soon'||d.behind_source?'warn':'ok',task:d.state==='ok'&&!d.behind_source?'done':'agent',age:ageOf(dc.as_of,serverTime),link:d.link?[s.label,d.link]:L.edge,facts:[['Shelf',s.label],['Owner',humanName(d.owner)],['Last verified',d.last_verified||'never'],['Review by',d.review_by+' ('+(d.days_to_review<0?Math.abs(d.days_to_review)+' days overdue':d.days_to_review+' days left')+')'],['Source',d.source_path?d.source_path+(d.behind_source?' (source has changed since this was generated)':''):'not generated from GitHub']],kw:s.label+' '+d.owner,nx:d.state==='overdue'?'Verify it, then update last-verified and review-by. One Paperclip task covers all overdue docs.':d.behind_source?'Regenerate from the GitHub source.':'No action needed.'})));}
const nc3=(t,w)=>card(t,'nc',h('div',{c:'nc'},h('div',{c:'note'},ico('lock'),h('span',{t:'Not connected yet'})),h('p',{c:'sm',t:'Will show: '+w,style:'margin:8px 0'})));
const worst=file=>{const b=file.agents.filter(badRow).length;return b?sg('warn'):file.agents.length?sg('ok','done'):sg('off')};
function rulescheck(){if(!X)return loading();const r=X.rules;if(!r)return[h('div',{c:'card'},h('p',{c:'empty',t:'Rules check unavailable ('+(X.rules_error||'no data')+').'}))];
const out=[],s=r.source;
out.push(h('div',{c:'stat-row'},h('div',{c:'stat'},h('span',{c:'n',t:r.totals.files}),h('span',{c:'sm',t:'files tracked'})),h('div',{c:'stat'},h('span',{c:'n',t:r.totals.agents}),h('span',{c:'sm',t:'agents reporting'})),h('div',{c:'stat'},h('span',{c:'n',t:r.totals.problems}),h('span',{c:'sm',t:'to fix'})),h('div',{c:'stat'},h('span',{c:'n',t:s.version||'—'}),h('span',{c:'sm',t:'source version'}))));
out.push(card('Source (GitHub ai-rules)',s.fetched_at?ageOf(s.fetched_at,serverTime):null,h('div',{c:'note'},ico(s.state==='ok'?'ok':'lock'),h('span',{t:s.state==='waiting'?'Waiting for source: the read-only GitHub token is not on Cloudflare yet, so file lists and fingerprints are not pulled.':s.state==='error'?'Last pull failed ('+(s.error||'unknown')+'). Showing the previous copy.':'Pulled from GitHub'+(s.truncated?' (tree truncated: some files not listed)':'')+'.'}))));
const dr=D&&D.docs_register;if(dr){const drSt=dr.light==='red'?'bad':dr.light==='amber'?'warn':dr.light==='green'?'ok':'off';out.push(card('Docs register',dr.state==='not_connected'||!dr.last_seen_at?'nc':ageOf(dr.last_seen_at,serverTime),dr.state==='not_connected'?h('div',{c:'note'},ico('lock'),h('span',{t:'Not connected yet'})):[h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:dr.summary}),h('small',{t:(dr.as_of?'As of '+dr.as_of:'No readable date')+(dr.areas!==null?' · '+dr.areas+' areas':'')+(dr.version?' · version '+dr.version:'')})),h('span',{c:'rt'},sg(drSt)))]))}
out.push(h('p',{c:'sm',t:'Four checks per file per agent: present, current (fingerprint matches GitHub), working (daily guard self-test), consistent (weekly contradiction read). Tap a file for the per-agent detail.'}));
r.families.forEach(f=>{if(f.manual){out.push(card(f.label+' (manual tick)',null,listOf((f.items||[]).map(i=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:i.label}),h('small',{t:i.ticked_at?'Ticked '+perthStamp(i.ticked_at):'Not ticked yet'})),h('span',{c:'rt'},i.ticked_at?sg('ok','done'):sg('need','you')))),'Nothing to tick yet. Add an item with POST /api/rules-manual.')));return}
const shown=f.files.slice(0,60);out.push(card(f.label+(f.problems?' · '+f.problems+' to fix':''),r.as_of?ageOf(r.as_of,serverTime):null,[listOf(shown.map(file=>row('rf-'+slug(file.path),file.path,file.holders+' of '+file.agents.length+' agents'+(file.sha?' · '+file.sha:''),worst(file))),s.state==='waiting'?'Waiting for source.':'No files in this family yet.'),f.files.length>shown.length?h('p',{c:'sm',t:'+'+(f.files.length-shown.length)+' more files not shown.',style:'margin-top:8px'}):null]))});
return out}
function docs(){if(!X)return loading();const d=X.docs;if(!d)return[h('div',{c:'card'},h('p',{c:'empty',t:'Docs unavailable ('+(X.docs_error||'no data')+').'}))];
const out=[h('div',{c:'stat-row'},h('div',{c:'stat'},h('span',{c:'n',t:d.total}),h('span',{c:'sm',t:'documents'})),h('div',{c:'stat'},h('span',{c:'n',t:d.overdue}),h('span',{c:'sm',t:'overdue'})),h('div',{c:'stat'},h('span',{c:'n',t:d.due_soon}),h('span',{c:'sm',t:'due in 14 days'})))];
out.push(h('p',{c:'sm',t:'Six shelves. Each document has an owner, a last-verified date and a review-by date. Overdue documents open one Paperclip task (never a second while it is open).'}));
const g=[];d.shelves.forEach(s=>g.push(card(s.label+' · '+s.count,d.as_of?ageOf(d.as_of,serverTime):null,[h('p',{c:'sm',t:s.what,style:'margin-bottom:8px'}),listOf(s.docs.slice(0,40).map(x=>row('doc-'+slug(x.id),x.title,humanName(x.owner)+' · review by '+x.review_by,G('doc-'+slug(x.id)))),'No documents registered yet. Add with POST /api/docs.')])));out.push(mcols(g));return out}
function threads(){if(!X)return loading();const t=X.threads,out=[];
if(t.known===false)return[h('div',{c:'card'},h('p',{c:'empty',t:'Open threads: not known. The Paperclip list could not be read.'}))];
out.push(card('Open threads · '+t.total,D&&D.tiles.paperclip?D.tiles.paperclip.as_of&&ageOf(D.tiles.paperclip.as_of,serverTime):null,[listOf(t.items.map(i=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:i.title}),h('small',{t:'Owner: '+(i.owner?humanName(i.owner):'Not reported')+(i.updated_at?' · updated '+perthStamp(i.updated_at):'')})),h('span',{c:'rt'},sg(i.status==='blocked'?'bad':taskColor(taskState(i.status)),taskState(i.status))))),'No open threads.'),t.owners_connected?null:h('p',{c:'sm',t:'Owners: Not connected yet (Paperclip list does not carry them here).',style:'margin-top:8px'})]));
return out}
function review(){if(!X)return loading();const v=X.review;if(!v)return[h('div',{c:'card'},h('p',{c:'empty',t:'Review unavailable.'}))];
const nc=X.not_connected||{};
return[card('This week · '+(v.headline==='ok'?'all clear':'needs attention'),ageOf(v.as_of,serverTime),listOf(v.lines.map(l=>h('div',{c:'row'},h('span',{c:'rm'},h('b',{t:l.area}),h('small',{t:l.text})),h('span',{c:'rt'},sg(l.status)))))),
D&&D.prompts?promptsCard():nc3('Pending prompts',(nc.pending_prompts||{}).will_show||'Prompts waiting on you.')]}
let talkFeed=null,talkPending=false,talkError=false;
async function refreshTalk(){
  if(talkPending)return;
  talkPending=true;
  try{
    const r=await fetch('/hub-api/agent-talk',{credentials:'same-origin',cache:'no-store'});
    if(!r.ok){
      const failure=await r.json().catch(()=>null);
      talkFeed=null;talkError=failure&&failure.error==='${PAPERCLIP_AUTH_ERROR}'?'paperclipKeyRejected':true;
    }else{talkFeed=await r.json();talkError=false}
  }catch{talkFeed=null;talkError=true}
  finally{talkPending=false;if(S.view==='talk'){if(ov.hidden)render();else refreshUnderOverlay=true}}
}
function talk(){
  if(talkError==='paperclipKeyRejected')return[card('Recent comments',null,sg('bad','paperclipKeyRejected'),'paperclip-rejected')];
  if(talkError)return[h('p',{c:'empty',t:'Paperclip comments are unavailable.'})];
  if(!talkFeed)return loading();
  const {comments,withheld,unavailable}=talkFeed;
  const summary=comments.length+' shown · '+withheld+' withheld'+(unavailable?' · '+unavailable+' tasks unavailable':'');
  return[card('Recent comments',0,[
    h('p',{c:'sm',t:summary}),
    comments.length?h('ul',{c:'list'},comments.map(c=>h('li',{},
      h('a',{href:'https://paperclip.joshsimpson.me/JOSA/issues/'+c.issue,target:'_blank',rel:'noopener noreferrer',style:'display:inline-flex;align-items:center;min-height:44px',t:c.issue}),
      h('time',{datetime:c.createdAt,c:'sm',t:' · '+perthStamp(c.createdAt)}),
      h('p',{t:c.text})))):h('p',{c:'empty',t:'No recent comments to show.'})
  ])];
}
const VIEWS={today,plan,tasks,agents,connections:conns,rules,rulescheck,docs,threads,review,money,backups,structure,mail,talk,decide,pctile:pcTile,hostmap,caps,ledger,deps,more};
const TT=v=>(V.find(x=>x[0]===v)||['','More'])[1];
/* ===== chrome ===== */
function backupWarn(){const scheduled=D?.nightly_backup&&nightlyBackupState(D.nightly_backup,heartbeatNow());return scheduled==='missed'?'Paperclip missed its nightly backup.':scheduled==='suspect'?'Paperclip backup needs checking.':scheduled==='unknown'?'Paperclip backup status is unknown.':''}
function chrome(){const n=D?summaryProblemCount(needsList().length,D.switchboard_watchdog)+Number(!!backupWarn()):0,hl=D?health():{c:{bad:0,warn:0,stale:0},p:0},cur=S.view,dk=document.documentElement.dataset.theme==='dark';
$('#side').replaceChildren(h('div',{c:'brand'},h('span',{c:'mark',t:'H'}),'Hub'),h('nav',{'aria-label':'Sections'},V.map(v=>h('a',{c:'nv',href:'#'+v[0],'aria-current':cur===v[0]?'page':null},ico(v[2]),v[1],v[0]==='today'&&n?h('span',{c:'bdg',t:n}):null))),h('div',{c:'foot'},D&&R.estop?G('estop'):null,h('div',{t:'Signed in as '+(document.body.dataset.who||'unknown'),style:'margin-top:6px'})));
$('#topbar').replaceChildren(h('h1',{t:TT(cur)}),h('span',{c:'sp'}),
h('a',{c:'pill need',href:'#today','aria-label':n+' items need you'},h('i'),h('span',{c:'n',t:n}),h('span',{t:'need you'})),
h('button',{c:'pill',type:'button','data-go':'connections','aria-label':'System health '+hl.p+' percent'},dot(hl.c.bad?'bad':hl.c.warn||hl.c.stale||!hl.n?'warn':'ok'),h('span',{c:'n',t:hl.p+'%'}),h('span',{c:'hx',t:'healthy'})),
h('button',{c:'ib',type:'button','data-pal':'1','aria-label':'Search everything'},ico('search'),h('kbd',{t:(/Mac|iP/.test(navigator.platform)?'⌘':'Ctrl ')+'K'})),
h('button',{c:'ib',type:'button','data-emerg':'1','aria-label':'Offline emergency card'},ico('life')),
h('button',{c:'ib',type:'button','data-theme-t':'1','aria-label':'Switch to '+(dk?'light':'dark')+' theme'},ico(dk?'sun':'moon')));
$('#tabs').replaceChildren(...[['today','Today','cal'],['tasks','Tasks','check'],['agents','Agents','bot'],['connections','Connections','plug'],['more','More','more']].map(t=>h('a',{href:'#'+t[0],'aria-current':(cur===t[0]||(t[0]==='more'&&!['today','tasks','agents','connections'].includes(cur)))?'page':null},ico(t[2]),t[1])))}
const laneBar=()=>h('div',{c:'chips',role:'group','aria-label':'Lane'},['all','Personal','Work','Projects','System'].map(l=>h('button',{c:'chip',type:'button','data-lane':l,'aria-pressed':String(S.lane===l),t:l==='all'?'All lanes':l})));
function sumInfo(){
const backupWarning=backupWarn();
const n=D?summaryProblemCount(needsList().length,D.switchboard_watchdog)+Number(!!backupWarning):0,tot=D?agentIds().length+connIds().length:0,lm=Math.floor((Date.now()-Tref)/6e4);
const status=summarySentence({loaded:!!D,error:ERR,problems:n,total:tot,lastMin:lm});
return{text:[backupWarning,status].filter(Boolean).join(' '),cls:!D?'':n?'bad':ERR||!tot?'warn':'ok'}}
function metaBar(){const si=sumInfo(),sm=$('#sum');if(sm){sm.className='sum '+si.cls;sm.textContent=si.text}$('#meta').replaceChildren(h('span',{c:'tag',t:'Live · read-only'}),h('button',{c:'rf',type:'button','data-rf':'1','aria-label':'Refresh now','aria-busy':BUSY?'true':null},ico('refresh'),BUSY?'Refreshing…':D?'Refreshed '+hm(serverTime):'Not loaded'),h('span',{id:'nxt'}),...(ERR?[h('span',{c:'err',t:'Could not refresh ('+ERR+'). Showing the last data. Missed heartbeats are marked in red.'})]:[]))}
const AT=['data-d','data-go','data-tf','data-lane','data-pal','data-emerg','data-theme-t'];
function render(){const ae=document.activeElement,fk=ae&&ae.closest&&ae.closest('['+AT.join('],[')+']'),at=fk&&AT.find(a=>fk.hasAttribute(a)),sel=at&&ov.hidden?'['+at+'="'+fk.getAttribute(at)+'"]':'',y=scrollY,pv=S.view,pt=(document.querySelector('.tpin')||{}).scrollTop||0;
chrome();$('#view').replaceChildren(h('div',{c:'vh'},h('h1',{t:TT(S.view),style:'font-size:26px;font-weight:600;letter-spacing:-.02em'}),h('p',{t:sub1[S.view]})),laneBar(),...VIEWS[S.view]());applyFilter();
document.title=TT(S.view)+' · Josh’s hub';if(sel){const e=document.querySelector(sel);e&&e.focus({preventScroll:true})}scrollTo(0,y);if(pt&&S.view===pv){const tp=document.querySelector('.tpin');if(tp)tp.scrollTop=pt}}
function applyFilter(){const q=(S.q||'').trim(),v=$('#view'),n=$('#qn'),old=v.querySelector('#nm');if(old)old.remove();v.classList.toggle('q',!!q);
const it='.row,.node,.stat,.more-i,.pc,.mx tbody tr,details li',all=[...v.querySelectorAll(it+',.card')];all.forEach(e=>{e.hidden=false});
if(!q){if(n)n.textContent='';return}
let shown=0;
v.querySelectorAll(it).forEach(e=>{const m=matchesQuery(e.textContent,q);e.hidden=!m;if(m)shown++});
v.querySelectorAll('.card').forEach(c=>{const t=c.querySelector('h2'),own=c.querySelectorAll(it);
if(own.length){if(t&&matchesQuery(t.textContent,q)){own.forEach(e=>{e.hidden=false});shown+=0}
const any=[...own].some(e=>!e.hidden);c.hidden=!any&&!(t&&matchesQuery(t.textContent,q))}
else{const m=matchesQuery(c.textContent,q);c.hidden=!m;if(m)shown++}});
if(n)n.textContent=shown?shown+(shown===1?' match':' matches'):'No matches';
if(!shown)v.append(h('p',{c:'nomatch',id:'nm',t:'Nothing on this page matches “'+q+'”.'}))}
function nav(v){if(!Object.hasOwn(VIEWS,v))v='today';S.view=v;if(v==='talk')refreshTalk();if(v==='ledger')refreshLedger();if(v==='today')refreshCatalogue();if(location.hash!=='#'+v)history.replaceState(null,'','#'+v);render();scrollTo(0,0)}
/* ===== overlay ===== */
let stack=[],last=null,refreshUnderOverlay=false,searchCtrl=null;const ov=$('#ov'),dlg=ov.querySelector('.dlg');
function show(nodes,cls){if(ov.hidden){last=document.activeElement;ov.hidden=false;$('#app').inert=true;$('#tabs').inert=true;document.body.classList.add('ovo');history.pushState({ov:1},'',location.href)}dlg.className='dlg'+(cls?' '+cls:'');dlg.replaceChildren(...nodes)}
function closeOv(pop){if(ov.hidden)return;searchCtrl?.abort();searchCtrl=null;ov.hidden=true;stack=[];$('#app').inert=false;$('#tabs').inert=false;document.body.classList.remove('ovo');if(!pop&&history.state&&history.state.ov)history.back();const sel=last&&last.isConnected?last:null;if(sel)sel.focus({preventScroll:true});else $('#view').focus({preventScroll:true});if(refreshUnderOverlay){refreshUnderOverlay=false;render()}}
const chip=id=>R[id]?h('button',{c:'pc',type:'button','data-d':id,t:R[id].title}):h('span',{c:'pc',t:id});
const heartbeatDetail=o=>heartbeatFault(o)?'Fault: no recent heartbeat':'Received within the expected window';
const nextAction=o=>o.heartbeat&&es(o)==='ok'?'No action needed.':o.nx||'No action needed.';
function refreshHeartbeatView(){
  if(ov.hidden){render();return}
  refreshUnderOverlay=true;
  const o=R[stack.at(-1)],detail=dlg.querySelector('[data-heartbeat-detail]');
  if(!detail){
    dlg.querySelectorAll('[data-hit-status]').forEach(chip=>{
      const item=R[chip.getAttribute('data-hit-status')];
      chip.replaceChildren(item?gl(item):sg('bad','agent','Item unavailable'));
    });
    return;
  }
  dlg.querySelector('[data-detail-status]').replaceChildren(o?gl(o):sg('bad','agent','Fault: no heartbeat data'));
  detail.textContent=o?heartbeatDetail(o):'Fault: no heartbeat data';
  if(o)dlg.querySelector('[data-heartbeat-seen]').textContent=o.seen?perthStamp(o.seen):'Never reported';
  dlg.querySelector('[data-next-action]').textContent=o?nextAction(o):'Check the service or its check-in job.';
}
function openD(id){const o=R[id];if(!o)return;stack.push(id);
const dl=h('dl',{c:'facts'}),f=(k,v)=>dl.append(h('div',{},h('dt',{t:k}),h('dd',{},v)));
f('Lane',o.lane);if(o.heartbeat){f('Check-in',h('span',{'data-heartbeat-detail':'',t:heartbeatDetail(o)}));f('Last check-in',h('span',{'data-heartbeat-seen':'',t:o.seen?perthStamp(o.seen):'Never reported'}))}o.facts.forEach(([k,v])=>f(k,String(v)));
const body=h('div',{c:'db',tabindex:'0','aria-label':o.title+' details'},dl,h('section',{},h('h3',{t:'Suggested next action'}),h('p',{'data-next-action':'',t:nextAction(o)})));
const hd=h('div',{c:'dh'},stack.length>1&&h('button',{c:'ib',type:'button','data-back':'1','aria-label':'Back'},ico('back')),h('div',{c:'tt'},h('div',{c:'ey',t:o.kind||''}),h('h2',{id:'dt',t:o.title}),h('div',{c:'meta2'},h('span',{'data-detail-status':''},gl(o)),!o.heartbeat&&asof(o.age))),h('button',{c:'ib',type:'button','data-close':'1','aria-label':'Close'},ico('x')));
const ft=h('div',{c:'df'},h('small',{t:'Read-only · live'}),h('a',{c:'btn',href:o.link[1],target:'_blank',rel:'noopener noreferrer'},'Open in '+o.link[0],ico('ext')));
dlg.removeAttribute('aria-label');dlg.setAttribute('aria-labelledby','dt');show([h('div',{c:'grab','aria-hidden':'true'}),hd,body,ft]);dlg.focus({preventScroll:true})}
function openEmerg(){const hd=h('div',{c:'dh'},h('div',{c:'tt'},h('div',{c:'ey',t:'Offline emergency card'}),h('h2',{id:'dt',t:EMERGENCY.title}),h('div',{c:'meta2'},h('span',{c:'tag',t:'Static text · works offline'}))),h('button',{c:'ib',type:'button','data-close':'1','aria-label':'Close'},ico('x')));
const body=h('div',{c:'db emg',tabindex:'0','aria-label':'Emergency steps'},h('ol',{},EMERGENCY.steps.map(s=>h('li',{},h('span',{},h('b',{t:s[0]}),h('span',{c:'sm',t:s[1]}))))),h('p',{c:'sm',t:EMERGENCY.foot}));
const ft=h('div',{c:'df'},h('small',{t:'Read-only'}),h('a',{c:'btn',href:'/health',target:'_blank',rel:'noopener noreferrer'},'Open hub status',ico('ext')));
dlg.removeAttribute('aria-label');dlg.setAttribute('aria-labelledby','dt');show([h('div',{c:'grab','aria-hidden':'true'}),hd,body,ft]);dlg.focus({preventScroll:true})}
function openPal(){const inp=h('input',{type:'text',placeholder:'Find a Hub item or search connected sources','aria-label':'Search everything',role:'combobox','aria-expanded':'true','aria-controls':'pl',autocomplete:'off',autocapitalize:'off',spellcheck:'false'}),pl=h('div',{c:'pl',id:'pl',role:'listbox'}),results=h('div',{c:'pl','aria-live':'polite'}),search=h('button',{c:'btn',type:'button',t:'Search sources'});let sel=0,res=[];
const names={clinical_rag:'Library',drive:'Drive',notion:'Notion',mail_personal:'Mail'};
const find=async()=>{const query=inp.value.trim();if(!query)return;searchCtrl?.abort();const ctrl=new AbortController();searchCtrl=ctrl;results.replaceChildren(h('p',{c:'empty',t:'Searching…'}));
try{const response=await fetch('/hub-api/search',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json'},body:JSON.stringify({query}),signal:ctrl.signal});
if(!response.ok)throw new Error('search');const data=await response.json();if(ctrl.signal.aborted||!results.isConnected)return;
if(data.estop){results.replaceChildren(h('p',{c:'empty',t:'Search paused by ESTOP.'}));return}
results.replaceChildren(...Object.entries(data.sources).map(([id,source])=>h('section',{},h('h3',{t:names[id]}),source.note&&h('p',{c:'sm',t:source.note}),
source.status!=='ok'?h('p',{c:'empty',t:CAP(source.status)}):source.items.length?source.items.map(item=>{
const title=item.subject||item.title;return h('div',{c:'po'},h('span',{c:'rm'},item.link?h('a',{href:item.link,target:'_blank',rel:'noopener noreferrer',t:title}):h('b',{t:title}),item.date&&h('small',{t:item.date})))
}):h('p',{c:'empty',t:'No matches'}))));
}catch(e){if(!ctrl.signal.aborted&&results.isConnected)results.replaceChildren(h('p',{c:'empty',t:'Search unavailable.'}))}};
search.addEventListener('click',find);
const idx=[...V.map(v=>({v:v[0],t:v[1],k:'Go to section',l:'',x:sub1[v[0]]})),...Object.values(R).map(o=>({id:o.id,t:o.title,k:o.kind,l:o.lane,x:o.kw}))];
const draw=()=>{const q=inp.value.toLowerCase().split(/\s+/).filter(Boolean);res=idx.filter(e=>q.every(w=>(e.t+' '+e.k+' '+e.l+' '+(e.x||'')).toLowerCase().includes(w))).slice(0,q.length?40:12);sel=Math.min(sel,Math.max(res.length-1,0));
pl.replaceChildren(...(res.length?res.map((e,i)=>h('button',{c:'po',type:'button',role:'option',id:'po'+i,'aria-selected':String(i===sel),'data-i':i},h('span',{c:'rm'},h('b',{t:e.t}),h('span',{c:'k',t:e.k+(e.l?' · '+e.l:'')})),e.id?h('span',{'data-hit-status':e.id},G(e.id)):ico('chev'))):[h('p',{c:'empty',t:'No matches'})]));inp.setAttribute('aria-activedescendant',res.length?'po'+sel:'');const s=pl.children[sel];s&&s.scrollIntoView&&s.scrollIntoView({block:'nearest'})};
const go=i=>{const e=res[i];if(!e)return;if(e.v){closeOv(true);nav(e.v)}else{stack=[];openD(e.id)}};
inp.addEventListener('input',()=>{searchCtrl?.abort();searchCtrl=null;results.replaceChildren();sel=0;draw()});
inp.addEventListener('keydown',e=>{if(e.key==='ArrowDown'){sel=Math.min(sel+1,res.length-1);draw();e.preventDefault()}else if(e.key==='ArrowUp'){sel=Math.max(sel-1,0);draw();e.preventDefault()}else if(e.key==='Enter'){if(e.shiftKey||!res.length)find();else go(sel);e.preventDefault()}});
pl.addEventListener('click',e=>{const b=e.target.closest('[data-i]');b&&go(+b.dataset.i)});
dlg.removeAttribute('aria-labelledby');dlg.setAttribute('aria-label','Search everything');show([h('div',{c:'pi'},ico('search'),inp,h('button',{c:'ib',type:'button','data-close':'1','aria-label':'Close search'},ico('x'))),search,results,pl],'pal');draw();inp.focus()}
/* ===== events ===== */
document.addEventListener('click',e=>{const t=e.target,c=t.closest('[data-d],[data-go],[data-lane],[data-tf],[data-pal],[data-emerg],[data-theme-t],[data-rf],[data-close],[data-back]');
if(!c){if(t.classList&&t.classList.contains('bd'))closeOv();return}
const D=c.dataset;if(D.close!=null)return closeOv();if(D.back!=null){stack.pop();return openD(stack.pop())}
if(D.d)return openD(D.d);if(D.go){closeOv(true);return nav(D.go)}if(D.lane){S.lane=D.lane;return render()}if(D.tf){S.tf=D.tf;return render()}if(D.pal!=null)return openPal();if(D.emerg!=null)return openEmerg();
if(D.themeT!=null)return setTheme(document.documentElement.dataset.theme==='dark'?'light':'dark');if(D.rf!=null)return refresh(true)});
document.addEventListener('keydown',e=>{if((e.metaKey||e.ctrlKey)&&e.key.toLowerCase()==='k'){e.preventDefault();ov.hidden?openPal():closeOv();return}
if(ov.hidden)return;if(e.key==='Escape'){e.preventDefault();closeOv()}else if(e.key==='Tab'){const f=[...dlg.querySelectorAll('a[href],button:not([disabled]),input:not([disabled]),select:not([disabled]),textarea:not([disabled]),[tabindex="0"]')].filter(x=>x.offsetParent!==null);if(!f.length)return;const a=f[0],z=f[f.length-1],cur=document.activeElement;if(e.shiftKey&&(cur===a||cur===dlg)){z.focus();e.preventDefault()}else if(!e.shiftKey&&cur===z){a.focus();e.preventDefault()}}});
addEventListener('hashchange',()=>{const v=location.hash.slice(1);if(v!==S.view)nav(v)});
const metas=()=>[...document.querySelectorAll('meta[name=theme-color]')];
function applyTheme(t){document.documentElement.dataset.theme=t;applyThemeMeta(t,metas())}
function setTheme(t){applyTheme(t);try{localStorage.setItem('hub-theme',t)}catch(e){}render()}
let th;try{th=localStorage.getItem('hub-theme')}catch(e){}
const mqDark=matchMedia('(prefers-color-scheme:dark)');
applyTheme(th||(mqDark.matches?'dark':'light'));
if(mqDark.addEventListener)mqDark.addEventListener('change',e=>{let st=null;try{st=localStorage.getItem('hub-theme')}catch(x){}if(!st){applyTheme(e.matches?'dark':'light');render()}});
const qf=$('#qf');if(qf)qf.addEventListener('input',()=>{S.q=qf.value;applyFilter()});
addEventListener('popstate',()=>{if(!ov.hidden)closeOv(true)});
const V3V=['rulescheck','docs','threads','review'];
async function getJ(u,ms){const ac=new AbortController(),t=setTimeout(()=>ac.abort(),ms);try{const r=await fetch(u,{credentials:'same-origin',cache:'no-store',headers:{accept:'application/json'},signal:ac.signal});if(!r.ok)throw new Error('HTTP '+r.status);return await r.json()}finally{clearTimeout(t)}}
let catalogueFeed=null,catalogueFetched=0;
async function refreshCatalogue(force){
  if(!force&&Date.now()-catalogueFetched<6e4)return;
  catalogueFetched=Date.now();
  catalogueFeed=await getJ('/hub-api/catalogue',10000).catch(()=>({status:'amber',reason:'unavailable',data:null}));
  if(S.view==='today'){if(ov.hidden)render();else refreshUnderOverlay=true}
}
function catalogueCard(){
  const f=catalogueFeed,d=f&&f.data;
  const labels={missing:'No status yet',unavailable:'Status unavailable',invalid:'Invalid status',stale:'Stale',incomplete:'Awaiting completion',failed:'Run failed',coverage_loss:'Coverage lost',source_errors:'Source errors'};
  const level=f&&f.status==='green'?'ok':f&&f.status==='red'?'bad':'warn';
  const label=!f?'Checking':f.status==='green'?'Healthy':labels[f.reason]||'Status unavailable';
  const info=h('div',{c:'ah'},stDot(level,label),d?h('span',{c:'tag',t:d.mode==='publish'?'Live':'Pilot'}):null);
  const facts=d?[['Edition',d.edition],['Last run',d.runAt&&perthStamp(d.runAt)],['Stage',d.stage+(d.exitCode===null?'':' · exit '+d.exitCode)],['Agents',d.agents],['Suggestions',d.suggestions],['Source errors',d.sourceErrors],['Coverage loss',d.coverageLoss?'Yes':'No']]:[];
  return h('section',{c:'card'},h('div',{c:'hd'},h('h2',{t:'Catalogue'})),info,
    facts.length?h('dl',{c:'kv'},facts.flatMap(([key,value])=>[h('dt',{t:key}),h('dd',{t:value==null?'Unknown':String(value)})])):null);
}
async function refresh(manual){if(S.view==='talk')refreshTalk();if(S.view==='ledger')refreshLedger();if(S.view==='today')refreshCatalogue(manual);if(BUSY)return;BUSY=true;Ttry=Date.now();metaBar();let n3=null;
try{const want3=!X||V3V.includes(S.view)||Date.now()-T3>3e5,p3=want3?getJ('/hub-api/v3',15000).catch(()=>null):Promise.resolve(null),d=await getJ('/hub-api/summary',15000),received=performance.now();n3=await p3;
if(!d||typeof d!=='object'||!d.tiles)throw new Error('bad response');
Tref=Date.now();D=build(d,received);ERR=null;if(n3){X=n3;T3=Date.now()}if(X)build3(X)}
catch(e){ERR=(e&&e.name==='AbortError'?'timed out':String(e&&e.message||e)).slice(0,80)}
BUSY=false;metaBar();refreshHeartbeatView();const lv=$('#live');if(lv)lv.textContent=ERR?'Refresh failed. '+sumInfo().text:'Refreshed at '+hm(serverTime)+'. '+sumInfo().text}
document.addEventListener('visibilitychange',()=>{if(!document.hidden&&Date.now()-Ttry>=Q.refresh_s*1e3)refresh()});
setInterval(()=>{if(document.hidden){const e=$('#nxt');if(e)e.textContent='Auto-refresh paused while this tab is hidden';return}
if(heartbeatNow()>nextDeadline){nextDeadline=nextHeartbeatDeadline();metaBar();refreshHeartbeatView()}
let ns=Q.refresh_s-Math.floor((Date.now()-Ttry)/1e3);if(ns<=0&&!BUSY){refresh();ns=Q.refresh_s}const e=$('#nxt');if(e)e.textContent='Auto-refresh every '+Q.refresh_s+' s · next in '+Math.max(ns,0)+' s'},1000);
let py=null,pd=0;const pt=h('div',{c:'ptr',role:'status'});document.body.append(pt);
addEventListener('touchstart',e=>{py=scrollY<=0&&ov.hidden&&e.touches.length===1?e.touches[0].clientY:null;pd=0},{passive:true});
addEventListener('touchmove',e=>{if(py==null)return;pd=e.touches[0].clientY-py;if(pd>70){pt.textContent='Release to refresh';pt.classList.add('on')}else pt.classList.remove('on')},{passive:true});
addEventListener('touchend',()=>{if(py!=null&&pd>70&&!BUSY)refresh(true);py=null;pd=0;pt.classList.remove('on')},{passive:true});
const topEl=$('#top'),setTopH=()=>document.documentElement.style.setProperty('--toph',topEl.offsetHeight+'px');
setTopH();addEventListener('resize',setTopH);if(window.ResizeObserver)new ResizeObserver(setTopH).observe(topEl);
S.view=Object.hasOwn(VIEWS,location.hash.slice(1))?location.hash.slice(1):'today';metaBar();render();refresh();
if('serviceWorker' in navigator)addEventListener('load',()=>{navigator.serviceWorker.register('/sw.js').catch(()=>{})});
})();
`;
