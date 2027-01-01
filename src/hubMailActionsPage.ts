/**
 * Browser code for the Done, Archive and Flag buttons on the Mail page (POST /hub-api/mail-action). Put into HUB_JS.
 * Rows are the three online personal mailboxes' own; work rows are never listed here. Rows are kept in this page's memory only.
 */
export const HUB_MAIL_ACTIONS_JS = String.raw`const MAIL_BOXES={personal:'Outlook',stoicable:'Stoicable',examined_learning:'Examinedlearning'};
const MAIL_ACTS=[['done','Done'],['archive','Archive'],['flag','Flag']];
const MAIL_ACTED={done:'Done',archive:'Archived',flag:'Flagged'};
const mailSaid=e=>({stopped:'Emergency stop is on. Nothing changed.',sign_in_needed:'Sign in required. Nothing changed.',mail_actions_disabled:'Buttons are switched off.',failed:'That didn’t work. Nothing changed.',invalid_request:'That can’t be done from here. Nothing changed.'}[e]);
const mailBtn=(t,run)=>{const b=h('button',{type:'button',c:'act-btn',style:'min-height:48px;min-width:48px',t});b.addEventListener('click',run);return b};
// Rows being changed, just changed or uncertain, by every id they have had: a refresh keeps them, with their Undo.
const mailHeld=new Map();
function mailActRow(m){
  let id=m.id,el=null;
  const hold=i=>mailHeld.set(m.account+i,el),release=()=>{for(const [k,v] of mailHeld)if(v===el)mailHeld.delete(k)};
  const msg=h('small',{role:'status','aria-live':'polite'}),bar=h('div',{c:'act-bar'});
  const show=(text,btns)=>{msg.textContent=text;bar.replaceChildren(...btns,msg)};
  const first=text=>{release();show(text,MAIL_ACTS.map(([a,label])=>mailBtn(label,()=>send(a,label))))};
  const undoBtn=(undo,text)=>{const b=mailBtn('Undo',()=>send('undo','Undo',undo,text));show(text,[b])};
  async function send(action,label,undo,was){
    bar.querySelectorAll('button').forEach(b=>{b.disabled=true});
    msg.textContent=label+'…';hold(id);
    let status=0,j={};
    try{const r=await fetch('/hub-api/mail-action',{method:'POST',credentials:'same-origin',headers:{'content-type':'application/json','x-hub-action':'1'},body:JSON.stringify(undo?{action,account:m.account,id,undo}:{action,account:m.account,id})});status=r.status;j=await r.json()}catch{j={}}
    if(j.id){id=j.id;hold(id)}
    const said=status===401?'Sign in required. Nothing changed.':mailSaid(j.error);
    if(j.ok===true){
      if(action==='undo')first('Undone.');
      else if(j.undo)undoBtn(j.undo,MAIL_ACTED[action]+' · ');
      else show(MAIL_ACTED[action],[]);
    }else if(j.error==='partly_done'){
      if(j.undo||undo)undoBtn(j.undo||undo,'Only partly done. Check the mailbox. ');else show('Only partly done. Check the mailbox.',[]);
    }else if(said){
      if(undo){undoBtn(undo,was);msg.textContent=said}else first(said);
    }else show('Not sure it worked. Check the mailbox.',[]);
  }
  first('');
  return el=h('div',{c:'row nr',style:'display:block'},h('span',{c:'rm'},h('b',{t:m.subject}),h('small',{t:[MAIL_BOXES[m.account],m.who,personalStamp(m.at)].filter(Boolean).join(' · ')})),bar);
}
function mailActionBox(){
  const el=h('div',{});
  return {el,show(d){
    if(d?.actions!==true||d.state!=='ok'){mailHeld.clear();return el.replaceChildren()}
    const seen=new Set(),rows=[...(d.unread||[]),...(d.flagged||[])].filter(m=>Object.hasOwn(MAIL_BOXES,m.account)&&m.id&&!mailHeld.has(m.account+m.id)&&!seen.has(m.account+m.id)&&seen.add(m.account+m.id));
    el.replaceChildren(h('section',{c:'card','aria-label':'Personal mail actions'},h('div',{c:'hd'},h('h2',{t:'Unread and flagged'})),listOf([...new Set(mailHeld.values()),...rows.map(mailActRow)],'Nothing listed.')));
  }};
}
`;
