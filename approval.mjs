import {DatabaseSync} from 'node:sqlite';
import {randomBytes,hkdfSync,createCipheriv,createDecipheriv} from 'node:crypto';

const MiB=1024*1024;
export const day=24*60*60*1000;
const unavailable=()=>{throw Error('APPROVAL_UNAVAILABLE')};
const limit=()=>{throw Error('APPROVAL_LIMIT')};

// Persist the validated action or its result, never a live browser session.
// Authenticate each payload against its grant and phase to prevent mix-ups.
function payloadCodec(secret,origin) {
  const key=hkdfSync('sha256',secret,origin,'canvas-approval-storage-v1',32);
  const aad=(actor,id,phase)=>Buffer.from(JSON.stringify([
    actor.subject,actor.clientId,actor.grantId,actor.writable,id,phase
  ]));
  return {
    seal(actor,id,phase,value) {
      const plain=Buffer.from(JSON.stringify(value));
      if(plain.length>2*MiB)limit();
      const iv=randomBytes(12);
      const cipher=createCipheriv('aes-256-gcm',key,iv);
      cipher.setAAD(aad(actor,id,phase));
      return Buffer.concat([iv,cipher.update(plain),cipher.final(),cipher.getAuthTag()]);
    },
    open(actor,id,phase,blob) {
      const cipher=createDecipheriv('aes-256-gcm',key,blob.subarray(0,12));
      cipher.setAAD(aad(actor,id,phase));
      cipher.setAuthTag(blob.subarray(-16));
      return JSON.parse(Buffer.concat([cipher.update(blob.subarray(12,-16)),cipher.final()]));
    }
  };
}

// A single server process owns the DB. A fresh website decision supplies the
// workspace even when the original transport and process are both gone.
export function createApprovals({origin,active,db:storage,secret,execute,ttlMs=day,resultTtlMs=ttlMs}) {
  if(typeof active!=='function' || (storage && (!secret || typeof execute!=='function')) ||
     ![ttlMs,resultTtlMs].every(n=>Number.isSafeInteger(n)&&n>0&&n<=2147483647)) {
    throw Error('Invalid approval configuration');
  }
  const db=storage??new DatabaseSync(':memory:');
  const codec=payloadCodec(secret??randomBytes(32),origin);
  const confirmUrl=new URL(origin).origin+'/canvas-oauth/confirm';
  const running=new Map(),localExecutors=new Map();
  let closed=false;
  db.exec(`
    CREATE TABLE IF NOT EXISTS canvas_approvals(
      id TEXT PRIMARY KEY, subject TEXT NOT NULL, clientId TEXT NOT NULL,
      grantId TEXT NOT NULL ${storage?'REFERENCES oauth_grants(id) ON DELETE CASCADE':''},
      writable INTEGER NOT NULL, writing INTEGER NOT NULL,
      status TEXT NOT NULL, expiresAt INTEGER NOT NULL,
      collected INTEGER NOT NULL DEFAULT 0, consumed INTEGER NOT NULL DEFAULT 0,
      payload BLOB
    );
    CREATE INDEX IF NOT EXISTS approval_expiry ON canvas_approvals(expiresAt);
    CREATE INDEX IF NOT EXISTS approval_grant ON canvas_approvals(grantId);
  `);
  // Never replay an operation interrupted by shutdown or a lost response.
  db.prepare("UPDATE canvas_approvals SET status='failed',payload=NULL WHERE status='running'").run();
  const meta=db.prepare('SELECT id,subject,clientId,grantId,writable,writing,status,expiresAt,collected,consumed FROM canvas_approvals WHERE id=?');
  const payload=db.prepare('SELECT payload FROM canvas_approvals WHERE id=?');
  const remove=db.prepare('DELETE FROM canvas_approvals WHERE id=?');
  const expire=db.prepare(`UPDATE canvas_approvals SET payload=NULL,status=CASE
    WHEN status='pending' THEN 'expired' ELSE 'result_expired' END
    WHERE expiresAt<=? AND status NOT IN ('expired','result_expired','running')`);
  // Keep a short receipt with no action, text or result for expired links.
  const forget=db.prepare("DELETE FROM canvas_approvals WHERE expiresAt<=? AND status IN ('expired','result_expired')");
  const usage=db.prepare(`SELECT count(*) AS total, sum(length(payload)) AS bytes,
      sum(subject=?) AS mine, sum(CASE WHEN subject=? THEN length(payload) ELSE 0 END) AS myBytes
    FROM canvas_approvals WHERE status IN ('pending','running')`);
  const retained=db.prepare(`SELECT count(*) AS total, sum(length(payload)) AS bytes,
      sum(subject=?) AS mine, sum(CASE WHEN subject=? THEN length(payload) ELSE 0 END) AS myBytes
    FROM canvas_approvals WHERE status NOT IN ('expired','result_expired')`);
  const useRead=db.prepare(`UPDATE canvas_approvals SET consumed=1 WHERE id=? AND grantId=? AND subject=?
    AND clientId=? AND writable=? AND writing=0 AND collected=1 AND consumed=0 AND status='completed' AND expiresAt>?`);
  const actorOf=row=>Object.freeze({subject:row.subject,clientId:row.clientId,grantId:row.grantId,writable:!!row.writable});

  function authorized(actor) {
    try{return active(actor)===true}catch{return false}
  }
  function sweep() {
    const now=Date.now();
    expire.run(now);
    forget.run(now-day);
    for(const id of localExecutors.keys())if(meta.get(id)?.status!=='pending')localExecutors.delete(id);
    for(const [id,{actor,controller}] of running) {
      if(!authorized(actor)){remove.run(id);controller.abort()}
    }
  }
  sweep();
  const timer=setInterval(sweep,Math.min(5000,ttlMs)).unref();

  function find(subject,id,forWebsite=false) {
    if(closed||typeof id!=='string')return null;
    let row=meta.get(id);
    if(!row)return null;
    if(!authorized(actorOf(row))){
      remove.run(id);
      localExecutors.delete(id);
      running.get(id)?.controller.abort();
      return null;
    }
    if(row.subject!==subject){
      if(forWebsite)throw Error('ACCOUNT_MISMATCH');
      return null;
    }
    if(row.expiresAt<=Date.now() && row.status!=='running'){
      sweep();
      row=meta.get(id);
    }
    return row;
  }

  // Consume the preceding read and reserve the write in the same transaction.
  function issue(actor,action,continuation) {
    const {subject,clientId,grantId,writable}=actor??{};
    if(closed || ![subject,clientId,grantId].every(s=>typeof s==='string'&&s&&s.length<=2048) ||
       typeof writable!=='boolean'||typeof action?.writing!=='boolean'||(action.writing&&!writable)||
       !authorized({subject,clientId,grantId,writable}) ||
       (!storage && typeof continuation!=='function'))unavailable();
    sweep();
    const {name,args,writing,title}=action;
    const id=randomBytes(24).toString('base64url');
    const data=codec.seal(actor,id,'action',{name,args,writing,title});
    const p=usage.get(subject,subject), r=retained.get(subject,subject);
    if(p.total>=256||p.mine>=32||p.bytes+data.length>16*MiB||p.myBytes+data.length>4*MiB||
       r.total>=4096||r.mine>=512||r.bytes+data.length>128*MiB||r.myBytes+data.length>16*MiB)limit();
    const expiresAt=Date.now()+ttlMs;
    db.exec('BEGIN IMMEDIATE');
    try {
      if(storage && writing && (typeof continuation!=='string' || !useRead.run(continuation,grantId,subject,clientId,+writable,Date.now()).changes))
        throw Error('REFRESH_REQUIRED');
      db.prepare(`INSERT INTO canvas_approvals(id,subject,clientId,grantId,writable,writing,status,expiresAt,payload)
        VALUES (?,?,?,?,?,?,'pending',?,?)`).run(id,subject,clientId,grantId,+writable,+writing,expiresAt,data);
      db.exec('COMMIT');
    }catch(e){db.exec('ROLLBACK');throw e}
    if(!storage)localExecutors.set(id,continuation);
    return {id,url:confirmUrl+'?id='+id,expiresAt};
  }

  function actionOf(row) {
    return codec.open(actorOf(row),row.id,'action',payload.get(row.id).payload);
  }
  function describe(subject,id) {
    const row=find(subject,id);
    if(row?.status!=='pending')return null;
    const {clientId,grantId,expiresAt}=row;
    return {action:actionOf(row),clientId,grantId,expiresAt};
  }
  function website(subject,id) {
    const row=find(subject,id,true);
    if(!row)return null;
    if(row.status==='pending')return {status:'pending',action:actionOf(row),clientId:row.clientId,
      grantId:row.grantId,expiresAt:row.expiresAt};
    return {status:row.status,writing:!!row.writing,expiresAt:row.expiresAt,collected:!!row.collected};
  }
  async function decide(subject,id,allow,context) {
    const row=find(subject,id);
    if(row?.status!=='pending'||typeof allow!=='boolean')unavailable();
    const actor=actorOf(row);
    const action=allow?actionOf(row):undefined;
    const local=localExecutors.get(id);
    // Commit the one-time decision before any I/O. Neither a second click nor
    // a crash after a storage write can cause a second execution.
    const now=Date.now();
    const claimed=db.prepare(`UPDATE canvas_approvals SET payload=NULL,status=?,expiresAt=?
      WHERE id=? AND status='pending' AND expiresAt>?`).run(allow?'running':'declined',now+resultTtlMs,id,now);
    if(!claimed.changes)unavailable();
    localExecutors.delete(id);
    if(!allow)return 'declined';
    const controller=new AbortController();
    running.set(id,{actor,controller});
    const {signal}=controller;
    const cancelled=new Promise(resolve=>signal.addEventListener('abort',()=>resolve(null),{once:true}));
    const timeout=setTimeout(()=>controller.abort(),30000);
    let status='failed',data=null;
    try{
      const task=storage?execute(actor,action,context,signal,active):local(context,signal);
      const response=await Promise.race([task,cancelled]);
      if(signal.aborted||Date.now()>=now+30000||!response||typeof response!=='object'||Array.isArray(response))unavailable();
      const read=action.writing?null:{kind:action.name,id:action.args?.projectId};
      data=codec.seal(actor,id,'result',{response,read});
      status=response.isError?'error':'completed';
    }catch{
      // The upstream could have committed. Do not repeat the request or retain
      // exceptions (which may contain private upstream data).
    }finally{
      clearTimeout(timeout);
      running.delete(id);
    }
    if(closed || !find(subject,id))return 'failed';
    const saved=db.prepare(`UPDATE canvas_approvals SET status=?,expiresAt=?,payload=?
      WHERE id=? AND status='running'`).run(status,Date.now()+resultTtlMs,data,id);
    return saved.changes?status:'failed';
  }

  function owned(actor,id) {
    const row=find(actor?.subject,id);
    if(!row||actor.clientId!==row.clientId||actor.grantId!==row.grantId||actor.writable!==!!row.writable)unavailable();
    if(row.status==='expired')throw Error('APPROVAL_EXPIRED');
    if(row.status==='result_expired')throw Error('RESULT_EXPIRED');
    return row;
  }
  function unpack(row) {
    return codec.open(actorOf(row),row.id,'result',payload.get(row.id).payload);
  }
  function result(actor,id) {
    const row=owned(actor,id);
    if(!['completed','error'].includes(row.status))return {status:row.status};
    const {response}=unpack(row);
    if(!row.collected)db.prepare('UPDATE canvas_approvals SET collected=1 WHERE id=?').run(id);
    return {status:'completed',response};
  }
  function readView(actor,id) {
    const row=owned(actor,id);
    if(row.writing||row.consumed||!row.collected||row.status!=='completed')return null;
    const {read,response:{structuredContent:data}}=unpack(row);
    if(!read||!Number.isSafeInteger(data?.revision))return null;
    return {...read,revision:data.revision,title:data.title,approvalId:id,nodeIds:data.nodes?.map(n=>n.id)};
  }
  function close() {
    if(closed)return;
    closed=true;
    clearInterval(timer);
    for(const [id,{controller}] of running){
      db.prepare("UPDATE canvas_approvals SET status='failed',payload=NULL WHERE id=? AND status='running'").run(id);
      controller.abort();
    }
    localExecutors.clear();
    if(!storage)db.close();
  }
  return {issue,describe,website,decide,result,readView,close};
}
