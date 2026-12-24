'use strict';
const panel=document.getElementById('panel'),nav=document.getElementById('nav');
const params=new URLSearchParams(location.search),flow=params.get('flow'),id=params.get('id');
const page=location.pathname.replace(/\/$/,'').split('/').at(-1);
const api='/canvas-oauth',connect=location.origin+'/mcp';
const el=(tag,text,cls)=>{
  const node=document.createElement(tag);
  if(text!==undefined)node.textContent=text;
  if(cls)node.className=cls;
  return node;
};
function group(cls,...items){const node=el('div','',cls);node.append(...items);return node}
function link(text,href,cls){const a=el('a',text,cls);a.href=href;return a}
function button(text,action,cls){
  const b=el('button',text,cls);
  b.type='button';
  b.addEventListener('click',()=>guard(action));
  return b;
}
let busy=false,needsLogin=false;
async function guard(action) {
  if(busy)return;
  busy=true;
  const buttons=Array.from(panel.querySelectorAll('button'));
  buttons.forEach(b=>b.disabled=true);
  try{await action()}catch(e){showError(e)}
  finally{buttons.forEach(b=>b.disabled=false);busy=false}
}
function title(text){document.title=text+' · 无限画布';return el('h1',text)}
function identity(account){return group('identity',el('small','当前账号'),el('b',account.name),el('small','ID '+account.subject))}
function showError(e){
  needsLogin=e.message==='LOGIN';
  if(needsLogin){
    const login=link('登录官网','/sign-in','primary');
    login.target='_blank';login.rel='noopener noreferrer';
    panel.replaceChildren(title('登录无限画布'),el('p','在新标签页登录官网，然后回到这里继续。'),
      group('buttons',button('我已登录',load),login));
    return;
  }
  const text={
    EXPIRED:'申请已结束或当前账号不匹配。请回到客户端查看结果，避免重复保存。',
    CHANGED:'当前登录账号已变化。请刷新并核对账号。',
    DENIED:'当前账号暂时无法使用云画布。请在官网核对工作台权限。',
    UNKNOWN:'暂时无法确认结果。请回到客户端核对状态，不要重复提交。',
  }[e.message]||'暂时无法连接官网。请检查网络后刷新。';
  panel.replaceChildren(title('暂时无法继续'),el('p',text),button('重新查看',load));
}
async function siteSession(){
  // Match the official site's rotation lock. No login data is persisted here.
  const refresh=async()=>{
    const res=await fetch('/api/user/auth/refresh',{method:'POST',credentials:'same-origin',cache:'no-store',
      headers:{Accept:'application/json'},redirect:'error'});
    if(res.status===401)throw Error('LOGIN');
    if(!res.ok)throw Error('UNAVAILABLE');
    const payload=await res.json();
    if(!payload.success || !payload.data?.access_token)throw Error('LOGIN');
    return payload.data.access_token;
  };
  const access=navigator.locks?await navigator.locks.request('new-api:auth-refresh',{mode:'exclusive'},refresh):await refresh();
  const res=await fetch('/api/video-studio/session',{method:'POST',credentials:'omit',cache:'no-store',redirect:'error',
    headers:{Authorization:'Bearer '+access,Accept:'application/json'}});
  if(res.status===401)throw Error('LOGIN');
  if(res.status===403)throw Error('DENIED');
  if(!res.ok)throw Error('UNAVAILABLE');
  const payload=await res.json();
  if(!payload.success || !payload.data?.token)throw Error('DENIED');
  return payload.data.token;
}
async function ui(body) {
  const token=await siteSession();
  const decision=['consent','decide','revoke'].includes(body.op);
  let res;
  try{
    res=await fetch(api+'/ui',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      credentials:'omit',body:JSON.stringify(body),cache:'no-store',redirect:'error'});
  }catch{throw Error(decision?'UNKNOWN':'UNAVAILABLE')}
  if(res.status===401)throw Error('LOGIN');
  if(res.status===409)throw Error('CHANGED');
  if(res.status===410)throw Error('EXPIRED');
  if(!res.ok)throw Error(decision?'UNKNOWN':'UNAVAILABLE');
  return res.json();
}
function start(){
  const copy=button('复制地址',async()=>{
    try{await navigator.clipboard.writeText(connect);copy.textContent='已复制'}
    catch{copy.textContent='请手动复制上方地址'}
  },'primary');
  panel.replaceChildren(title('连接无限画布'),el('p','在支持远程 MCP 和 OAuth 的客户端中添加以下地址。'),
    el('div',connect,'detail'),group('buttons',copy),el('h2','首次连接'),
    el('p','在客户端选择登录，回到官网核对应用和账号。可以选择只读，或允许新建和编辑。'),
    el('h2','使用画布'),el('p','你可以说「列出我的云画布」。每次读取和保存都要由你在官网确认。'),
    el('small','无需安装无限助手。此版本不支持查询余额或提交付费生成。'));
}
function permission(text,hint,input){
  const label=el('label','','row');
  label.append(input,group('',el('b',text),el('small',hint)));
  return label;
}
function consent({account,pending}){
  const read=el('input'),write=el('input');
  read.type=write.type='checkbox';
  read.checked=true;read.disabled=true;
  const callback=new URL(pending.redirectUri);
  const canWrite=pending.scopes.includes('canvas:write');
  const choose=async choice=>{
    const {redirect}=await ui({op:'consent',subject:account.subject,flow,choice});
    const target=new URL(redirect);
    if(target.origin!==callback.origin || target.pathname!==callback.pathname)throw Error('UNKNOWN');
    panel.replaceChildren(title('正在返回客户端'),el('p','如果客户端没有自动打开，请使用下方按钮。'),link('返回客户端',redirect,'primary'));
    location.replace(target.href);
  };
  panel.replaceChildren(identity(account),title('允许应用连接画布？'),
    el('div',pending.clientName,'detail'),el('small','回调地址　'+callback.origin+callback.pathname),
    el('small','应用名称由客户端提供。仅在你刚发起连接时继续。'),
    permission('读取画布','查看列表、节点和连线。包含正文的请求会单独标明。',read));
  if(canWrite)panel.append(permission('允许新建和编辑','可调整节点、提示词和连线。每次保存仍需确认。',write));
  const grant=button('允许只读访问',()=>choose(write.checked?'write':'read'),'primary');
  write.addEventListener('change',()=>{grant.textContent=write.checked?'允许读写访问':'允许只读访问'});
  panel.append(el('p','不会开放余额或付费生成。你可以随时在授权管理中解除绑定。'),
    group('buttons',button('拒绝',()=>choose('deny')),grant));
}
function management({account,grants}){
  nav.href=api;nav.textContent='接入说明';
  panel.replaceChildren(identity(account),title('授权管理'));
  if(!grants.length){
    panel.append(el('p','当前账号还没有已授权的应用。'),link('查看接入说明',api,'primary'));return;
  }
  panel.append(el('p','解除绑定会停止该应用的访问，并取消它尚未执行的申请。其他应用不受影响。'));
  for(const g of grants) {
    const remove=button('解除绑定',async()=>{
      if(!window.confirm('确定解除与「'+g.clientName+'」的绑定？'))return;
      await ui({op:'revoke',subject:account.subject,id:g.id});await load();
    },'danger');
    panel.append(group('line',group('',el('b',g.clientName),
      el('small',(g.scopes.includes('canvas:write')?'可读写':'只读')+'　'+new Date(g.createdAt*1000).toLocaleDateString('zh-CN')+' 授权'),
      el('small','应用编号 '+g.clientId.slice(0,8))),remove));
  }
}
function operation({account,pending}){
  const {name,args,writing,title:board}=pending.action;
  const actions={
    studio_v2_list_projects:'读取画布列表',studio_v2_get_project:args.includeText?'读取画布及正文和提示词':'读取画布结构',
    studio_v2_create_project:'新建云画布',studio_v2_edit_project:'保存画布修改'
  };
  const decide=async allow=>{
    const {status}=await ui({op:'decide',id,allow,subject:account.subject});
    if(status==='failed')throw Error('UNKNOWN');
    panel.replaceChildren(title(status==='declined'?'已拒绝本次操作':'已确认本次操作'),
      el('p','请回到客户端查看执行结果。可以关闭此页。'),link('管理已授权应用',api+'/manage'));
  };
  const summary=[pending.clientName,board||args.title,args.projectId&&('画布编号 '+args.projectId),
    args.edits&&('共 '+args.edits.length+' 项修改')].filter(Boolean).join('\n');
  panel.replaceChildren(identity(account),title(actions[name]),el('div',summary,'detail'),
    el('small','申请在 '+new Date(pending.expiresAt).toLocaleTimeString('zh-CN')+' 到期，仅可执行一次。'));
  const details=el('details');
  details.open=writing;
  details.append(el('summary','查看完整请求'),el('pre',JSON.stringify(args,null,2),'detail'));
  panel.append(details,el('p',writing?'本次修改会同步到云端，不会触发生成。':'仅向此次申请的应用返回所请求的数据。'),
    group('buttons',button('拒绝',()=>decide(false)),button(writing?'确认保存到云端':'允许本次读取',()=>decide(true),'primary')));
}
async function load(){
  needsLogin=false;
  if(page==='consent')consent(await ui({op:'describe',flow}));
  else if(page==='manage')management(await ui({op:'manage'}));
  else if(page==='confirm')operation(await ui({op:'operation',id}));
  else start();
}
document.addEventListener('visibilitychange',()=>{if(needsLogin&&!document.hidden)guard(load)});
guard(load);
