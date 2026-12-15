import {v2Connection} from '@/lib/authority-v2.server';
import {configuredMainUrl,isMainApiUrl,resolveMainUrl} from '@/lib/mini-core';
export const TRUSTED_MASTER_BOOTSTRAP_URL='https://incendiarynetworks.cc/api/v2';
export const DEFAULT_MASTER_API_URL=TRUSTED_MASTER_BOOTSTRAP_URL;
export function normalizeMasterApiUrl(value:string){return isMainApiUrl(value.trim())?value.trim():'';}
export type OfficialApiConnection={id?:string;service_key:string;label:string;base_url:string;allowed_clients?:string[];enabled?:boolean;priority?:number;settings?:Record<string,unknown>};
export async function getOfficialMasterApiConnections(_force=false):Promise<OfficialApiConnection[]>{
 const base=await getMasterApiUrl(),connection=await v2Connection('billing',base);
 return [{service_key:'license_manager',label:'Main License Manager API V2',base_url:base,enabled:true,priority:10,settings:{api_version:'v2',revision:connection.revision,timeout_ms:connection.timeout_ms,scopes:connection.scopes,endpoints:connection.endpoints}}];
}
export async function requireOfficialMasterApiUrl(value:string){if(!isMainApiUrl(value))throw Error('Select an approved MAIN V2 URL');const c=await v2Connection('billing',value);if(!isMainApiUrl(c.authority_url))throw Error('V2 identity not verified');return value;}
export async function getMasterApiUrl(){return resolveMainUrl(configuredMainUrl(process.env.LICENSE_MASTER_URL));}
export function clearMasterApiCache(){/* No cached technical authority or configuration. */}
