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
async function localPipe(t,...responses) {
  const calls=[];
  const name='canvas-'+randomUUID();
  const delegationSocket=process.platform==='win32'?'\\\\.\\pipe\\'+name:join(tmpdir(),name+'.sock');
  const server=createServer(async (req,res)=>{
    let body='';
    req.setEncoding('utf8');
    for await (const chunk of req)body+=chunk;
    calls.push({path:req.url,method:req.method,headers:req.headers,body});
    const response=responses.shift();
    if(response===null)return res.destroy();
    if(!response)return res.writeHead(500).end();
    res.writeHead(response.status,{'Content-Type':'application/json'});
    res.end(await response.text());
  });
  server.listen(delegationSocket);
  await once(server,'listening');
  t.after(()=>new Promise(done=>{server.close(done);server.closeAllConnections()}));
  return {socket:delegationSocket,calls};
}

async function socketFixture(t,...responses) {
  const {socket:delegationSocket,calls}=await localPipe(t,...responses);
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

async function jobsFixture(t,jobs=[],storage=[]) {
  const backend=await localPipe(t,...jobs),workspace=await localPipe(t,...storage),calls=[];
  const signal=AbortSignal.timeout(5000);
  const site=studioSite({origin:'https://canvas.example',contextPort:4101,storagePort:4102,
    delegationSocket:workspace.socket,jobsSocket:backend.socket},async (url,options)=>{
    const path=new URL(url).pathname;
    calls.push({path,headers:options.headers});
    if(path==='/api/video-studio/context')return ok(user);
    if(path===catalogPath)return ok(videoSource.catalog);
    if(path===pricingPath)return ok(videoSource.pricing.data);
    if(path===statusPath)return ok(videoSource.site);
    assert.fail('Unexpected HTTP request');
  });
  return {site,home:site.directWorkspace,signal,calls,backend:backend.calls,storage:workspace.calls};
}

test('account-scoped prices are authoritative even when empty, and malformed prices fail closed',async t=>{
  const pricing=[{model_name:'private-video',enable_groups:['specific']}];
  const {home,signal,calls}=await jobsFixture(t,[pricing,[],null,{}].map(pricing=>ok({...videoSource.catalog,pricing})));
  for(const data of [pricing,[]])assert.deepEqual(await home.videoCatalog(delegated,signal),{...videoSource,pricing:{data}});
  for(let i=0;i<2;i++)await assert.rejects(home.videoCatalog(delegated,signal),{message:'VIDEO_CATALOG_UNAVAILABLE'});
  assert.deepEqual(calls.map(c=>c.path),[statusPath,statusPath]);
});

test('jobs socket handles the direct catalog only and keeps confirmations on the browser route',async t=>{
  const {home,site,calls,backend,storage,signal}=await jobsFixture(t,[ok(videoSource.catalog),failure(403)]);
  const reader={...delegated,writable:false};
  assert.deepEqual(await home.videoCatalog(reader,signal),videoSource);
  assert.deepEqual(calls.map(c=>c.path),[pricingPath,statusPath]);
  assert.equal(backend[0].path,'/catalog');
  assert.equal(backend[0].method,'GET');
  assert.equal(backend[0].headers['x-canvas-scope'],'catalog');
  assert.equal(backend[0].headers['x-canvas-subject'],'42');
  await assert.rejects(home.videoCatalog(reader,signal),{message:'NO_PERMISSION'});
  assert.equal(calls.length,2);
  const {workspace}=await site.authenticate('sample-session',signal);
  assert.equal(workspace.jobs,undefined);
  assert.deepEqual(await workspace.videoCatalog(actor,signal),videoSource);
  assert.equal(calls[3].path,catalogPath);
  assert.equal(calls[3].headers.Authorization,'Bearer sample-session');
  for(const {headers,path} of calls)if([pricingPath,statusPath].includes(path))
    assert.deepEqual(headers,{Host:'canvas.example',Accept:'application/json'});
  assert.equal(backend.length,2);
  assert.deepEqual(storage,[]);
});

test('direct jobs use exact Studio wire formats and account-scoped result receipts',async t=>{
  const image=randomUUID(),video=randomUUID();
  const group='Group / 100%';
  const queued={request_id:image,status:'queued',id:'studio_image'};
  const done={...queued,status:'succeeded'};
  const next={request_id:video,status:'queued',id:'studio_video'};
  const sha256='4'.repeat(64);
  const media={storageKey:'canvas-v2-'+image+'-'+sha256,sha256,bytes:2048,mimeType:'image/png'};
  const {home,signal,backend,storage,calls}=await jobsFixture(t,[
    Response.json({success:true,data:queued},{status:202}),ok(done),ok(media),ok(next)
  ]);
  const fields={model:'sample-image',prompt:'Sample shore',n:1,aspect_ratio:'1:1'};
  assert.deepEqual(await home.jobs.submit(delegated,{requestId:image,kind:'image',group,fields},signal),queued);
  assert.deepEqual(await home.jobs.status(delegated,image,signal),done);
  assert.deepEqual(await home.jobs.archive(delegated,image,signal),media);
  const clip={model:'sample-video',prompt:'An incoming wave',seconds:4,generate_audio:false,watermark:true};
  assert.deepEqual(await home.jobs.submit(delegated,{requestId:video,kind:'video',group,fields:clip},signal),next);
  assert.deepEqual(backend.map(c=>[c.method,c.path,c.headers['x-canvas-scope']]),[
    ['POST','/jobs/images/generations','generate'],['GET','/jobs/'+image,'status'],
    ['POST','/archive/'+image,'archive'],['POST','/jobs/videos','generate']
  ]);
  for(const {headers} of backend) {
    assert.equal(headers['x-canvas-subject'],'42');
    assert.doesNotMatch(JSON.stringify(headers),/authorization|cookie|test-client|test-grant|sample-session/i);
  }
  for(const [call,id] of [[backend[0],image],[backend[3],video]]) {
    assert.equal(call.headers['x-studio-source'],'canvas');
    assert.equal(call.headers['idempotency-key'],id);
    assert.equal(decodeURIComponent(call.headers['x-new-api-group']),group);
  }
  assert.equal(backend[0].headers['content-type'],'application/json');
  assert.deepEqual(JSON.parse(backend[0].body),fields);
  assert.equal(backend[1].body,'');
  assert.equal(backend[2].body,'');
  const type=backend[3].headers['content-type'];
  assert.match(type,/^multipart\/form-data; boundary=/);
  const form=await new Response(backend[3].body,{headers:{'Content-Type':type}}).formData();
  assert.deepEqual([...form],Object.entries(clip).map(([key,value])=>[key,String(value)]));
  assert.deepEqual(storage,[]);
  assert.deepEqual(calls,[]);
});

test('rejections and uncertain billable submissions never retry or fall back to another service',async t=>{
  const rejected=[failure(400),failure(403),failure(422),failure(429)];
  const uncertain=[failure(408),failure(409),failure(503),null,new Response('invalid'),
    ok({request_id:randomUUID()}),Response.json({success:false})];
  const {home,signal,backend,storage,calls}=await jobsFixture(t,[...rejected,...uncertain]);
  const request={kind:'image',group:'default',fields:{model:'sample',prompt:'test'}};
  await assert.rejects(home.jobs.submit(delegated,{...request,requestId:randomUUID()},
    AbortSignal.abort(Error('SUBMISSION_REJECTED'))),{message:'SUBMISSION_UNCERTAIN'});
  assert.equal(backend.length,0);
  for(const [items,message] of [[rejected,'SUBMISSION_REJECTED'],[uncertain,'SUBMISSION_UNCERTAIN']]) {
    for(const _ of items) {
      const requestId=randomUUID(),before=backend.length;
      await assert.rejects(home.jobs.submit(delegated,{...request,requestId},signal),{message});
      assert.equal(backend.length,before+1);
      assert.equal(backend.at(-1).headers['idempotency-key'],requestId);
    }
  }
  assert.deepEqual(storage,[]);
  assert.deepEqual(calls,[]);
});

test('job and archive lookups refuse mismatched receipts and never expose backend errors',async t=>{
  const id=randomUUID();
  const {home,signal,backend}=await jobsFixture(t,[ok({request_id:randomUUID()}),
    ok({storageKey:'unrelated',sha256:'4'.repeat(64)}),failure(403),new Response('private detail')]);
  const unavailable={message:'GENERATION_UNAVAILABLE'};
  await assert.rejects(home.jobs.status(delegated,id,signal),unavailable);
  await assert.rejects(home.jobs.archive(delegated,id,signal),unavailable);
  await assert.rejects(home.jobs.status(delegated,id,signal),{message:'NO_PERMISSION'});
  await assert.rejects(home.jobs.archive(delegated,id,signal),unavailable);
  assert.equal(backend.length,4);
});

test('result saves use a single conditional workspace PUT with no header on ordinary writes',async t=>{
  const saved={revision:8,manifest:current.manifest};
  const {home,signal,backend,storage}=await jobsFixture(t,[],[ok(saved),ok(saved),failure(409)]);
  const body={baseRevision:7,manifest:current.manifest},id=randomUUID();
  assert.deepEqual(await home.write(delegated,body,signal,id),saved);
  assert.deepEqual(await home.write(delegated,body,signal),saved);
  await assert.rejects(home.write(delegated,body,signal,id),{message:'STUDIO_CONFLICT'});
  assert.deepEqual(storage.map(c=>c.headers['x-canvas-result']),[id,undefined,id]);
  for(const {path,method,headers,body:raw} of storage) {
    assert.deepEqual([method,path,headers['x-canvas-scope']],['PUT',v2Path,'write']);
    assert.equal(headers['x-studio-workspace-writer'],'canvas-merge-v1');
    assert.deepEqual(JSON.parse(raw),body);
  }
  assert.deepEqual(backend,[]);
});

test('jobs and result saves reject invalid identities and receipt paths before transport',async t=>{
  const {home,backend,storage,signal}=await jobsFixture(t);
  const body={baseRevision:7,manifest:current.manifest};
  const apply=(a,id)=>[
    home.jobs.submit(a,{requestId:id,kind:'image',group:'default',fields:{model:'sample',prompt:'test'}},signal),
    home.jobs.status(a,id,signal),home.jobs.archive(a,id,signal),home.write(a,body,signal,id)
  ];
  for(const fields of [{writable:false},{grantId:''},{clientId:''},{subject:'-1'}])
    await Promise.all(apply({...delegated,...fields},randomUUID()).map(p=>assert.rejects(p,{message:'NO_PERMISSION'})));
  await Promise.all(apply(delegated,'../other').map(p=>assert.rejects(p,{message:'INVALID_ARGUMENTS'})));
  assert.deepEqual(backend,[]);
  assert.deepEqual(storage,[]);
});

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
