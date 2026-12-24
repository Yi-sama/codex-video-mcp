import {createStudioWorkspace} from './service.mjs';

// These two services are only available through the host loopback network.
// The Studio session exists only during the website's decision request.
export function studioSite({origin,contextPort,storagePort},request=fetch) {
  const contextUrl='http://127.0.0.1:'+contextPort+'/api/video-studio/context';
  const storageUrl='http://127.0.0.1:'+storagePort;
  const host=new URL(origin).host;
  return {
    async authenticate(bearer,signal) {
      const authorization='Bearer '+bearer;
      const response=await request(contextUrl,{
        headers:{Authorization:authorization,Accept:'application/json',Host:host},
        signal,redirect:'error',cache:'no-store'
      });
      if(response.status===401||response.status===403)throw Error('SIGN_IN');
      if(!response.ok)throw Error('UNAVAILABLE');
      const {success,data}=await response.json();
      if(!success||!Number.isSafeInteger(data?.user_id)||data.user_id<=0||typeof data.username!=='string')throw Error('SIGN_IN');
      const subject=String(data.user_id);
      const workspace=createStudioWorkspace((actor,path,options)=>{
        if(actor.subject!==subject || path!=='/api/video-studio/storage/canvas-v2')throw Error('NO_PERMISSION');
        return request(storageUrl+path,{...options,headers:{...options.headers,Authorization:authorization}});
      });
      return {subject,name:data.username,workspace};
    }
  };
}
