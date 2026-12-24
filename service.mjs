import express from 'express';
import {hostHeaderValidation} from '@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js';
import {mcpAuthMetadataRouter,getOAuthProtectedResourceMetadataUrl} from '@modelcontextprotocol/sdk/server/auth/router.js';
import {requireBearerAuth} from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import {attachEndpoint,readScope,writeScope} from './endpoint.mjs';

// The account service supplies a subject-bound, server-side request function.
// Do not forward the MCP bearer token to the video API.
export function createStudioWorkspace(requestAsUser) {
  if (typeof requestAsUser!=='function') throw Error('A site account adapter is required');
  const path='/api/video-studio/storage/canvas-v2';
  async function request(actor,method,signal,body) {
    signal.throwIfAborted();
    if (method==='PUT' && !actor.writable) throw Error('NO_PERMISSION');
    const options={method,signal,cache:'no-store',redirect:'error',headers:{Accept:'application/json'}};
    if (method==='PUT') {
      options.headers['Content-Type']='application/json';
      options.headers['X-Studio-Workspace-Writer']='canvas-merge-v1';
      options.body=JSON.stringify(body);
    }
    const response=await requestAsUser(actor,path,options);
    if (response.status===409) throw Error('STUDIO_CONFLICT');
    if (!response.ok) throw Error('CANVAS_UNAVAILABLE');
    const json=await response.json();
    if (json?.success!==true || !Number.isSafeInteger(json.data?.revision) ||
        json.data.revision<0 || !Object.hasOwn(json.data,'manifest')) throw Error('CANVAS_UNAVAILABLE');
    return json.data;
  }
  return {
    read:(actor,signal)=>request(actor,'GET',signal),
    write:(actor,body,signal)=>request(actor,'PUT',signal,body),
  };
}

// Integrate with the site's authorization server. Its verifier must check issuer,
// audience, expiry and revocation, and set extra.subject to the stable site user ID.
// confirm() must validate a fresh decision for this actor and exact action.
// Remote clients cannot issue their own grant. No demo fallback is installed.
export function createCanvasService({resourceUrl,oauthMetadata,verifier,workspace,confirm,allowedOrigins=[],approvals}) {
  const resource=new URL(resourceUrl);
  const local=resource.protocol==='http:' && resource.hostname==='127.0.0.1' && new URL(oauthMetadata.issuer).origin===resource.origin;
  if ((!local && (resource.protocol!=='https:' || new URL(oauthMetadata.issuer).protocol!=='https:')) ||
      resource.pathname!=='/mcp' || resource.search || resource.hash || resource.username || resource.password ||
      typeof verifier?.verifyAccessToken!=='function') throw Error('Invalid site OAuth configuration');
  const app=express();
  app.use(hostHeaderValidation([resource.hostname]));
  app.disable('x-powered-by');
  app.use((req,res,next)=>{res.set('Cache-Control','no-store');next()});
  app.use(mcpAuthMetadataRouter({oauthMetadata,resourceServerUrl:resource,
    scopesSupported:[readScope,writeScope],resourceName:'Yisama Canvas'}));
  app.use('/mcp',(req,res,next)=>{
    const origin=req.get('origin');
    if(origin && origin!==resource.origin && !allowedOrigins.includes(origin)) return res.sendStatus(403);
    next();
  },requireBearerAuth({verifier,requiredScopes:approvals?[]:[readScope],expectedResource:resource,
    resourceMetadataUrl:getOAuthProtectedResourceMetadataUrl(resource)}),
    express.json({inflate:false,limit:'2mb'}));
  const close=attachEndpoint(app,{workspace,confirm,approvals});
  return {app,close};
}
