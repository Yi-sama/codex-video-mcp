import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createApp} from '../app.mjs';
import {homePlan} from '../lib/home.mjs';

const origin='https://127.0.0.1', resource=origin+'/mcp';
const scope='canvas:read canvas:write', subject='42';
const list='studio_v2_list_projects', get='studio_v2_get_project';
const create='studio_v2_create_project', edit='studio_v2_edit_project', result='canvas_operation_result';

// Exercise OAuth and the SDK over loopback, with separate browser and direct adapters.
async function fixture(t,{choice='write',legacy=false,plan}={}) {
  const db=new DatabaseSync(':memory:');
  const siteToken=randomBytes(32).toString('base64url');
  const events=[], hooks={}, state={revision:0,manifest:null};
  const directWorkspace={
    plan,
    async read(actor,signal,action) {
      assert.equal(actor.subject,subject);
      signal.throwIfAborted();
      events.push('read');
      await hooks.onRead?.(action);
      return structuredClone(state);
    },
    async write(actor,body,signal) {
      assert.equal(actor.subject,subject);
      assert.equal(actor.writable,true);
      assert.equal(body.baseRevision,state.revision);
      signal.throwIfAborted();
      events.push('write');
      hooks.beforeSave?.();
      state.revision++;
      state.manifest=structuredClone(body.manifest);
      hooks.afterSave?.();
      return structuredClone(state);
    }
  };
  const site={directWorkspace,async authenticate(token) {
    assert.equal(token,siteToken);
    return {subject,name:'Tester',workspace:{plan,
      async read(actor,signal,action){
        events.push('confirmed');
        await hooks.onRead?.(action);
        return structuredClone(state);
      }
    }};
  }};
  const {app,close}=createApp({origin,db,site,clientSecretKey:randomBytes(32)});
  const listener=app.listen(0,'127.0.0.1');
  let client;
  t.after(async()=>{
    try {
      await client?.close();
      await close();
    } finally {
      await new Promise(done=>{listener.close(done);listener.closeAllConnections()});
      if(db.isOpen)db.close();
    }
  });
  await once(listener,'listening');
  const base='http://127.0.0.1:'+listener.address().port;
  const request=(path,init)=>fetch(base+'/canvas-oauth/'+path,{...init,redirect:'manual'});
  async function post(path,body,headers={}) {
    const response=await request(path,{method:'POST',body:JSON.stringify(body),
      headers:{'Content-Type':'application/json',...headers}});
    assert.ok(response.ok,path+' '+(body.op??'')+' returned '+response.status);
    return response.json();
  }
  const ui=body=>post('ui',{subject,...body},{Origin:origin,Authorization:'Bearer '+siteToken});
  const redirect_uri=base+'/callback';
  const {client_id}=await post('register',{
    client_name:'Direct',redirect_uris:[redirect_uri],token_endpoint_auth_method:'none',
    grant_types:['authorization_code','refresh_token'],response_types:['code'],scope
  });
  const code_verifier=randomBytes(32).toString('base64url');
  const code_challenge=createHash('sha256').update(code_verifier).digest('base64url');
  const params=new URLSearchParams({client_id,redirect_uri,scope,resource,response_type:'code',
    state:'direct',code_challenge,code_challenge_method:'S256'});
  const auth=await request('authorize?'+params);
  assert.equal(auth.status,303);
  const flow=new URL(auth.headers.get('location')).searchParams.get('flow');
  const {redirect}=await ui({op:'consent',flow,choice,...(!legacy && {mode:'direct'})});
  const code=new URL(redirect).searchParams.get('code');
  const exchange=await request('token',{method:'POST',body:new URLSearchParams({
    client_id,code,code_verifier,redirect_uri,resource,grant_type:'authorization_code'
  })});
  assert.equal(exchange.status,200);
  const tokens=await exchange.json();
  assert.equal(tokens.scope,choice==='read'?'canvas:read':scope);
  const {grants:[grant]}=await ui({op:'manage'});
  async function reconnect() {
    await client?.close();
    client=new Client({name:'direct',version:'1'});
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp',base),{
      requestInit:{headers:{Authorization:'Bearer '+tokens.access_token}}
    }));
  }
  await reconnect();
  const call=(name,args={})=>client.callTool({name,arguments:args});
  async function success(name,args) {
    const response=await call(name,args);
    assert.notEqual(response.isError,true,JSON.stringify(response.content));
    return response.structuredContent;
  }
  async function failure(name,args,code) {
    const response=await call(name,args);
    assert.equal(response.isError,true);
    const {error}=JSON.parse(response.content[0].text);
    assert.equal(error.code,code);
    return error;
  }
  const receipts=()=>db.prepare('SELECT count(*) AS n FROM canvas_approvals').get().n;
  return {ui,events,hooks,state,grant,get client(){return client},reconnect,success,failure,receipts};
}

test('direct access lists, creates, reads and edits without approval requests',async t=>{
  const {client,success,failure,events,receipts}=await fixture(t);
  assert.equal(client.getServerVersion().version,'0.4.0');
  assert.match(client.getInstructions(),/direct access/i);
  const {tools}=await client.listTools();
  assert.deepEqual(tools.map(tool=>tool.name).sort(),[list,get,create,edit,result].sort());
  for (const tool of tools.filter(tool=>tool.name!==result)) {
    assert.match(tool.description,/direct access/i);
    assert.equal(tool.inputSchema.properties.readApprovalId,undefined);
  }
  const empty=await success(list);
  assert.deepEqual(empty.projects,[]);
  const board=await success(create,{revision:empty.revision,title:'Storyboard'});
  assert.equal(board.saved,true);
  const {projectId}=board;
  const draft={projectId,revision:board.revision,edits:[{op:'create',type:'text',text:'First scene'}]};
  await success(list);
  assert.match((await failure(edit,draft,'REFRESH_REQUIRED')).message,new RegExp(get));
  const opened=await success(get,{projectId});
  assert.equal(opened.revision,board.revision);
  await failure(edit,{...draft,projectId:'another'},'REFRESH_REQUIRED');
  await failure(edit,{...draft,revision:0},'REFRESH_REQUIRED');
  const saved=await success(edit,draft);
  assert.equal(saved.revision,2);
  const updated=await success(get,{projectId,includeText:true});
  assert.equal(updated.nodes[0].text,'First scene');
  assert.deepEqual(events,['read','read','write','read','read','read','write','read']);
  assert.equal(receipts(),0);
});

test('direct read-only consent still limits tools and denies writes',async t=>{
  const {client,success,failure,events,receipts}=await fixture(t,{choice:'read'});
  assert.deepEqual((await client.listTools()).tools.map(tool=>tool.name).sort(),[list,get,result].sort());
  const {revision}=await success(list);
  await failure(create,{revision,title:'Read only'},'NO_PERMISSION');
  await failure(edit,{},'NO_PERMISSION');
  assert.deepEqual(events,['read']);
  assert.equal(receipts(),0);
});

test('an open connection picks up an upgrade but old receipts cannot replace a direct read',async t=>{
  const {client,ui,grant,success,failure,events,receipts,reconnect}=await fixture(t,{legacy:true});
  const creation=async()=>(await client.listTools()).tools.find(tool=>tool.name===create);
  assert.ok((await creation()).inputSchema.properties.readApprovalId);
  const {id,status}=await success(list);
  assert.equal(status,'pending');
  await ui({op:'decide',id,allow:true});
  const {revision}=await success(result,{id});
  const args={revision,title:'Upgrade'};
  await ui({op:'enableDirect',id:grant.id,mode:'direct'});
  assert.equal((await creation()).inputSchema.properties.readApprovalId,undefined);
  assert.match((await creation()).description,/direct access/i);
  await failure(create,args,'REFRESH_REQUIRED');
  assert.deepEqual((await success(result,{id})).projects,[]);
  await failure(create,args,'REFRESH_REQUIRED');
  await failure(create,{...args,readApprovalId:id},'REFRESH_REQUIRED');
  assert.deepEqual((await success(list)).projects,[]);
  await reconnect();
  assert.match((await failure(create,args,'REFRESH_REQUIRED')).message,new RegExp(list));
  await success(list);
  assert.equal((await success(create,args)).saved,true);
  assert.deepEqual(events,['confirmed','read','read','read','write']);
  assert.equal(receipts(),1);
});

test('a stale snapshot, storage conflict and lost write acknowledgement never trigger a retry',async t=>{
  const {state,hooks,success,failure,events}=await fixture(t);
  const args={revision:(await success(list)).revision,title:'Only once'};
  state.revision++;
  state.manifest={version:1,canvas:null,assets:null,imageLogs:[],videoLogs:[]};
  await failure(create,args,'STALE_REVISION');
  assert.deepEqual(events,['read','read']);
  hooks.beforeSave=()=>{throw Error('STUDIO_CONFLICT')};
  args.revision=(await success(list)).revision;
  await failure(create,args,'STUDIO_CONFLICT');
  await failure(create,args,'REFRESH_REQUIRED');
  hooks.beforeSave=undefined;
  hooks.afterSave=()=>{throw new DOMException('Timeout','TimeoutError')};
  await success(list);
  assert.match((await failure(create,args,'SAVE_UNCERTAIN')).message,/切勿直接重试/);
  await failure(create,args,'REFRESH_REQUIRED');
  assert.equal((await success(list)).total,1);
  assert.deepEqual(events,['read','read','read','read','write','read','read','write','read']);
});

test('revoking during the storage read prevents a direct write and ends access',async t=>{
  const {ui,hooks,client,grant,events,success,failure}=await fixture(t);
  const {revision}=await success(list);
  hooks.onRead=()=>ui({op:'revoke',id:grant.id});
  await failure(create,{revision,title:'Revoked'},'NO_PERMISSION');
  assert.deepEqual(events,['read','read']);
  await assert.rejects(client.listTools(),{code:401});
});

test('an adapter can provide its own planner while the server enforces read-before-write',async t=>{
  const plan=(name,args,{revision})=>name===list
    ? {result:{revision,projects:[]}}
    : {result:{title:args.title},manifest:{boards:[args.title]}};
  const {state,success,failure}=await fixture(t,{plan});
  const args={title:'Alternative store',revision:0};
  await failure(create,args,'REFRESH_REQUIRED');
  await success(list);
  assert.equal((await success(create,args)).saved,true);
  assert.deepEqual(state.manifest,{boards:[args.title]});
});

for (const legacy of [false,true]) {
  test(`classic projects give import instructions in ${legacy?'confirmation':'direct'} mode`,async t=>{
    const {success,failure,hooks,ui,events,state}=await fixture(t,{legacy,plan:homePlan});
    state.classic={revision:4,manifest:{version:1,canvas:{projects:[
      {id:'board',title:'Old project',nodes:[],connections:[]}
    ]}}};
    const requests=[];
    hooks.onRead=action=>requests.push(action);
    async function approve(name,args) {
      const {id}=await success(name,args);
      await ui({op:'decide',id,allow:true});
      return {id};
    }
    const home=legacy ? await success(result,await approve(list)) : await success(list);
    assert.equal(home.projects[0].source,'classic');
    const read={projectId:home.projects[0].id};
    const board=legacy ? await success(result,await approve(get,read)) : await success(get,read);
    assert.equal(board.readOnly,true);
    assert.equal(board.title,'Old project');
    const write={...read,revision:board.revision,edits:[{op:'create',type:'text'}]};
    const error=legacy ? await failure(result,await approve(edit,write),'CLASSIC_READ_ONLY') :
      await failure(edit,write,'CLASSIC_READ_ONLY');
    assert.match(error.message,/官网打开.*导入.*编辑/);
    assert.deepEqual(requests,[{name:list,args:{}},{name:get,args:read},{name:edit,args:write}]);
    assert.equal(events.includes('write'),false);
  });
}
