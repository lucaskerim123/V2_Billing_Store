// Public connection state only; no credentials are ever used for discovery.
export const CORE_URL='https://lpopvzrgxsfedzkvjpac.supabase.co/functions/v1/mini-core';
export const MAIN_API_URLS=['https://incendiarynetworks.cc/api/v2','https://panel.incendiarynetworks.cc/api/v2'] as const;
export function isMainApiUrl(value:unknown):value is typeof MAIN_API_URLS[number]{return typeof value==='string'&&MAIN_API_URLS.some(url=>url===value);}
export function configuredMainUrl(value:unknown){const url=typeof value==='string'?value.trim():'';if(!url)return MAIN_API_URLS[0];if(!isMainApiUrl(url))throw Error('Unapproved MAIN V2 URL');return url;}
export type CoreState={mode:'main'|'fallback';selectedUrl:string;revision:string;syncState:string;receipts:Record<string,string>;options:string[]};
export function parseCoreState(body:any):CoreState{
 if(body?.ok!==true||body.core!=='orbitfs-mini-core'||body.apiVersion!=='v2'||body.final_authorization!==false||!['main','fallback'].includes(body.mode)||!isMainApiUrl(body.selectedUrl)||typeof body.revision!=='string'||!/^[1-9][0-9]{0,14}$/.test(body.revision)||!['pending','syncing','complete','partial'].includes(body.syncState))throw Error('Mini Core state unverified');
 return {mode:body.mode,selectedUrl:body.selectedUrl,revision:body.revision,syncState:body.syncState,receipts:body.receipts&&typeof body.receipts==='object'?body.receipts:{},options:[...MAIN_API_URLS]};
}
export async function readMiniCore(){const response=await fetch(CORE_URL,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(3500)});if(!response.ok)throw Error('Mini Core unavailable');return parseCoreState(await response.json());}
export async function resolveMainUrl(configured?:string){const state=await readMiniCore().catch(()=>null);if(state){if(state.mode!=='main')throw Error('MAIN source is in standby');return state.selectedUrl;}return configuredMainUrl(configured);}
