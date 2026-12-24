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
const quote='studio_v2_list_video_models';
const imageQuote='studio_v2_list_image_models',prepare='studio_v2_prepare_generation';
const submit='studio_v2_submit_generation',status='studio_v2_job_status';
const selection={model:'demo::Clip A',seconds:10,quality:'720p',size:'9:16',videoMode:'文生视频'};
const imageSelection={model:'demo::Photo A',quality:'2K',size:'16:9'};

function videoSource() {
  const video={resolutions:['720p'],durations:[5,10],aspect_ratios:['16:9','9:16'],modes:['text']};
  const model={id:selection.model,capabilities:['video'],parameters:{video}};
  const prices=[{resolution:'720p',price_per_second:0.03}];
  return {
    catalog:{groups:[{id:'video',ratio:1,models:[model]}]},
    pricing:{data:[{model_name:model.id,enable_groups:['video'],video_pricing:{currency:'USD',unit:'second',prices}}]},
    site:{quota_display_type:'USD'}
  };
}

function seedBoard(state,projectId) {
  const board={id:projectId,title:'Storyboard',nodes:[{id:'clip',type:'video',metadata:{status:'idle'}}],connections:[]};
  const book={version:2,active:projectId,projects:[board]};
  const entry={id:'yisama-canvas-v2',version:1,book,files:[]};
  state.revision=3;
  state.manifest={version:1,canvas:{projects:[entry]},assets:null,imageLogs:[],videoLogs:[]};
  state.classic={revision:0,manifest:null};
  return board;
}

// Exercise OAuth and the SDK over loopback, with separate browser and direct adapters.
async function fixture(t,{choice='write',legacy=false,plan,catalog,jobs,generation=false}={}) {
  const db=new DatabaseSync(':memory:');
  const siteToken=randomBytes(32).toString('base64url');
  const events=[], hooks={}, state={revision:0,manifest:null};
  const videoCatalog=event=>async (actor,signal)=>{
    assert.equal(actor.subject,subject);
    assert.equal(actor.writable,choice==='write');
    signal.throwIfAborted();
    events.push(event);
    await hooks.onCatalog?.();
    return structuredClone(catalog);
  };
  const directWorkspace={
    plan,
    ...(jobs && {jobs}),
    ...(catalog && {videoCatalog:videoCatalog('catalog')}),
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
      ...(catalog && {videoCatalog:videoCatalog('confirmed-catalog'),write:directWorkspace.write}),
      async read(actor,signal,action){
        events.push('confirmed');
        await hooks.onRead?.(action);
        return structuredClone(state);
      }
    }};
  }};
  const {app,close}=createApp({origin,db,site,clientSecretKey:randomBytes(32)});
  const listener=app.listen(0,'127.0.0.1');
  const peers=[];
  let client;
  t.after(async()=>{
    try {
      await Promise.all(peers.map(peer=>peer.close()));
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
  async function post(path,body,headers={},expectedStatus) {
    const response=await request(path,{method:'POST',body:JSON.stringify(body),
      headers:{'Content-Type':'application/json',...headers}});
    if(expectedStatus) return assert.equal(response.status,expectedStatus);
    assert.ok(response.ok,path+' '+(body.op??'')+' returned '+response.status);
    return response.json();
  }
  const ui=(body,expectedStatus)=>post('ui',{subject,...body},{Origin:origin,Authorization:'Bearer '+siteToken},expectedStatus);
  const redirect_uri=base+'/callback';
  async function authorize() {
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
    if(jobs)assert.equal((await ui({op:'describe',flow})).generationAvailable,true);
    const {redirect}=await ui({op:'consent',flow,choice,...(!legacy && {mode:'direct'}),...(generation && {generation:true})});
    const code=new URL(redirect).searchParams.get('code');
    const exchange=await request('token',{method:'POST',body:new URLSearchParams({
      client_id,code,code_verifier,redirect_uri,resource,grant_type:'authorization_code'
    })});
    assert.equal(exchange.status,200);
    const tokens=await exchange.json();
    assert.equal(tokens.scope,choice==='read'?'canvas:read':scope);
    return tokens.access_token;
  }
  const original=await authorize();
  const {grants:[grant]}=await ui({op:'manage'});
  async function connect(token) {
    const connection=new Client({name:'direct',version:'1'});
    await connection.connect(new StreamableHTTPClientTransport(new URL('/mcp',base),{
      requestInit:{headers:{Authorization:'Bearer '+token}}
    }));
    return connection;
  }
  async function peer() {
    const connection=await connect(original);
    peers.push(connection);
    return connection;
  }
  async function reconnect({newGrant=false}={}) {
    await client?.close();
    client=await connect(newGrant?await authorize():original);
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
  return {ui,events,hooks,state,grant,get client(){return client},peer,reconnect,success,failure,receipts};
}

test('direct access lists, creates, reads and edits without approval requests',async t=>{
  const {client,success,failure,events,receipts}=await fixture(t);
  assert.equal(client.getServerVersion().version,'0.7.0');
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

// OAuth and MCP exercise their real loopback transports. Studio jobs and
// private file receipts are synthetic and never leave this test process.
async function generationFixture(t,options={}) {
  const catalog=videoSource();
  const image={resolutions:['1K','2K'],aspect_ratios:['1:1','16:9'],counts:[1]};
  catalog.catalog.groups.push({id:'images',ratio:2,models:[
    {id:imageSelection.model,capabilities:['image'],parameters:{image}}
  ]});
  catalog.pricing.data.push({model_name:imageSelection.model,enable_groups:['images'],quota_type:1,model_price:0.04});
  const submissions=[],polls=[],archives=[],jobs=new Map();
  const check=(actor,signal)=>{
    assert.equal(actor.subject,subject);
    assert.equal(actor.writable,true);
    signal.throwIfAborted();
  };
  const adapter={
    async submit(actor,request,signal){
      check(actor,signal);
      submissions.push(structuredClone(request));
      const {requestId,kind,group,fields}=request;
      const job={id:'studio_demo',request_id:requestId,model:fields.model,kind,group,
        operation:kind==='image'?'images/generations':'videos',status:'queued'};
      jobs.set(requestId,job);
      await f.hooks.afterSubmit?.();
      return structuredClone(job);
    },
    async status(actor,requestId,signal){
      check(actor,signal);
      polls.push(requestId);
      await f.hooks.onStatus?.();
      return structuredClone(jobs.get(requestId));
    },
    async archive(actor,requestId,signal){
      check(actor,signal);
      const job=jobs.get(requestId);
      assert.equal(job.status,'succeeded');
      archives.push(requestId);
      const sha256='c'.repeat(64),mimeType=job.kind==='image'?'image/png':'video/mp4';
      return {mimeType,bytes:3604,sha256,storageKey:'canvas-v2-'+requestId+'-'+sha256};
    }
  };
  const f=await fixture(t,{...options,plan:homePlan,catalog,jobs:adapter});
  const projectId='story',board=seedBoard(f.state,projectId);
  board.nodes[0].metadata.prompt='A wave crosses the beach';
  board.nodes.push({id:'still',type:'image',metadata:{status:'idle',prompt:'A quiet shore'}});
  const read=(args={})=>f.success(get,{projectId,includeText:true,...args});
  const draft=kind=>({projectId,revision:f.state.revision,...(kind==='image'
    ? {nodeId:'still',...imageSelection} : {nodeId:'clip',...selection})});
  const setGeneration=allow=>f.ui({op:'setGeneration',id:f.grant.id,allow});
  const prepareImage=async()=>{
    await read();
    const {requestId}=await f.success(prepare,draft('image'));
    return {requestId};
  };
  return {...f,read,draft,submissions,polls,archives,jobs,setGeneration,prepareImage,catalog,board};
}

test('image pricing stays read-only and billing tools need a direct write grant',async t=>{
  for(const options of [{choice:'read'},{legacy:true}]){
    const {client,success,failure,ui,grant,draft,submissions,archives}=await generationFixture(t,options);
    const {tools}=await client.listTools();
    assert.equal(tools.find(tool=>tool.name===imageQuote).annotations.readOnlyHint,true);
    assert.equal(tools.some(tool=>[prepare,submit,status].includes(tool.name)),false);
    await failure(prepare,draft('image'),'NO_PERMISSION');
    await ui({op:'setGeneration',id:grant.id,allow:true},410);
    let page=await success(imageQuote,imageSelection);
    if(options.legacy){
      assert.equal(page.status,'pending');
      const {id}=page;
      const {pending}=await ui({op:'operation',id});
      assert.equal(pending.action.name,imageQuote);
      assert.equal(pending.action.writing,false);
      await ui({op:'decide',id,allow:true});
      page=await success(result,{id});
    }
    assert.equal(page.models[0].estimate.total,'$0.08');
    assert.deepEqual(submissions,[]);
    assert.deepEqual(archives,[]);
  }
});

test('generation preparation needs the exact draft and prompt from the current connection',async t=>{
  const {read,draft,failure,reconnect,submissions,state}=await generationFixture(t);
  const args=draft('image'),before=structuredClone(state);
  await failure(prepare,args,'REFRESH_REQUIRED');
  await read({includeText:false});
  await failure(prepare,args,'REFRESH_REQUIRED');
  const page=await read({limit:1});
  assert.equal(page.nodes[0].id,'clip');
  await failure(prepare,args,'REFRESH_REQUIRED');
  await read();
  await reconnect();
  await failure(prepare,args,'REFRESH_REQUIRED');
  assert.deepEqual(submissions,[]);
  assert.deepEqual(state,before);
});

for(const kind of ['image','video'])test(`direct ${kind} generation charges once and saves only a successful result`,async t=>{
  const f=await generationFixture(t);
  const {client,read,draft,success,failure,ui,grant,setGeneration,submissions,archives,jobs,state,events,receipts}=f;
  const {tools}=await client.listTools();
  for(const name of [imageQuote,prepare,submit,status])assert.ok(tools.some(tool=>tool.name===name),name);
  const management=await ui({op:'manage'});
  assert.equal(management.generationAvailable,true);
  assert.equal(grant.generation,false);
  const args=draft(kind),before=structuredClone(state);
  const prices=kind==='image'?await success(imageQuote,imageSelection):await success(quote,selection);
  const page=await read();
  const original=page.nodes.find(node=>node.id===args.nodeId);
  const prepared=await success(prepare,args);
  assert.equal(prepared.kind,kind);
  assert.equal(prepared.generationEnabled,false);
  assert.equal(prepared.estimate.total,prices.models[0].estimate.total);
  const {requestId}=prepared,receipt={requestId};
  assert.ok(requestId);
  await failure(submit,receipt,'GENERATION_PERMISSION_REQUIRED');
  assert.deepEqual(submissions,[]);
  assert.deepEqual(state,before);
  await setGeneration(true);
  assert.equal((await ui({op:'manage'})).grants[0].generation,true);
  await success(submit,receipt);
  await success(submit,receipt);
  assert.equal(submissions.length,1);
  const sent=submissions[0];
  assert.equal(sent.requestId,requestId);
  assert.equal(sent.kind,kind);
  assert.equal(sent.group,kind==='image'?'images':'video');
  assert.equal(sent.fields.model,args.model);
  assert.equal(sent.fields.prompt,original.prompt);
  assert.equal(sent.fields.aspect_ratio,args.size);
  assert.equal(sent.fields.resolution,args.quality);
  if(kind==='image')assert.equal(sent.fields.n,1);
  else assert.equal(Number(sent.fields.seconds),args.seconds);
  assert.equal((await success(status,receipt)).status,'queued');
  assert.deepEqual(archives,[]);
  assert.deepEqual(state,before);

  jobs.get(requestId).status='succeeded';
  const saved=await success(status,receipt);
  assert.equal(saved.status,'success');
  assert.equal(saved.saved,true);
  assert.equal((await success(status,receipt)).saved,true);
  assert.equal(state.revision,before.revision+1);
  assert.equal(events.filter(event=>event==='write').length,1);
  assert.deepEqual(archives,[requestId]);
  assert.equal(submissions.length,1);
  const entry=state.manifest.canvas.projects[0],src='local:'+requestId;
  assert.equal(entry.files.length,1);
  assert.equal(entry.files[0].src,src);
  assert.equal(entry.files[0].asset.type,kind);
  const metadata=entry.book.projects[0].nodes.find(node=>node.id===args.nodeId).metadata;
  assert.equal(metadata.content,src);
  assert.equal(metadata.model,args.model);
  assert.equal(metadata.prompt,original.prompt);
  const after=await read({includeText:false});
  const node=after.nodes.find(n=>n.id===args.nodeId);
  assert.equal(node.status,'success');
  assert.equal(node.hasContent,true);
  assert.doesNotMatch(JSON.stringify({after,saved}),/local:|canvas-v2-|storageKey|sha256/);
  assert.equal(receipts(),0);
});

test('paid consent on binding can be disabled before an already prepared submission',async t=>{
  const {read,draft,success,failure,grant,setGeneration,submissions,state}=await generationFixture(t,{generation:true});
  assert.equal(grant.generation,true);
  await read();
  const prepared=await success(prepare,draft('image'));
  assert.equal(prepared.generationEnabled,true);
  await setGeneration(false);
  await failure(submit,{requestId:prepared.requestId},'GENERATION_PERMISSION_REQUIRED');
  assert.deepEqual(submissions,[]);
  assert.equal(state.revision,3);
});

test('a price change or a changed prompt invalidates the prepared generation before dispatch',async t=>{
  const {prepareImage,success,failure,catalog,board,events,submissions}=await generationFixture(t,{generation:true});
  const receipt=await prepareImage();
  catalog.pricing.data.find(rate=>rate.model_name===imageSelection.model).model_price=0.09;
  await failure(submit,receipt,'GENERATION_PRICE_CHANGED');
  assert.equal((await success(imageQuote,imageSelection)).models[0].estimate.total,'$0.18');
  const updated=await prepareImage();
  // Even if the storage revision is unchanged, a new prompt needs a new quote.
  board.nodes.find(node=>node.id==='still').metadata.prompt='Someone else edited this prompt';
  await failure(submit,updated,'STALE_REVISION');
  assert.deepEqual(submissions,[]);
  assert.equal(events.includes('write'),false);
});

test('disabling paid access during a quote recheck or a job lookup stops the next action',async t=>{
  const {prepareImage,success,failure,hooks,setGeneration,submissions,polls,archives,jobs,state}=
    await generationFixture(t,{generation:true});
  const receipt=await prepareImage();
  hooks.onCatalog=()=>setGeneration(false);
  await failure(submit,receipt,'GENERATION_PERMISSION_REQUIRED');
  assert.deepEqual(submissions,[]);
  hooks.onCatalog=undefined;
  await setGeneration(true);
  await success(submit,receipt);
  jobs.get(receipt.requestId).status='succeeded';
  hooks.onStatus=()=>setGeneration(false);
  await failure(status,receipt,'GENERATION_PERMISSION_REQUIRED');
  await failure(status,receipt,'GENERATION_PERMISSION_REQUIRED');
  assert.deepEqual(polls,[receipt.requestId]);
  assert.deepEqual(archives,[]);
  assert.equal(state.revision,3);
});

test('an accepted job with a lost response recovers by request ID, including a lost save response',async t=>{
  const {prepareImage,hooks,success,reconnect,jobs,submissions,archives,state,events}=await generationFixture(t,{generation:true});
  const receipt=await prepareImage();
  hooks.afterSubmit=()=>{throw new DOMException('Lost response','TimeoutError')};
  const uncertain=await success(submit,receipt);
  assert.equal(uncertain.status,'uncertain');
  assert.equal(uncertain.requestId,receipt.requestId);
  assert.equal((await success(submit,receipt)).status,'uncertain');
  assert.equal(submissions.length,1);
  await reconnect();
  assert.equal((await success(status,receipt)).status,'queued');
  jobs.get(receipt.requestId).status='succeeded';
  hooks.afterSave=()=>{throw new DOMException('Lost acknowledgement','TimeoutError')};
  const pending=await success(status,receipt);
  assert.equal(pending.saved,false);
  assert.equal(state.revision,4);
  const recovered=await success(status,receipt);
  assert.equal(recovered.saved,true);
  assert.equal(recovered.revision,4);
  assert.equal((await success(submit,receipt)).status,'success');
  assert.deepEqual(archives,[receipt.requestId]);
  assert.equal(events.filter(e=>e==='write').length,1);
  assert.equal(submissions.length,1);
});

test('concurrent duplicate generation requests across two SDK sessions dispatch just once',{timeout:10000},async t=>{
  const {prepareImage,peer,hooks,success,failure,submissions}=await generationFixture(t,{generation:true});
  const other=await peer(),receipt=await prepareImage(),alternate=await prepareImage();
  const entered=Promise.withResolvers(),release=Promise.withResolvers();
  hooks.afterSubmit=()=>{entered.resolve();return release.promise};
  const first=success(submit,receipt);
  let concurrent;
  try{
    await Promise.race([entered.promise,first.then(()=>assert.fail('Submission did not reach Studio'))]);
    concurrent=other.callTool({name:submit,arguments:receipt});
    await failure(submit,receipt,'OPERATION_IN_PROGRESS');
  }finally{release.resolve()}
  const [a,b]=await Promise.all([first,concurrent]);
  assert.equal(a.status,'queued');
  assert.deepEqual(b.structuredContent,a);
  await failure(submit,alternate,'GENERATION_NOT_FOUND');
  assert.equal(submissions.length,1);
});

test('job receipts are scoped to one grant and become inaccessible after removal',async t=>{
  const {prepareImage,success,failure,ui,grant,reconnect,polls,submissions}=await generationFixture(t,{generation:true});
  const receipt=await prepareImage();
  await success(submit,receipt);
  await reconnect({newGrant:true});
  await failure(status,receipt,'GENERATION_NOT_FOUND');
  await failure(submit,receipt,'GENERATION_NOT_FOUND');
  await reconnect();
  assert.equal((await success(status,receipt)).status,'queued');
  assert.equal((await ui({op:'revoke',id:grant.id})).revoked,true);
  await assert.rejects(success(status,receipt),{code:401});
  assert.deepEqual(polls,[receipt.requestId]);
  assert.equal(submissions.length,1);
});

for(const outcome of ['failed','conflict'])test(`generation outcome ${outcome} preserves the current workspace`,async t=>{
  const {read,draft,success,state,jobs,submissions,archives,events}=await generationFixture(t,{generation:true});
  await read();
  const {requestId}=await success(prepare,draft('image'));
  await success(submit,{requestId});
  if(outcome==='conflict'){
    state.revision++;
    state.manifest.canvas.projects[0].book.projects[0].title='External edit';
  }
  jobs.get(requestId).status=outcome==='failed'?'failed':'succeeded';
  const current=structuredClone(state);
  const result=await success(status,{requestId});
  assert.equal(result.status,outcome);
  assert.notEqual(result.saved,true);
  assert.equal(submissions.length,1);
  assert.equal(events.includes('write'),false);
  if(outcome==='failed')assert.deepEqual(archives,[]);
  assert.deepEqual(state,current);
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

async function videoFixture(t,legacy) {
  const f=await fixture(t,{legacy,plan:homePlan,catalog:videoSource()});
  // A classic-looking ID can belong to a real V2 canvas.
  const projectId=legacy?'classic-existing':'board';
  const board=seedBoard(f.state,projectId);
  async function run(name,args,error) {
    if(legacy) {
      const {status,id}=await f.success(name,args);
      assert.equal(status,'pending');
      const {pending}=await f.ui({op:'operation',id});
      assert.equal(pending.action.name,name);
      assert.equal(pending.action.writing,name===edit);
      await f.ui({op:'decide',id,allow:true});
      name=result;
      args={id};
    }
    return error?f.failure(name,args,error):f.success(name,args);
  }
  return {...f,projectId,board,run};
}

for(const legacy of [false,true]) {
  const mode=legacy?'confirmation':'direct',read=legacy?'confirmed':'read',catalog=legacy?'confirmed-catalog':'catalog';
  test(`original list tool can quote prices without consuming the edit view in ${mode} mode`,async t=>{
    const {projectId,run,success,ui,events,failure}=await videoFixture(t,legacy);
    assert.match((await run(list,{})).priceHelp,/videoQuote/);
    const {revision}=await run(get,{projectId});
    await failure(list,{videoQuote:selection,offset:0},'INVALID_ARGUMENTS');
    await failure(list,{videoQuote:{...selection,edits:[]}},'INVALID_ARGUMENTS');
    await failure(list,{videoQuote:null},'INVALID_ARGUMENTS');
    let response=await success(list,{videoQuote:selection});
    if(legacy) {
      const {id}=response;
      const {pending}=await ui({op:'operation',id});
      assert.equal(pending.action.name,quote);
      assert.deepEqual(pending.action.args,selection);
      assert.equal(pending.action.writing,false);
      await ui({op:'decide',id,allow:true});
      response=await success(result,{id});
    }
    assert.equal(response.models[0].estimate.total,'$0.30');
    assert.equal(response.projects,undefined);
    assert.deepEqual(events,[read,read,catalog]);
    assert.equal((await run(edit,{projectId,revision,edits:[{op:'rename',title:'After quote'}]})).saved,true);
  });
  test(`quoting preserves the prior board read for one verified video edit in ${mode} mode`,async t=>{
    const {client,events,projectId,run,state,failure,receipts}=await videoFixture(t,legacy);
    const {tools}=await client.listTools();
    const priceTool=tools.find(tool=>tool.name===quote);
    assert.equal(priceTool.annotations.readOnlyHint,true);
    assert.equal(priceTool.annotations.destructiveHint,false);
    const {revision}=await run(get,{projectId});
    const before=structuredClone(state);
    const prices=await run(quote,selection);
    assert.equal(prices.total,1);
    assert.deepEqual(prices.models[0].estimate,{...selection,referenceVideo:false,rate:'$0.03',total:'$0.30'});
    assert.deepEqual(state,before);
    assert.deepEqual(events,[read,catalog]);
    const args={projectId,revision,edits:[
      {op:'rename',title:'第一幕'},{op:'renameProject',title:'新项目'},{op:'update',nodeId:'clip',...selection}
    ]};
    const saved=await run(edit,args);
    assert.equal(saved.saved,true);
    assert.equal(saved.revision,revision+1);
    assert.equal(saved.title,'第一幕');
    assert.equal(saved.groupTitle,'新项目');
    await failure(edit,args,'REFRESH_REQUIRED');
    const updated=await run(get,{projectId});
    assert.equal(updated.revision,saved.revision);
    assert.equal(updated.title,saved.title);
    assert.equal(updated.groupTitle,saved.groupTitle);
    assert.equal(updated.nodes[0].status,'idle');
    for(const [key,value] of Object.entries(selection)) assert.equal(updated.nodes[0][key],value);
    assert.equal(updated.nodes[0].priceStatus,'ok');
    assert.deepEqual(updated.nodes[0].estimate,{...prices.models[0].estimate,unit:prices.models[0].unit});
    assert.deepEqual(state.manifest.videoLogs,[]);
    assert.doesNotMatch(JSON.stringify(state.manifest),/price_per_second|video_pricing|priceStatus|estimate/);
    const after=structuredClone(state);
    await run(edit,{projectId,revision:saved.revision,edits:[
      {op:'rename',title:'不应保存'},{op:'update',nodeId:'clip',seconds:7}
    ]},'INVALID_VIDEO_SETTINGS');
    assert.deepEqual(state,after);
    assert.deepEqual(events,[read,catalog,read,catalog,'write',read,catalog,read,catalog]);
    assert.equal(receipts(),legacy?5:0);
  });

  test(`revoking during the video catalog check blocks saving in ${mode} mode`,async t=>{
    const {client,events,grant,hooks,projectId,run,state,success,failure,ui}=await videoFixture(t,legacy);
    const {revision}=await run(get,{projectId});
    const before=structuredClone(state);
    hooks.onCatalog=()=>ui({op:'revoke',id:grant.id});
    const args={projectId,revision,edits:[{op:'update',nodeId:'clip',...selection}]};
    if(legacy) {
      const {id}=await success(edit,args);
      // Revocation also removes the pending operation and its receipt.
      await ui({op:'decide',id,allow:true},410);
    } else await failure(edit,args,'NO_PERMISSION');
    assert.deepEqual(state,before);
    assert.deepEqual(events,[read,read,catalog]);
    await assert.rejects(client.listTools(),{code:401});
  });

  test(`delete requires the latest page and undo restores the whole batch after reconnect in ${mode} mode`,async t=>{
    const {board,client,projectId,run,state,events,failure,reconnect}=await videoFixture(t,legacy);
    const {tools}=await client.listTools();
    const ops=tools.find(tool=>tool.name===edit).inputSchema.properties.edits.items.properties.op.enum;
    assert.ok(ops.includes('delete') && ops.includes('undo'));
    board.nodes.push({id:'caption',type:'text',metadata:{content:'Opening scene'}});
    board.connections.push({id:'link',fromNodeId:'caption',toNodeId:'clip'});
    const remove={op:'delete',nodeId:'caption'},undo=[{op:'undo'}];
    const target=await run(get,{projectId,offset:1,limit:1});
    assert.equal(target.nodes[0].id,'caption');
    const other=await run(get,{projectId,limit:1});
    assert.deepEqual(other.nodes[0].references,['caption']);
    // An ID in references or on an earlier page cannot authorize its deletion.
    await failure(edit,{projectId,revision:other.revision,edits:[remove]},'REFRESH_REQUIRED');
    assert.equal(state.revision,other.revision);

    const before=await run(get,{projectId,includeText:true});
    assert.equal(before.canUndo,false);
    await failure(edit,{projectId,revision:before.revision,edits:[remove,...undo]},'INVALID_ARGUMENTS');
    const {revision}=await run(get,{projectId});
    const saved=await run(edit,{projectId,revision,edits:[{op:'update',nodeId:'clip',title:'Changed'},remove]});
    assert.equal(saved.canUndo,true);
    assert.equal(saved.revision,revision+1);
    await reconnect();
    await failure(edit,{projectId,revision:saved.revision,edits:undo},'REFRESH_REQUIRED');
    const changed=await run(get,{projectId});
    assert.equal(changed.canUndo,true);
    assert.deepEqual(changed.nodes.map(n=>n.id),['clip']);
    assert.equal(changed.nodes[0].title,'Changed');
    assert.deepEqual(changed.nodes[0].references,[]);

    const restored=await run(edit,{projectId,revision:changed.revision,edits:undo});
    assert.equal(restored.canUndo,false);
    assert.equal(restored.revision,saved.revision+1);
    const after=await run(get,{projectId,includeText:true});
    assert.equal(after.canUndo,false);
    assert.deepEqual(after.nodes,before.nodes);
    assert.equal(events.filter(event=>event==='write').length,2);
  });
}

test('approval id cannot replace a newer page in the current connection',async t=>{
  const {projectId,board,ui,success,failure}=await videoFixture(t,true);
  board.nodes.push({id:'caption',type:'text'});
  async function page(offset) {
    const {id}=await success(get,{projectId,offset,limit:1});
    await ui({op:'decide',id,allow:true});
    const {revision}=await success(result,{id});
    return {revision,readApprovalId:id};
  }
  const first=await page(0);
  await page(1);
  await failure(edit,{projectId,...first,edits:[{op:'delete',nodeId:'clip'}]},'REFRESH_REQUIRED');
});

test('oversized reverse snapshots are not advertised as undoable and cannot accompany a deletion',async t=>{
  const {projectId,board,state,run,failure}=await videoFixture(t,false);
  for(let i=0;i<69;i++)board.nodes.push({id:'t'+i,type:'text',metadata:{content:'a'.repeat(30000)}});
  const {revision}=await run(get,{projectId});
  const add={op:'create',type:'text',text:'b'.repeat(32000)};
  await failure(edit,{projectId,revision,edits:[{op:'delete',nodeId:'clip'},add]},'HISTORY_TOO_LARGE');
  assert.equal(state.revision,revision);
  await run(get,{projectId});
  const saved=await run(edit,{projectId,revision,edits:[add]});
  assert.equal(saved.saved,true);
  assert.equal(saved.canUndo,false);
  assert.match(saved.warning,/大小限制/);
  assert.equal((await run(get,{projectId})).canUndo,false);
});

test('only the original grant can undo its latest edit, once',async t=>{
  const {projectId,run,state,reconnect,failure,events}=await videoFixture(t,false);
  const {revision}=await run(get,{projectId});
  await run(edit,{projectId,revision,edits:[{op:'update',nodeId:'clip',title:'Keep this'}]});
  const first=await run(get,{projectId});
  assert.equal(first.canUndo,true);
  const deleted=await run(edit,{projectId,revision:first.revision,edits:[{op:'delete',nodeId:'clip'}]});
  const undo={projectId,revision:deleted.revision,edits:[{op:'undo'}]};
  const snapshot=structuredClone(state);
  await reconnect({newGrant:true});
  const other=await run(get,{projectId});
  assert.equal(other.canUndo,false);
  assert.deepEqual(other.nodes,[]);
  await failure(edit,undo,'UNDO_UNAVAILABLE');
  assert.deepEqual(state,snapshot);

  await reconnect();
  assert.equal((await run(get,{projectId})).canUndo,true);
  assert.equal((await run(edit,undo)).canUndo,false);
  const restored=await run(get,{projectId});
  assert.deepEqual(restored.nodes,first.nodes);
  assert.equal(restored.canUndo,false);
  await failure(edit,{...undo,revision:restored.revision},'UNDO_UNAVAILABLE');
  assert.equal(state.revision,restored.revision);
  assert.equal(events.filter(event=>event==='write').length,3);
});

test('undo cannot overwrite an externally changed snapshot even at the same revision',async t=>{
  const {projectId,run,state,failure}=await videoFixture(t,false);
  const {revision}=await run(get,{projectId});
  await run(edit,{projectId,revision,edits:[{op:'delete',nodeId:'clip'}]});
  state.manifest.canvas.projects[0].book.projects[0].title='External change';
  const snapshot=structuredClone(state);
  const current=await run(get,{projectId});
  assert.equal(current.canUndo,false);
  await failure(edit,{projectId,revision:current.revision,edits:[{op:'undo'}]},'UNDO_UNAVAILABLE');
  assert.deepEqual(state,snapshot);
});

test('read-only pricing uses one catalog per page and keeps drafts readable during outages',async t=>{
  const {events,hooks,state,success}=await fixture(t,{choice:'read',plan:homePlan,catalog:videoSource()});
  const projectId='board',board=seedBoard(state,projectId);
  Object.assign(board.nodes[0].metadata,selection);
  board.nodes.push({id:'short',type:'video',metadata:{...selection,seconds:'5'}});
  const original=structuredClone(state);
  const page=await success(get,{projectId});
  assert.deepEqual(page.nodes.map(n=>[n.priceStatus,n.estimate.unit,n.estimate.total]),
    [['ok','秒','$0.30'],['ok','秒','$0.15']]);
  assert.deepEqual(events,['read','catalog']);
  hooks.onCatalog=()=>{throw Error('VIDEO_CATALOG_UNAVAILABLE')};
  const offline=await success(get,{projectId});
  assert.equal(offline.revision,page.revision);
  assert.deepEqual(offline.nodes.map(n=>n.id),['clip','short']);
  for (const node of offline.nodes) {
    assert.equal(node.model,selection.model);
    assert.equal(node.priceStatus,'unavailable');
    assert.equal(node.estimate,undefined);
  }
  assert.deepEqual(events,['read','catalog','read','catalog']);
  assert.deepEqual(state,original);
});

test('a revoked grant cannot read a draft through the catalog outage fallback',async t=>{
  const {board,projectId,hooks,ui,grant,failure,events}=await videoFixture(t,false);
  Object.assign(board.nodes[0].metadata,selection);
  hooks.onCatalog=async()=>{
    await ui({op:'revoke',id:grant.id});
    throw Error('VIDEO_CATALOG_UNAVAILABLE');
  };
  await failure(get,{projectId},'NO_PERMISSION');
  assert.deepEqual(events,['read','catalog']);
});

test('read-only clients can get a video estimate without gaining write permission',async t=>{
  const {client,events,success,failure}=await fixture(t,{choice:'read',catalog:videoSource()});
  assert.deepEqual((await client.listTools()).tools.map(tool=>tool.name).sort(),[list,get,quote,result].sort());
  assert.equal((await success(quote,selection)).models[0].estimate.total,'$0.30');
  await failure(edit,{},'NO_PERMISSION');
  assert.deepEqual(events,['catalog']);
});

test('adapters without a video catalog keep their original tools and cannot save unverified choices',async t=>{
  const {client,events,state,success,failure}=await fixture(t);
  assert.deepEqual((await client.listTools()).tools.map(tool=>tool.name).sort(),[list,get,create,edit,result].sort());
  await failure(quote,selection,'UNKNOWN_TOOL');
  const projectId='board';
  seedBoard(state,projectId);
  const {revision}=await success(get,{projectId});
  await failure(edit,{projectId,revision,edits:[{op:'update',nodeId:'clip',...selection}]},'VIDEO_CATALOG_UNAVAILABLE');
  assert.deepEqual(events,['read','read']);
  assert.equal(state.revision,revision);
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
