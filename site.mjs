import {request as httpRequest} from 'node:http';
import {createStudioWorkspace} from './service.mjs';
import {homePlan} from './lib/home.mjs';

const v2='/api/video-studio/storage/canvas-v2';
const classic='/api/video-studio/storage/workspace';
const catalogPath='/api/video-studio/catalog';

// Only use an OS-protected local socket. Never accept the socket path, account
// selector, headers or upstream URL from the connected MCP client.
function delegate(socketPath,actor,path,{method,headers,body,signal}) {
  if (!/^[1-9]\d{0,15}$/.test(actor.subject) || !Number.isSafeInteger(Number(actor.subject)) ||
      !actor.grantId || !actor.clientId || ![v2,classic,catalogPath].includes(path) ||
      (method!=='GET' && !(method==='PUT' && path===v2 && actor.writable))) throw Error('NO_PERMISSION');
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const req=httpRequest({socketPath,path,method,signal,agent:false,headers:{...headers,
      'X-Canvas-Subject':actor.subject,'X-Canvas-Scope':method==='PUT'?'write':'read'
    }},res=>{
      const chunks=[];
      let size=0;
      res.on('error',reject);
      res.on('data',chunk=>{
        size+=chunk.length;
        if(size>24*1024*1024)res.destroy(Error('WORKSPACE_TOO_LARGE'));
        else chunks.push(chunk);
      });
      res.on('end',()=>{
        const status=res.statusCode;
        resolve({status,ok:status===200,json:()=>JSON.parse(Buffer.concat(chunks).toString('utf8'))});
      });
    });
    req.on('error',reject);
    req.end(body);
  });
}

function homeWorkspace(send,publicRead) {
  const workspace=createStudioWorkspace(send);
  return {...workspace,plan:homePlan,
    async videoCatalog(actor,signal) {
      signal.throwIfAborted();
      const options={method:'GET',headers:{Accept:'application/json'},
        signal,redirect:'error',cache:'no-store'};
      async function read(response,privateSource=false) {
        const res=await response;
        if(!res.ok)throw Error(privateSource && res.status===403?'NO_PERMISSION':'VIDEO_CATALOG_UNAVAILABLE');
        const result=await res.json();
        if(result?.success!==true || result.data==null)throw Error('VIDEO_CATALOG_UNAVAILABLE');
        return result.data;
      }
      try {
        // Account eligibility is private. The public price card and currency
        // never receive a browser identity, OAuth token or delegated headers.
        const catalog=await read(send(actor,catalogPath,options),true);
        const [data,site]=await Promise.all(['/api/pricing','/api/status'].map(path=>read(publicRead(path,options))));
        return {catalog,pricing:{data},site};
      } catch(e) {
        signal.throwIfAborted();
        if(e.message==='NO_PERMISSION')throw e;
        throw Error('VIDEO_CATALOG_UNAVAILABLE');
      }
    },
    async read(actor,signal,{name,args}={}) {
      const current=await workspace.read(actor,signal);
      if(name!=='studio_v2_list_projects' && !args?.projectId?.startsWith('classic-'))return current;
      signal.throwIfAborted();
      const res=await send(actor,classic,{method:'GET',headers:{Accept:'application/json'},
        signal,redirect:'error',cache:'no-store'});
      if(!res.ok)throw Error('CANVAS_UNAVAILABLE');
      const json=await res.json();
      if(json?.success!==true || !Number.isSafeInteger(json.data?.revision) || json.data.revision<0 ||
         !Object.hasOwn(json.data,'manifest'))throw Error('CANVAS_UNAVAILABLE');
      return {...current,classic:json.data};
    }
  };
}

export function studioSite({origin,contextPort,storagePort,delegationSocket},request=fetch) {
  const identityUrl='http://127.0.0.1:'+contextPort;
  const storageUrl='http://127.0.0.1:'+storagePort;
  const host=new URL(origin).host;
  const publicRead=(path,options)=>request(identityUrl+path,{...options,headers:{Accept:'application/json',Host:host}});
  return {
    directWorkspace:delegationSocket?homeWorkspace((...args)=>delegate(delegationSocket,...args),publicRead):undefined,
    async authenticate(bearer,signal) {
      const authorization='Bearer '+bearer;
      const response=await request(identityUrl+'/api/video-studio/context',{
        headers:{Authorization:authorization,Accept:'application/json',Host:host},
        signal,redirect:'error',cache:'no-store'
      });
      if(response.status===401||response.status===403)throw Error('SIGN_IN');
      if(!response.ok)throw Error('UNAVAILABLE');
      const {success,data}=await response.json();
      if(!success||!Number.isSafeInteger(data?.user_id)||data.user_id<=0||typeof data.username!=='string')throw Error('SIGN_IN');
      const subject=String(data.user_id);
      // Existing per-operation approvals use the current browser identity only.
      const workspace=homeWorkspace((actor,path,options)=>{
        if(actor.subject!==subject || (path!==v2 && !([classic,catalogPath].includes(path) && options.method==='GET')))throw Error('NO_PERMISSION');
        return request((path===v2?storageUrl:identityUrl)+path,{
          ...options,headers:{...options.headers,Authorization:authorization,Host:host}
        });
      },publicRead);
      return {subject,name:data.username,workspace};
    }
  };
}
