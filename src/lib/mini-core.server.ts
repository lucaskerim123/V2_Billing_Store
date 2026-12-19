import {TIMEOUT} from './timeout-policy.mjs';
import {CORE_URL,isMainApiUrl,parseCoreState} from './mini-core';
export async function saveCoreConnection(url:string,revision:string,actor:string){
 if(!isMainApiUrl(url)||!/^[1-9][0-9]{0,14}$/.test(revision))throw Error('Choose an approved MAIN V2 URL and refresh connection state.');
 const token=String(process.env.MINI_CORE_API||'').trim();
 if(!/^mc2_[A-Za-z0-9_-]{43}$/.test(token))throw Error('Mini Core server credential is not configured.');
 const response=await fetch(CORE_URL,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json'},body:JSON.stringify({url,revision,actor,confirm:true}),cache:'no-store',redirect:'error',signal:AbortSignal.timeout(TIMEOUT.recoverySync)});
 if(!response.ok)throw Error('Mini Core connection update not confirmed. Refresh status before retrying.');
 return parseCoreState(await response.json());
}
