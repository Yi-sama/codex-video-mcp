import assert from 'node:assert/strict';
import test from 'node:test';
import {once} from 'node:events';
import {createHash,randomBytes} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {createMcpExpressApp} from '@modelcontextprotocol/sdk/server/express.js';
import {authorizationHandler} from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import {clientRegistrationHandler} from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import {tokenHandler} from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import {revocationHandler} from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js';
import {createProvider,validRedirectUri} from '../oauth.mjs';

const origin='https://canvas.example.invalid';
const resource=new URL(origin+'/mcp');
const callback='http://127.0.0.1:50123/return?mode=desktop';
const read='canvas:read', write='canvas:write';
const metadata={client_name:'Test client',redirect_uris:[callback],token_endpoint_auth_method:'none'};
const invalidGrant={errorCode:'invalid_grant'},invalidToken={errorCode:'invalid_token'};
const state='s +&?=';

function pkce() {
  const verifier=randomBytes(32).toString('base64url');
  return {verifier,challenge:createHash('sha256').update(verifier).digest('base64url')};
}

function fixture(t) {
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const options={db,origin,clientSecretKey:randomBytes(32)};
  const provider=createProvider(options);
  const client=provider.clientsStore.registerClient(metadata);
  async function start(params={}) {
    let flow;
    await provider.authorize(client,{redirectUri:callback,codeChallenge:pkce().challenge,state,...params},{
      redirect(status,uri) {
        assert.equal(status,303);
        const url=new URL(uri);
        assert.equal(url.origin+url.pathname,origin+'/canvas-oauth/consent');
        flow=url.searchParams.get('flow');
      }
    });
    assert.ok(flow);
    return flow;
  }
  async function approve(choice='read',subject='12') {
    const flow=await start();
    const url=new URL(provider.decide(flow,subject,choice));
    return url.searchParams.get('code');
  }
  const exchange=code=>provider.exchangeAuthorizationCode(client,code,undefined,callback,resource);
  return {provider,client,options,start,approve,exchange};
}

async function sdkFixture(t) {
  const {provider,options}=fixture(t);
  const app=createMcpExpressApp();
  const middleware={provider,rateLimit:false};
  app.use('/register',clientRegistrationHandler({clientsStore:provider.clientsStore,rateLimit:false}));
  app.use('/authorize',authorizationHandler(middleware));
  app.use('/token',tokenHandler(middleware));
  app.use('/revoke',revocationHandler(middleware));
  const server=app.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(()=>new Promise(done=>{server.close(done);server.closeAllConnections()}));
  const base='http://127.0.0.1:'+server.address().port;
  const post=(path,data)=>fetch(base+path,{method:'POST',body:new URLSearchParams(data),redirect:'manual'});
  return {provider,options,base,post};
}

test('SDK handles public and authenticated client registration, S256, exchange and revocation',async t=>{
  const {provider,options,base,post}=await sdkFixture(t);
  for (const method of ['none','client_secret_post',undefined]) {
    const registration=await fetch(base+'/register',{method:'POST',headers:{'Content-Type':'application/json'},
      body:JSON.stringify({...metadata,token_endpoint_auth_method:method})});
    assert.equal(registration.status,201);
    const client=await registration.json();
    assert.equal(client.token_endpoint_auth_method,method??'client_secret_post');
    assert.equal(!!client.client_secret,method!=='none');
    const auth={client_id:client.client_id,...(client.client_secret?{client_secret:client.client_secret}:{})};
    const {verifier,challenge}=pkce();
    const redirect_uri='http://127.0.0.1:61777/return?mode=desktop';
    const request={client_id:client.client_id,redirect_uri,response_type:'code',resource:resource.href,
      state,code_challenge:challenge,code_challenge_method:'S256',scope:read+' '+write};
    const authorize=fields=>fetch(base+'/authorize?'+new URLSearchParams({...request,...fields}),{redirect:'manual'});
    assert.equal((await authorize({redirect_uri:redirect_uri+'/other'})).status,400);
    const plain=await authorize({code_challenge_method:'plain'});
    assert.equal(new URL(plain.headers.get('location')).searchParams.get('error'),'invalid_request');
    const response=await authorize();
    assert.equal(response.status,303);
    const flow=new URL(response.headers.get('location')).searchParams.get('flow');
    assert.equal(provider.pending(flow).redirectUri,redirect_uri);
    const result=new URL(provider.decide(flow,'42','read'));
    assert.equal(result.searchParams.get('state'),state);
    assert.equal(result.searchParams.get('mode'),'desktop');
    const code=result.searchParams.get('code');
    const requestToken={...auth,code,code_verifier:verifier,redirect_uri,grant_type:'authorization_code',resource:resource.href};
    if (client.client_secret) {
      assert.equal((await post('/token',{...requestToken,client_secret:''})).status,400);
    }
    const wrongVerifier=await post('/token',{...requestToken,code_verifier:pkce().verifier});
    assert.equal((await wrongVerifier.json()).error,'invalid_grant');
    const responseToken=await post('/token',requestToken);
    assert.equal(responseToken.status,200);
    const tokens=await responseToken.json();
    assert.equal(tokens.scope,read);
    assert.equal((await post('/token',requestToken)).status,400);
    const restored=createProvider(options);
    assert.ok(restored.clientsStore.getClient(client.client_id).client_secret===client.client_secret);
    assert.equal((await restored.verifyAccessToken(tokens.access_token)).extra.subject,'42');
    const revoke=await post('/revoke',{...auth,token:tokens.refresh_token});
    assert.equal(revoke.status,200);
    await assert.rejects(provider.verifyAccessToken(tokens.access_token),invalidToken);
  }
});

test('token exchange may omit redirect_uri only for a single exact registered callback',async t=>{
  const {provider,base,post}=await sdkFixture(t);
  for (const {registered,actual,allowed} of [
    {registered:[callback],actual:callback,allowed:true},
    {registered:[callback],actual:'http://127.0.0.1:61777/return?mode=desktop',allowed:false},
    {registered:[callback,'https://app.example.invalid/cb'],actual:callback,allowed:false}
  ]) {
    const {client_id}=provider.clientsStore.registerClient({...metadata,redirect_uris:registered});
    const {verifier,challenge}=pkce();
    const params=new URLSearchParams({client_id,redirect_uri:actual,response_type:'code',
      code_challenge:challenge,code_challenge_method:'S256',scope:read,resource:resource.href});
    const authorization=await fetch(base+'/authorize?'+params,{redirect:'manual'});
    assert.equal(authorization.status,303);
    const flow=new URL(authorization.headers.get('location')).searchParams.get('flow');
    assert.equal(provider.pending(flow).redirectUri,actual);
    const code=new URL(provider.decide(flow,'42','read')).searchParams.get('code');
    const grant={client_id,code,code_verifier:verifier,grant_type:'authorization_code',resource:resource.href};
    let response=await post('/token',grant);
    if (!allowed) {
      assert.equal(response.status,400);
      assert.equal((await response.json()).error,'invalid_grant');
      response=await post('/token',{...grant,redirect_uri:actual});
    }
    assert.equal(response.status,200);
    const info=await provider.verifyAccessToken((await response.json()).access_token);
    assert.equal(info.clientId,client_id);
  }
});

test('registration restricts callbacks, grant types, client authentication and permissions',async t=>{
  const {provider,start,options}=fixture(t);
  for (const uri of ['http://localhost:31337/callback','http://[::1]/cb','https://app.example.invalid/cb']) {
    assert.equal(validRedirectUri(uri),true);
  }
  for (const uri of ['file:///cb','custom://app/cb','https://app.example.invalid/cb#',
      'http://app.example.invalid/cb','http://localhost.example.invalid/cb',
      'http://127.1/cb','http://@localhost/cb','http://localhost/cb#fragment',
      'https://user@app.example.invalid/cb','https://*.example.invalid/cb','http://localhost/cb?state=1']) {
    assert.equal(validRedirectUri(uri),false);
    assert.throws(()=>provider.clientsStore.registerClient({...metadata,redirect_uris:[uri]}),
      {errorCode:'invalid_client_metadata'});
  }
  for (const fields of [{token_endpoint_auth_method:'client_secret_basic'},{response_types:['token']},
      {grant_types:['client_credentials']},{redirect_uris:[]}]) {
    assert.throws(()=>provider.clientsStore.registerClient({...metadata,...fields}),{errorCode:'invalid_client_metadata'});
  }
  assert.throws(()=>createProvider({...options,origin:'https://other.example.invalid'}),/different resource/);
  await assert.rejects(start({resource:new URL(origin+'/other')}),{errorCode:'invalid_target'});
  await assert.rejects(start({scopes:[read,'unknown']}),{errorCode:'invalid_scope'});
  await assert.rejects(start({scopes:[write]}),{errorCode:'invalid_scope'});
  await assert.rejects(start({codeChallenge:'short'}),{errorCode:'invalid_request'});
});

test('a read-only public client cannot ask for more scope or obtain an unregistered refresh grant',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)});
  const {options:{db}}=fixture(t);
  const provider=createProvider({db,origin});
  const client=provider.clientsStore.registerClient({
    ...metadata,token_endpoint_auth_method:undefined,grant_types:['authorization_code'],scope:read
  });
  assert.equal(client.token_endpoint_auth_method,'none');
  assert.equal(client.client_secret,undefined);
  assert.throws(()=>provider.clientsStore.registerClient({...metadata,token_endpoint_auth_method:'client_secret_post'}),
    {errorCode:'invalid_client_metadata'});
  const params={redirectUri:callback,codeChallenge:pkce().challenge};
  await assert.rejects(provider.authorize(client,{...params,scopes:[read,write]},{}),{errorCode:'invalid_scope'});
  let flow;
  await provider.authorize(client,params,{redirect(_,url){flow=new URL(url).searchParams.get('flow')}});
  assert.deepEqual(provider.pending(flow).scopes,[read]);
  const code=new URL(provider.decide(flow,'12','read')).searchParams.get('code');
  const tokens=await provider.exchangeAuthorizationCode(client,code,undefined,callback);
  assert.equal(tokens.refresh_token,undefined);
  assert.equal(tokens.scope,read);
  assert.equal(tokens.expires_in,900);
  const restored=createProvider({db,origin});
  t.mock.timers.tick(900_000);
  await assert.rejects(restored.verifyAccessToken(tokens.access_token),invalidToken);
  assert.deepEqual(restored.grants('12'),[]);
});

test('one-time consent and code bind subject, client, callback, scopes and resource',async t=>{
  const {provider,client,start,exchange}=fixture(t);
  const flow=await start({scopes:[]});
  assert.deepEqual(provider.pending(flow),{clientId:client.client_id,clientName:metadata.client_name,
    redirectUri:callback,scopes:[read,write]});
  assert.throws(()=>provider.decide(flow,'1x','read'),{errorCode:'invalid_request'});
  const denial=new URL(provider.decide(flow,'12','deny'));
  assert.equal(denial.searchParams.get('error'),'access_denied');
  assert.equal(denial.searchParams.get('state'),state);
  assert.equal(denial.searchParams.has('code'),false);
  assert.equal(provider.pending(flow),null);
  assert.throws(()=>provider.decide(flow,'12','read'),{errorCode:'invalid_request'});
  assert.deepEqual(provider.grants('12'),[]);
  const readFlow=await start({scopes:[read]});
  assert.throws(()=>provider.decide(readFlow,'12','write'),{errorCode:'invalid_scope'});
  const code=new URL(provider.decide(readFlow,'12','read')).searchParams.get('code');
  const other=provider.clientsStore.registerClient(metadata);
  await assert.rejects(provider.challengeForAuthorizationCode(other,code),invalidGrant);
  await assert.rejects(provider.exchangeAuthorizationCode(client,code,undefined,callback+'x'),invalidGrant);
  await assert.rejects(provider.exchangeAuthorizationCode(client,code,undefined,callback,new URL(origin+'/bad')),
    {errorCode:'invalid_target'});
  const tokens=await exchange(code);
  await assert.rejects(exchange(code),invalidGrant);
  const info=await provider.verifyAccessToken(tokens.access_token);
  const [grant]=provider.grants('12');
  assert.deepEqual(info.extra,{subject:'12',grantId:grant.id});
  assert.equal(info.resource.href,resource.href);
  assert.deepEqual(info.scopes,[read]);
  assert.equal(info.clientId,client.client_id);
  assert.equal(grant.clientName,metadata.client_name);
  assert.equal(grant.createdAt+tokens.expires_in<=info.expiresAt,true);
  assert.equal(provider.active('12',grant.id,client.client_id),true);
  assert.equal(provider.active('13',grant.id,client.client_id),false);
  assert.equal(provider.active('12',grant.id,other.client_id),false);
  assert.equal(provider.revokeGrant('13',grant.id),false);
  await provider.revokeToken(other,{token:tokens.access_token});
  await assert.rejects(provider.exchangeRefreshToken(client,tokens.refresh_token,[read,write]),{errorCode:'invalid_scope'});
  assert.equal(provider.revokeGrant('12',grant.id),true);
  assert.equal(provider.active('12',grant.id,client.client_id),false);
  await assert.rejects(provider.verifyAccessToken(tokens.access_token),invalidToken);
  await assert.rejects(provider.exchangeRefreshToken(client,tokens.refresh_token),invalidGrant);
});

test('refresh rotates, limits access scope and revokes the grant on reuse',async t=>{
  const {provider,client,approve,exchange}=fixture(t);
  const other=provider.clientsStore.registerClient(metadata);
  const first=await exchange(await approve('write'));
  await assert.rejects(provider.verifyAccessToken(first.refresh_token),invalidToken);
  await assert.rejects(provider.exchangeRefreshToken(other,first.refresh_token),invalidGrant);
  await assert.rejects(provider.exchangeRefreshToken(client,first.refresh_token,undefined,new URL(origin+'/bad')),
    {errorCode:'invalid_target'});
  const next=await provider.exchangeRefreshToken(client,first.refresh_token,[read],resource);
  assert.ok(next.refresh_token!==first.refresh_token);
  assert.deepEqual((await provider.verifyAccessToken(next.access_token)).scopes,[read]);
  await assert.rejects(provider.exchangeRefreshToken(client,first.refresh_token),invalidGrant);
  await assert.rejects(provider.verifyAccessToken(next.access_token),invalidToken);
  await assert.rejects(provider.verifyAccessToken(first.access_token),invalidToken);
  await assert.rejects(provider.exchangeRefreshToken(client,next.refresh_token),invalidGrant);
  assert.deepEqual(provider.grants('12'),[]);
});

test('new consent replaces only this subject and client, also invalidating unused codes',async t=>{
  const {provider,approve,exchange}=fixture(t);
  const original=await exchange(await approve('write'));
  const separate=await exchange(await approve('read','13'));
  const unused=await approve('read');
  const current=await exchange(await approve('read'));
  await assert.rejects(exchange(unused),invalidGrant);
  await assert.rejects(provider.verifyAccessToken(original.access_token),invalidToken);
  assert.equal((await provider.verifyAccessToken(separate.access_token)).extra.subject,'13');
  assert.deepEqual((await provider.verifyAccessToken(current.access_token)).scopes,[read]);
  assert.equal(provider.grants('12').length,1);
});

test('flows, codes and access expire independently, secrets stay out of SQLite',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)});
  const {provider,client,start,approve,exchange,options:{db}}=fixture(t);
  const persisted=()=>['oauth_config','oauth_clients','oauth_flows','oauth_grants','oauth_tokens']
    .map(table=>JSON.stringify(db.prepare('SELECT * FROM '+table).all())).join();
  const confidential=provider.clientsStore.registerClient({...metadata,token_endpoint_auth_method:'client_secret_post'});
  const flow=await start();
  assert.ok(!persisted().includes(confidential.client_secret));
  assert.ok(!persisted().includes(flow));
  t.mock.timers.tick(600_000);
  assert.equal(provider.pending(flow),null);
  assert.throws(()=>provider.decide(flow,'12','read'),{errorCode:'invalid_request'});
  const code=await approve();
  assert.ok(!persisted().includes(code));
  t.mock.timers.tick(90_000);
  await assert.rejects(exchange(code),invalidGrant);
  const first=await exchange(await approve('write'));
  assert.ok(!persisted().includes(first.access_token));
  assert.ok(!persisted().includes(first.refresh_token));
  assert.equal(first.expires_in,900);
  t.mock.timers.tick(first.expires_in*1000);
  await assert.rejects(provider.verifyAccessToken(first.access_token),invalidToken);
  const renewed=await provider.exchangeRefreshToken(client,first.refresh_token);
  assert.equal(renewed.expires_in,900);
  assert.ok(!persisted().includes(first.refresh_token));
  assert.ok(!persisted().includes(renewed.refresh_token));
});

test('a refresh grant survives years of inactivity and restarts until explicitly revoked',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)});
  const {provider,client,approve,exchange,options}=fixture(t);
  const first=await exchange(await approve('write'));
  const [grant]=provider.grants('12');
  t.mock.timers.tick(3*365*86400_000);
  const restored=createProvider(options);
  assert.deepEqual(restored.grants('12'),[grant]);
  assert.equal(restored.active('12',grant.id,client.client_id),true);
  await assert.rejects(restored.verifyAccessToken(first.access_token),invalidToken);
  const next=await restored.exchangeRefreshToken(client,first.refresh_token);
  assert.equal(next.expires_in,900);
  assert.deepEqual((await restored.verifyAccessToken(next.access_token)).scopes,[read,write]);
  t.mock.timers.tick(366*86400_000);
  const current=await restored.exchangeRefreshToken(client,next.refresh_token);
  assert.equal(restored.revokeGrant('12',grant.id),true);
  const reopened=createProvider(options);
  assert.deepEqual(reopened.grants('12'),[]);
  await assert.rejects(reopened.verifyAccessToken(current.access_token),invalidToken);
  await assert.rejects(reopened.exchangeRefreshToken(client,current.refresh_token),invalidGrant);
});

test('upgrade preserves only live exchanged refresh grants without extending access or codes',async t=>{
  const now=Date.UTC(2026,0,1);
  t.mock.timers.enable({apis:['Date'],now});
  const {provider,client,approve,exchange,options}=fixture(t);
  const {db}=options;
  const live=await exchange(await approve());
  const [grant]=provider.grants('12');
  const expiredGrant=await exchange(await approve('read','13'));
  const expiredRefresh=await exchange(await approve('read','14'));
  const revoked=await exchange(await approve('read','15'));
  await provider.revokeToken(client,{token:revoked.refresh_token});
  const code=await approve('read','16');
  // Simulate the old NOT NULL expiry columns and the exact expiration boundary.
  db.exec('CREATE TABLE dependent(grant_id TEXT REFERENCES oauth_grants(id) ON DELETE CASCADE)');
  db.prepare('INSERT INTO dependent VALUES(?)').run(grant.id);
  const deadline=now/1000+30*86400;
  db.prepare('UPDATE oauth_grants SET expires=? WHERE code_hash IS NULL').run(deadline);
  db.prepare("UPDATE oauth_tokens SET expires=? WHERE kind='refresh'").run(deadline);
  db.prepare("UPDATE oauth_grants SET expires=? WHERE subject='13'").run(now/1000);
  db.prepare(`UPDATE oauth_tokens SET expires=? WHERE kind='refresh' AND grant_id=(
    SELECT id FROM oauth_grants WHERE subject='14')`).run(now/1000);
  const restored=createProvider(options);
  assert.deepEqual(restored.grants('12'),[grant]);
  assert.equal((await restored.verifyAccessToken(live.access_token)).expiresAt,now/1000+900);
  for (const tokens of [expiredGrant,expiredRefresh,revoked]) {
    await assert.rejects(restored.exchangeRefreshToken(client,tokens.refresh_token),invalidGrant);
  }
  t.mock.timers.tick(90_000);
  await assert.rejects(restored.exchangeAuthorizationCode(client,code,undefined,callback),invalidGrant);
  t.mock.timers.tick(30*86400_000);
  for (const subject of ['13','14','15','16']) assert.deepEqual(restored.grants(subject),[]);
  const next=await restored.exchangeRefreshToken(client,live.refresh_token);
  assert.equal((await restored.verifyAccessToken(next.access_token)).extra.grantId,grant.id);
  assert.equal(db.prepare('SELECT grant_id FROM dependent').get().grant_id,grant.id);
  await restored.revokeToken(client,{token:next.refresh_token});
  assert.deepEqual(db.prepare('SELECT * FROM dependent').all(),[]);
  assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(),[]);
});

test('refresh alone prunes old spent hashes while recent reuse still revokes the whole grant',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)});
  const {provider,client,approve,exchange,options:{db}}=fixture(t);
  const first=await exchange(await approve());
  const next=await provider.exchangeRefreshToken(client,first.refresh_token);
  const spentCount=()=>db.prepare("SELECT count(*) AS n FROM oauth_tokens WHERE kind='spent'").get().n;
  assert.equal(spentCount(),1);
  t.mock.timers.tick(30*86400_000);
  const current=await provider.exchangeRefreshToken(client,next.refresh_token);
  assert.equal(spentCount(),1);
  await assert.rejects(provider.exchangeRefreshToken(client,first.refresh_token),invalidGrant);
  assert.equal((await provider.verifyAccessToken(current.access_token)).extra.subject,'12');
  t.mock.timers.tick(30*86400_000-1000);
  await assert.rejects(provider.exchangeRefreshToken(client,next.refresh_token),invalidGrant);
  await assert.rejects(provider.exchangeRefreshToken(client,current.refresh_token),invalidGrant);
  assert.equal(spentCount(),0);
  assert.deepEqual(provider.grants('12'),[]);
});

test('direct consent binds one account and client through code exchange, refresh and revocation',async t=>{
  t.mock.timers.enable({apis:['Date'],now:Date.UTC(2026,0,1)});
  const {provider,client,start,exchange,options}=fixture(t);
  const other=provider.clientsStore.registerClient(metadata);
  const flow=await start();
  const code=new URL(provider.decide(flow,'12','write','direct')).searchParams.get('code');
  const [grant]=provider.grants('12');
  const args=['12',grant.id,client.client_id];
  assert.equal(grant.mode,'direct');
  assert.equal(provider.direct(...args),false);
  const first=await exchange(code);
  assert.equal(provider.direct(...args),true);
  assert.equal(provider.direct('13',grant.id,client.client_id),false);
  assert.equal(provider.direct('12',grant.id,other.client_id),false);
  assert.equal(provider.revokeGrant('13',grant.id),false);
  t.mock.timers.tick(first.expires_in*1000);
  const restored=createProvider(options);
  await assert.rejects(restored.verifyAccessToken(first.access_token),invalidToken);
  const next=await restored.exchangeRefreshToken(client,first.refresh_token,[read]);
  const info=await restored.verifyAccessToken(next.access_token);
  assert.deepEqual(info.scopes,[read]);
  assert.deepEqual(info.extra,{subject:'12',grantId:grant.id});
  assert.equal(restored.direct(info.extra.subject,info.extra.grantId,info.clientId),true);
  assert.deepEqual(restored.grants('12'),[grant]);
  await restored.revokeToken(client,{token:next.refresh_token});
  assert.equal(restored.direct(...args),false);
  assert.equal(restored.enableDirect('12',grant.id),false);
  assert.deepEqual(restored.grants('12'),[]);
  await assert.rejects(restored.verifyAccessToken(next.access_token),invalidToken);
  await assert.rejects(restored.exchangeRefreshToken(client,next.refresh_token),invalidGrant);
});

test('only the owner can upgrade an exchanged legacy grant and read-only scope stays read-only',async t=>{
  const {provider,client,approve,exchange,options}=fixture(t);
  const code=await approve('read');
  const [grant]=provider.grants('12');
  assert.equal(grant.mode,'confirm');
  assert.equal(provider.enableDirect('12',grant.id),false);
  const first=await exchange(code);
  const separate=await exchange(await approve('write','13'));
  const [other]=provider.grants('13');
  // Simulate the pre-direct schema in this test's in-memory database.
  options.db.exec('DROP TABLE oauth_direct');
  const restored=createProvider(options);
  assert.deepEqual(restored.grants('12'),[grant]);
  assert.equal(restored.enableDirect('13',grant.id),false);
  assert.equal(restored.direct('12',grant.id,client.client_id),false);
  assert.equal(restored.enableDirect('12',grant.id),true);
  assert.equal(restored.enableDirect('12',grant.id),false);
  assert.deepEqual(restored.grants('12'),[{...grant,mode:'direct'}]);
  assert.equal(restored.direct('12',grant.id,client.client_id),true);
  assert.deepEqual((await restored.verifyAccessToken(first.access_token)).scopes,[read]);
  await assert.rejects(restored.exchangeRefreshToken(client,first.refresh_token,[read,write]),
    {errorCode:'invalid_scope'});
  const refreshed=await restored.exchangeRefreshToken(client,first.refresh_token);
  assert.equal(refreshed.scope,read);
  assert.deepEqual(restored.grants('13'),[other]);
  assert.equal(restored.direct('13',other.id,client.client_id),false);
  assert.equal(restored.revokeGrant('12',grant.id),true);
  assert.equal(restored.direct('12',grant.id,client.client_id),false);
  await assert.rejects(restored.verifyAccessToken(refreshed.access_token),invalidToken);
  assert.equal((await restored.verifyAccessToken(separate.access_token)).extra.subject,'13');
});

test('direct mode requires valid consent and never carries over to a replacement legacy grant',async t=>{
  const {provider,client,start,approve,exchange}=fixture(t);
  const flow=await start({scopes:[read]});
  assert.throws(()=>provider.decide(flow,'12','read','other'),{errorCode:'invalid_request'});
  assert.throws(()=>provider.decide(flow,'12','write','direct'),{errorCode:'invalid_scope'});
  assert.deepEqual(provider.grants('12'),[]);
  const code=new URL(provider.decide(flow,'12','read','direct')).searchParams.get('code');
  const first=await exchange(code);
  const [original]=provider.grants('12');
  assert.equal(provider.direct('12',original.id,client.client_id),true);
  const replacement=await exchange(await approve());
  const [grant]=provider.grants('12');
  assert.equal(grant.mode,'confirm');
  assert.equal(provider.direct('12',original.id,client.client_id),false);
  assert.equal(provider.direct('12',grant.id,client.client_id),false);
  assert.equal((await provider.verifyAccessToken(replacement.access_token)).extra.grantId,grant.id);
  await assert.rejects(provider.verifyAccessToken(first.access_token),invalidToken);
  await assert.rejects(provider.exchangeRefreshToken(client,first.refresh_token),invalidGrant);
});
