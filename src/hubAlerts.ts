import { changeAlertSetting, listAlertSettings } from "./alertSettings";
import { verifyOwnerHubAuth } from "./dashboard";
import { csrfProblem } from "./hubActions";
import { jsonResponse, parseBoundedJsonObject } from "./security";
import type { Env } from "./types";

/** The hub's alert settings page. Reading uses the hub's normal sign-in; changing anything needs Josh's own. */
export const ALERTS_PAGE_PATH = "/alerts";
export const ALERTS_API_PATH = "/hub-api/alert-settings";
const NO_STORE = { "cache-control": "no-store" };

export async function handleAlertSettingsRoute(request: Request, env: Env, path: string): Promise<Response> {
  if (path === ALERTS_PAGE_PATH) {
    const page = renderAlertsPage(crypto.randomUUID().replace(/-/g, ""));
    return request.method === "HEAD" ? new Response(null, { headers: page.headers }) : page;
  }
  if (request.method === "POST") {
    const owner = await verifyOwnerHubAuth(request, env);
    if (owner instanceof Response) return owner;
    const bad = csrfProblem(request);
    if (bad) return jsonResponse({ error: bad }, bad === "json_required" ? 415 : 403, NO_STORE);
    try {
      const body = await parseBoundedJsonObject(request, 1024);
      if (!body) throw new Error("invalid_change");
      await changeAlertSetting(env, body);
    } catch (err) {
      const code = err instanceof Error && /^(unknown_alert|alert_locked|end_date_required|end_date_too_far|hold_too_long|invalid_change)$/.test(err.message) ? err.message : null;
      return jsonResponse({ error: code ?? "settings_unavailable" }, code ? 400 : 503, NO_STORE);
    }
  }
  const list = await listAlertSettings(env).catch(() => null);
  return jsonResponse(list ?? { error: "settings_unavailable" }, list ? 200 : 503, NO_STORE);
}

const CSS = `:root{color-scheme:light dark;--bg:light-dark(#eceff3,#0e1217);--card:light-dark(#fff,#171d25);--line:light-dark(#d5dce4,#2b3541);--ink:light-dark(#18202c,#e7ecf2);--mu:light-dark(#566173,#9aa7b6);--accent:light-dark(#7a5f26,#d9b67c);--ok:light-dark(#23704f,#6cc79c);--warn:light-dark(#8f5d0a,#e5b45c)}
*{box-sizing:border-box}body{margin:0;background:var(--bg);color:var(--ink);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;overflow-x:hidden}
main{max-width:860px;margin:0 auto;padding:max(20px,env(safe-area-inset-top)) max(16px,env(safe-area-inset-right)) max(64px,env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left))}
a{color:var(--accent)}main>a{display:inline-flex;align-items:center;min-height:44px}h1{font-size:26px;line-height:1.2;margin:12px 0 6px;letter-spacing:-.02em}h2{font-size:17px;margin:28px 0 8px}p{margin:0}[hidden]{display:none!important}h2+.mu{margin-bottom:8px}.mu{color:var(--mu);font-size:14px}
.list{background:var(--card);border:1px solid var(--line);border-radius:12px;overflow:hidden}
.row{padding:14px 16px;border-top:1px solid var(--line)}.row:first-child{border-top:0}
.name{font-weight:600}.txt{overflow-wrap:anywhere}.state{font-size:14px;margin-top:4px}.state.off{color:var(--warn);font-weight:600}
summary{cursor:pointer;color:var(--accent);font-weight:600;min-height:44px;display:flex;align-items:center;width:max-content}details[open]>.ctl{margin-top:0}
.ctl{display:flex;flex-wrap:wrap;gap:10px 14px;margin-top:10px;align-items:end}
label{display:grid;gap:4px;font-size:13px;color:var(--mu)}
select,input,button{font:inherit;font-size:16px;color:var(--ink);background:var(--bg);border:1px solid var(--line);border-radius:8px;min-height:44px;padding:8px 10px;max-width:100%}
button{cursor:pointer;font-weight:600}:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
#msg{position:sticky;top:0;padding:10px 0;background:var(--bg);font-weight:600;min-height:44px;z-index:1}
@media(max-width:520px){.ctl label,.ctl select,.ctl input,.ctl button{width:100%}}`;

const JS = String.raw`const API='${ALERTS_API_PATH}',$=id=>document.getElementById(id);
const el=(tag,props,...kids)=>{const n=Object.assign(document.createElement(tag),props||{});n.append(...kids.filter(k=>k!=null));return n};
const when=ms=>new Intl.DateTimeFormat('en-AU',{timeZone:'Australia/Perth',weekday:'short',day:'numeric',month:'short',hour:'numeric',minute:'2-digit'}).format(ms);
const day=ms=>new Date(ms+288e5).toISOString().slice(0,10);
const ROUTE={telegram:'Telegram',pushover:'Pushover',both:'Telegram and Pushover',brief:'The 07:30 brief',page:'This page only'};
const HOURS={any:'Any hour',day:'Daytime only (outside quiet hours)'};
const ERR={end_date_required:'Pick a date from tomorrow onwards.',end_date_too_far:'Pick a date within 90 days.',hold_too_long:'Pick 7 days or fewer.',alert_locked:'That alert always gets through, so it can’t be changed.',unauthorized:'Sign in to the hub again, then retry.'};
let data=null,busy=false;
const quiet=(a,r)=>(r==='brief'||r==='page')&&a.default_route!=='brief'&&a.default_route!=='page';
const say=t=>{$('msg').textContent=t};
async function call(body){
  const r=await fetch(API,body?{method:'POST',headers:{'content-type':'application/json','x-hub-action':'1'},body:JSON.stringify(body)}:{});
  const j=await r.json().catch(()=>({}));
  if(!r.ok)throw new Error(ERR[j.error]||'The hub could not reach your settings.');
  return j}
async function change(a,body,done){
  if(busy)return;busy=true;say('Saving…');
  try{data=await call(Object.assign({alert:a.id},body));say(done)}
  catch(e){say('Not saved. '+(e instanceof TypeError?'Check your connection.':e.message))}
  busy=false;render(a.id)}
function pick(label,options,value,onchange){const s=el('select');for(const [v,t] of options)s.append(el('option',{value:v,textContent:t,selected:v===value}));s.onchange=()=>onchange(s.value);return el('label',{textContent:label},s)}
function row(a){
  const n=el('div',{className:'row',id:'a-'+a.id,tabIndex:-1},el('div',{className:'name',textContent:a.name}),el('p',{className:'mu',textContent:a.about}));
  if(a.locked){n.append(el('p',{className:'state',textContent:a.locked}));return n}
  if(a.silenced_until){
    n.append(el('p',{className:'state off',textContent:'Silenced until '+when(a.silenced_until)+(a.held?'. '+a.held+' held back so far.':'.')}));
    n.append(el('div',{className:'ctl'},el('button',{type:'button',textContent:'Turn back on',onclick:()=>change(a,{action:'unsilence'},a.name+' is back on.')})));
    return n}
  n.append(el('p',{className:a.route_until?'state off':'state',textContent:ROUTE[a.route]+(a.route==='brief'||a.route==='page'?'':', '+HOURS[a.hours].toLowerCase())+(a.route_until?' until '+when(a.route_until)+'. Then '+ROUTE[a.default_route]+' again.':'')}));
  n.append(el('p',{className:'mu',textContent:a.last_at?'Last happened '+when(a.last_at):a.source==='hub'?'Not seen since this page was added':''}));
  const date=el('input',{type:'date',min:day(data.now+864e5),max:day(data.now+(data.max_silence_days-1)*864e5)});
  const dateBox=el('label',{textContent:'Silence until 7 am on',hidden:true},date);
  date.onchange=()=>{if(date.value)change(a,{action:'silence',until:date.value},a.name+' is silenced.')};
  n.append(el('details',{},el('summary',{textContent:'Change or silence'}),el('div',{className:'ctl'},
    pick('How it reaches you',a.routes.map(r=>[r,ROUTE[r]]),a.route,v=>change(a,{action:'route',value:v},'Saved. '+a.name+': '+ROUTE[v]+(quiet(a,v)?' for a day.':'.'))),
    a.route_until?pick('For',[['','Keep the end time'],['1','A day from now'],['3','3 days from now'],['7','7 days from now']],'',v=>{if(v)change(a,{action:'route',value:a.route,days:Number(v)},'Saved. '+a.name+': '+ROUTE[a.route]+' for '+(v==='1'?'a day':v+' days')+'.')}):null,
    a.route==='brief'||a.route==='page'?null:pick('When',Object.entries(HOURS),a.hours,v=>change(a,{action:'hours',value:v},'Saved. '+a.name+': '+HOURS[v]+'.')),
    pick('Silence',[['','Not silenced'],['1','For a day'],['7','For a week'],['14','For 14 days'],['date','Until a date…']],'',v=>{
      if(v==='date'){dateBox.hidden=false;date.focus()}else if(v)change(a,{action:'silence',days:Number(v)},a.name+' is silenced.');else dateBox.hidden=true}),
    dateBox)));
  return n}
function section(title,note,items){return items.length?[el('h2',{textContent:title}),note?el('p',{className:'mu',textContent:note}):null,el('div',{className:'list'},...items.map(row))]:[]}
function render(focusId){
  const A=data.alerts,off=A.filter(a=>a.silenced_until),open=A.filter(a=>!a.locked&&!a.silenced_until);
  $('view').replaceChildren(...[
    ...section('Silenced now','',off),
    el('h2',{textContent:'Held for you to read here'}),el('p',{className:'mu',textContent:'What silenced, page-only and brief alerts said, for 30 days.'}),
    data.held.length?el('div',{className:'list'},...data.held.map(h=>el('div',{className:'row'},el('div',{className:'name',textContent:h.name}),el('div',{className:'txt',textContent:h.text}),el('p',{className:'mu',textContent:when(h.at)})))):el('p',{className:'mu',textContent:'Nothing held.'}),
    ...section('Server alerts',data.server_read_at?'The server last picked up your choices '+when(data.server_read_at)+'.':'The server hasn’t picked up these choices yet, so they don’t apply there so far.',open.filter(a=>a.source==='server')),
    ...section('Hub alerts','A daytime-only alert that happens overnight goes in the 07:30 brief.',open.filter(a=>a.source==='hub')),
    ...section('Always on','Safety, emergency stop and security alerts can’t be silenced.',A.filter(a=>a.locked)),
    el('h2',{textContent:'Recent changes'}),
    data.changes.length?el('div',{className:'list'},...data.changes.map(c=>el('div',{className:'row'},el('div',{textContent:c.name+': '+c.change}),el('p',{className:'mu',textContent:when(c.at)})))):el('p',{className:'mu',textContent:'No changes yet.'})
  ].filter(Boolean));
  if(focusId){const t=$('a-'+focusId);if(t)t.focus({preventScroll:true})}}
call().then(d=>{data=d;say('');render()}).catch(e=>say((e instanceof TypeError?'Check your connection.':e.message)+' Your alerts still work as they did.'));`;
export const ALERTS_JS = JS;

export function renderAlertsPage(nonce: string): Response {
  const html = `<!doctype html>
<html lang="en-AU"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
<meta name="theme-color" content="#eceff3" media="(prefers-color-scheme: light)">
<meta name="theme-color" content="#0e1217" media="(prefers-color-scheme: dark)">
<meta name="robots" content="noindex, nofollow"><title>Alert settings</title><link rel="manifest" href="/manifest.webmanifest" crossorigin="use-credentials"><link rel="icon" href="/icon.svg" type="image/svg+xml">
<style nonce="${nonce}">${CSS}</style></head><body><main><a href="/">Back to the hub</a><h1>Alert settings</h1>
<p class="mu">Silence an alert, or choose how and when it reaches you. Every silence ends by itself, and so does moving an urgent alert to this page or the brief (after a day, or up to 7 days). You get a message when a silence you set ends with something held back, or when a server silence ends.</p>
<div id="msg" role="status">Loading…</div><div id="view"></div><noscript>This page needs JavaScript.</noscript></main>
<script nonce="${nonce}">${JS}</script></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "cache-control": "no-store",
      "content-security-policy": `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; img-src 'self'; manifest-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`,
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}
