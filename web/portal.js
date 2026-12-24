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
function deadline(ms){
  return new Date(ms).toLocaleString('zh-CN',{year:'numeric',month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'});
}
function showError(e){
  needsLogin=e.message==='LOGIN';
  if(needsLogin || e.message==='MISMATCH'){
    const login=link('登录官网','/sign-in','primary');
    login.target='_blank';login.rel='noopener noreferrer';
    panel.replaceChildren(title(needsLogin?'登录无限画布':'当前账号不匹配'),
      el('p',needsLogin?'在新标签页登录官网，然后回到这里继续。':'请在官网切换到绑定此应用的账号，再回到这里继续。'),
      group('buttons',button(needsLogin?'我已登录':'我已切换账号',load),login));
    return;
  }
  if(e.message==='EXPIRED'){
    if(page==='manage'){
      panel.replaceChildren(title('授权已失效'),el('p','请重新查看当前账号的授权。'),button('重新查看',load));
      return;
    }
    panel.replaceChildren(title('链接已失效'),el('p',page==='confirm'?
      '此链接已无法用于确认。请回到客户端核对状态，避免重复保存。':'请回到客户端重新发起连接。'));
    return;
  }
  const text={
    CHANGED:'当前登录账号已变化。请重新查看并核对账号。',
    DENIED:'当前账号暂时无法使用云画布。请在官网核对工作台权限。',
    UNKNOWN:page==='manage'?'暂时无法确认结果。请重新查看授权状态。':'暂时无法确认结果。请回到客户端核对状态，不要重复提交。',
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
  const decision=['consent','decide','enableDirect','setGeneration','revoke'].includes(body.op);
  let res;
  try{
    res=await fetch(api+'/ui',{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      credentials:'omit',body:JSON.stringify(body),cache:'no-store',redirect:'error'});
  }catch{throw Error(decision?'UNKNOWN':'UNAVAILABLE')}
  if(res.status===401)throw Error('LOGIN');
  if(res.status===403 || res.status===409){
    const {error}=await res.json().catch(()=>({}));
    if(res.status===403)throw Error(error==='account_mismatch'?'MISMATCH':'DENIED');
    if(body.op==='decide' && error==='already_decided')throw Error('DECIDED');
    throw Error('CHANGED');
  }
  if(res.status===410)throw Error('EXPIRED');
  if(!res.ok)throw Error(decision?'UNKNOWN':'UNAVAILABLE');
  return res.json();
}
const generationNotice='开通后，应用可提交生图和视频生成任务、查询进度，并把结果填回画布。费用从官网账号余额扣除，每次生成无需再到网页确认。可随时在授权管理中关闭。';
function start(){
  const copy=button('复制地址',async()=>{
    try{await navigator.clipboard.writeText(connect);copy.textContent='已复制'}
    catch{copy.textContent='请手动复制上方地址'}
  },'primary');
  panel.replaceChildren(title('连接无限画布'),el('p','在支持远程 MCP 和 OAuth 的客户端中添加以下地址。'),
    el('div',connect,'detail'),group('buttons',copy),el('h2','首次连接'),
    el('p','在客户端选择登录，回到官网核对应用和账号。默认只读，也可以按需允许新建和编辑。支持自动续期的客户端绑定长期有效，可随时在授权管理中解除。'),
    el('h2','使用画布'),el('p','一次授权后，应用可以在授权范围内直接操作，无需逐次确认。试试对客户端说「列出我首页的项目和各项目下的画布」或「查询支持 5 秒竖屏的视频模型和报价」。'),
    el('p','读取新版画布时，已配置的视频节点会显示预估费用或无法报价的原因。允许编辑后，应用可调整视频参数、重命名项目和画布，也可按你的明确要求删除草稿节点。工作区未再修改时，可撤销此应用在当前绑定下的上一次编辑。'),
    el('p','旧版项目只读。如需编辑，请先在官网打开项目并导入新版，再让客户端重新列出项目。'),
    el('p','已绑定的应用如果仍需逐次确认，可在「授权管理」中改为一次授权。'),
    el('h2','图片和视频生成'),
    el('p','只读权限即可查询图片和视频模型的报价，查询不扣费。若授权页提供「付费生成」，可在绑定时单独勾选，也可在授权管理中为已获读写权限且使用一次授权的应用开通。默认关闭。'),
    el('p',generationNotice),link('前往授权管理',api+'/manage'),
    el('small','无需安装无限助手。应用无法查询余额。','hint'));
}
function permission(text,hint,input){
  const label=el('label','','row');
  label.append(input,group('',el('b',text),el('small',hint)));
  return label;
}
function consent({account,pending,generationAvailable}){
  const read=el('input'),write=el('input'),paid=el('input');
  read.type=write.type=paid.type='checkbox';
  write.autocomplete=paid.autocomplete='off';
  write.checked=paid.checked=false;
  read.checked=true;read.disabled=true;
  const callback=new URL(pending.redirectUri);
  const canWrite=pending.scopes.includes('canvas:write');
  const available=generationAvailable===true,canGenerate=available&&canWrite;
  let editing=false,generation=false;
  const choose=async choice=>{
    const {redirect}=await ui({op:'consent',subject:account.subject,flow,choice,mode:'direct',
      ...(choice==='write'&&generation&&{generation:true})});
    const target=new URL(redirect);
    if(target.origin!==callback.origin || target.pathname!==callback.pathname)throw Error('UNKNOWN');
    panel.replaceChildren(title('正在返回客户端'),el('p','如果客户端没有自动打开，请使用下方按钮。'),link('返回客户端',redirect,'primary'));
    location.replace(target.href);
  };
  panel.replaceChildren(identity(account),title('允许应用连接画布？'),
    el('div',pending.clientName,'detail'),el('small','回调地址　'+callback.origin+callback.pathname),
    el('small','应用名称由客户端提供。仅在你刚发起连接时继续。'),
    permission(available?'读取画布和模型报价':'读取画布和视频报价',
      '可查看首页项目、画布节点、连线、正文和提示词，包含旧版项目。可读取视频参数，查询当前账号可用的'+
      (available?'图片和视频模型及报价。查询不扣费。':'视频模型和报价。'),read));
  if(canWrite)panel.append(permission('允许新建和编辑','可新建项目、重命名项目和画布，修改节点、提示词、连线和视频参数。还可删除草稿节点及其连线和星标，或撤销本次绑定下的上一次编辑。修改直接保存到云端。旧版项目只读。',write));
  if(canGenerate)panel.append(permission('允许付费生成图片和视频','勾选后同时允许新建和编辑。'+generationNotice,paid));
  const grant=button('允许只读访问',()=>choose(editing||generation?'write':'read'),'primary');
  // Preserve a separate edit choice if the user opts back out of paid access.
  function update(){
    write.checked=editing||generation;
    paid.checked=generation;
    grant.textContent=generation?'允许读写和付费生成':editing?'允许读写访问':'允许只读访问';
  }
  if(canWrite)write.addEventListener('change',()=>{editing=write.checked;if(!editing)generation=false;update()});
  if(canGenerate)paid.addEventListener('change',()=>{generation=paid.checked;update()});
  panel.append(el('p','一次授权后，应用可直接使用所选权限，无需逐次确认。支持自动续期的客户端绑定长期有效，可随时在授权管理中解除。'),
    el('small',canGenerate?'应用无法查询余额。只有单独勾选付费生成，应用才能提交生成任务。':'应用无法查询余额或提交付费生成任务。'),
    group('buttons',button('拒绝',()=>choose('deny')),grant));
}
function paymentRow(data,g,restoreFocus){
  const on=g.generation===true;
  const setGeneration=async allow=>{
    await ui({op:'setGeneration',id:g.id,subject:data.account.subject,allow});
    management(await ui({op:'manage'}),g.id);
  };
  const toggle=button(on?'关闭付费生成':'开通付费生成',()=>{
    if(on)return setGeneration(false);
    const cancel=button('取消',()=>management(data,g.id));
    panel.replaceChildren(identity(data.account),title('为此应用开通付费生成？'),
      group('detail',el('b',g.clientName),el('small','应用编号 '+g.clientId)),
      el('p','应用可直接生成图片和视频，费用从账号余额扣除，无需逐次确认。可随时关闭。'),
      group('buttons',cancel,button('确认开通付费生成',()=>setGeneration(true),'primary')));
    cancel.focus();
  },'payment-switch');
  toggle.setAttribute('role','switch');
  toggle.setAttribute('aria-label',g.clientName+' 付费生成');
  toggle.setAttribute('aria-checked',String(on));
  const row=group('permission-setting',
    group('setting-copy',el('b','付费生成'),el('small',on?
      'AI 现在可以帮你在画布上生图了。':'想让 AI 帮你在画布上生图，请打开此开关。')),
    group('switch-control',el('span',on?'已开通':'未开通'),toggle));
  if(restoreFocus)queueMicrotask(()=>toggle.focus());
  return row;
}
function management(data,focusGrant){
  const {account,grants}=data,available=data.generationAvailable===true;
  panel.replaceChildren(group('management-heading',title('授权管理'),identity(account)));
  if(!grants.length){
    panel.append(group('grant-empty',el('p','当前账号还没有已授权的应用。'),link('查看接入说明',api,'primary')));return;
  }
  for(const g of grants) {
    const writing=g.scopes.includes('canvas:write'),direct=g.mode==='direct';
    const remove=button('解除绑定',async()=>{
      if(!window.confirm('解除与「'+g.clientName+'」的绑定？\n该应用将无法访问画布或领取结果，待确认的申请也会失效。'))return;
      await ui({op:'revoke',subject:account.subject,id:g.id});await load();
    },'revoke');
    remove.setAttribute('aria-label','解除绑定 '+g.clientName);
    const app=group('grant-name',el('h2',g.clientName),
      group('grant-permissions',el('span',writing?'可读写':'只读'),el('span',direct?'一次授权':'逐次确认')));
    const meta=group('grant-meta',el('small',new Date(g.createdAt*1000).toLocaleDateString('zh-CN')+' 授权'),
      el('small','应用编号 '+g.clientId.slice(0,8)));
    const grant=el('article',undefined,'grant');
    grant.append(group('grant-app',group('app-icon'),group('grant-info',app,meta),remove));
    if(g.mode==='confirm'){
      const access=writing?'修改将自动保存到云端':'不能修改画布';
      grant.append(group('permission-setting',el('small','切换后，应用可直接读取画布和提示词，'+access+'。已提交的申请仍需单独确认。'),
        button('改为一次授权',async()=>{
          await ui({op:'enableDirect',id:g.id,subject:account.subject,mode:'direct'});
          await load();
        },'primary')));
    }
    if(g.generation===true || (available&&writing&&direct)){
      grant.append(paymentRow(data,g,g.id===focusGrant));
    }else if(available&&direct){
      grant.append(el('small','如需付费生成，请在客户端重新授权并选择读写权限。','permission-setting'));
    }
    panel.append(grant);
  }
}
function operationStatus(account,{status,writing,clientName,expiresAt,collected}){
  const states={
    running:['正在执行本次操作','你已确认，请稍后查看状态，无需重复提交。'],
    completed:[writing?'已保存到云端':'读取已完成',collected?'客户端已领取结果。':'请回到客户端领取结果。'],
    error:['本次操作未成功',collected?'客户端已领取失败原因。':'请回到客户端查看失败原因。'],
    declined:['已拒绝本次操作','本次申请未执行。你可以关闭此页。'],
    failed:['暂时无法确定执行结果',writing?'请先在云画布核对保存情况，不要重复提交。':'请回到客户端核对读取状态。'],
    expired:['确认已过期','本次申请未执行。如仍有需要，请回到客户端重新发起申请。'],
    result_expired:['结果已过期',writing?'请先在云画布核对保存情况，避免重复保存。':'如需最新数据，请回到客户端重新申请读取。']
  };
  const [heading,message]=states[status]||[];
  if(!heading)throw Error('UNKNOWN');
  panel.replaceChildren(identity(account),title(heading));
  if(clientName)panel.append(el('small',clientName));
  panel.append(el('p',message));
  if(status==='completed' || status==='error'){
    panel.append(el('small','结果自操作完成起保留 24 小时，于 '+deadline(expiresAt)+' 到期。'));
  }
  if(status==='running')panel.append(button('查看最新状态',load));
}
function operation({account,pending}){
  if(pending.status!=='pending')return operationStatus(account,pending);
  const {name,args,writing,title:board}=pending.action;
  const edits=args.edits??[];
  const deleted=edits.filter(e=>e.op==='delete').map(e=>e.nodeId);
  const undo=edits.length===1&&edits[0].op==='undo';
  const actions={
    studio_v2_list_projects:'读取首页项目和画布列表',studio_v2_get_project:args.includeText?'读取画布、视频参数、正文和提示词':'读取画布结构和视频参数',
    studio_v2_list_video_models:'查询视频模型和报价',studio_v2_list_image_models:'查询图片模型和报价',
    studio_v2_create_project:'新建云画布',
    studio_v2_edit_project:undo?'撤销上一次编辑':deleted.length?'删除画布节点':'保存画布修改'
  };
  const decide=async allow=>{
    let result;
    try{result=await ui({op:'decide',id,allow,subject:account.subject})}
    catch(e){
      if(e.message==='DECIDED')return load();
      throw e;
    }
    if((result.status==='completed' || result.status==='error') && !result.expiresAt)return load();
    operationStatus(account,{writing,clientName:pending.clientName,...result});
  };
  const imageQuote=name==='studio_v2_list_image_models',videoQuote=name==='studio_v2_list_video_models';
  const summary=[pending.clientName,board||args.title,args.projectId&&('画布编号 '+args.projectId),
    imageQuote&&[args.model||'当前账号可用的图片模型',args.quality,args.size].filter(Boolean).join(' · '),
    videoQuote&&[args.model||'当前账号可用的视频模型',args.videoMode,args.quality,args.size,args.seconds&&args.seconds+' 秒',
      args.referenceVideo&&'含参考视频'].filter(Boolean).join(' · '),
    name==='studio_v2_get_project'&&'新版画布中已配置的视频节点会一并返回预估费用或报价状态',
    (undo||deleted.length>0)&&('工作区版本 '+args.revision),
    edits.length>0&&!undo&&('共 '+edits.length+' 项修改'),
    deleted.length>0&&('删除 '+deleted.length+' 个草稿节点，编号 '+deleted.join('、')),
    edits.some(e=>e.op==='renameProject')&&'重命名所属项目',
    edits.some(e=>e.op==='rename')&&'重命名当前画布',
    edits.some(e=>['model','quality','size','seconds','videoMode'].some(key=>Object.hasOwn(e,key)))&&'设置视频参数'
  ].filter(Boolean).join('\n');
  panel.replaceChildren(identity(account),title(actions[name]),el('div',summary,'detail'),
    el('small','请在 '+deadline(pending.expiresAt)+' 前确认。确认链接有效期为 24 小时，仅可使用一次。'));
  if(undo)panel.append(el('p','将撤销此应用在当前绑定下对这张画布的上一次整批编辑。如果当时修改了所属项目名，名称也会恢复。工作区已有新修改时无法撤销。撤销后不能继续回退。','danger'));
  if(deleted.length)panel.append(el('p','这些节点的内容、所有相关连线和星标将一并删除。请仅在你明确要求删除上述节点时确认。工作区再次修改后将无法撤销。','danger'));
  const details=el('details');
  details.open=writing;
  details.append(el('summary','查看完整请求'),el('pre',JSON.stringify(args,null,2),'detail'));
  const confirmText=undo?'确认撤销并保存':deleted.length?'确认删除并保存':writing?'确认保存到云端':'允许本次读取';
  panel.append(details,el('p',writing?'本次修改会同步到云端，不会触发生成。':imageQuote?
    '仅向此次申请的应用返回匹配的图片模型、可选参数和预估费用。不会生成图片或扣费。':videoQuote?
    '仅向此次申请的应用返回匹配的视频模型、可选参数和预估费用。不会生成视频或扣费。':'仅向此次申请的应用返回所请求的数据。'),
    group('buttons',button('拒绝',()=>decide(false)),button(confirmText,()=>decide(true),undo||deleted.length?'danger':'primary')),
    el('small','如需免去后续确认，可在「授权管理」中改为一次授权。本次申请仍需单独处理。','hint'));
}
async function load(){
  needsLogin=false;
  if(page==='consent')consent(await ui({op:'describe',flow}));
  else if(page==='manage'){
    nav.href=api;nav.textContent='接入说明';
    panel.className='manage';
    management(await ui({op:'manage'}));
  }
  else if(page==='confirm')operation(await ui({op:'operation',id}));
  else start();
}
document.addEventListener('visibilitychange',()=>{if(needsLogin&&!document.hidden)guard(load)});
guard(load);
