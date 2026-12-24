import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createApp} from '../app.mjs';

const origin='https://127.0.0.1', resource=origin+'/mcp';
const scope='canvas:read canvas:write';
const account={subject:'42',name:'Tester'};
const list='studio_v2_list_projects', get='studio_v2_get_project';
const create='studio_v2_create_project', edit='studio_v2_edit_project';
const result='canvas_operation_result';

async function fixture(t,choice) {
  const siteToken=randomBytes(32).toString('base64url');
  const events=[];
  let state={revision:0,manifest:null};
  const workspace={
    async read(actor) {
      assert.equal(actor.subject,account.subject);
      events.push('read');
      return structuredClone(state);
    },
    async write(actor,body) {
      assert.equal(actor.subject,account.subject);
      assert.equal(body.baseRevision,state.revision);
      events.push('write');
      state={revision:state.revision+1,manifest:structuredClone(body.manifest)};
      return structuredClone(state);
    }
  };
  const site={async authenticate(bearer,signal) {
    signal.throwIfAborted();
    assert.equal(bearer,siteToken);
    return {...account,workspace};
  }};
  const db=new DatabaseSync(':memory:');
  const {app,close}=createApp({origin,db,clientSecretKey:randomBytes(32),site});
  const listener=app.listen(0,'127.0.0.1');
  let client;
  t.after(async()=>{
    try {
      await client?.close();
      await close();
    } finally {
      await new Promise(done=>{listener.close(done);listener.closeAllConnections()});
      if (db.isOpen) db.close();
    }
  });
  await once(listener,'listening');
  // The public origin models a TLS terminator. Only the ephemeral listener receives traffic.
  const base='http://127.0.0.1:'+listener.address().port;
  const request=(path,init)=>fetch(base+'/canvas-oauth/'+path,{...init,redirect:'manual'});
  const form=(path,params)=>request(path,{method:'POST',body:new URLSearchParams(params)});
  async function json(path,body,headers={},expected=200) {
    const response=await request(path,{method:'POST',body:JSON.stringify(body),
      headers:{'Content-Type':'application/json',...headers}});
    assert.equal(response.status,expected,path+' '+(body.op??''));
    return response.json();
  }
  const ui=body=>json('ui',body,{Origin:origin,Authorization:'Bearer '+siteToken});
  const redirect_uri=base+'/callback';
  const registration=await json('register',{
    client_name:'Roundtrip',redirect_uris:[redirect_uri],token_endpoint_auth_method:'none',
    grant_types:['authorization_code','refresh_token'],response_types:['code'],scope
  },{},201);
  const {client_id}=registration;
  assert.ok(client_id);
  assert.equal(registration.client_secret,undefined);
  const code_verifier=randomBytes(32).toString('base64url');
  const code_challenge=createHash('sha256').update(code_verifier).digest('base64url');
  const params=new URLSearchParams({client_id,redirect_uri,scope,resource,response_type:'code',
    state:'roundtrip',code_challenge,code_challenge_method:'S256'});
  const authorization=await request('authorize?'+params);
  assert.equal(authorization.status,303);
  const consent=new URL(authorization.headers.get('location'));
  assert.equal(consent.origin+consent.pathname,origin+'/canvas-oauth/consent');
  const flow=consent.searchParams.get('flow');
  assert.ok(flow);
  const description=await ui({op:'describe',flow});
  assert.deepEqual(description.account,account);
  assert.equal(description.pending.clientId,client_id);
  assert.deepEqual(description.pending.scopes,scope.split(' '));
  const {redirect}=await ui({op:'consent',flow,choice,subject:account.subject});
  const callback=new URL(redirect);
  assert.equal(callback.origin+callback.pathname,redirect_uri);
  assert.equal(callback.searchParams.get('state'),'roundtrip');
  const code=callback.searchParams.get('code');
  if (choice==='deny') {
    assert.equal(callback.searchParams.get('error'),'access_denied');
    assert.equal(code,null);
    return {ui,events};
  }
  assert.ok(code);
  const exchange=await form('token',{client_id,code,code_verifier,redirect_uri,resource,
    grant_type:'authorization_code'});
  assert.equal(exchange.status,200);
  const tokens=await exchange.json();
  assert.equal(tokens.scope,choice==='read'?'canvas:read':scope);
  assert.ok(tokens.access_token && tokens.refresh_token);
  async function reconnect() {
    await client?.close();
    client=new Client({name:'roundtrip',version:'1'});
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp',base),{
      requestInit:{headers:{Authorization:'Bearer '+tokens.access_token}}
    }));
  }
  await reconnect();
  const call=(name,args={})=>client.callTool({name,arguments:args});
  async function success(name,args) {
    const reply=await call(name,args);
    assert.notEqual(reply.isError,true,JSON.stringify(reply.content));
    return reply.structuredContent;
  }
  async function pending(name,args={}) {
    const before=events.length;
    const operation=await success(name,args);
    assert.equal(operation.status,'pending');
    assert.match(operation.id,/^[A-Za-z0-9_-]{32}$/);
    const {id}=operation;
    assert.equal(operation.url,origin+'/canvas-oauth/confirm?id='+id);
    assert.deepEqual(await success(result,{id}),{status:'pending',id});
    const details=await ui({op:'operation',id});
    assert.equal(details.pending.action.name,name);
    const {readApprovalId,...actionArgs}=args;
    assert.deepEqual(details.pending.action.args,actionArgs);
    assert.equal(events.length,before,'requesting approval must not touch the workspace');
    return id;
  }
  async function approve(name,args) {
    const id=await pending(name,args);
    const decision=await ui({op:'decide',id,allow:true,subject:account.subject});
    assert.equal(decision.status,'completed');
    return success(result,{id});
  }
  return {ui,events,get client(){return client},client_id,tokens,form,call,pending,approve,success,reconnect};
}

test('approved SDK calls list, create, open and edit a board, then site revocation ends access',async t=>{
  const {ui,events,client,client_id,tokens,form,approve}=await fixture(t,'write');
  assert.deepEqual((await client.listTools()).tools.map(tool=>tool.name).sort(),[list,get,create,edit,result].sort());
  const empty=await approve(list);
  assert.deepEqual(empty.projects,[]);
  const board=await approve(create,{revision:empty.revision,title:'Storyboard'});
  assert.equal(board.revision,1);
  const read={projectId:board.projectId,includeText:true};
  const opened=await approve(get,read);
  assert.equal(opened.title,'Storyboard');
  assert.deepEqual(opened.nodes,[]);
  const saved=await approve(edit,{projectId:board.projectId,revision:opened.revision,
    edits:[{op:'create',type:'text',text:'First scene'}]});
  assert.equal(saved.revision,2);
  const updated=await approve(get,read);
  assert.equal(updated.revision,saved.revision);
  assert.equal(updated.nodes[0].text,'First scene');
  assert.deepEqual(events,['read','read','write','read','read','write','read']);

  const {grants}=await ui({op:'manage'});
  assert.equal(grants.length,1);
  assert.equal(grants[0].clientId,client_id);
  await ui({op:'revoke',id:grants[0].id,subject:account.subject});
  assert.deepEqual((await ui({op:'manage'})).grants,[]);
  await assert.rejects(client.listTools(),{code:401});
  const refresh=await form('token',{client_id,grant_type:'refresh_token',refresh_token:tokens.refresh_token,resource});
  assert.equal(refresh.status,400);
  assert.equal((await refresh.json()).error,'invalid_grant');
});

test('reconnected SDK clients can collect reads and use each read approval for one pending write',async t=>{
  const {ui,events,call,pending,success,reconnect}=await fixture(t,'write');
  async function collect(id) {
    const decision=await ui({op:'decide',id,allow:true,subject:account.subject});
    assert.equal(decision.status,'completed');
    await reconnect();
    return success(result,{id});
  }
  async function writeOnce(name,args) {
    await reconnect();
    const id=await pending(name,args);
    // The first write is still pending, so a changed revision cannot explain the rejection.
    await reconnect();
    const replay=await call(name,args);
    assert.equal(replay.isError,true);
    assert.equal(JSON.parse(replay.content[0].text).error.code,'REFRESH_REQUIRED');
    return collect(id);
  }
  const listId=await pending(list);
  const empty=await collect(listId);
  assert.deepEqual(empty.projects,[]);
  const board=await writeOnce(create,{readApprovalId:listId,revision:empty.revision,title:'Reconnect'});
  const getId=await pending(get,{projectId:board.projectId});
  const opened=await collect(getId);
  assert.equal(opened.title,'Reconnect');
  const saved=await writeOnce(edit,{readApprovalId:getId,projectId:board.projectId,revision:opened.revision,
    edits:[{op:'create',type:'text',text:'After reconnect'}]});
  assert.equal(saved.revision,2);
  assert.deepEqual(events,['read','read','write','read','read','write']);
});

test('a large batch still requires consent, and bad references have a precise error',async t=>{
  const {approve,call,events}=await fixture(t,'write');
  const start=await approve(list);
  const {projectId}=await approve(create,{revision:start.revision,title:'Long copy'});
  const {revision}=await approve(get,{projectId});
  const invalid=await call(edit,{projectId,revision,edits:[{op:'move',nodeId:'$missing',x:0,y:0}]});
  assert.equal(invalid.isError,true);
  assert.equal(JSON.parse(invalid.content[0].text).error.code,'UNKNOWN_REFERENCE');
  const edits=['甲','乙'].map(c=>({op:'create',type:'text',text:c.repeat(20000)}));
  const saved=await approve(edit,{projectId,revision,edits});
  assert.equal(saved.revision,2);
  assert.deepEqual(events,['read','read','write','read','read','write']);
});

test('the client can wait for a decision and collect it without asking twice',async t=>{
  const {ui,events,call,pending,success}=await fixture(t,'read');
  const id=await pending(list);
  for(const waitSeconds of [-1,0.2,26,null,'5']) {
    const invalid=await call(result,{id,waitSeconds});
    assert.equal(JSON.parse(invalid.content[0].text).error.code,'INVALID_ARGUMENTS');
  }
  const collecting=success(result,{id,waitSeconds:3});
  await new Promise(resolve=>setTimeout(resolve,60));
  assert.deepEqual(events,[]);
  const decision=await ui({op:'decide',id,allow:true,subject:account.subject});
  assert.equal(decision.status,'completed');
  assert.deepEqual((await collecting).projects,[]);
  assert.equal((await ui({op:'operation',id})).pending.collected,true);
  assert.deepEqual(events,['read']);
});

test('declining a pending write leaves the workspace untouched',async t=>{
  const {ui,events,call,pending,approve}=await fixture(t,'write');
  const {revision}=await approve(list);
  const id=await pending(create,{title:'Declined',revision});
  const decision=await ui({op:'decide',id,allow:false,subject:account.subject});
  assert.equal(decision.status,'declined');
  const reply=await call(result,{id});
  assert.equal(reply.isError,true);
  assert.equal(JSON.parse(reply.content[0].text).error.code,'USER_DECLINED');
  assert.deepEqual(events,['read']);
  assert.deepEqual((await approve(list)).projects,[]);
});

test('read-only consent limits tools and OAuth revocation ends the session',async t=>{
  const {ui,client,client_id,tokens,form,approve,call,events}=await fixture(t,'read');
  assert.deepEqual((await client.listTools()).tools.map(tool=>tool.name).sort(),[list,get,result].sort());
  const empty=await approve(list);
  assert.deepEqual(empty.projects,[]);
  const denied=await call(create,{revision:empty.revision,title:'Read only'});
  assert.equal(denied.isError,true);
  assert.equal(JSON.parse(denied.content[0].text).error.code,'NO_PERMISSION');
  assert.deepEqual(events,['read']);
  const revoked=await form('revoke',{client_id,token:tokens.refresh_token,token_type_hint:'refresh_token'});
  assert.equal(revoked.status,200);
  assert.deepEqual((await ui({op:'manage'})).grants,[]);
  await assert.rejects(client.listTools(),{code:401});
});

test('denying client consent returns no authorization code or grant',async t=>{
  const {ui,events}=await fixture(t,'deny');
  assert.deepEqual((await ui({op:'manage'})).grants,[]);
  assert.deepEqual(events,[]);
});
