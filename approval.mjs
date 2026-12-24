import {randomBytes} from 'node:crypto';

const MiB = 1024 * 1024;
const unavailable = () => { throw Error('APPROVAL_UNAVAILABLE') };

// Only validated action data and public MCP responses belong in the queue.
// The executor must not close over the original HTTP request or credentials.
export function createApprovals({origin,active,ttlMs=300000}) {
  if (typeof active !== 'function' || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 ||
      ttlMs > 2_147_483_647) throw Error('Invalid approval configuration');
  const confirmUrl = new URL(origin).origin + '/canvas-oauth/confirm';
  const entries = new Map();
  let closed = false;

  function authorized(actor) {
    try { return active(actor) === true }
    catch { return false }
  }

  function discard(id,entry) {
    entries.delete(id);
    entry.execute = entry.data = undefined;
    entry.controller?.abort();
  }

  function find(subject,id) {
    const entry = entries.get(id);
    if (!entry || entry.actor.subject !== subject) return null;
    if (entry.expiresAt <= Date.now() || !authorized(entry.actor)) {
      discard(id,entry);
      return null;
    }
    return entry;
  }

  // Bound both the number of callbacks and the serialized bytes retained.
  // During execution the action still counts against the budget.
  function pack(subject,value,replacing) {
    const json = JSON.stringify(value);
    const size = Buffer.byteLength(json);
    let count = 1, userBytes = size, totalBytes = size;
    for (const entry of entries.values()) {
      if (entry === replacing) continue;
      totalBytes += entry.size;
      if (entry.actor.subject === subject) {
        count++;
        userBytes += entry.size;
      }
    }
    if ((!replacing && entries.size >= 256) || count > 32 || size > 2*MiB ||
        userBytes > 4*MiB || totalBytes > 16*MiB) throw Error('APPROVAL_LIMIT');
    return Buffer.from(json);
  }

  function sweep(checkGrants) {
    const now = Date.now();
    for (const [id,entry] of entries) {
      if (entry.expiresAt <= now || (checkGrants && !authorized(entry.actor))) discard(id,entry);
    }
  }
  const timer = setInterval(() => sweep(true),Math.min(5000,ttlMs)).unref();

  function issue(actor,action,execute) {
    const {subject,clientId,grantId,writable} = actor ?? {};
    const owner = Object.freeze({subject,clientId,grantId,writable});
    if (closed || ![subject,clientId,grantId].every(s => typeof s === 'string' && s && s.length <= 2048) ||
        typeof writable !== 'boolean' || typeof action?.writing !== 'boolean' ||
        (action.writing && !writable) || typeof execute !== 'function' || !authorized(owner)) unavailable();
    sweep(false);
    const {name,args,writing,title} = action;
    const data = pack(subject,{name,args,writing,title});
    const id = randomBytes(24).toString('base64url');
    const expiresAt = Date.now() + ttlMs;
    entries.set(id,{actor:owner,expiresAt,status:'pending',data,size:data.length,execute,
      read:writing?null:{kind:name,id:args?.projectId},collected:false});
    return {id,url:confirmUrl+'?id='+id,expiresAt};
  }

  function describe(subject,id) {
    const entry = find(subject,id);
    if (entry?.status !== 'pending') return null;
    const {clientId,grantId} = entry.actor;
    return {action:JSON.parse(entry.data),clientId,grantId,expiresAt:entry.expiresAt};
  }

  async function decide(subject,id,allow,context) {
    const entry = find(subject,id);
    if (entry?.status !== 'pending' || typeof allow !== 'boolean') unavailable();
    // Consume the single decision synchronously, before any user code or await.
    const {execute} = entry;
    entry.execute = entry.data = undefined;
    if (!allow) {
      entry.size = 0;
      entry.status = 'declined';
      return entry.status;
    }
    entry.status = 'running';
    const controller = entry.controller = new AbortController();
    const {signal} = controller;
    const cancelled = new Promise(resolve => {
      signal.addEventListener('abort',() => resolve(null),{once:true});
    });
    const deadline = Math.min(Date.now()+30000,entry.expiresAt);
    const timeout = setTimeout(() => controller.abort(),deadline-Date.now());
    try {
      const response = await Promise.race([execute(context,signal),cancelled]);
      if (signal.aborted || Date.now() >= deadline || find(subject,id) !== entry || !response ||
          typeof response !== 'object' || Array.isArray(response)) unavailable();
      entry.data = pack(subject,response,entry);
      entry.size = entry.data.length;
      entry.status = 'completed';
    } catch {
      // A timed-out write may already have committed. Never retry or retain
      // an exception that might include private request details.
      entry.size = 0;
      entry.status = 'failed';
    } finally {
      clearTimeout(timeout);
      entry.controller = undefined;
    }
    return entry.status;
  }

  function owned(actor,id) {
    const entry = find(actor?.subject,id);
    if (!entry || actor.clientId !== entry.actor.clientId || actor.grantId !== entry.actor.grantId ||
        actor.writable !== entry.actor.writable) unavailable();
    return entry;
  }

  function result(actor,id) {
    const entry=owned(actor,id);
    const {status} = entry;
    if(status==='completed') entry.collected=true;
    return status === 'completed' ? {status,response:JSON.parse(entry.data)} : {status};
  }

  // A successful read is usable once, under that grant, across a reconnect.
  function readView(actor,id,consume=false) {
    const entry=owned(actor,id);
    if(!entry.read || !entry.collected || entry.status!=='completed')return null;
    const {structuredContent:data,isError}=JSON.parse(entry.data);
    if(isError || !Number.isSafeInteger(data?.revision))return null;
    const view={...entry.read,revision:data.revision,title:data.title,approvalId:id};
    if(consume)entry.read=null;
    return view;
  }

  function close() {
    closed = true;
    clearInterval(timer);
    for (const [id,entry] of entries) discard(id,entry);
  }
  return {issue,describe,decide,result,readView,close};
}
