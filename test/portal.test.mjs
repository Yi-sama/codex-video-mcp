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
  constructor(tag){this.tag=tag}
  append(...children){this.children.push(...children)}
  replaceChildren(...children){this.children=children}
  addEventListener(event,listener){this[event]=listener}
  querySelectorAll(tag){
    return this.children.flatMap(child=>child.tag===tag?[child]:child.querySelectorAll(tag));
  }
  get text(){return [this.textContent,...this.children.map(child=>child.text)].join(' ')}
}
async function portal(replies,path='/confirm?id=request'){
  const panel=new Element('section'),nav=new Element('a'),calls=[];
  const document={getElementById:id=>({panel,nav})[id],createElement:tag=>new Element(tag),addEventListener(){}};
  async function fetch(url,init){
    if(url==='/api/user/auth/refresh')return Response.json({success:true,data:{access_token:'mock'}});
    if(url==='/api/video-studio/session')return Response.json({success:true,data:{token:'mock'}});
    assert.equal(url,'/canvas-oauth/ui');
    calls.push(JSON.parse(init.body));
    const reply=replies.shift();
    return reply instanceof Response?reply:Response.json(reply);
  }
  await runInNewContext(source,{document,fetch,navigator:{},URL,URLSearchParams,
    location:new URL('https://example.test/canvas-oauth'+path)});
  const buttons=()=>panel.querySelectorAll('button');
  return {calls,panel,buttons,click:text=>buttons().find(b=>b.textContent===text).click()};
}

test('confirmation and result show separate full local deadlines, and a double click submits only once',async()=>{
  const {panel,calls,click,buttons}=await portal([pending,{status:'completed',writing:true,expiresAt,collected:false}]);
  assert.match(panel.text,/2030年12月31日 23:55.*24 小时/);
  assert.match(panel.text,/private-board/);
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
  await click('允许本次读取');
  assert.match(panel.text,/读取已完成.*2031年1月1日 00:10/);
  assert.deepEqual(calls.map(c=>c.op),['operation','decide','operation']);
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

test('connection guide distinguishes long-term binding from per-operation deadlines',async()=>{
  const {panel,calls}=await portal([],'');
  assert.match(panel.text,/绑定长期有效.*随时.*解除.*确认链接有效期为 24 小时.*结果另保留 24 小时/);
  assert.deepEqual(calls,[]);
});

test('consent and management show revocable binding without taking action',async()=>{
  const client={clientName:'测试应用',clientId:'example',scopes:['canvas:read']};
  const consent=await portal([{account,pending:{...client,redirectUri:'https://example.test/return'}}],'/consent?flow=mock');
  assert.match(consent.panel.text,/绑定长期有效.*随时.*解除.*每次读写/);
  assert.deepEqual(consent.calls,[{op:'describe',flow:'mock'}]);
  const manage=await portal([{account,grants:[{...client,createdAt:1}]}],'/manage');
  assert.match(manage.panel.text,/绑定长期有效.*随时解除.*无法访问画布或领取结果/);
  assert.deepEqual(manage.calls,[{op:'manage'}]);
});
