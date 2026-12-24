import assert from 'node:assert/strict';
import test from 'node:test';
import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {createApprovals} from '../approval.mjs';

const origin = 'https://canvas.example.invalid';
const owner = {subject:'a',clientId:'desktop',grantId:'g1',writable:true};
const other = {...owner,subject:'b'};
const read = {name:'studio_v2_list_projects',args:{limit:1},writing:false};
const write = {name:'studio_v2_create_project',args:{title:'Board',revision:1},writing:true};
const output = text => ({content:[{type:'text',text}]});
const unavailable = {message:'APPROVAL_UNAVAILABLE'};
const full = {message:'APPROVAL_LIMIT'};

test('durable receipts protect payloads, erase expired content, and never replay interrupted work',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)});
  const db=new DatabaseSync(':memory:');
  db.exec("PRAGMA foreign_keys=ON; CREATE TABLE oauth_grants(id TEXT PRIMARY KEY); INSERT INTO oauth_grants VALUES('g1')");
  const secret=randomBytes(32), marker='sample-private-text';
  let calls=0;
  const options={origin,active:()=>true,db,secret,execute:async(actor,action)=>{
    calls++;
    assert.equal(actor.subject,owner.subject);
    assert.equal(action.title,marker);
    return output(marker);
  }};
  let queue=createApprovals(options);
  t.after(()=>{queue.close();db.close()});
  const {id}=queue.issue(owner,{...read,title:marker});
  const row=()=>db.prepare('SELECT payload FROM canvas_approvals WHERE id=?').get(id);
  assert.equal(Buffer.from(row().payload).includes(marker),false);
  const interrupted=queue.issue(owner,read);
  db.prepare("UPDATE canvas_approvals SET status='running',payload=NULL WHERE id=?").run(interrupted.id);
  queue.close();
  queue=createApprovals(options);
  assert.equal(queue.website(owner.subject,interrupted.id).status,'failed');
  await assert.rejects(queue.decide(owner.subject,interrupted.id,true),unavailable);
  assert.equal(await queue.decide(owner.subject,id,true),'completed');
  assert.equal(Buffer.from(row().payload).includes(marker),false);
  assert.equal(queue.website(owner.subject,id).collected,false);
  assert.deepEqual(queue.result(owner,id).response,output(marker));
  assert.equal(queue.website(owner.subject,id).collected,true);
  assert.equal(calls,1);
  t.mock.timers.tick(86400000);
  assert.equal(queue.website(owner.subject,id).status,'result_expired');
  assert.equal(row().payload,null);
  t.mock.timers.tick(86400000);
  assert.equal(queue.website(owner.subject,id),null);
  assert.equal(row(),undefined);
});

function fixture(t,options={}) {
  const queue = createApprovals({origin,active:()=>true,...options});
  t.after(queue.close);
  return queue;
}

test('binds the displayed action and result to snapshots, never the request context',async t=>{
  const actors = [];
  const q = fixture(t,{active:actor=>{ actors.push(actor); return true }});
  const actor = {...owner,privateField:'omitted'}, action = {...structuredClone(write),privateField:'omitted'};
  const context = {requestOnly:true}, response = output('saved');
  const before = Date.now();
  const {id,url,expiresAt} = q.issue(actor,action,(ctx,signal)=>{
    assert.equal(ctx,context);
    assert.equal(signal.aborted,false);
    return response;
  });
  assert.match(id,/^[A-Za-z0-9_-]{32}$/);
  assert.equal(url,origin+'/canvas-oauth/confirm?id='+id);
  assert.ok(expiresAt >= before+86400000 && expiresAt <= Date.now()+86400000);
  actor.subject = 'b';
  action.args.title = 'changed';
  q.describe('a',id).action.args.title = 'changed again';
  assert.deepEqual(q.describe('a',id),{action:write,grantId:'g1',clientId:'desktop',expiresAt});
  assert.deepEqual(q.result(owner,id),{status:'pending'});
  assert.equal(await q.decide('a',id,true,context),'completed');
  response.content.length = 0;
  q.result(owner,id).response.content.length = 0;
  assert.deepEqual(q.result(owner,id),{status:'completed',response:output('saved')});
  for (const seen of actors) assert.deepEqual(seen,owner);
});

test('concurrent users and duplicate decisions cannot execute twice or share results',async t=>{
  const q = fixture(t);
  const gate = Promise.withResolvers();
  let calls = 0;
  const {id} = q.issue(owner,write,()=>{ calls++; return gate.promise });
  const second = q.issue(other,read,()=>output('b'));
  assert.notEqual(second.id,id);
  assert.equal(q.describe('b',id),null);
  await assert.rejects(q.decide('b',id,true),unavailable);
  await assert.rejects(q.decide('a',id,'false'),unavailable);
  const running = q.decide('a',id,true);
  assert.equal(q.describe('a',id),null);
  assert.deepEqual(q.result(owner,id),{status:'running'});
  await assert.rejects(q.decide('a',id,true),unavailable);
  await assert.rejects(q.decide('a',id,false),unavailable);
  assert.equal(await q.decide('b',second.id,true),'completed');
  gate.resolve(output('a'));
  assert.equal(await running,'completed');
  await assert.rejects(q.decide('a',id,true),unavailable);
  assert.equal(calls,1);
  assert.deepEqual(q.result(owner,id).response,output('a'));
  assert.deepEqual(q.result(other,second.id).response,output('b'));
  for (const actor of [other,{...owner,clientId:'mobile'},{...owner,grantId:'g2'}]) {
    assert.throws(()=>q.result(actor,id),unavailable);
  }
});

test('decline, execution errors and oversized results are terminal and private',async t=>{
  const q = fixture(t);
  let calls = 0;
  const issue = () => q.issue(owner,read,()=>{ calls++; throw Error('private') }).id;
  const declined = issue();
  assert.equal(await q.decide('a',declined,false),'declined');
  assert.equal(calls,0);
  assert.deepEqual(q.result(owner,declined),{status:'declined'});
  await assert.rejects(q.decide('a',declined,true),unavailable);
  for (const id of [issue(),q.issue(owner,read,()=>output('a'.repeat(2*1024*1024))).id]) {
    assert.equal(await q.decide('a',id,true),'failed');
    assert.deepEqual(q.result(owner,id),{status:'failed'});
    await assert.rejects(q.decide('a',id,true),unavailable);
  }
  assert.equal(calls,1);
});

test('checks grants before issue, display, execute, and release of results',async t=>{
  let valid = true;
  const q = fixture(t,{active:()=>valid});
  const issue = ()=>q.issue(owner,read,()=>output('a'));
  assert.throws(()=>q.issue({...owner,writable:false},write,()=>{}),unavailable);
  const a = issue(), b = issue(), c = issue();
  assert.equal(await q.decide('a',c.id,true),'completed');
  valid = false;
  assert.throws(issue,unavailable);
  assert.equal(q.describe('a',a.id),null);
  await assert.rejects(q.decide('a',b.id,true),unavailable);
  assert.throws(()=>q.result(owner,c.id),unavailable);
  valid = true;
  assert.equal(q.describe('a',a.id),null);
  const d = q.issue(owner,read,async()=>{ valid=false; return output('a') });
  assert.equal(await q.decide('a',d.id,true),'failed');
  assert.throws(()=>q.result(owner,d.id),unavailable);
});

test('deadline aborts a hung write and ignores late success without retry',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval']});
  const q = fixture(t);
  const gate = Promise.withResolvers();
  let calls = 0, signal;
  const {id} = q.issue(owner,write,(_,s)=>{ signal=s; calls++; return gate.promise });
  const running = q.decide('a',id,true);
  t.mock.timers.tick(30000);
  assert.equal(signal.aborted,true);
  assert.equal(await running,'failed');
  gate.resolve(output('late'));
  await assert.rejects(q.decide('a',id,true),unavailable);
  assert.deepEqual(q.result(owner,id),{status:'failed'});
  assert.equal(calls,1);
});

test('periodic grant check cancels an outstanding operation without polling',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval']});
  let valid = true, signal;
  const q = fixture(t,{active:()=>valid});
  const {id} = q.issue(owner,read,(_,s)=>{ signal=s; return new Promise(()=>{}) });
  const running = q.decide('a',id,true);
  valid = false;
  t.mock.timers.tick(5000);
  assert.equal(signal.aborted,true);
  assert.equal(await running,'failed');
  valid = true;
  assert.throws(()=>q.result(owner,id),unavailable);
});

test('expiry blocks decisions and result retrieval but does not cut short accepted operations',async t=>{
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval']});
  const q = fixture(t,{ttlMs:100});
  let signal;
  const issue = ()=>q.issue(owner,read,(_,s)=>{ signal=s; return new Promise(()=>{}) }).id;
  const a = issue(), b = issue(), c = q.issue(owner,read,()=>output('a')).id;
  assert.equal(await q.decide('a',c,true),'completed');
  const running = q.decide('a',a,true);
  t.mock.timers.tick(100);
  assert.equal(signal.aborted,false);
  assert.equal(q.website('a',a).status,'running');
  for (const id of [b,c]) {
    assert.equal(q.describe('a',id),null);
    await assert.rejects(q.decide('a',id,true),unavailable);
    assert.throws(()=>q.result(owner,id),{message:id===b?'APPROVAL_EXPIRED':'RESULT_EXPIRED'});
  }
  const d = issue(), closing = q.decide('a',d,true);
  q.close();
  assert.equal(signal.aborted,true);
  assert.equal(await running,'failed');
  assert.equal(await closing,'failed');
  assert.throws(issue,unavailable);
  assert.throws(()=>q.result(owner,d),unavailable);
});

test('per-subject and global quotas release on expiration',t=>{
  t.mock.timers.enable({apis:['Date','setTimeout','setInterval']});
  const q = fixture(t,{ttlMs:500});
  const issue = subject=>q.issue({...owner,subject},read,()=>{});
  for (let i=0;i<32;i++) issue('a');
  assert.throws(()=>issue('a'),full);
  for (let i=32;i<256;i++) issue('user'+i);
  assert.throws(()=>issue('other'),full);
  t.mock.timers.tick(500);
  const large = {...write,args:{title:'a'.repeat(1024*1024)}};
  const reserve = subject=>q.issue({...owner,subject},large,()=>{});
  for (let i=0;i<3;i++) reserve('a');
  assert.throws(()=>reserve('a'),full);
  for (let i=3;i<15;i++) reserve('user'+i);
  assert.throws(()=>reserve('other'),full);
  t.mock.timers.tick(500);
  assert.ok(issue('a').id);
});
