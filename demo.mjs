import {once} from 'node:events';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {createMcpExpressApp} from '@modelcontextprotocol/sdk/server/express.js';
import {attachEndpoint,readScope,writeScope} from './endpoint.mjs';

// The demonstration never uses the site, an existing client login or disk storage.
const titles={
  studio_v2_list_projects:'列出画布',studio_v2_get_project:'读取画布',
  studio_v2_create_project:'新建画布',studio_v2_edit_project:'保存画布修改'
};
async function demoConfirm({action,server,requestId,signal}) {
  if(!server.getClientCapabilities()?.elicitation?.form)throw Error('CONFIRMATION_REQUIRED');
  const message=['本机模拟 · '+titles[action.name],action.title && JSON.stringify(action.title),
    JSON.stringify(action.args,null,2),'仅执行本次操作，不会触发生成。'].filter(Boolean).join('\n');
  const reply=await server.elicitInput({mode:'form',message,requestedSchema:{
    type:'object',properties:{confirm:{type:'boolean',title:'允许本次操作',default:false}},required:['confirm']
  }},{relatedRequestId:requestId,signal,timeout:120000});
  return reply.action==='accept' && reply.content?.confirm===true;
}
export async function startDemo() {
  const app=createMcpExpressApp({host:'127.0.0.1'});
  let state={revision:0,manifest:null};
  const workspace={
    async read(){return structuredClone(state)},
    async write(_actor,body){
      if(body.baseRevision!==state.revision)throw Error('STALE_REVISION');
      state={revision:state.revision+1,manifest:structuredClone(body.manifest)};
      return structuredClone(state);
    }
  };
  app.use('/mcp',(req,res,next)=>{
    if(req.get('origin'))return res.sendStatus(403);
    req.auth={clientId:'local-demo',extra:{subject:'synthetic-user'},scopes:[readScope,writeScope],
      expiresAt:Math.floor(Date.now()/1000)+3600};
    next();
  });
  const dispose=attachEndpoint(app,{workspace,confirm:demoConfirm,demo:true});
  const http=app.listen(0,'127.0.0.1');
  await once(http,'listening');
  return {
    url:'http://127.0.0.1:'+http.address().port+'/mcp',
    async close(){
      await dispose();
      await new Promise(done=>{http.close(done);http.closeAllConnections()});
    }
  };
}
if (process.argv[1] && pathToFileURL(resolve(process.argv[1])).href===import.meta.url) {
  const {url,close}=await startDemo();
  console.log('无限画布 MCP 本机模拟，关闭后清空数据，仅限虚拟内容。');
  console.log(url);
  for (const signal of ['SIGINT','SIGTERM']) process.once(signal,close);
}
