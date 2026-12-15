import {authorityVersion,v2Connection,v2Base} from '@/lib/authority-v2.server';
// Main Billing never bootstraps a different License Manager authority.
 // The separate Vercel environment variable makes the service URL explicit.
export const TRUSTED_MASTER_BOOTSTRAP_URL = (() => {
  const configured = String(process.env.LICENSE_MASTER_URL || "https://incendiarynetworks.cc/api/v1").trim();
  if (configured !== "https://incendiarynetworks.cc/api/v1" && configured !== "https://incendiarynetworks.cc/api/v2") {
    throw new Error("Main Billing LICENSE_MASTER_URL must be the canonical HTTPS V1 or V2 authority.");
  }
  // Legacy requests must never carry a V1 token to a V2 URL. The explicit
  // version selector, not a cached URL or local setting, selects the contract.
  return "https://incendiarynetworks.cc/api/v1";
})();
export const DEFAULT_MASTER_API_URL = TRUSTED_MASTER_BOOTSTRAP_URL;

function validMasterUrl(value: string) {
  try {
    const u = new URL(value.trim());
    const host = u.hostname.toLowerCase();
    if (
      u.protocol !== "https:" ||
      host!=="incendiarynetworks.cc" ||
      u.pathname.replace(/\/+$/, "") !== "/api/v1" ||
      u.username ||
      u.password ||
      u.search ||
      u.hash
    ) return null;
    return `${u.origin}/api/v1`;
  } catch {
    return null;
  }
}

export function normalizeMasterApiUrl(value: string) {
  return validMasterUrl(value) || "";
}

export type OfficialApiConnection={
  id?:string;
  service_key:string;
  label:string;
  base_url:string;
  allowed_clients?:string[];
  enabled?:boolean;
  priority?:number;
  settings?:Record<string,unknown>;
};

let registryCache:{expires:number;connections:OfficialApiConnection[]}|null=null;

export async function getOfficialMasterApiConnections(force=false){
  if(authorityVersion()==='v2'){const connection=await v2Connection();return [{service_key:'license_manager',label:'Main License Manager API V2',base_url:connection.authority_url,enabled:true,priority:10,settings:{api_version:'v2',revision:connection.revision,timeout_ms:connection.timeout_ms,scopes:connection.scopes,endpoints:connection.endpoints}}]}
  if(!force&&registryCache&&registryCache.expires>Date.now())return registryCache.connections;
  let connections:OfficialApiConnection[]=[];
  try{
    const url=new URL(TRUSTED_MASTER_BOOTSTRAP_URL+"/api-connections");
    url.searchParams.set("client","billing_store");
    url.searchParams.set("service","license_manager");
    const response=await fetch(url,{cache:"no-store",signal:AbortSignal.timeout(5000)});
    if(response.ok){
      const body=await response.json().catch(()=>({}));
      connections=(Array.isArray(body?.connections)?body.connections:[])
        .filter((row:any)=>row?.enabled!==false&&validMasterUrl(String(row?.base_url||"")))
        .map((row:any)=>({...row,base_url:validMasterUrl(String(row.base_url))!}));
    }
  }catch{}
  if(!connections.length)connections=[{
    service_key:"license_manager",
    label:"Main License Manager API",
    base_url:TRUSTED_MASTER_BOOTSTRAP_URL,
    allowed_clients:["billing_store"],
    enabled:true,
    priority:10,
    settings:{bootstrap:true}
  }];
  connections.sort((a,b)=>Number(a.priority||100)-Number(b.priority||100));
  registryCache={expires:Date.now()+86_400_000,connections};
  return connections;
}

export async function requireOfficialMasterApiUrl(value:string){
  if(authorityVersion()==='v2'){const c=await v2Connection();if(value!==v2Base()||c.authority_url!==value)throw Error('V2 must use the exact MAIN authority');return value;}
  const normalized=validMasterUrl(value);
  if(!normalized)throw new Error("License Manager URL must be an official HTTPS /api/v1 endpoint.");
  const official=await getOfficialMasterApiConnections(true);
  if(!official.some(row=>row.base_url===normalized))throw new Error("That URL is not an enabled official License Manager API.");
  return normalized;
}

// The selected family is fixed in this deployed Billing application.
// The other API is visible as an option in admin settings only, never
// substituted as a runtime authority from shared database preference.
export async function getMasterApiUrl() {
  return authorityVersion()==='v2'?v2Base():TRUSTED_MASTER_BOOTSTRAP_URL;
}

export function clearMasterApiCache(){
  registryCache=null;
}
