import {json,urlencoded} from 'express';
import {authorizationHandler} from '@modelcontextprotocol/sdk/server/auth/handlers/authorize.js';
import {tokenHandler} from '@modelcontextprotocol/sdk/server/auth/handlers/token.js';
import {revocationHandler} from '@modelcontextprotocol/sdk/server/auth/handlers/revoke.js';
import {clientRegistrationHandler} from '@modelcontextprotocol/sdk/server/auth/handlers/register.js';
import {createCanvasService} from './service.mjs';
import {createProvider,validRedirectUri} from './oauth.mjs';
import {createApprovals} from './approval.mjs';
import {executeApproved} from './endpoint.mjs';
import {createUndo} from './lib/undo.mjs';
import {createGeneration} from './lib/generation.mjs';
import {join} from 'node:path';

const prefix='/canvas-oauth';
const web=join(import.meta.dirname,'web');
export function createApp({origin,db,clientSecretKey,site}) {
  if(!clientSecretKey || typeof site?.authenticate!=='function') throw Error('Site integration required');
  const provider=createProvider({origin,db,clientSecretKey});
  const active=a=>provider.active(a.subject,a.grantId,a.clientId);
  const direct=a=>provider.direct(a.subject,a.grantId,a.clientId);
  const workspace=site.directWorkspace;
  const undo=createUndo(db);
  const generation=workspace?.jobs && typeof workspace.videoCatalog==='function' && createGeneration({db,workspace,origin,
    allowed:a=>a.writable && direct(a) && provider.paid(a.subject,a.grantId,a.clientId)});
  const queue=createApprovals({origin,active,db,secret:clientSecretKey,
    execute:(...args)=>executeApproved(...args,undo)});
  const base=origin+prefix,methods=['none','client_secret_post'];
  const metadata={
    issuer:origin+'/',authorization_endpoint:base+'/authorize',registration_endpoint:base+'/register',
    token_endpoint:base+'/token',revocation_endpoint:base+'/revoke',service_documentation:base,
    response_types_supported:['code'],grant_types_supported:['authorization_code','refresh_token'],
    scopes_supported:['canvas:read','canvas:write'],code_challenge_methods_supported:['S256'],
    token_endpoint_auth_methods_supported:methods,revocation_endpoint_auth_methods_supported:methods
  };
  const {app,close}=createCanvasService({resourceUrl:origin+'/mcp',oauthMetadata:metadata,
    verifier:provider,approvals:{queue,active,direct,workspace,undo,generation}});
  app.set('trust proxy','loopback');
  app.get('/.well-known/oauth-protected-resource',(_req,res)=>res.set('Access-Control-Allow-Origin','*').json({
    resource:origin+'/mcp',authorization_servers:[metadata.issuer],scopes_supported:metadata.scopes_supported,
    resource_name:'Yisama Canvas'
  }));
  app.get('/.well-known/oauth-authorization-server/mcp',(_req,res)=>res.set('Access-Control-Allow-Origin','*').json(metadata));
  app.use(prefix,(req,res,next)=>{
    res.set({'Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY',
      'Content-Security-Policy':"default-src 'none'; frame-ancestors 'none'; object-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; img-src 'self' data:"});
    next();
  });
  const form=urlencoded({extended:false,limit:'12kb',parameterLimit:20});
  app.use(prefix+'/register',clientRegistrationHandler({clientsStore:provider.clientsStore,clientSecretExpirySeconds:0}));
  app.use(prefix+'/authorize',form,(req,res,next)=>{
    const uri=(req.method==='POST'?req.body:req.query)?.redirect_uri;
    if(uri!==undefined && !validRedirectUri(uri))return res.status(400).json({error:'invalid_request'});
    next();
  },authorizationHandler({provider}));
  app.use(prefix+'/token',form,(req,res,next)=>{
    if(req.body?.grant_type==='authorization_code' &&
      (typeof req.body.code_verifier!=='string'||!/^[A-Za-z0-9._~-]{43,128}$/.test(req.body.code_verifier))) {
      return res.status(400).json({error:'invalid_grant'});
    }
    next();
  },tokenHandler({provider}));
  app.use(prefix+'/revoke',revocationHandler({provider}));
  app.get(prefix+'/health',(_req,res)=>{
    db.prepare('SELECT 1 FROM oauth_config').get();
    res.json({service:'yisama-canvas',version:'0.7.0',ok:true});
  });
  for(const route of ['','/manage','/consent','/confirm'])app.get(prefix+route,(_req,res)=>res.sendFile(join(web,'index.html'),{cacheControl:false}));
  for(const file of ['portal.js','portal.css'])app.get(prefix+'/'+file,(_req,res)=>res.sendFile(join(web,file),{cacheControl:false}));

  // These first-party browser actions use a fresh Studio identity, never the OAuth client grant.
  app.post(prefix+'/ui',json({inflate:false,limit:'12kb'}),async(req,res)=>{
    if(req.get('origin')!==origin || (req.get('sec-fetch-site') && req.get('sec-fetch-site')!=='same-origin') ||
        !req.is('application/json'))return res.sendStatus(403);
    const bearer=/^Bearer ([^\s,]{1,8192})$/i.exec(req.get('authorization')??'')?.[1];
    if(!bearer)return res.sendStatus(401);
    const {op,flow,choice,subject:shown,id,allow,mode}=req.body??{};
    if(typeof op!=='string'||(flow!==undefined&&typeof flow!=='string')||(id!==undefined&&typeof id!=='string'))return res.sendStatus(400);
    let context;
    try {context=await site.authenticate(bearer,AbortSignal.timeout(9000))}
    catch(e){return res.sendStatus(e.message==='SIGN_IN'?401:503)}
    const {subject,name}=context;
    const account={subject,name};
    if(['consent','decide','revoke','enableDirect','setGeneration'].includes(op) && shown!==subject)return res.status(409).json({error:'account_changed'});
    try {
      if(op==='describe'){
        const pending=provider.pending(flow);
        return pending?res.json({account,pending,...(generation && {generationAvailable:true})}):res.sendStatus(410);
      }
      if((op==='enableDirect'||(op==='consent'&&choice!=='deny'&&mode==='direct')) &&
        (typeof workspace?.read!=='function'||typeof workspace?.write!=='function'))return res.sendStatus(503);
      if(op==='consent'){
        const paid=req.body.generation;
        if(paid!==undefined && (typeof paid!=='boolean'||(paid&&!generation)))return res.sendStatus(400);
        return res.json({redirect:provider.decide(flow,subject,choice,mode,paid)});
      }
      if(op==='setGeneration' && typeof id==='string' && typeof allow==='boolean'){
        if(allow&&!generation)return res.sendStatus(503);
        return provider.setGeneration(subject,id,allow)?res.json({generation:allow}):res.sendStatus(410);
      }
      if(op==='enableDirect' && typeof id==='string' && mode==='direct'){
        return provider.enableDirect(subject,id)?res.json({mode:'direct'}):res.sendStatus(410);
      }
      if(op==='manage'){
        const grants=provider.grants(subject);
        for(const g of grants) {
          const enabled=provider.paid(subject,g.id,g.clientId);
          if(generation || enabled)g.generation=enabled;
        }
        return res.json({account,grants,...(generation && {generationAvailable:true})});
      }
      if(op==='revoke' && typeof id==='string')return res.json({revoked:provider.revokeGrant(subject,id)});
      if(op==='operation'){
        const pending=queue.website(subject,id);
        if(!pending)return res.sendStatus(410);
        if(pending.grantId)pending.clientName=provider.grants(subject).find(g=>g.id===pending.grantId)?.clientName;
        return res.json({account,pending});
      }
      if(op==='decide'){
        if(typeof allow!=='boolean')return res.sendStatus(400);
        const pending=queue.website(subject,id);
        if(!pending)return res.sendStatus(410);
        if(pending.status!=='pending')return res.status(409).json({error:'already_decided'});
        await queue.decide(subject,id,allow,context);
        const receipt=queue.website(subject,id);
        return receipt?res.json(receipt):res.sendStatus(410);
      }
      return res.sendStatus(400);
    } catch(e) {
      if(e.message==='ACCOUNT_MISMATCH')return res.status(403).json({error:'account_mismatch'});
      if(e.message==='APPROVAL_UNAVAILABLE')return res.sendStatus(410);
      if(op==='operation'||op==='decide')return res.sendStatus(503);
      return res.sendStatus(400);
    }
  });
  app.use((_req,res)=>res.sendStatus(404));
  app.use((err,_req,res,_next)=>{
    if(res.headersSent){res.end();return}
    res.status(err.status===413?413:err.status===400?400:500).json({error:'request_failed'});
  });
  return {app,close:async()=>{queue.close();await generation?.close();await close()}};
}
