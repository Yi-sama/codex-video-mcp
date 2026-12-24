import assert from 'node:assert/strict';
import test from 'node:test';
import {studioSite} from '../site.mjs';

const user={user_id:42,username:'Sample'};
const actor={subject:'42',writable:true};
const ok=data=>Response.json({success:true,data});
const failure=status=>new Response(null,{status});

function fixture(t,...responses) {
  const calls=[];
  const signal=new AbortController().signal;
  // Replace fetch for the entire test, including any unexpected extra requests.
  t.mock.method(globalThis,'fetch',async (url,options)=>{
    const {hostname,pathname,port}=new URL(url);
    calls.push({pathname,...options});
    assert.equal(hostname,'127.0.0.1');
    assert.equal(port,pathname.endsWith('/context')?'4101':'4102');
    if(pathname.endsWith('/context'))assert.equal(options.headers.Host,'canvas.example');
    assert.equal(options.signal,signal);
    assert.equal(options.redirect,'error');
    assert.equal(options.cache,'no-store');
    assert.equal(options.headers.Authorization,'Bearer sample-session');
    assert.ok(responses.length,'Unexpected request: '+pathname);
    return responses.shift();
  });
  const site=studioSite({origin:'https://canvas.example',contextPort:4101,storagePort:4102});
  return {calls,signal,authenticate:()=>site.authenticate('sample-session',signal)};
}

test('a signed-in user gets a stable string subject and display name',async t=>{
  const {authenticate,calls}=fixture(t,ok(user));
  const account=await authenticate();
  assert.equal(account.subject,'42');
  assert.equal(account.name,'Sample');
  assert.equal(calls.length,1);
  assert.equal(calls[0].pathname,'/api/video-studio/context');
  assert.equal(calls[0].method??'GET','GET');
});

test('expired sessions and invalid account data require sign-in without accessing storage',async t=>{
  for (const response of [
    failure(401),failure(403),Response.json({success:false,data:user}),
    ok(null),ok({...user,user_id:0}),ok({...user,user_id:'42'}),
    ok({...user,user_id:Number.MAX_SAFE_INTEGER+1}),ok({...user,username:null})
  ]) {
    const {authenticate,calls}=fixture(t,response);
    await assert.rejects(authenticate(),{message:'SIGN_IN'});
    assert.deepEqual(calls.map(call=>call.pathname),['/api/video-studio/context']);
  }
});

test('a context service outage is distinct from an expired session',async t=>{
  const {authenticate}=fixture(t,failure(503));
  await assert.rejects(authenticate(),{message:'UNAVAILABLE'});
});

test('a different subject cannot read or write and a read-only actor cannot save',async t=>{
  const {authenticate,calls,signal}=fixture(t,ok(user));
  const {workspace}=await authenticate();
  const other={...actor,subject:'43'};
  const body={baseRevision:0,manifest:{}};
  const denied={message:'NO_PERMISSION'};
  await assert.rejects(workspace.read(other,signal),denied);
  await assert.rejects(workspace.write(other,body,signal),denied);
  await assert.rejects(workspace.write({...actor,writable:false},body,signal),denied);
  assert.equal(calls.length,1);
});

test('workspace reads preserve the revision and saves return the server revision',async t=>{
  const before={revision:7,manifest:{title:'Before'}};
  const saved={revision:10,manifest:{title:'After'}};
  const {authenticate,calls,signal}=fixture(t,ok(user),ok(before),ok(saved));
  const {workspace}=await authenticate();
  const current=await workspace.read(actor,signal);
  assert.deepEqual(current,before);
  const body={baseRevision:current.revision,manifest:saved.manifest};
  assert.deepEqual(await workspace.write(actor,body,signal),saved);
  const [,read,write]=calls;
  assert.equal(read.pathname,'/api/video-studio/storage/canvas-v2');
  assert.equal(read.method,'GET');
  assert.equal(read.body,undefined);
  assert.equal(write.pathname,read.pathname);
  assert.equal(write.method,'PUT');
  assert.equal(write.headers['Content-Type'],'application/json');
  assert.equal(write.headers['X-Studio-Workspace-Writer'],'canvas-merge-v1');
  assert.deepEqual(JSON.parse(write.body),{baseRevision:7,manifest:saved.manifest});
  assert.equal(calls.length,3);
});

test('a conflicting save surfaces STUDIO_CONFLICT without retrying the write',async t=>{
  const {authenticate,calls,signal}=fixture(t,ok(user),failure(409));
  const {workspace}=await authenticate();
  const body={baseRevision:7,manifest:{title:'Stale'}};
  await assert.rejects(workspace.write(actor,body,signal),{message:'STUDIO_CONFLICT'});
  assert.deepEqual(calls.slice(1).map(call=>call.method),['PUT']);
  assert.deepEqual(JSON.parse(calls[1].body),body);
});
