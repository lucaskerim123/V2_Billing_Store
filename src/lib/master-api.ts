import {authorityVersion,v2LegacyRequest,v2Health,v2Artifact,v2DatabasePackage,v2Acquire,v2Settle,v2Deployment,v2Error,v2Lifecycle,v2LifecycleState,v2LeaseIdentity} from '@/lib/authority-v2.server';
import {currentExecutionLease,type ExecutionLease} from "@/lib/orbitfs-execution-context";
import {notifyRecordedDeployment} from "@/lib/authoritative-deployment-notices";
import {getMasterApiUrl} from "@/lib/license-master-config";
import {errorMessage} from "@/lib/error-message";

async function configuredMasterApiBase(){return getMasterApiUrl();}

const timeoutMs=()=>Math.max(1000,Number(process.env.MASTER_API_TIMEOUT_MS||10000));
const getCacheSeconds=()=>Math.min(300,Math.max(0,Number(process.env.MASTER_API_CACHE_SECONDS||30)));
type MasterRole="billing"|"deployer";
const token=(role:MasterRole="billing")=>String(role==="deployer"?process.env.DEPLOYER_API_TOKEN||"":process.env.BILLING_API_TOKEN||"").trim();
function requireConfig(role:MasterRole="billing"){const value=token(role);const variable=role==="deployer"?"DEPLOYER_API_TOKEN":"BILLING_API_TOKEN";if(!value)throw new Error(`License Master API token is not configured (set ${variable})`);return {value};}
function masterPath(path:string){const clean=path.startsWith("/")?path:`/${path}`;return clean.startsWith("/api/v1/")?clean.slice(7):clean.startsWith("/api/")?clean.slice(4):clean;}
async function fetchWithTimeout(url:string,init:RequestInit,role:MasterRole="billing"){
  const cfg=requireConfig(role),controller=init.signal?null:new AbortController(),timer=controller?setTimeout(()=>controller.abort(),timeoutMs()):null;
  const run=async(value:string)=>{const headers=new Headers(init.headers);headers.set("authorization",`Bearer ${value}`);return fetch(url,{...init,headers,signal:init.signal||controller?.signal});};
  try{
    let response=await run(cfg.value);
    if(role==="deployer"&&response.status===401){
      const billing=String(process.env.BILLING_API_TOKEN||"").trim();
      if(billing&&billing!==cfg.value)response=await run(billing);
    }
    return response;
  }catch(error){
    if(error instanceof Error&&error.name==="AbortError")throw new Error(`License Master request timed out after ${timeoutMs()}ms`);
    throw new Error(`License Master connection failed: ${error instanceof Error?error.message:String(error)}`);
  }finally{if(timer)clearTimeout(timer);}
}
export async function masterRequest<T=any>(path:string,init:RequestInit={},role:MasterRole="billing"):Promise<T>{if(authorityVersion()==='v2')return v2LegacyRequest(path,init,role) as Promise<T>;const headers=new Headers(init.headers);if(!headers.has("content-type")&&init.body)headers.set("content-type","application/json");const method=String(init.method||"GET").toUpperCase();const fetchInit:RequestInit={...init,headers};if(method==="GET"&&getCacheSeconds()>0&&fetchInit.cache!=="no-store")(fetchInit as any).next={revalidate:getCacheSeconds()};else fetchInit.cache="no-store";const base=await configuredMasterApiBase();const response=await fetchWithTimeout(`${base}${masterPath(path)}`,fetchInit,role);const text=await response.text();let data:any={};try{data=text?JSON.parse(text):{};}catch{data={error:text||"License Master returned an invalid response"};}if(!response.ok){const code=String(data?.code||"").trim(),message=errorMessage(data?.error??data?.message??data?.detail??code,`License Master request failed (${response.status})`);throw Object.assign(new Error(code&&message!==code?`${message} (${code})`:message),{status:response.status,code:code||undefined});}return data;}

export async function masterHealthState(){
  if(authorityVersion()==='v2'){try{return await v2Health()}catch(error:any){return {ok:false,reachable:false,error:error?.code||'V2_AUTHORITY_UNAVAILABLE'}}}
  const base=await configuredMasterApiBase();
  const controller=new AbortController();
  const timer=setTimeout(()=>controller.abort(),timeoutMs());
  try{
    const response=await fetch(`${base}${masterPath("/api/v1/license/health")}`,{method:"GET",cache:"no-store",signal:controller.signal});
    const text=await response.text();
    let data:any={};
    try{data=text?JSON.parse(text):{};}catch{data={ok:false,error:text||"License Manager health returned an invalid response"};}
    // HTTP 503 (including SOURCE_MODE_UNVERIFIED and DATABASE_UNAVAILABLE)
    // is not evidence that the licensing authority is operational.
    if(!response.ok)return {...data,ok:false,reachable:false,httpStatus:response.status,error:errorMessage(data?.error??data?.message??data?.code,`License Manager health failed (${response.status})`)};
    if(data?.ok!==true||data?.service!=="license-manager")return {ok:false,reachable:false,httpStatus:response.status,error:"License Manager health response was not verified"};
    return {...data,reachable:true,httpStatus:response.status};
  }catch(error:any){
    if(error instanceof Error&&error.name==="AbortError")return {ok:false,reachable:false,authority_reason:"unreachable",error:`License Manager health timed out after ${timeoutMs()}ms`};
    return {ok:false,reachable:false,authority_reason:"unreachable",error:error instanceof Error?error.message:String(error)};
  }finally{clearTimeout(timer);}
}

export type MasterProductRecord = {
  id?: string;
  code?: string;
  product_code?: string;
  slug?: string;
  name?: string;
  description?: string;
  status?: string;
  group_id?: string | null;
  group_slug?: string | null;
  componentKey?: string | null;
  validation_policy?: Record<string, unknown> | null;
};
export type MasterProductGroupRecord = {
  id: string;
  slug: string;
  name: string;
  description?: string;
  sort_order?: number;
};
export type MasterProductsResponse = { products: MasterProductRecord[] };
export type MasterProductGroupsResponse = { groups: MasterProductGroupRecord[] };

export async function masterProducts(role:MasterRole="billing"):Promise<MasterProductsResponse>{
  return masterRequest<MasterProductsResponse>("/api/v1/products",{method:"GET"},role);
}
export async function masterProductGroups(input:any={}):Promise<MasterProductGroupsResponse>{
  return masterRequest<MasterProductGroupsResponse>("/api/v1/product-groups",{method:String(input.method||"GET").toUpperCase(),...(input.body?{body:JSON.stringify(input.body)}:{})});
}
export async function masterLicenses(role:MasterRole="billing",customerExternalId?:string,licenseIds:string[]=[]){
  const qs=new URLSearchParams();
  const customer=String(customerExternalId||"").trim();
  const ids=[...new Set((licenseIds||[]).map(value=>String(value||"").trim()).filter(Boolean))].slice(0,100);
  if(customer)qs.set("customer_external_id",customer);
  if(ids.length)qs.set("license_ids",ids.join(","));
  const query=qs.toString();
  return masterRequest("/api/v1/license"+(query?"?"+query:""),{method:"GET",cache:"no-store"},role);
}
export async function masterDatabasePackage(id:string,role:MasterRole="deployer"){
  if(authorityVersion()==='v2')return v2DatabasePackage(id);
  const value=String(id||"").trim();
  if(!/^[0-9a-f-]{36}$/i.test(value))throw Object.assign(new Error("Invalid License Manager database package id"),{status:400,code:"DATABASE_PACKAGE_ID_INVALID"});
  return masterRequest(`/api/v1/database-packages/${encodeURIComponent(value)}`,{method:"GET",cache:"no-store"},role);
}

export async function masterReleases(product="orbitfs_base",channel="all",releaseType="all",role:MasterRole="billing",fresh=false,includeArchived=false){
  const qs=new URLSearchParams();
  const p=String(product||"").trim().toLowerCase();
  const c=String(channel||"").trim().toLowerCase();
  const t=String(releaseType||"").trim().toLowerCase();
  if(p&&p!=="all")qs.set("product",p);
  if(c&&c!=="all")qs.set("channel",c);
  if(t&&t!=="all")qs.set("type",t);
  if(includeArchived)qs.set("include_archived","true");
  const query=qs.toString();
  return masterRequest("/api/v1/releases"+(query?"?"+query:""),{method:"GET",...(fresh?{cache:"no-store" as RequestCache}:{})},role);
}

export async function masterLicenseValidate(input:any){const product=String(input.product||input.product_code||"").trim().toLowerCase();const licenseKey=String(input.licenseKey||input.license_key||"").trim();if(!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(product))throw Object.assign(new Error("A valid product API ID is required"),{status:400,code:"INVALID_PRODUCT"});if(!licenseKey)throw Object.assign(new Error("License key is required"),{status:400,code:"LICENSE_KEY_REQUIRED"});return masterRequest("/api/v1/license/validate",{method:"POST",body:JSON.stringify({action:String(input.action||((input.activate===true)?"activate":"validate")).trim().toLowerCase(),license_key:licenseKey,installation_id:input.installationId||input.installation_id,product,component:String(input.component||product).trim().toLowerCase(),product_version:input.productVersion||input.product_version||input.appVersion||undefined,metadata:input.metadata&&typeof input.metadata==="object"?input.metadata:{}})},"billing");}
export const masterValidate=masterLicenseValidate;
export async function masterIssue(input:any){const product=String(input.product||input.product_code||input.productCode||"").trim().toLowerCase();if(!/^[a-z0-9][a-z0-9._-]{0,79}$/.test(product))throw Object.assign(new Error("A valid License Manager product API ID is required; refusing to default to another product"),{code:"LICENSE_PRODUCT_REQUIRED"});const components=input.components&&typeof input.components==="object"&&!Array.isArray(input.components)?input.components:undefined;return masterRequest("/api/v1/license",{method:"POST",body:JSON.stringify({product,customer_external_id:input.customer_external_id||input.customerRef||null,customer_override:Boolean(input.customer_override??input.customerOverride),external_reference:input.external_reference||input.orderRef||null,expires_at:input.expires_at||input.expiresAt||null,...(components?{components}:{}),max_installations:input.max_installations??input.maxInstallations??null,features:input.features&&typeof input.features==="object"&&!Array.isArray(input.features)?input.features:undefined,metadata:input.metadata&&typeof input.metadata==="object"?input.metadata:{}})},"billing");}
export async function masterPulse(input:any={}){return masterRequest("/api/v1/license/pulse",{method:"POST",body:JSON.stringify(input)},"billing");}
export async function masterPulseState(){return masterRequest("/api/v1/license/pulse",{method:"GET",cache:"no-store"},"billing");}
export async function masterControl(id:string,input:any){const action=String(input?.action||"").toLowerCase();return masterRequest(`/api/v1/license/${encodeURIComponent(id)}/control`,{method:"POST",body:JSON.stringify({...input,action,actorRef:input?.actorRef||"billing_store"})},"billing");}
export async function masterUpdateLicense(id:string,input:any){return masterControl(id,{...input,action:"update"});}
export async function masterCreateRelease(input:any){return masterRequest("/api/v1/releases",{method:"POST",body:JSON.stringify({...input,product:input.product||input.product_code||"orbitfs_base",release_type:input.release_type||"base"})},"billing");}
export async function masterUpdateRelease(id:string,input:any){return masterRequest(`/api/v1/releases/${encodeURIComponent(id)}`,{method:"PATCH",body:JSON.stringify(input)},"billing");}
export async function masterPublishRelease(id:string){return masterRequest(`/api/v1/releases/${encodeURIComponent(id)}`,{method:"POST",body:JSON.stringify({action:"publish"})},"billing");}
export async function masterPromoteRelease(id:string,targetChannel:string){return masterRequest(`/api/v1/releases/${encodeURIComponent(id)}`,{method:"POST",body:JSON.stringify({action:"promote",target_channel:String(targetChannel).trim().toLowerCase()})},"billing");}
export async function masterValidateRelease(id:string){return masterRequest(`/api/v1/releases/${encodeURIComponent(id)}/validate`,{method:"POST"},"billing");}
export async function masterControlRelease(id:string,status:string){const action=status==="paused"?"disable":status==="withdrawn"?"withdraw":status;return masterRequest(`/api/v1/releases/${encodeURIComponent(id)}`,{method:"POST",body:JSON.stringify({action})},"billing");}
export async function masterDownloadReleaseArtifact(id:string){if(authorityVersion()==='v2')return v2Artifact(id);const base=await configuredMasterApiBase();const response=await fetchWithTimeout(`${base}${masterPath(`/api/v1/releases/${encodeURIComponent(id)}/artifact`)}`,{method:"GET",cache:"no-store"},"deployer");if(!response.ok){const text=await response.text();let data:any={};try{data=text?JSON.parse(text):{};}catch{}const code=String(data?.code||"ARTIFACT_DOWNLOAD_FAILED"),detail=errorMessage(data?.message??data?.detail??data?.error??text,"").trim();throw Object.assign(new Error(`License Master artifact download failed for release ${id} (${response.status}, ${code})${detail&&detail!==code?`: ${detail}`:""}`),{status:response.status,code});}return{bytes:Buffer.from(await response.arrayBuffer()),contentType:response.headers.get("content-type")||"application/octet-stream",contentDisposition:response.headers.get("content-disposition")||null};}
export type MasterDeploymentComponentPlan={
  releaseComponents:string[];
  entitledComponents:string[];
  executionComponents:string[];
  skippedComponents:string[];
  targetComponentVersions?:Record<string,string>;
  providerTargetReceiptVersion?:number;
  rollbackTargetSnapshot?:Record<string,{projectId:string;deploymentId:string}>;
  installedInventorySnapshot?:Record<string,unknown>;
};
export type MasterDeploymentResult={
  ok?:boolean;
  authorized?:boolean;
  recorded?:boolean;
  authority?:string;
  notApplicable?:boolean;
  code?:string;
  componentPlan?:MasterDeploymentComponentPlan;
  release?:{id?:string;version?:string;releaseType?:string;product?:string;artifactSha256?:string;sourceRepo?:string;sourceRef?:string};
  execution?:string;
};
function operationKind(input:any){
  return input.action==="lifecycle"?"lifecycle":input.action==="deploy"?"base_install":input.action==="update"?"system_update":input.action==="rollback"&&input.rollbackScope==="update"?"update_rollback":"base_recovery";
}
async function operationRequest(lease:ExecutionLease,action:"acquire"|"heartbeat"|"finish"|"restore_claim",extra:Record<string,unknown>={}){
  const result=authorityVersion()==='v2'?(action==='acquire'?await v2Acquire(lease,extra):await v2Settle(lease,action,extra)):await masterRequest("/api/v1/installations/operations",{method:"POST",body:JSON.stringify({action,operationId:lease.operationId,installationId:lease.installationId,licenseId:lease.licenseId,kind:lease.kind,releaseId:lease.releaseId,lifecycleAction:lease.lifecycleAction,recoveryToken:lease.recoveryToken,...extra})},"deployer");
  if(result?.ok!==true||String(result?.operation?.operation_id||"")!==lease.operationId||String(result?.operation?.installation_id||"")!==lease.installationId||String(result?.operation?.license_id||"")!==lease.licenseId)throw Object.assign(new Error("License Manager did not confirm exact operation ownership."),{status:503,code:"OPERATION_AUTHORITY_UNVERIFIED"});
  return result.operation;
}
export async function claimExecutionLease(input:any){
  const lease=currentExecutionLease();
  if(!lease)throw Object.assign(new Error("Deployment execution requires a tracked Billing operation."),{status:409,code:"OPERATION_CONTEXT_REQUIRED"});
  const installationId=String(input.installationId||""),licenseId=String(input.licenseId||""),releaseId=String(input.releaseId||""),kind=operationKind(input);
  if(!licenseId||(!releaseId&&kind!=="lifecycle")||installationId!==lease.installationId||(lease.acquisitionAttempted&&(lease.licenseId!==licenseId||lease.releaseId!==releaseId||lease.kind!==kind)))throw Object.assign(new Error("Execution identity differs from the recorded operation."),{status:409,code:"OPERATION_IDENTITY_MISMATCH"});
  if(!lease.acquired){
    lease.licenseId=licenseId;lease.releaseId=releaseId;lease.kind=kind;lease.lifecycleAction=input.lifecycleAction;
    const scoped=authorityVersion()==='v2'?await v2LeaseIdentity(lease):null;
    await lease.persistClaim?.({operationId:lease.operationId,installationId,licenseId,releaseId,kind,...(scoped?{customerExternalId:scoped.customerExternalId}: {})});
    lease.acquisitionAttempted=true;
    try{await operationRequest(lease,"acquire",authorityVersion()==='v2'?input:{});}
    catch(error:any){
      // A definitive authorization denial is not an uncertain provider claim.
      // Timeouts and unverified responses remain locked for reconciliation.
      if([400,401,403,409,423].includes(Number(error?.status))&&["INVALID_OPERATION_REQUEST","UNAUTHORIZED","LICENSE_NOT_ELIGIBLE","INSTALLATION_RELEASED","INSTALLATION_NOT_REGISTERED","INSTALLATION_DEPLOYMENT_LOCKED","INSTALLATION_OPERATION_LOCKED","LICENSE_ROTATION_REQUIRED"].includes(String(error?.code||"")))lease.acquisitionAttempted=false;
      throw error;
    }
    lease.acquired=true;
  }
  return lease;
}
export async function claimManualRestoration(lease:ExecutionLease,restorationPlan:Record<string,unknown>,expectedHeartbeatAt:string){
 if(!lease.recoveryToken||!lease.acquired||!lease.authorized)throw Object.assign(new Error("Exact stale operation identity is required"),{status:409,code:"OPERATION_CONTEXT_REQUIRED"});
 const operation=await operationRequest(lease,"restore_claim",{restorationPlan,expectedHeartbeatAt});
 if(authorityVersion()==='v2'?operation?.authorization?.recoveryFenced!==true:operation?.authorization?.recoveryFence?.token!==lease.recoveryToken)throw Object.assign(new Error("License Manager did not confirm the restoration fence"),{status:503,code:"OPERATION_AUTHORITY_UNVERIFIED"});
}
export async function heartbeatExecutionLease(lease:ExecutionLease){
  if(lease.acquired)await operationRequest(lease,"heartbeat");
}
export async function finishExecutionLease(lease:ExecutionLease,outcome:"completed"|"failed",result:{providerSettled:true;providerState:string;deploymentId?:string;databaseProjectRef?:string;databaseSchemaSha256?:string},expectedHeartbeatAt?:string){
  if(!lease.acquired)return;
  if(outcome==="completed"&&!lease.reported&&!lease.notApplicable&&!(lease.databaseVerified&&lease.initialization&&result.providerState==="database_verified"&&result.databaseProjectRef===lease.initialization.databaseProjectRef&&result.databaseSchemaSha256===lease.initialization.databaseSchemaSha256))throw Object.assign(new Error("The authoritative completion receipt is missing."),{status:409,code:"TERMINAL_RECEIPT_REQUIRED"});
  const operation=await operationRequest(lease,"finish",{outcome,result,...(expectedHeartbeatAt?{expectedHeartbeatAt}:{})});
  if(!operation?.finished_at||operation?.outcome!==outcome)throw Object.assign(new Error("License Manager did not confirm terminal execution ownership."),{status:503,code:"OPERATION_FINISH_UNVERIFIED"});
  lease.acquired=false;
}
import {createDeploymentIncident} from "@/lib/orbitfs-deployment-diagnostics.mjs";
export async function masterExecuteDeployment(input:any):Promise<MasterDeploymentResult>{
  const phase=String(input.phase||"authorize"),lease=currentExecutionLease();
  if(lease&&phase==="authorize")await claimExecutionLease(input);
  if(lease&&(!lease.acquired||lease.installationId!==String(input.installationId||"")||lease.licenseId!==String(input.licenseId||"")||lease.releaseId!==String(input.releaseId||"")||lease.kind!==operationKind(input)))throw Object.assign(new Error("Deployment request does not match the active operation."),{status:409,code:"OPERATION_IDENTITY_MISMATCH"});
  // An unconfirmed authorization response is not proof that authority was never granted.
  if(lease&&phase==="authorize")lease.authorizationAttempted=true;
  // Do not transmit raw exception messages in failure receipts. License
  // Manager owns the registry and binds this observation to the exact lease.
  const {error:rawError,errorCode,httpStatus,...receiptInput}=input;
  const incident=phase==="failed"&&lease?createDeploymentIncident({operationId:lease.operationId,action:input.action,state:lease.stage,error:{code:errorCode,message:rawError,status:httpStatus}}):undefined;
  const result=(authorityVersion()==='v2'?(lease?await v2Deployment({...receiptInput,phase,errorCode},lease):v2Error('OPERATION_CONTEXT_REQUIRED')):await masterRequest("/api/v1/deployer",{method:"POST",body:JSON.stringify({...receiptInput,phase,...(lease?{operationId:lease.operationId}:{}),...(incident?{incident}: {})})},"deployer")) as MasterDeploymentResult;
  if(lease){
    if(phase==="authorize"){
      if(result.ok!==true||result.authorized!==true||result.release?.id!==lease.releaseId)throw Object.assign(new Error("License Manager did not authorize this exact release."),{status:403,code:"DEPLOYMENT_NOT_AUTHORIZED"});
      if(input.initializationOnly===true){
        const plan=result.componentPlan as any;
        if(plan?.initializationOnly!==true||plan.databaseProjectRef!==input.databaseProjectRef||!/^[a-f0-9]{64}$/.test(String(plan.databaseSchemaSha256||"")))throw Object.assign(new Error("Database initialization authorization identity was not confirmed."),{status:503,code:"DATABASE_INITIALIZATION_AUTHORITY_REQUIRED"});
        lease.initialization={databaseProjectRef:plan.databaseProjectRef,databaseSchemaSha256:plan.databaseSchemaSha256};
      }
      lease.authorized=true;lease.notApplicable=result.notApplicable===true;lease.executionComponents=result.componentPlan?.executionComponents||[];
    }else{
      if(result.ok!==true||result.recorded!==true||result.release?.id!==lease.releaseId)throw Object.assign(new Error("License Manager did not record this exact deployment result."),{status:503,code:"DEPLOYMENT_RECEIPT_UNVERIFIED"});
      if(phase==="completed")lease.reported=true;
    }
  }
  // Communication is non-authoritative and cannot affect deployment execution/results.
  if(["completed","failed"].includes(String(input.phase||""))&&result.ok!==false&&result.recorded===true){
    try{await notifyRecordedDeployment(input)}
    catch(error){console.error("[orbitfs/deployment-notifications] Confirmed result report but delivery failed",error)}
  }
  return result;
}
export async function masterInstallationDetails(installationId:string,licenseId?:string|null){const qs=new URLSearchParams({installation_id:String(installationId||"").trim()});if(licenseId)qs.set("license_id",String(licenseId).trim());return masterRequest(`/api/v1/deployer?${qs.toString()}`,{method:"GET",cache:"no-store"},"deployer");}
export async function masterInstallations(limit=250,currentOnly=false,status?:"released"){const value=Math.min(500,Math.max(1,Number(limit)||250));const qs=new URLSearchParams({limit:String(value)});if(currentOnly)qs.set("current_only","true");if(status)qs.set("status",status);return masterRequest(`/api/v1/installations?${qs.toString()}`,{method:"GET",cache:"no-store"},"deployer");}
export async function masterInstallationControl(input:any){return masterRequest("/api/v1/installations/control",{method:"POST",body:JSON.stringify(input)},"deployer");}
export async function masterInstallationPanelDomain(installationId:string,licenseId?:string|null){
  if(authorityVersion()==='v2'){if(!licenseId)v2Error('LICENSE_BINDING_REQUIRED',403);return v2LifecycleState(installationId,licenseId);}
  const qs=new URLSearchParams({installation_id:String(installationId||"").trim()});
  if(licenseId)qs.set("license_id",String(licenseId).trim());
  return masterRequest(`/api/v1/installations/domain?${qs.toString()}`,{method:"GET",cache:"no-store"},"deployer");
}
async function domainOperationRequest(input:any,action:"authorize"|"record"){
  const lease=currentExecutionLease();
  if(!lease?.acquired||lease.kind!=="lifecycle"||lease.lifecycleAction!=="domain"||lease.installationId!==String(input.installation_id||"")||lease.licenseId!==String(input.license_id||""))throw Object.assign(new Error("Domain changes require the exact installation operation."),{status:409,code:"OPERATION_CONTEXT_REQUIRED"});
  if(action==="authorize")lease.authorizationAttempted=true;
  const result=authorityVersion()==='v2'?await v2Lifecycle({...input,action:"domain",phase:action==="authorize"?"authorize":"completed",installationId:input.installation_id,licenseId:input.license_id,releaseLicense:false},lease,action==="authorize"?input.domain:undefined):await masterRequest("/api/v1/installations/domain",{method:"POST",body:JSON.stringify({...input,action,operationId:lease.operationId})},"deployer");
  if(result?.ok!==true||result.operationId!==lease.operationId||result.installation_id!==lease.installationId||String(result.license_id)!==lease.licenseId||(action==="authorize"&&result.authorized!==true))throw Object.assign(new Error("License Manager did not confirm the domain operation."),{status:503,code:"DOMAIN_OPERATION_UNVERIFIED"});
  if(action==="authorize")lease.authorized=true;
  else lease.reported=true;
  return result;
}
export async function masterAuthorizeInstallationPanelDomain(input:any){return domainOperationRequest(input,"authorize");}
export async function masterRecordInstallationPanelDomain(input:any){return domainOperationRequest(input,"record");}

export async function masterInstallationLifecycle(input:any){
  const lease=currentExecutionLease();
  const mutation=!["plan","status"].includes(String(input.phase||"plan"));
  if(lease&&mutation&&(!lease.acquired||lease.kind!=="lifecycle"||lease.installationId!==String(input.installationId||"")||lease.licenseId!==String(input.licenseId||"")))throw Object.assign(new Error("Lifecycle request differs from the active operation."),{status:409,code:"OPERATION_IDENTITY_MISMATCH"});
  if(lease&&mutation&&input.phase==="authorize")lease.authorizationAttempted=true;
  const result=authorityVersion()==='v2'?(mutation?(lease?await v2Lifecycle(input,lease):v2Error("OPERATION_CONTEXT_REQUIRED")):input.phase==="status"?await v2LifecycleState(String(input.installationId),String(input.licenseId)):v2Error("V2_LIFECYCLE_PLAN_REQUIRED")):await masterRequest("/api/v1/installations/lifecycle",{method:"POST",body:JSON.stringify({...input,...(lease&&mutation?{operationId:lease.operationId}:{})})},"deployer");
  if(lease&&mutation){
    if(result?.ok!==true||result.operationId!==lease.operationId||result.action!==input.action||result.phase!==input.phase||(input.phase==="authorize"&&result.authorized!==true))throw Object.assign(new Error("Lifecycle authority receipt was not confirmed."),{status:503,code:"LIFECYCLE_RECEIPT_UNVERIFIED"});
    if(input.phase==="authorize")lease.authorized=true;
    if(input.phase==="completed"||(input.action==="base_reinstall"&&input.phase==="waiting_license"))lease.reported=true;
  }
  return result;
}
export const licensingAuthority="orbitfs-license-master-v2";
