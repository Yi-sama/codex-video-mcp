import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {runInNewContext} from 'node:vm';

const source=readFileSync(new URL('../web/portal.js',import.meta.url),'utf8');
const account={name:'测试用户',subject:'42'};
const confirmation=new Date(2030,11,31,23,55).getTime();
const expiresAt=new Date(2031,0,1,0,10).getTime();
const pending={account,pending:{status:'pending',clientName:'测试应用',expiresAt:confirmation,
  action:{name:'studio_v2_edit_project',writing:true,args:{projectId:'private-board',edits:[]}}}};
const state=(status,extra={})=>({account,pending:{status,writing:true,expiresAt,...extra}});

// Run the actual browser script with only its DOM and same-origin requests simulated.
class Element {
  children=[];
  attributes=new Map();
  constructor(tag,ownerDocument){this.tag=tag;this.ownerDocument=ownerDocument}
  append(...children){this.children.push(...children)}
  replaceChildren(...children){this.children=children}
  addEventListener(event,listener){this[event]=listener}
  setAttribute(name,value){this.attributes.set(name,String(value))}
  getAttribute(name){return this.attributes.get(name)??null}
  focus(){this.ownerDocument.activeElement=this}
  querySelectorAll(tag){
    return this.children.flatMap(child=>child.tag===tag?[child]:child.querySelectorAll(tag));
  }
  get text(){return [this.textContent,...this.children.map(child=>child.text)].join(' ')}
}
async function portal(replies,path='/confirm?id=request',{confirm=true}={}){
  const panel=new Element('section'),nav=new Element('a'),calls=[];
  const redirects=[],prompts=[];
  const location=new URL('https://example.test/canvas-oauth'+path);
  location.replace=url=>redirects.push(url);
  const window={confirm:text=>{prompts.push(text);return confirm}};
  const document={getElementById:id=>({panel,nav})[id],createElement:tag=>new Element(tag,document),addEventListener(){}};
  async function fetch(url,init){
    if(url==='/api/user/auth/refresh')return Response.json({success:true,data:{access_token:'mock'}});
    if(url==='/api/video-studio/session')return Response.json({success:true,data:{token:'mock'}});
    assert.equal(url,'/canvas-oauth/ui');
    calls.push(JSON.parse(init.body));
    const reply=replies.shift();
    return reply instanceof Response?reply:Response.json(reply);
  }
  await runInNewContext(source,{document,fetch,navigator:{},URL,URLSearchParams,window,location,queueMicrotask});
  const buttons=()=>panel.querySelectorAll('button');
  return {calls,panel,document,buttons,redirects,prompts,click:text=>buttons().find(b=>b.textContent===text).click()};
}

test('confirmation and result show separate full local deadlines, and a double click submits only once',async()=>{
  const {panel,calls,click,buttons}=await portal([pending,{status:'completed',writing:true,expiresAt,collected:false}]);
  assert.match(panel.text,/2030年12月31日 23:55.*24 小时/);
  assert.match(panel.text,/private-board/);
  assert.match(panel.text,/授权管理.*一次授权.*本次申请仍需单独处理/);
  assert.deepEqual(calls,[{op:'operation',id:'request'}]);
  await Promise.all([click('确认保存到云端'),click('确认保存到云端')]);
  assert.deepEqual(calls,[{op:'operation',id:'request'},{op:'decide',id:'request',allow:true,subject:'42'}]);
  assert.match(panel.text,/已保存到云端.*请回到客户端领取结果.*24 小时.*2031年1月1日 00:10/);
  assert.doesNotMatch(panel.text,/private-board|2030年/);
  assert.equal(buttons().length,0);
});

test('reopening a processed link shows only its status, never action details or decision buttons',async()=>{
  for(const [status,extra,message] of [
    ['completed',{writing:false,collected:true},/读取已完成.*客户端已领取结果/],
    ['declined',{},/已拒绝.*未执行/],
    ['failed',{},/无法确定执行结果.*不要重复提交/],
    ['error',{},/本次操作未成功.*查看失败原因.*24 小时/],
    ['expired',{},/确认已过期.*未执行/],
    ['result_expired',{},/结果已过期.*避免重复保存/]
  ]){
    const {panel,buttons,calls}=await portal([state(status,extra)]);
    assert.match(panel.text,message);
    assert.doesNotMatch(panel.text,/查看完整请求|重新查看/);
    assert.equal(buttons().length,0);
    assert.deepEqual(calls,[{op:'operation',id:'request'}]);
  }
});

test('a competing decision reads the latest state once and running allows only manual refresh',async()=>{
  const duplicate=Response.json({error:'already_decided'},{status:409});
  const {panel,buttons,calls,click}=await portal([pending,duplicate,state('running'),state('completed')]);
  await click('拒绝');
  assert.match(panel.text,/正在执行/);
  assert.deepEqual(buttons().map(b=>b.textContent),['查看最新状态']);
  assert.deepEqual(calls.map(c=>c.op),['operation','decide','operation']);
  assert.equal(calls[1].allow,false);
  await click('查看最新状态');
  assert.match(panel.text,/已保存到云端/);
  assert.deepEqual(calls.map(c=>c.op),['operation','decide','operation','operation']);
});

test('a decision without a result deadline looks it up without repeating the requested read',async()=>{
  const read={account,pending:{...pending.pending,action:{name:'studio_v2_list_projects',writing:false,args:{}}}};
  const {panel,calls,click}=await portal([read,{status:'completed'},state('completed',{writing:false})]);
  assert.match(panel.text,/读取首页项目和画布列表/);
  await click('允许本次读取');
  assert.match(panel.text,/读取已完成.*2031年1月1日 00:10/);
  assert.deepEqual(calls.map(c=>c.op),['operation','decide','operation']);
});

test('legacy price requests show the query, need read consent only and never suggest generation',async()=>{
  const args={model:'demo::vertical',videoMode:'全能参考',quality:'720p',size:'9:16',seconds:5,referenceVideo:true};
  const action={name:'studio_v2_list_video_models',writing:false,args};
  const {panel,calls,buttons,click}=await portal([{account,pending:{...pending.pending,action}},
    {status:'completed',writing:false,expiresAt}]);
  assert.equal(panel.querySelectorAll('h1')[0].textContent,'查询视频模型和报价');
  assert.match(panel.text,/demo::vertical · 全能参考 · 720p · 9:16 · 5 秒 · 含参考视频/);
  assert.match(panel.text,/可选参数和预估费用.*不会生成视频或扣费/);
  assert.equal(panel.querySelectorAll('details')[0].open,false);
  assert.deepEqual(buttons().map(b=>b.textContent),['拒绝','允许本次读取']);
  await click('允许本次读取');
  assert.deepEqual(calls,[{op:'operation',id:'request'},{op:'decide',id:'request',allow:true,subject:'42'}]);
  assert.match(panel.text,/读取已完成/);
  assert.doesNotMatch(panel.text,/demo::vertical|已保存到云端/);
});

test('image quotes use read consent and separate the query from paid generation',async()=>{
  const args={model:'demo::image',quality:'2K',size:'16:9'};
  const action={name:'studio_v2_list_image_models',writing:false,args};
  const {panel,calls,buttons,click}=await portal([{account,pending:{...pending.pending,action}},
    {status:'completed',writing:false,expiresAt}]);
  assert.equal(panel.querySelectorAll('h1')[0].textContent,'查询图片模型和报价');
  assert.match(panel.text,/demo::image · 2K · 16:9/);
  assert.match(panel.text,/图片模型、可选参数和预估费用.*不会生成图片或扣费/);
  assert.equal(panel.querySelectorAll('details')[0].open,false);
  assert.deepEqual(buttons().map(b=>b.textContent),['拒绝','允许本次读取']);
  await click('允许本次读取');
  assert.deepEqual(calls,[{op:'operation',id:'request'},{op:'decide',id:'request',allow:true,subject:'42'}]);
  assert.match(panel.text,/读取已完成/);
});

test('legacy confirmation distinguishes saved parameters, board and project renames',async()=>{
  const board={projectId:'board'};
  const preview=async action=>(await portal([{account,pending:{...pending.pending,action}}])).panel;
  const read=await preview({name:'studio_v2_get_project',writing:false,args:board});
  assert.match(read.text,/读取画布结构和视频参数/);
  assert.match(read.text,/已配置的视频节点.*预估费用或报价状态/);
  assert.doesNotMatch(read.text,/正文和提示词|设置视频参数/);
  const edit=edits=>preview({name:'studio_v2_edit_project',writing:true,args:{...board,revision:3,edits}});
  const rename={op:'rename',title:'第一幕'};
  const single=await edit([rename]);
  assert.match(single.text,/重命名当前画布/);
  assert.doesNotMatch(single.text,/重命名所属项目|设置视频参数/);
  const mixed=await edit([{op:'renameProject',title:'短片'},rename,{op:'update',nodeId:'clip',seconds:5}]);
  assert.match(mixed.text,/共 3 项修改\n重命名所属项目\n重命名当前画布\n设置视频参数/);
  assert.equal(mixed.querySelectorAll('details')[0].open,true);
  assert.match(mixed.text,/短片.*第一幕.*"seconds": 5.*不会触发生成.*确认保存到云端/s);
});

const editing=edits=>({account,pending:{...pending.pending,action:{
  name:'studio_v2_edit_project',writing:true,title:'第一幕',args:{projectId:'board',revision:7,edits}
}}});

test('deletion lists the exact targets and warns about links and stars even in a mixed edit',async()=>{
  const request=editing([{op:'delete',nodeId:'draft-1'},{op:'rename',title:'新标题'},{op:'delete',nodeId:'draft-2'}]);
  const {panel,buttons,click,calls}=await portal([request,{status:'declined'}]);
  assert.equal(panel.querySelectorAll('h1')[0].textContent,'删除画布节点');
  const summary=panel.querySelectorAll('div').find(node=>node.className==='detail');
  assert.match(summary.text,/测试应用\n第一幕\n画布编号 board\n工作区版本 7\n共 3 项修改\n删除 2 个草稿节点，编号 draft-1、draft-2\n重命名当前画布/);
  assert.match(panel.querySelectorAll('p')[0].text,/连线和星标.*明确要求删除.*再次修改后将无法撤销/);
  assert.equal(panel.querySelectorAll('details')[0].open,true);
  assert.deepEqual(buttons().map(b=>b.textContent),['拒绝','确认删除并保存']);
  await click('拒绝');
  assert.deepEqual(calls.slice(1),[{op:'decide',id:'request',allow:false,subject:'42'}]);
  assert.match(panel.text,/已拒绝/);
  assert.doesNotMatch(panel.text,/draft-1|draft-2|新标题/);
});

test('undo explains the binding, whole batch and shared name before a single decision',async()=>{
  const {panel,buttons,click,calls}=await portal([editing([{op:'undo'}]),{status:'completed',writing:true,expiresAt}]);
  assert.equal(panel.querySelectorAll('h1')[0].textContent,'撤销上一次编辑');
  assert.match(panel.text,/第一幕\n画布编号 board\n工作区版本 7/);
  assert.match(panel.querySelectorAll('p')[0].text,/当前绑定.*整批编辑.*所属项目名.*新修改时无法撤销.*不能继续回退/);
  assert.doesNotMatch(panel.text,/删除画布节点|共 1 项修改/);
  assert.deepEqual(buttons().map(b=>b.textContent),['拒绝','确认撤销并保存']);
  await Promise.all([click('确认撤销并保存'),click('确认撤销并保存')]);
  assert.deepEqual(calls.slice(1),[{op:'decide',id:'request',allow:true,subject:'42'}]);
  assert.match(panel.text,/已保存到云端/);
  assert.doesNotMatch(panel.text,/第一幕|撤销上一次编辑/);
});

test('a stale page closed by revocation cannot offer another decision',async()=>{
  const {panel,buttons,calls,click}=await portal([pending,new Response('Gone',{status:410})]);
  await click('确认保存到云端');
  assert.match(panel.text,/链接已失效/);
  assert.doesNotMatch(panel.text,/private-board|已保存到云端/);
  assert.equal(buttons().length,0);
  assert.deepEqual(calls.map(c=>c.op),['operation','decide']);
});

test('account change, wrong account and invalid or revoked links require distinct handling',async()=>{
  const changed=Response.json({error:'account_changed'},{status:409});
  const mismatch=Response.json({error:'account_mismatch'},{status:403});
  const {panel,buttons,calls,click}=await portal([pending,changed,mismatch,new Response('Gone',{status:410})]);
  await click('确认保存到云端');
  assert.match(panel.text,/当前登录账号已变化/);
  assert.equal(calls.length,2);
  await click('重新查看');
  assert.match(panel.text,/当前账号不匹配/);
  assert.doesNotMatch(panel.text,/测试用户|测试应用|private-board|允许本次读取|确认保存到云端/);
  await click('我已切换账号');
  assert.match(panel.text,/链接已失效/);
  assert.equal(buttons().length,0);
  assert.deepEqual(calls.map(c=>c.op),['operation','decide','operation','operation']);
});

test('connection guide explains direct access and where to update existing grants',async()=>{
  const {panel,calls}=await portal([],'');
  assert.match(panel.text,/绑定长期有效.*随时.*解除.*一次授权.*无需逐次确认.*授权管理.*改为一次授权/);
  assert.match(panel.text,/首页的项目.*旧版项目只读.*官网打开项目并导入新版.*重新列出项目/);
  assert.match(panel.text,/视频模型和报价.*调整视频参数.*重命名项目和画布/);
  assert.match(panel.text,/预估费用.*明确要求删除草稿节点.*撤销.*上一次编辑/);
  assert.match(panel.text,/图片和视频模型的报价.*查询不扣费.*单独勾选.*默认关闭/);
  assert.match(panel.text,/查询进度.*填回画布.*官网账号余额扣除.*无需再到网页确认.*随时.*关闭/);
  assert.equal(panel.querySelectorAll('a').find(a=>a.textContent==='前往授权管理').href,'/canvas-oauth/manage');
  assert.doesNotMatch(panel.text,/每次读取和保存都需要/);
  assert.deepEqual(calls,[]);
});

const client={clientName:'测试应用',clientId:'example',scopes:['canvas:read']};
const writable={...client,clientId:'editor',clientName:'编辑应用',scopes:['canvas:read','canvas:write']};
const redirectUri='https://example.test/return';

test('new consent describes direct access, defaults to read, and requires an explicit choice for writes',async()=>{
  for(const [app,choice] of [[client,'read'],[writable,'read'],[writable,'write'],[writable,'deny']]){
    const redirect=redirectUri+(choice==='deny'?'?error=access_denied':'?code=mock');
    const {panel,calls,click,redirects}=await portal([{account,pending:{...app,redirectUri}},{redirect}],'/consent?flow=mock');
    assert.match(panel.text,/正文和提示词.*一次授权.*无需逐次确认.*绑定长期有效.*随时.*解除.*无法查询余额或提交付费/);
    assert.match(panel.text,/读取视频参数.*当前账号可用的视频模型和报价/);
    assert.deepEqual(calls,[{op:'describe',flow:'mock'}]);
    const [read,write]=panel.querySelectorAll('input');
    assert.ok(read.checked&&read.disabled);
    assert.match(panel.text,/允许只读访问/);
    if(app===client){
      assert.equal(write,undefined);
      assert.doesNotMatch(panel.text,/允许新建和编辑|重命名|读写访问|删除草稿节点|撤销上一次编辑/);
    }else{
      assert.ok(!write.checked);
      assert.match(panel.text,/允许新建和编辑.*重命名项目和画布.*视频参数.*直接保存到云端.*旧版项目只读/);
      assert.match(panel.text,/删除草稿节点及其连线和星标.*撤销.*上一次编辑/);
    }
    if(choice==='write'){
      write.checked=true;
      write.change();
      await click('允许读写访问');
    }else await click(choice==='deny'?'拒绝':'允许只读访问');
    assert.deepEqual(calls.slice(1),[{op:'consent',subject:'42',flow:'mock',choice,mode:'direct'}]);
    assert.deepEqual(redirects,[redirect]);
  }
});

const offered={account,generationAvailable:true,pending:{...writable,redirectUri}};
const toggle=(box,checked)=>{box.checked=checked;box.change()};

test('paid consent requires a separate opt-in, forces write and never accompanies denial',async()=>{
  for(const choice of ['read','write','paid','deny']){
    const {panel,calls,click}=await portal([offered,{redirect:redirectUri}],'/consent?flow=mock');
    const [read,write,paid]=panel.querySelectorAll('input');
    assert.ok(read.checked&&read.disabled);
    assert.equal(write.checked,false);
    assert.equal(paid.checked,false);
    assert.match(panel.text,/图片和视频模型及报价.*查询不扣费.*付费生成图片和视频.*同时允许新建和编辑/);
    assert.match(panel.text,/官网账号余额扣除.*每次生成无需再到网页确认.*随时.*关闭.*无法查询余额/);
    if(choice==='write')toggle(write,true);
    if(choice==='paid'||choice==='deny'){
      toggle(paid,true);
      assert.equal(write.checked,true);
      assert.match(panel.text,/允许读写和付费生成/);
    }
    assert.deepEqual(calls,[{op:'describe',flow:'mock'}]);
    await click({read:'允许只读访问',write:'允许读写访问',paid:'允许读写和付费生成',deny:'拒绝'}[choice]);
    assert.deepEqual(calls.slice(1),[{op:'consent',subject:'42',flow:'mock',mode:'direct',
      choice:choice==='paid'?'write':choice,...(choice==='paid'&&{generation:true})}]);
  }
});

test('opting back out restores only the explicit edit choice, and removing write also clears paid access',async()=>{
  const {panel,click,calls}=await portal([offered,{redirect:redirectUri}],'/consent?flow=mock');
  const [,write,paid]=panel.querySelectorAll('input');
  toggle(paid,true);toggle(paid,false);
  assert.equal(write.checked,false);
  assert.match(panel.text,/允许只读访问/);
  toggle(write,true);toggle(paid,true);toggle(paid,false);
  assert.equal(write.checked,true);
  assert.match(panel.text,/允许读写访问/);
  toggle(paid,true);toggle(write,false);
  assert.equal(paid.checked,false);
  await click('允许只读访问');
  assert.deepEqual(calls[1],{op:'consent',subject:'42',flow:'mock',mode:'direct',choice:'read'});
});

test('read-only clients and installations without an explicit availability signal cannot opt in',async()=>{
  for(const [app,flag] of [[client,true],[writable,false],[writable,'true'],[writable,undefined]]){
    const reply={account,pending:{...app,redirectUri},generationAvailable:flag};
    const {panel,click,calls}=await portal([reply,{redirect:redirectUri}],'/consent?flow=mock');
    assert.equal(panel.querySelectorAll('input').length,app===client?1:2);
    assert.doesNotMatch(panel.text,/允许付费生成|允许读写和付费生成/);
    await click('允许只读访问');
    assert.deepEqual(calls[1],{op:'consent',subject:'42',flow:'mock',choice:'read',mode:'direct'});
  }
});

const direct={...writable,id:'direct',createdAt:1,mode:'direct',generation:false};
const grants=(...grants)=>({account,generationAvailable:true,grants});
function assertSwitches(panel,expected){
  const switches=panel.querySelectorAll('button').filter(b=>b.getAttribute('role')==='switch');
  assert.deepEqual(switches.map(b=>[b.textContent,b.getAttribute('aria-checked')]),
    expected.map(on=>[on?'关闭付费生成':'开通付费生成',String(on)]));
  const rows=panel.querySelectorAll('div').filter(node=>node.className==='permission-setting'&&
    node.querySelectorAll('button').some(button=>switches.includes(button)));
  assert.deepEqual(rows.map(row=>row.querySelectorAll('small')[0].textContent),
    expected.map(on=>on?'AI 现在可以帮你在画布上生图了。':'想让 AI 帮你在画布上生图，请打开此开关。'));
}

test('management shows the account and app permissions with guidance for enabling image generation',async()=>{
  const {panel,buttons}=await portal([grants(direct)],'/manage');
  assert.match(panel.text,/授权管理\s*当前账号\s*测试用户\s*ID 42\s*编辑应用/);
  assert.match(panel.text,/可读写.*一次授权.*付费生成.*未开通/);
  assert.doesNotMatch(panel.text,/费用从账号余额扣除/);
  assert.deepEqual(buttons().map(b=>b.textContent),['解除绑定','开通付费生成']);
  assertSwitches(panel,[false]);
});

test('management confirms the selected application before enabling and turns off without another confirmation',async()=>{
  const other={...direct,id:'other',clientName:'其他应用',clientId:'other-editor'};
  const before=grants(other,direct),after=grants(other,{...direct,generation:true});
  const {panel,document,buttons,click,calls,prompts}=await portal([before,{},after,{},before],'/manage');
  const selectedSwitch=()=>buttons().find(b=>b.getAttribute('aria-label')==='编辑应用 付费生成');
  await selectedSwitch().click();
  assert.match(panel.text,/测试用户.*为此应用开通付费生成/s);
  assert.match(panel.text,/编辑应用\s*应用编号 editor.*应用可直接生成图片和视频，费用从账号余额扣除，无需逐次确认。可随时关闭。/s);
  assert.doesNotMatch(panel.text,/其他应用/);
  assert.deepEqual(buttons().map(b=>b.textContent),['取消','确认开通付费生成']);
  assert.equal(document.activeElement,buttons()[0]);
  await click('取消');
  assert.deepEqual(calls,[{op:'manage'}]);
  assertSwitches(panel,[false,false]);
  assert.equal(document.activeElement,selectedSwitch());
  await selectedSwitch().click();
  await Promise.all([click('确认开通付费生成'),click('确认开通付费生成')]);
  assert.deepEqual(calls,[{op:'manage'},{op:'setGeneration',id:'direct',subject:'42',allow:true},{op:'manage'}]);
  assert.match(panel.text,/其他应用.*付费生成.*未开通.*编辑应用.*付费生成.*已开通/);
  assertSwitches(panel,[false,true]);
  assert.equal(document.activeElement,selectedSwitch());
  await click('关闭付费生成');
  assert.deepEqual(calls.slice(3),[{op:'setGeneration',id:'direct',subject:'42',allow:false},{op:'manage'}]);
  assert.doesNotMatch(panel.text,/已开通/);
  assertSwitches(panel,[false,false]);
  assert.equal(document.activeElement,selectedSwitch());
  assert.deepEqual(prompts,[]);
});

test('legacy mode must switch first, read grants stay read-only, and upgrading never enables billing',async()=>{
  const read={...client,id:'read',createdAt:2,mode:'direct'};
  const legacy={...direct,mode:'confirm'};
  const {panel,click,buttons,calls}=await portal([grants(read,legacy),{},grants(read,direct)],'/manage');
  assert.match(panel.text,/测试应用.*只读.*一次授权.*重新授权并选择读写权限.*编辑应用.*可读写.*逐次确认/);
  assert.deepEqual(buttons().map(b=>b.textContent),['解除绑定','解除绑定','改为一次授权']);
  await click('改为一次授权');
  assert.deepEqual(calls,[{op:'manage'},{op:'enableDirect',id:'direct',subject:'42',mode:'direct'},{op:'manage'}]);
  assert.deepEqual(buttons().map(b=>b.textContent),['解除绑定','解除绑定','开通付费生成']);
  assertSwitches(panel,[false]);
});

test('existing paid grants can still be disabled during service unavailability',async()=>{
  const enabled={...direct,generation:true};
  const {panel,calls,buttons,click}=await portal([{account,grants:[enabled],generationAvailable:false},{},
    {account,grants:[direct],generationAvailable:false}],'/manage');
  assert.deepEqual(buttons().map(b=>b.textContent),['解除绑定','关闭付费生成']);
  assertSwitches(panel,[true]);
  await click('关闭付费生成');
  assert.deepEqual(calls,[{op:'manage'},{op:'setGeneration',id:'direct',subject:'42',allow:false},{op:'manage'}]);
  assert.deepEqual(buttons().map(b=>b.textContent),['解除绑定']);
  assert.doesNotMatch(panel.text,/付费生成/);
  assert.match(panel.text,/编辑应用.*可读写.*一次授权/);
});

test('uncertain billing decisions can only refresh the grant list and never replay a change',async()=>{
  const {panel,calls,buttons,click}=await portal([grants(direct),new Response('',{status:503}),grants(direct)],'/manage');
  await click('开通付费生成');
  await click('确认开通付费生成');
  assert.match(panel.text,/重新查看授权状态/);
  assert.deepEqual(buttons().map(b=>b.textContent),['重新查看']);
  await click('重新查看');
  assert.deepEqual(calls.map(c=>c.op),['manage','setGeneration','manage']);
});

test('switching a single legacy grant takes one click, never requests broader scopes and reloads its state',async()=>{
  for(const app of [client,writable]){
    const grant={...app,id:'old',createdAt:1,mode:'confirm'};
    const other={...client,id:'other',clientName:'其他应用',createdAt:2,mode:'direct'};
    const before={account,grants:[other,grant]};
    const after={account,grants:[other,{...grant,mode:'direct'}]};
    const {panel,calls,click,prompts,buttons}=await portal([before,{},after],'/manage');
    assert.match(panel.text,app===client?/测试应用.*只读.*逐次确认.*不能修改画布/:/编辑应用.*可读写.*逐次确认.*修改将自动保存到云端/);
    assert.match(panel.text,/可直接读取画布和提示词.*已提交的申请仍需单独确认/);
    assert.deepEqual(buttons().map(b=>b.textContent),['解除绑定','解除绑定','改为一次授权']);
    assert.deepEqual(calls,[{op:'manage'}]);
    await Promise.all([click('改为一次授权'),click('改为一次授权')]);
    assert.deepEqual(prompts,[]);
    assert.deepEqual(calls,[{op:'manage'},{op:'enableDirect',id:'old',subject:'42',mode:'direct'},{op:'manage'}]);
    assert.match(panel.text,app===client?/测试应用.*只读.*一次授权/:/编辑应用.*可读写.*一次授权/);
    assert.doesNotMatch(panel.text,/逐次确认/);
    assert.deepEqual(buttons().map(b=>b.textContent),['解除绑定','解除绑定']);
  }
});

test('canceling revocation leaves access and the paid switch untouched',async()=>{
  const {panel,calls,click,prompts,buttons}=await portal([grants({...direct,generation:true})],'/manage',{confirm:false});
  const before=panel.text;
  await click('解除绑定');
  assert.equal(prompts.length,1);
  assert.match(prompts[0],/编辑应用.*无法访问画布或领取结果.*待确认的申请也会失效/s);
  assert.deepEqual(calls,[{op:'manage'}]);
  assert.equal(panel.text,before);
  assertSwitches(panel,[true]);
  assert.ok(buttons().every(b=>!b.disabled));
});

test('direct grants remain revocable and refresh the list after removal',async()=>{
  const grant={...client,id:'active',createdAt:1,mode:'direct'};
  const {panel,calls,click,prompts}=await portal([{account,grants:[grant]},{revoked:true},{account,grants:[]}],'/manage');
  await click('解除绑定');
  assert.equal(prompts.length,1);
  assert.deepEqual(calls,[{op:'manage'},{op:'revoke',id:'active',subject:'42'},{op:'manage'}]);
  assert.match(panel.text,/还没有已授权的应用/);
});

test('a stale or uncertain upgrade can only reload management, never resubmit the decision',async()=>{
  const grant={...client,id:'old',createdAt:1,mode:'confirm'};
  for(const [status,message] of [[409,/登录账号已变化/],[410,/授权已失效/],[503,/重新查看授权状态/]]){
    const {panel,calls,buttons,click}=await portal([{account,grants:[grant]},Response.json({},{status}),{account,grants:[]}],'/manage');
    await click('改为一次授权');
    assert.match(panel.text,message);
    assert.deepEqual(buttons().map(b=>b.textContent),['重新查看']);
    await click('重新查看');
    assert.deepEqual(calls.map(c=>c.op),['manage','enableDirect','manage']);
  }
});
