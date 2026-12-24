import assert from 'node:assert/strict';
import test from 'node:test';
import {once} from 'node:events';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StreamableHTTPClientTransport} from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {createCanvasService,createStudioWorkspace} from '../service.mjs';

// The local listener models the application behind a TLS terminator.
// Identity, decisions and storage in these tests are synthetic.
async function fixture(t) {
  const resourceUrl='https://127.0.0.1/mcp';
  const oauthMetadata={issuer:'https://login.example.invalid/',
    authorization_endpoint:'https://login.example.invalid/authorize',
    token_endpoint:'https://login.example.invalid/token',response_types_supported:['code']};
  const grants={
    one:{clientId:'desktop',extra:{subject:'sample-a'},scopes:['canvas:read','canvas:write']},
    two:{clientId:'mobile',extra:{subject:'sample-a'},scopes:['canvas:read']},
    three:{clientId:'desktop',extra:{subject:'sample-b'},scopes:['canvas:read','canvas:write']},
  };
  const verifier={async verifyAccessToken(key){
    assert.ok(Object.hasOwn(grants,key));
    return {...grants[key],resource:new URL(resourceUrl),expiresAt:Math.ceil(Date.now()/1000)+100};
  }};
  const db=new Map(), events=[];
  const choices={accept:true,badEcho:false};
  const {app,close}=createCanvasService({resourceUrl,oauthMetadata,verifier,
    async confirm({actor,action}){
      events.push([actor.clientId,actor.subject,action.name]);
      return choices.accept;
    },
    workspace:createStudioWorkspace(async (actor,path,options)=>{
      const {subject,writable}=actor;
      assert.deepEqual(Object.keys(actor).sort(),['clientId','subject','writable']);
      assert.equal(path,'/api/video-studio/storage/canvas-v2');
      assert.equal(options.redirect,'error');
      const reply=data=>Response.json({success:true,data});
      if (options.method==='GET') {
        assert.equal(options.body,undefined);
        return reply(db.get(subject)??{revision:0,manifest:null});
      }
      assert.equal(options.method,'PUT');
      assert.equal(options.headers['X-Studio-Workspace-Writer'],'canvas-merge-v1');
      assert(writable);
      const body=JSON.parse(options.body);
      if (body.baseRevision!==(db.get(subject)?.revision??0)) return new Response(null,{status:409});
      const saved={revision:body.baseRevision+1,manifest:body.manifest};
      db.set(subject,saved);
      return reply(choices.badEcho?{...saved,manifest:null}:saved);
    })
  });
  const listener=app.listen(0,'127.0.0.1');
  await once(listener,'listening');
  const base='http://127.0.0.1:'+listener.address().port;
  const clients=[];
  t.after(async()=>{
    await Promise.allSettled(clients.map(c=>c.close()));
    await close();
    await new Promise(done=>{listener.close(done);listener.closeAllConnections()});
  });
  async function client(label) {
    const c=new Client({name:'adapter-check',version:'1'});
    clients.push(c);
    await c.connect(new StreamableHTTPClientTransport(new URL('/mcp',base),
      {requestInit:{headers:{Authorization:'Bearer '+label}}}));
    return {names:async()=>(await c.listTools()).tools.map(t=>t.name),
      call:(name,args={})=>c.callTool({name:'studio_v2_'+name,arguments:args})};
  }
  return {client,base,resourceUrl,oauthMetadata,db,events,choices};
}

test('OAuth resource discovery directs an unbound client to the configured account service',async t=>{
  const {base,resourceUrl,oauthMetadata,events}=await fixture(t);
  const response=await fetch(base+'/mcp');
  assert.equal(response.status,401);
  assert(response.headers.get('www-authenticate').includes('/.well-known/oauth-protected-resource/mcp'));
  const metadata=await (await fetch(base+'/.well-known/oauth-protected-resource/mcp')).json();
  assert.equal(metadata.resource,resourceUrl);
  assert.deepEqual(metadata.authorization_servers,[oauthMetadata.issuer]);
  assert.deepEqual(metadata.scopes_supported,['canvas:read','canvas:write']);
  assert.equal(events.length,0);
});

test('two clients can have different grants to the same account, another account has its own boards',async t=>{
  const {client,events,choices,db}=await fixture(t);
  const a=await client('one'),b=await client('two'),c=await client('three');
  assert.equal((await a.names()).length,4);
  assert.deepEqual((await b.names()).sort(),['studio_v2_get_project','studio_v2_list_projects']);
  const listing=await a.call('list_projects');
  assert.equal(listing.structuredContent.total,0);
  const create={title:'First board',revision:0};
  choices.accept=false;
  assert((await a.call('create_project',create)).isError);
  assert.equal(db.size,0);
  choices.accept=true;
  assert.equal((await a.call('create_project',create)).structuredContent.revision,1);
  assert.equal((await b.call('list_projects')).structuredContent.projects[0].title,create.title);
  assert.equal((await c.call('list_projects')).structuredContent.total,0);
  assert((await b.call('create_project',{...create,revision:1})).isError);
  assert.deepEqual(events.map(([client,user])=>[client,user]),[
    ['desktop','sample-a'],['desktop','sample-a'],['desktop','sample-a'],
    ['mobile','sample-a'],['desktop','sample-b']
  ]);
});

test('an ambiguous acknowledgement invalidates the prior read and does not repeat a save',async t=>{
  const {client,db,choices,events}=await fixture(t);
  const a=await client('one');
  await a.call('list_projects');
  choices.badEcho=true;
  const args={title:'Uncertain',revision:0};
  const response=await a.call('create_project',args);
  assert.equal(response.isError,true);
  assert.match(response.content[0].text,/SAVE_UNCERTAIN/);
  assert.match((await a.call('create_project',args)).content[0].text,/REFRESH_REQUIRED/);
  assert.equal(events.length,2);
  assert.equal(db.get('sample-a').revision,1);
});
