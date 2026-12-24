import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {once} from 'node:events';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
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
    assert.equal(port,pathname.endsWith('/canvas-v2')?'4102':'4101');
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

const list={name:'studio_v2_list_projects',args:{}};
const getClassic={name:'studio_v2_get_project',args:{projectId:'classic-old'}};
const v2Path='/api/video-studio/storage/canvas-v2',classicPath='/api/video-studio/storage/workspace';
const book={version:2,active:'new',projects:[{id:'new',title:'New project',nodes:[],connections:[]}]};
const canvas={projects:[{id:'yisama-canvas-v2',version:1,book,files:[]}]};
const current={revision:7,manifest:{version:1,canvas,assets:null,imageLogs:[],videoLogs:[]}};
const classic={revision:3,manifest:{version:1,canvas:{projects:[
  {id:'old',title:'Old project',nodes:[],connections:[]}
]}}};

test('confirmed home and classic reads use the same signed-in account on both services',async t=>{
  const {authenticate,calls,signal}=fixture(t,ok(user),ok(current),ok(classic),ok(current),ok(classic));
  const {workspace}=await authenticate();
  await assert.rejects(workspace.read({...actor,subject:'43'},signal,list),{message:'NO_PERMISSION'});
  assert.equal(calls.length,1);
  for(const action of [list,getClassic]) {
    const snapshot=await workspace.read(actor,signal,action);
    assert.deepEqual(snapshot,{...current,classic});
    const {result}=workspace.plan(action.name,action.args,snapshot);
    assert.equal(result.revision,7);
    assert.equal(result.classicRevision,3);
    if(action===list)assert.deepEqual(result.projects.map(p=>p.id).sort(),['classic-old','new']);
    else assert.equal(result.title,'Old project');
  }
  assert.deepEqual(calls.slice(1).map(c=>c.pathname),[v2Path,classicPath,v2Path,classicPath]);
  for(const {method,headers} of calls.slice(1)) {
    assert.equal(method,'GET');
    assert.equal(headers.Host,'canvas.example');
    assert.equal(headers.Authorization,'Bearer sample-session');
    assert.equal(headers['X-Canvas-Subject'],undefined);
    assert.equal(headers['X-Canvas-Scope'],undefined);
  }
});

test('an unavailable or malformed classic snapshot never yields a partial confirmed home',async t=>{
  for(const response of [
    failure(503),Response.json({success:false,data:classic}),ok({revision:0}),ok({...classic,revision:-1})
  ]) {
    const {authenticate,calls,signal}=fixture(t,ok(user),ok(current),response);
    const {workspace}=await authenticate();
    await assert.rejects(workspace.read(actor,signal,list),{message:'CANVAS_UNAVAILABLE'});
    assert.deepEqual(calls.slice(1).map(c=>c.pathname),[v2Path,classicPath]);
  }
});

const delegated={...actor,grantId:'test-grant',clientId:'test-client'};
async function socketFixture(t,...responses) {
  const calls=[];
  const name='canvas-'+randomUUID();
  const delegationSocket=process.platform==='win32'?'\\\\.\\pipe\\'+name:join(tmpdir(),name+'.sock');
  const server=createServer(async (req,res)=>{
    let body='';
    req.setEncoding('utf8');
    for await (const chunk of req)body+=chunk;
    calls.push({path:req.url,method:req.method,headers:req.headers,body});
    const response=responses.shift()??failure(500);
    res.writeHead(response.status,{'Content-Type':'application/json'});
    res.end(await response.text());
  });
  server.listen(delegationSocket);
  await once(server,'listening');
  t.after(()=>new Promise(done=>{server.close(done);server.closeAllConnections()}));
  const {directWorkspace}=studioSite({origin:'https://canvas.example',delegationSocket},
    ()=>assert.fail('Direct access must use the private socket'));
  return {workspace:directWorkspace,calls,signal:AbortSignal.timeout(5000)};
}

test('direct access sends only the delegated account and per-request scope over local HTTP',async t=>{
  const saved={revision:8,manifest:{title:'Saved'}};
  const other={...delegated,subject:'43',grantId:'other-grant',writable:false};
  const empty={revision:0,manifest:null};
  const {workspace,calls,signal}=await socketFixture(t,ok(current),ok(classic),ok(empty),ok(saved));
  for(const fields of [{subject:'0'},{subject:'9007199254740992'},{grantId:''},{clientId:''}]) {
    await assert.rejects(workspace.read({...delegated,...fields},signal,list),{message:'NO_PERMISSION'});
  }
  const body={baseRevision:current.revision,manifest:saved.manifest};
  await assert.rejects(workspace.write({...delegated,writable:false},body,signal),{message:'NO_PERMISSION'});
  assert.equal(calls.length,0);
  assert.deepEqual(await workspace.read(delegated,signal,list),{...current,classic});
  const getV2={name:'studio_v2_get_project',args:{projectId:'new'}};
  assert.deepEqual(await workspace.read(other,signal,getV2),empty);
  assert.deepEqual(await workspace.write(delegated,body,signal),saved);
  assert.deepEqual(calls.map(c=>[c.path,c.method,c.headers['x-canvas-subject'],c.headers['x-canvas-scope']]),[
    [v2Path,'GET','42','read'],[classicPath,'GET','42','read'],
    [v2Path,'GET','43','read'],[v2Path,'PUT','42','write']
  ]);
  for(const {headers,method,body} of calls) {
    assert.equal(headers.authorization,undefined);
    assert.equal(headers.cookie,undefined);
    for(const value of [delegated.grantId,other.grantId,delegated.clientId]) {
      assert.equal(Object.values(headers).includes(value),false);
    }
    if(method==='GET')assert.equal(body,'');
  }
  const write=calls.at(-1);
  assert.equal(write.headers['content-type'],'application/json');
  assert.equal(write.headers['x-studio-workspace-writer'],'canvas-merge-v1');
  assert.deepEqual(JSON.parse(write.body),body);
});

test('a failed classic socket read rejects the entire direct home request',async t=>{
  const {workspace,calls,signal}=await socketFixture(t,ok(current),failure(503));
  await assert.rejects(workspace.read(delegated,signal,list),{message:'CANVAS_UNAVAILABLE'});
  assert.deepEqual(calls.map(c=>c.path),[v2Path,classicPath]);
});

const catalogPath='/api/video-studio/catalog',pricingPath='/api/pricing',statusPath='/api/status';
const videoSource={
  catalog:{groups:[{id:'video',ratio:1,models:[{id:'sample-video',capabilities:['video']}]}]},
  pricing:{data:[{model_name:'sample-video',enable_groups:['video']}]},
  site:{quota_display_type:'CNY',usd_exchange_rate:7}
};

// Only the delegated request crosses a real local pipe. Stub every fetch,
// including both anonymous endpoints and the legacy identity service.
async function videoSite(t,direct) {
  const calls=[],pipe=[],signal=AbortSignal.timeout(5000);
  const routes=new Map([
    ['/api/video-studio/context',()=>ok(user)],
    [catalogPath,()=>ok(videoSource.catalog)],
    [pricingPath,()=>Response.json({success:true,...videoSource.pricing,unrelated:'omit'})],
    [statusPath,()=>ok(videoSource.site)]
  ]);
  const config={origin:'https://canvas.example',contextPort:4101,storagePort:4102};
  if(direct) {
    const name='canvas-video-'+randomUUID();
    config.delegationSocket=process.platform==='win32'?'\\\\.\\pipe\\'+name:join(tmpdir(),name+'.sock');
    const server=createServer(async (req,res)=>{
      let body='';
      for await (const chunk of req)body+=chunk;
      pipe.push({path:req.url,method:req.method,headers:req.headers,body});
      const response=routes.get(req.url)?.()??failure(404);
      res.writeHead(response.status,{'Content-Type':'application/json'});
      res.end(await response.text());
    });
    server.listen(config.delegationSocket);
    await once(server,'listening');
    t.after(()=>new Promise(done=>{server.close(done);server.closeAllConnections()}));
  }
  const site=studioSite(config,async (url,options)=>{
    calls.push({url,...options});
    return routes.get(new URL(url).pathname)?.()??failure(404);
  });
  const workspace=direct?site.directWorkspace:(await site.authenticate('sample-session',signal)).workspace;
  const reader={...(direct?delegated:actor),writable:false};
  return {calls,pipe,signal,routes,read:(fields={},s=signal)=>workspace.videoCatalog({...reader,...fields},s)};
}

for(const direct of [true,false]) {
  const mode=direct?'delegated':'confirmed';
  test(mode+' video catalog joins account models with anonymous rates and currency only',async t=>{
    const {calls,pipe,signal,read}=await videoSite(t,direct);
    const denied={message:'NO_PERMISSION'};
    if(direct) {
      for(const invalid of [{subject:'0'},{clientId:''},{grantId:''}])await assert.rejects(read(invalid),denied);
    } else await assert.rejects(read({subject:'43'}),denied);
    await assert.rejects(read({},AbortSignal.abort()),{name:'AbortError'});
    assert.equal(calls.length,direct?0:1);
    assert.equal(pipe.length,0);
    assert.deepEqual(await read(),videoSource);
    assert.equal(pipe.length,direct?1:0);
    if(direct) {
      const {path,method,headers,body}=pipe[0];
      assert.deepEqual([path,method,body],[catalogPath,'GET','']);
      assert.equal(headers.accept,'application/json');
      assert.equal(headers['x-canvas-subject'],'42');
      assert.equal(headers['x-canvas-scope'],'read');
      assert.doesNotMatch(JSON.stringify(headers),/authorization|cookie|test-client|test-grant|sample-session/i);
    }
    const paths=direct?[]:['/api/video-studio/context',catalogPath];
    assert.deepEqual(calls.map(c=>new URL(c.url).pathname).sort(),[...paths,pricingPath,statusPath].sort());
    for(const call of calls) {
      const path=new URL(call.url).pathname;
      assert.equal(call.url,'http://127.0.0.1:4101'+path);
      assert.equal(call.signal,signal);
      assert.equal(call.method??'GET','GET');
      assert.equal(call.body,undefined);
      assert.equal(call.redirect,'error');
      assert.equal(call.cache,'no-store');
      assert.deepEqual(call.headers,{Accept:'application/json',Host:'canvas.example',
        ...(paths.includes(path)&&{Authorization:'Bearer sample-session'})});
    }
  });

  test(mode+' catalog rejects partial or stale results and distinguishes account denial from public failures',async t=>{
    const {read,routes,calls}=await videoSite(t,direct);
    assert.deepEqual(await read(),videoSource);
    const countPublic=()=>calls.filter(c=>[pricingPath,statusPath].includes(new URL(c.url).pathname)).length;
    for(const path of [catalogPath,pricingPath,statusPath]) {
      const normal=routes.get(path);
      for(const response of [failure(403),failure(503),ok(null),new Response('bad JSON'),
        Response.json({success:false,data:videoSource.catalog})]) {
        routes.set(path,()=>response);
        const before=countPublic();
        const denied=path===catalogPath&&response.status===403;
        await assert.rejects(read(),{message:denied?'NO_PERMISSION':'VIDEO_CATALOG_UNAVAILABLE'});
        if(path===catalogPath)assert.equal(countPublic(),before);
      }
      routes.set(path,normal);
    }
    routes.set(pricingPath,()=>{throw Error('private upstream detail')});
    await assert.rejects(read(),{message:'VIDEO_CATALOG_UNAVAILABLE'});
  });
}
