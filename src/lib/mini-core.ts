import {TIMEOUT,timeoutSignal} from './timeout-policy.mjs';
// Public connection state only; no credentials are ever used for discovery.
export const MINI_CORE_URL='https://lpopvzrgxsfedzkvjpac.supabase.co/functions/v1/mini-core';
export const CORE_URL=MINI_CORE_URL; // compatibility export, not an environment override
export const MAIN_API_URLS=['https://incendiarynetworks.cc/api/v2','https://panel.incendiarynetworks.cc/api/v2'] as const;
export function isMainApiUrl(value:unknown):value is typeof MAIN_API_URLS[number]{return typeof value==='string'&&MAIN_API_URLS.some(url=>url===value);}
export function configuredMainUrl(value:unknown){const url=typeof value==='string'?value.trim():'';if(!url)return MAIN_API_URLS[0];if(!isMainApiUrl(url))throw Error('Unapproved MAIN V2 URL');return url;}
export type CoreState={mode:'main'|'fallback';selectedUrl:string;revision:string;syncState:string;receipts:Record<string,string>;options:string[]};
export function parseCoreState(body:any):CoreState{
 if(body?.enabled===false||body?.ok!==true||body.core!=='orbitfs-mini-core'||body.apiVersion!=='v2'||body.final_authorization!==false||!['main','fallback'].includes(body.mode)||!isMainApiUrl(body.selectedUrl)||typeof body.revision!=='string'||!/^[1-9][0-9]{0,14}$/.test(body.revision)||!['pending','syncing','complete','partial'].includes(body.syncState))throw Error('Mini Core state unverified');
 return {mode:body.mode,selectedUrl:body.selectedUrl,revision:body.revision,syncState:body.syncState,receipts:body.receipts&&typeof body.receipts==='object'?body.receipts:{},options:[...MAIN_API_URLS]};
}
export async function readMiniCore(signal?:AbortSignal){const response=await fetch(CORE_URL,{cache:'no-store',redirect:'error',signal:timeoutSignal(TIMEOUT.recoveryDiscovery,signal)});if(!response.ok)throw Error('Mini Core unavailable');return parseCoreState(await response.json());}
// Normal requests never depend on Mini Core. A recovered URL is remembered only after verification.
let recovered:{url:string;expires:number}|null=null;
export async function resolveMainUrl(configured?:string){return recovered&&recovered.expires>Date.now()?recovered.url:configuredMainUrl(configured);}
const infraCodes=new Set(['RUNTIME_AUTHORITY_UNAVAILABLE','DOMAIN_AUTHORITY_UNAVAILABLE','AUTHORITY_V2_UNAVAILABLE','V2_AUTHORITY_UNAVAILABLE','SOURCE_CONFIGURATION_UNAVAILABLE']);
export async function infrastructureOutage(response:Response){
 if(![502,503,504].includes(response.status))return false;
 const body=await response.clone().json().catch(()=>null);
 if(body?.api_version==='v2')return body.provider_outage===true||infraCodes.has(body.code);
 return !body?.code||infraCodes.has(body.code);
}
export async function fetchMainWithRecovery(options:{configured?:string;override?:string;method:string;send:(base:string)=>Promise<Response>;probe:(base:string)=>Promise<Response>;verify:(body:any)=>boolean;signal?:AbortSignal;fetchCore?:()=>Promise<CoreState>}){
 const initial=options.override??await resolveMainUrl(options.configured);
 if(options.override)return options.send(initial);
 const safe=['GET','HEAD'].includes(options.method.toUpperCase());
 const call=async(fn:(base:string)=>Promise<Response>,base:string)=>{try{return await fn(base)}catch(error){if(options.signal?.aborted)throw error;return null;}};
 // A mutation is never replayed. Discover an available authority with a read-only probe first.
 const first=await call(safe?options.send:options.probe,initial);
 if(first&&!await infrastructureOutage(first)){
  if(safe)return first;
  if(!first.ok)return first;
  if(!options.verify(await first.clone().json().catch(()=>null)))throw Error('MAIN authority identity unverified');
  return options.send(initial);
 }
 if(options.signal?.aborted)throw options.signal.reason;
 let state:CoreState;try{state=await (options.fetchCore??readMiniCore)();}catch{if(first)return first;throw Error('MAIN API and Mini Core unavailable');}
 if(state.mode!=='main'||state.selectedUrl===initial||!isMainApiUrl(state.selectedUrl)){if(first)return first;throw Error('MAIN API unavailable; no alternate recovery URL');}
 const checked=await call(options.probe,state.selectedUrl);
 if(!checked||!checked.ok||!options.verify(await checked.clone().json().catch(()=>null))){if(first)return first;throw Error('Recovery authority unverified');}
 recovered={url:state.selectedUrl,expires:Date.now()+300000};
 return options.send(state.selectedUrl);
}
