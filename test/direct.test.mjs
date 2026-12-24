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
const selection={model:'demo::Clip A',seconds:10,quality:'720p',size:'9:16',videoMode:'文生视频'};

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
async function fixture(t,{choice='write',legacy=false,plan,catalog}={}) {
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
    const {redirect}=await ui({op:'consent',flow,choice,...(!legacy && {mode:'direct'})});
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
  async function reconnect({newGrant=false}={}) {
    await client?.close();
    const token=newGrant?await authorize():original;
    client=new Client({name:'direct',version:'1'});
    await client.connect(new StreamableHTTPClientTransport(new URL('/mcp',base),{
      requestInit:{headers:{Authorization:'Bearer '+token}}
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
  assert.equal(client.getServerVersion().version,'0.6.0');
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
