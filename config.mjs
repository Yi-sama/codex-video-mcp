import {isAbsolute} from 'node:path';

// The public origin belongs to the website. Upstream services always use loopback.
export function serverConfig(env=process.env) {
  const origin=env.CANVAS_ORIGIN;
  if(!origin || !URL.canParse(origin) || new URL(origin).protocol!=='https:' ||
      new URL(origin).origin!==origin) {
    throw Error('Set CANVAS_ORIGIN to the HTTPS website origin without a trailing slash');
  }
  const state=env.CANVAS_STATE_DIR;
  if(!state || !isAbsolute(state))throw Error('Set CANVAS_STATE_DIR to an absolute path');
  function port(name) {
    const value=env[name];
    if(!/^[1-9][0-9]{0,4}$/.test(value) || Number(value)>65535) {
      throw Error('Set '+name+' to a valid TCP port');
    }
    return Number(value);
  }
  const listenPort=port('CANVAS_PORT');
  const contextPort=port('STUDIO_CONTEXT_PORT');
  const storagePort=port('STUDIO_STORAGE_PORT');
  if([contextPort,storagePort].includes(listenPort))throw Error('CANVAS_PORT must not be an upstream port');
  const delegationSocket=env.STUDIO_DELEGATION_SOCKET;
  if(!delegationSocket || !isAbsolute(delegationSocket) || delegationSocket.includes('\0')) {
    throw Error('Set STUDIO_DELEGATION_SOCKET to the private account service socket path');
  }
  const jobsSocket=env.STUDIO_JOBS_SOCKET;
  if (jobsSocket!==undefined && (!isAbsolute(jobsSocket)||jobsSocket.includes('\0')||jobsSocket===delegationSocket))
    throw Error('Set STUDIO_JOBS_SOCKET to the separate private jobs socket');
  return {origin,state,listenPort,contextPort,storagePort,delegationSocket,...(jobsSocket && {jobsSocket})};
}
