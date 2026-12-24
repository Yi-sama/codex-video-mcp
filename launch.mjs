import {DatabaseSync} from 'node:sqlite';
import {randomBytes} from 'node:crypto';
import {mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {createApp} from './app.mjs';
import {studioSite} from './site.mjs';
import {serverConfig} from './config.mjs';

process.umask(0o077);
const config=serverConfig();
const {origin,state,listenPort}=config;
mkdirSync(state,{recursive:true,mode:0o700});
const keyFile=join(state,'client.key');
try {writeFileSync(keyFile,randomBytes(32),{flag:'wx',mode:0o600,flush:true})}
catch(e){if(e.code!=='EEXIST')throw e}
const db=new DatabaseSync(join(state,'oauth.sqlite'));
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=3000; PRAGMA synchronous=FULL;');
const {app,close}=createApp({origin,db,clientSecretKey:readFileSync(keyFile),site:studioSite(config)});
const http=app.listen(listenPort,'127.0.0.1',()=>console.log('Canvas MCP ready on loopback'));
let stopping=false;
async function stop(){
  if(stopping)return;
  stopping=true;
  http.close(()=>{db.close()});
  await close();
  setTimeout(()=>http.closeAllConnections(),30000).unref();
}
for(const signal of ['SIGTERM','SIGINT'])process.once(signal,stop);
