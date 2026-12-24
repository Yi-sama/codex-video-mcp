import {request as httpRequest} from 'node:http';

const uuid=/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/;
export function checkRequestId(value) {
  if(typeof value!=='string' || !uuid.test(value) || value==='00000000-0000-0000-0000-000000000000')
    throw Error('INVALID_ARGUMENTS');
}

function checkActor(actor,writing) {
  if(typeof actor?.subject!=='string' || !/^[1-9]\d{0,15}$/.test(actor.subject) ||
     !Number.isSafeInteger(Number(actor.subject)) || !actor.grantId || !actor.clientId ||
     (writing && actor.writable!==true))throw Error('NO_PERMISSION');
}

// Socket paths, route names and scopes are fixed by the host. No browser or
// MCP credentials are forwarded, and a disconnected request is never retried.
export function localStudioRequest(socketPath,actor,scope,path,{method,headers,body,signal}) {
  if(typeof socketPath!=='string' || !socketPath)throw Error('NO_PERMISSION');
  checkActor(actor,scope!=='catalog' && scope!=='read');
  signal.throwIfAborted();
  return new Promise((resolve,reject)=>{
    const req=httpRequest({socketPath,path,method,signal,agent:false,headers:{...headers,
      'X-Canvas-Subject':actor.subject,'X-Canvas-Scope':scope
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

async function submissionBody(kind,fields) {
  if(kind==='image')return {body:JSON.stringify(fields),type:'application/json'};
  const form=new FormData();
  for(const [key,value] of Object.entries(fields))form.set(key,String(value));
  // The platform encoder chooses and quotes the multipart boundary. Only
  // validated text fields go into this form, never user-supplied file paths.
  const response=new Response(form);
  return {body:Buffer.from(await response.arrayBuffer()),type:response.headers.get('content-type')};
}

function receipt(response,requestId,archive=false) {
  const result=response.json();
  const data=result?.data;
  if(result?.success!==true || !data || typeof data!=='object' || Array.isArray(data) ||
     (archive ? data.storageKey!=='canvas-v2-'+requestId+'-'+data.sha256 : data.request_id!==requestId))
    throw Error('GENERATION_UNAVAILABLE');
  return data;
}

export function studioJobs(socketPath) {
  async function lookup(actor,requestId,signal,archive) {
    checkActor(actor,true);
    checkRequestId(requestId);
    let response;
    try {
      response=await localStudioRequest(socketPath,actor,archive?'archive':'status',
        (archive?'/archive/':'/jobs/')+requestId,
        {method:archive?'POST':'GET',headers:{Accept:'application/json'},signal});
      if(response.ok)return receipt(response,requestId,archive);
    } catch {
      signal.throwIfAborted();
      throw Error('GENERATION_UNAVAILABLE');
    }
    throw Error(response.status===403?'NO_PERMISSION':'GENERATION_UNAVAILABLE');
  }
  return {
    async submit(actor,{requestId,kind,group,fields},signal) {
      checkActor(actor,true);
      checkRequestId(requestId);
      if(!['image','video'].includes(kind) || typeof group!=='string' || !group.trim())
        throw Error('INVALID_ARGUMENTS');
      const path=kind==='image'?'/jobs/images/generations':'/jobs/videos';
      let response;
      try {
        signal.throwIfAborted();
        const {body,type}=await submissionBody(kind,fields);
        response=await localStudioRequest(socketPath,actor,'generate',path,{
          method:'POST',signal,body,headers:{Accept:'application/json','Content-Type':type,
            'X-New-Api-Group':encodeURIComponent(group),'X-Studio-Source':'canvas','Idempotency-Key':requestId}
        });
        if(response.status===200 || response.status===202)return receipt(response,requestId);
      } catch {
        throw Error('SUBMISSION_UNCERTAIN');
      }
      // A timeout or duplicate ID might refer to an accepted, billable job.
      const {status}=response;
      const rejected=status>=400 && status<500 && ![408,409,425,499].includes(status);
      throw Error(rejected?'SUBMISSION_REJECTED':'SUBMISSION_UNCERTAIN');
    },
    status:(actor,requestId,signal)=>lookup(actor,requestId,signal,false),
    archive:(actor,requestId,signal)=>lookup(actor,requestId,signal,true)
  };
}
