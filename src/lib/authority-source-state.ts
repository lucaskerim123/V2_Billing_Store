import {readMiniCore,isMainApiUrl,type CoreState} from './mini-core.ts';
import {TIMEOUT,timeoutSignal} from './timeout-policy.mjs';
export const AUTHORITY_ORIGIN="https://incendiarynetworks.cc";
export type AuthorityVersion="v1"|"v2";
export function canonicalAuthorityVersion(url:string):AuthorityVersion|null{
 try{const u=new URL(url);if(![AUTHORITY_ORIGIN,"https://panel.incendiarynetworks.cc"].includes(u.origin)||u.username||u.password||u.search||u.hash)return null;
 const path=u.pathname.replace(/\/$/,"");return path==="/api/v1"?"v1":path==="/api/v2"?"v2":null;}catch{return null;}
}
export function parseAuthoritySourceState(body:any){
 if(!body||!["main","fallback"].includes(body.mode)||!["v1","v2"].includes(body.apiVersion)||typeof body.v2ReleaseReady!=="boolean"||typeof body.handoverMode!=="boolean")throw Error("Invalid License Manager source discovery response.");
 if(body.apiVersion==="v2"&&(body.mode!=="main"||body.v2ReleaseReady!==true))throw Error("License Manager V2 source state is inconsistent.");
 return {mode:body.mode as "main"|"fallback",apiVersion:body.apiVersion as AuthorityVersion,v2ReleaseReady:body.v2ReleaseReady as boolean,handoverMode:body.handoverMode as boolean};
}
class DiscoveryFailure extends Error {
 code:string; retryable:boolean;
 constructor(code:string,retryable:boolean){super(code);this.code=code;this.retryable=retryable;}
}
// Only retry an unavailable read. A confirmed standby state, invalid identity,
// redirect, rate limit or authorization denial is never replaced by a guess.
export async function discoverAuthoritySourceState(options:{fetcher?:typeof fetch;fetchCore?:(signal:AbortSignal)=>Promise<CoreState>;signal?:AbortSignal}={}){
 const fetcher=options.fetcher??fetch;
 const total=timeoutSignal(TIMEOUT.discoveryBudget,options.signal);
 const request=async(origin:string)=>{
  total.throwIfAborted();
  const signal=timeoutSignal(TIMEOUT.discoveryAttempt,total);
  let response:Response;
  try{response=await fetcher(origin+"/api/source-state",{cache:"no-store",redirect:"manual",signal,headers:{accept:"application/json"}});}
  catch(error){if(total.aborted)throw total.reason;throw new DiscoveryFailure(error instanceof Error&&['TimeoutError','AbortError'].includes(error.name)?'SOURCE_DISCOVERY_TIMEOUT':'SOURCE_DISCOVERY_NETWORK',true);}
  if(!response.ok)throw new DiscoveryFailure('SOURCE_DISCOVERY_HTTP_'+response.status,[408,502,503,504].includes(response.status));
  let body:unknown;
  try{body=await response.json();}catch(error){if(total.aborted)throw total.reason;if(signal.aborted)throw new DiscoveryFailure('SOURCE_DISCOVERY_TIMEOUT',true);throw new DiscoveryFailure('SOURCE_DISCOVERY_INVALID_JSON',false);}
  try{return parseAuthoritySourceState(body);}catch{throw new DiscoveryFailure('SOURCE_DISCOVERY_INVALID_STATE',false);}
 };
 try{return await request(AUTHORITY_ORIGIN);}
 catch(error){if(!(error instanceof DiscoveryFailure)||!error.retryable)throw error;}
 // Normal requests never depend on Mini Core. Only use its approved MAIN
 // recovery URL after a transient canonical outage, and still verify Manager.
 let core:CoreState|null=null;
 try{core=await (options.fetchCore??readMiniCore)(timeoutSignal(TIMEOUT.recoveryDiscovery,total));}catch{/* Disabled or unavailable recovery does not block the canonical retry. */}
 total.throwIfAborted();
 // A verified recovery record naming standby is a restrictive denial only.
 // It cannot authorize MAIN when the License Manager is unreachable.
 if(core?.mode==="fallback")throw new DiscoveryFailure("SOURCE_DISCOVERY_CORE_STANDBY",false);
 const origin=core?.mode==="main"&&isMainApiUrl(core.selectedUrl)?new URL(core.selectedUrl).origin:AUTHORITY_ORIGIN;
 return request(origin);
}
// Coalesce concurrent reads only. Never retain a successful source mode as
// stale authority when the next independent request can no longer verify it.
let pending:ReturnType<typeof discoverAuthoritySourceState>|null=null;
export function readAuthoritySourceState(){
 if(!pending)pending=discoverAuthoritySourceState().finally(()=>{pending=null;});
 return pending;
}
