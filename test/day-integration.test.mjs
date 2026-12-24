import assert from 'node:assert/strict';
import {createHash,randomBytes} from 'node:crypto';
import {once} from 'node:events';
import {mkdtempSync,rmdirSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import test from 'node:test';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createApp} from '../app.mjs';

const origin='https://127.0.0.1', resource=origin+'/mcp';
const scope='canvas:read canvas:write', day=24*60*60*1000;
const list='studio_v2_list_projects', create='studio_v2_create_project', result='canvas_operation_result';
const owner={subject:'42',name:'Owner'}, other={subject:'43',name:'Other'};

async function fixture(t) {
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)});
  const clientSecretKey=randomBytes(32);
  const dir=mkdtempSync(join(tmpdir(),'canvas-day-'));
  const databasePath=join(dir,'oauth.sqlite');
  const events=[];
  let state={revision:0,manifest:null};
  const workspace={
    async read(actor) {
      events.push('read');
      assert.equal(actor.subject,owner.subject);
      return structuredClone(state);
    },
    async write(actor,body) {
      events.push('write');
      assert.equal(actor.subject,owner.subject);
      assert.equal(body.baseRevision,state.revision);
      t.mock.timers.tick(5_000); // Keep the decision and the completion instants distinct.
      state={revision:state.revision+1,manifest:structuredClone(body.manifest)};
      return structuredClone(state);
    }
  };
  const site={async authenticate(bearer,signal) {
    signal.throwIfAborted();
    const account=[owner,other].find(a=>bearer==='site-'+a.subject);
    if(!account) throw Error('SIGN_IN');
    return {...account,workspace};
  }};
  let db,server,listener,base,client,tokens;
  async function start() {
    db=new DatabaseSync(databasePath);
    db.exec('PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL;');
    server=createApp({origin,db,clientSecretKey,site});
    listener=server.app.listen(0,'127.0.0.1');
    await once(listener,'listening');
    base='http://127.0.0.1:'+listener.address().port;
  }
  async function stop() {
    try {
      await client?.close();
      await server?.close();
    } finally {
      if(listener?.listening) await new Promise(done=>{listener.close(done);listener.closeAllConnections()});
      if(db?.isOpen) db.close();
    }
  }
  t.after(async()=>{
    try { await stop() } finally {
      for(const suffix of ['','-wal','-shm','-journal']) rmSync(databasePath+suffix,{force:true});
      rmdirSync(dir);
    }
  });
  await start();

  // Only use the loopback listener, including after each app restart.
  const request=(path,init)=>fetch(base+'/canvas-oauth/'+path,{...init,redirect:'manual'});
  async function post(path,body,expected,headers={}) {
    const res=await request(path,{method:'POST',body:JSON.stringify(body),
      headers:{'Content-Type':'application/json',...headers}});
    assert.equal(res.status,expected,body.op??path);
    if(res.ok) return res.json();
    return res.text();
  }
  const ui=(body,status=200,account=owner)=>post('ui',body,status,{
    Origin:origin,Authorization:'Bearer site-'+account.subject
  });
  const redirect_uri=base+'/callback';
  const {client_id}=await post('register',{
    client_name:'Day test',redirect_uris:[redirect_uri],token_endpoint_auth_method:'none',
    grant_types:['authorization_code','refresh_token'],response_types:['code'],scope
  },201);
  const code_verifier=randomBytes(32).toString('base64url');
  const code_challenge=createHash('sha256').update(code_verifier).digest('base64url');
  const params=new URLSearchParams({client_id,redirect_uri,resource,scope,response_type:'code',
    state:'day',code_challenge,code_challenge_method:'S256'});
  const authorization=await request('authorize?'+params);
  assert.equal(authorization.status,303);
  const flow=new URL(authorization.headers.get('location')).searchParams.get('flow');
  const {redirect}=await ui({op:'consent',flow,subject:owner.subject,choice:'write'});
  const code=new URL(redirect).searchParams.get('code');
  async function connect(grant) {
    const response=await request('token',{method:'POST',body:new URLSearchParams({client_id,resource,...grant})});
    assert.equal(response.status,200,grant.grant_type);
    tokens=await response.json();
    assert.ok(tokens.access_token && tokens.refresh_token);
    client=new Client({name:'day-test',version:'1'});
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp',base),{
      requestInit:{headers:{Authorization:'Bearer '+tokens.access_token}}
    }));
  }
  await connect({grant_type:'authorization_code',code,code_verifier,redirect_uri});
  async function restartAfter(ms) {
    await stop();
    t.mock.timers.tick(ms);
    await start();
    await connect({grant_type:'refresh_token',refresh_token:tokens.refresh_token});
  }
  const call=(name,args={})=>client.callTool({name,arguments:args});
  async function success(name,args) {
    const reply=await call(name,args);
    assert.notEqual(reply.isError,true,JSON.stringify(reply.content));
    return reply.structuredContent;
  }
  async function issue(name,args) {
    const ticket=await success(name,args);
    assert.equal(ticket.status,'pending');
    assert.equal(ticket.url,origin+'/canvas-oauth/confirm?id='+ticket.id);
    return ticket;
  }
  async function expectError(id,code) {
    const reply=await call(result,{id});
    assert.equal(reply.isError,true);
    assert.equal(JSON.parse(reply.content[0].text).error.code,code);
  }
  const decide=(id,allow=true,status=200,account=owner)=>ui({op:'decide',id,allow,subject:account.subject},status,account);
  async function details(id,status) {
    const {account,pending}=await ui({op:'operation',id});
    assert.deepEqual(account,owner);
    assert.equal(pending.status,status);
    if(status!=='pending') {
      assert.equal(pending.action,undefined);
      assert.equal(pending.response,undefined);
    }
    return pending;
  }
  return {events,ui,issue,decide,details,restartAfter,expectError,success,call};
}

test('a write approved at 23h59 survives restarts and its result lasts a full day from completion',async t=>{
  const {events,issue,decide,details,restartAfter,expectError,success}=await fixture(t);
  const {id:read}=await issue(list);
  assert.equal((await decide(read)).status,'completed');
  const {revision}=await success(result,{id:read});
  const title='Private storyboard';
  const {id,expiresAt}=await issue(create,{title,revision,readApprovalId:read});
  assert.equal(expiresAt,Date.now()+day);
  const {id:unanswered}=await issue(list);
  await restartAfter(day-60_000);
  assert.deepEqual(await success(result,{id}),{status:'pending',id});
  assert.deepEqual((await details(id,'pending')).action.args,{title,revision});
  assert.deepEqual(events,['read']);
  const receipt=await decide(id);
  assert.equal(receipt.status,'completed');
  const resultDeadline=Date.now()+day;
  assert.equal(receipt.expiresAt,resultDeadline);
  assert.ok(!JSON.stringify(receipt).includes(title));
  assert.deepEqual(events,['read','read','write']);
  assert.ok(!JSON.stringify(await details(id,'completed')).includes(title));
  await decide(id,true,409);

  // Both tickets have reached their original deadline. Only the unanswered one expired.
  await restartAfter(expiresAt-Date.now());
  await details(unanswered,'expired');
  await expectError(unanswered,'APPROVAL_EXPIRED');
  assert.ok(!JSON.stringify(await details(id,'completed')).includes(title));
  await decide(id,true,409);
  const saved=await success(result,{id});
  assert.equal(saved.saved,true);
  assert.equal(saved.revision,revision+1);
  assert.equal(saved.title,title);

  await restartAfter(resultDeadline-Date.now()-1);
  assert.deepEqual(await success(result,{id}),saved);
  t.mock.timers.tick(1);
  await details(id,'result_expired');
  await expectError(id,'RESULT_EXPIRED');
  assert.deepEqual(events,['read','read','write']);
});

test('late reads still require the correct account and a live grant after restart',async t=>{
  const {events,ui,issue,decide,details,restartAfter,expectError,call}=await fixture(t);
  const {id}=await issue(list), {id:declined}=await issue(list), {id:pending}=await issue(list);
  await restartAfter(1_000);
  await details(id,'pending');
  await ui({op:'operation',id},403,other);
  await decide(id,true,403,other);
  await restartAfter(day-61_000);
  assert.equal((await decide(declined,false)).status,'declined');
  await details(declined,'declined');
  await decide(declined,true,409);
  await expectError(declined,'USER_DECLINED');
  assert.deepEqual(events,[]);
  assert.equal((await decide(id)).status,'completed');
  await restartAfter(1_000);
  await details(id,'completed');
  await details(pending,'pending');
  const {grants}=await ui({op:'manage'});
  assert.equal((await ui({op:'revoke',id:grants[0].id,subject:owner.subject})).revoked,true);
  await ui({op:'operation',id},410);
  await ui({op:'operation',id:pending},410);
  await decide(pending,true,410);
  await assert.rejects(call(result,{id}),{code:401});
  assert.deepEqual(events,['read']);
});

test('a completed read error stays available to the SDK without repeating the read',async t=>{
  const {events,issue,decide,details,restartAfter,expectError}=await fixture(t);
  const {id}=await issue('studio_v2_get_project',{projectId:'missing-board'});
  await restartAfter(day-60_000);
  assert.equal((await decide(id)).status,'error');
  await restartAfter(60_000);
  const receipt=await details(id,'error');
  assert.ok(!JSON.stringify(receipt).includes('missing-board'));
  await decide(id,true,409);
  await expectError(id,'PROJECT_NOT_FOUND');
  assert.deepEqual(events,['read']);
});

test('confirming a 23-hour-old edit cannot overwrite a newer save from another session',async t=>{
  const {events,issue,decide,details,restartAfter,expectError,success}=await fixture(t);
  async function approve(name,args) {
    const {id}=await issue(name,args);
    assert.equal((await decide(id)).status,'completed');
    return success(result,{id});
  }
  const get='studio_v2_get_project', edit='studio_v2_edit_project';
  const initial=await approve(list);
  const {projectId}=await approve(create,{revision:initial.revision,title:'Shared storyboard'});
  const read={projectId,includeText:true};
  const change=(revision,text)=>({projectId,revision,edits:[{op:'create',type:'text',text}]});
  const {revision}=await approve(get,read);
  const {id,expiresAt}=await issue(edit,change(revision,'Old draft'));

  // A fresh SDK session reads and updates the same board while the first edit waits.
  await restartAfter(60_000);
  const reopened=await approve(get,read);
  assert.equal(reopened.revision,revision);
  const newer=await approve(edit,change(reopened.revision,'Saved elsewhere'));
  assert.equal(newer.revision,revision+1);

  await restartAfter(expiresAt-60*60*1000-Date.now());
  assert.equal((await details(id,'pending')).action.args.revision,revision);
  const before=events.length;
  assert.equal((await decide(id)).status,'error');
  await expectError(id,'STALE_REVISION');
  await decide(id,true,409);
  assert.deepEqual(events.slice(before),['read']);
  const current=await approve(get,read);
  assert.equal(current.revision,newer.revision);
  assert.deepEqual(current.nodes.map(n=>n.text),['Saved elsewhere']);
});
