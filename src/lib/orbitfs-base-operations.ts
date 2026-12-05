import {withExecutionLease,type ExecutionLease} from "@/lib/orbitfs-execution-context";
import {heartbeatExecutionLease,finishExecutionLease} from "@/lib/master-api";
import {vercelApi,initializeSupabaseDatabase} from "@/lib/orbitfs-deployment";
import {createHash} from "node:crypto";
import {licenseDb} from "@/lib/license-api";
import {runCustomerDeployer,rollbackCustomerUpdate} from "@/lib/orbitfs-customer-deployer";
import type {DeployAction} from "@/lib/orbitfs-deployment";

export type BaseLifecycleAction=DeployAction|"update_rollback"|"initialize";

const ACTIVE_STATES=["requested","authorising","validated","deploying","migrating","verifying","promoting"] as const;
const STALE_AFTER_MS=30*60*1000;

function operationError(code:string,message:string,status:number,retryable=false,operationId?:string|null){
  return Object.assign(new Error(message),{code,status,retryable,operationId:operationId||null});
}
function canonical(value:unknown):unknown{
  if(Array.isArray(value))return value.map(canonical);
  if(value&&typeof value==="object")return Object.fromEntries(Object.entries(value as Record<string,unknown>).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)]));
  return value??null;
}
function fingerprint(value:unknown){
  return createHash("sha256").update(JSON.stringify(canonical(value))).digest("hex");
}
export function baseIdempotencyKey(req:Request,body:any,required=true){
  const value=String(req.headers.get("idempotency-key")||body?.idempotencyKey||body?.idempotency_key||"").trim();
  if(!value&&required)throw operationError("IDEMPOTENCY_KEY_REQUIRED","Idempotency-Key is required for OrbitFS deployment operations.",400,false);
  if(value&&(value.length<8||value.length>200||!/^[A-Za-z0-9._:-]+$/.test(value)))throw operationError("IDEMPOTENCY_KEY_INVALID","Idempotency-Key must be 8-200 characters using letters, numbers, dot, underscore, colon or dash.",400,false);
  return value;
}
async function currentInstallation(id:string){
  const {data,error}=await licenseDb().from("orbitfs_installations").select("*").eq("id",id).maybeSingle();
  if(error)throw operationError("INSTALLATION_LOOKUP_FAILED","Could not verify the installation record. Refresh before retrying.",503,true);
  if(!data)throw operationError("INSTALLATION_NOT_FOUND","OrbitFS installation not found.",404,false);
  return data;
}
export async function expireStaleBaseOperations(installationId:string){
  const cutoff=new Date(Date.now()-STALE_AFTER_MS).toISOString();
  await licenseDb().from("orbitfs_deployment_operations").update({
    error_code:"OPERATION_RECONCILIATION_REQUIRED",
    error_detail:"The previous operation stopped reporting progress. Confirm provider state before releasing execution ownership.",
    updated_at:new Date().toISOString()
  }).eq("installation_id",installationId).in("state",[...ACTIVE_STATES]).lt("heartbeat_at",cutoff);
}
async function operationByKey(installationId:string,key:string){
  const {data,error}=await licenseDb().from("orbitfs_deployment_operations").select("*").eq("installation_id",installationId).eq("idempotency_key",key).maybeSingle();
  if(error)throw error;
  return data||null;
}
async function activeOperation(installationId:string){
  const {data,error}=await licenseDb().from("orbitfs_deployment_operations").select("*").eq("installation_id",installationId).in("state",[...ACTIVE_STATES]).order("created_at",{ascending:false}).limit(1).maybeSingle();
  if(error)throw error;
  return data||null;
}
async function patchOperation(id:string,patch:Record<string,unknown>){
  const {data,error}=await licenseDb().from("orbitfs_deployment_operations").update({...patch,heartbeat_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq("id",id).select().single();
  if(error)throw error;
  return data;
}
export async function setBaseOperationState(id:string,state:string,detail:Record<string,unknown>={}){
  return patchOperation(id,{state,detail});
}

export async function runBaseLifecycleOperation(input:{
  install:any;
  action:BaseLifecycleAction;
  version?:string;
  channel?:string;
  releaseId?:string;
  reason?:string;
  idempotencyKey:string;
}){
  const {install,action}=input;
  const key=String(input.idempotencyKey||"").trim();
  if(!key)throw operationError("IDEMPOTENCY_KEY_REQUIRED","Idempotency-Key is required for OrbitFS deployment operations.",400,false);
  const requestFingerprint=fingerprint({
    action,
    version:input.version||null,
    releaseId:input.releaseId||null,
    channel:String(input.channel||install.release_channel||"stable").toLowerCase(),
    reason:input.reason||null
  });

  await expireStaleBaseOperations(String(install.id));
  const prior=await operationByKey(String(install.id),key);
  if(prior){
    if(String(prior.request_fingerprint)!==requestFingerprint)throw operationError("IDEMPOTENCY_KEY_REUSE","This Idempotency-Key was already used for a different Base lifecycle request.",409,false,String(prior.id));
    if(prior.state==="completed")return {operation:prior,installation:await currentInstallation(String(install.id)),replayed:true};
    if(prior.state==="failed")throw operationError(String(prior.error_code||"BASE_OPERATION_FAILED"),String(prior.error_detail||"The previous Base lifecycle attempt failed."),409,false,String(prior.id));
    throw operationError("OPERATION_IN_PROGRESS","An OrbitFS deployment operation with this Idempotency-Key is still in progress.",409,true,String(prior.id));
  }

  if(action==="base_update")throw operationError("SYSTEM_UPDATER_REQUIRED","Existing Base installations must use a published System Update package. Full Base releases are installation baselines.",409,false);
  const now=new Date().toISOString();
  const row={
    installation_id:install.id,
    auth_user_id:install.auth_user_id,
    action,
    idempotency_key:key,
    request_fingerprint:requestFingerprint,
    current_release_id:install.release_id||null,
    requested_release_id:input.releaseId||null,
    release_channel:String(input.channel||install.release_channel||"stable").toLowerCase(),
    state:"requested",
    vercel_project_id:install.vercel_project_id||null,
    vercel_deployment_id:install.vercel_deployment_id||null,
    heartbeat_at:now,
    created_at:now,
    updated_at:now,
    detail:{version:input.version||null,reason:input.reason||null}
  };
  let operation:any=null;
  const created=await licenseDb().from("orbitfs_deployment_operations").insert(row).select().single();
  if(created.error){
    if(String((created.error as any).code||"")==="23505"){
      const same=await operationByKey(String(install.id),key);
      if(same){
        if(String(same.request_fingerprint)!==requestFingerprint)throw operationError("IDEMPOTENCY_KEY_REUSE","This Idempotency-Key was already used for a different Base lifecycle request.",409,false,String(same.id));
        throw operationError("OPERATION_IN_PROGRESS","This Base lifecycle request is already running.",409,true,String(same.id));
      }
      const active=await activeOperation(String(install.id));
      throw operationError("OPERATION_IN_PROGRESS","Another OrbitFS deployment operation is already running for this installation.",409,true,active?.id||null);
    }
    throw created.error;
  }
  operation=created.data;
  const lease:ExecutionLease={operationId:String(operation.id),installationId:String(install.installation_id),acquisitionAttempted:false,acquired:false,authorized:false,reported:false,notApplicable:false,persistClaim:async identity=>{operation=await patchOperation(String(operation.id),{detail:{...(operation?.detail||{}),authorityClaim:identity}});}};
  let heartbeatInFlight=false;
  const heartbeat=setInterval(async()=>{
    if(heartbeatInFlight)return;
    heartbeatInFlight=true;
    try{await heartbeatExecutionLease(lease);await patchOperation(String(operation.id),{});}
    catch(error){console.error("[orbitfs/operation] Heartbeat unavailable; execution ownership retained",String((error as any)?.code||"HEARTBEAT_FAILED"));}
    finally{heartbeatInFlight=false;}
  },15000);
  try{
    operation=await patchOperation(String(operation.id),{state:"authorising"});
    const freshInstall=await currentInstallation(String(install.id));
    const installation=await withExecutionLease(lease,()=>action==="initialize"?initializeSupabaseDatabase(freshInstall,input.releaseId):action==="update_rollback"?rollbackCustomerUpdate(freshInstall,String(input.reason||"")):runCustomerDeployer(freshInstall,action,input.version,input.channel,input.releaseId,input.reason,async(state,detail={})=>{
      const progressPatch:any={state,detail:{...(operation?.detail||{}),...detail}};
      if(detail && typeof detail==="object"){
        if("deploymentId" in detail)progressPatch.vercel_deployment_id=(detail as any).deploymentId||null;
        if("projectId" in detail)progressPatch.vercel_project_id=(detail as any).projectId||operation?.vercel_project_id||null;
        if("migrationHeadBefore" in detail)progressPatch.migration_head_before=(detail as any).migrationHeadBefore||null;
        if("migrationHeadAfter" in detail)progressPatch.migration_head_after=(detail as any).migrationHeadAfter||null;
      }
      operation=await patchOperation(String(operation.id),progressPatch);
    }));
    if(!lease.acquired||!lease.authorized)throw operationError("OPERATION_AUTHORITY_UNVERIFIED","The execution did not establish authoritative ownership.",503,false,String(operation.id));
    if(action==="initialize"){
      if(!lease.databaseVerified||!lease.initialization||!installation?.database_initialized_at||String(installation.supabase_project_ref)!==lease.initialization.databaseProjectRef||String(installation.release_id)!==lease.releaseId)throw operationError("DATABASE_INITIALIZATION_RECEIPT_REQUIRED","Verified database initialization receipt is missing.",409,false,String(operation.id));
    }else if(!lease.notApplicable){
      const targets:Array<{projectId:string;deploymentId:string}>=[];
      const addTarget=(projectId:unknown,deploymentId:unknown)=>{
        if(!projectId||!deploymentId)throw operationError("PROVIDER_RECEIPT_REQUIRED","The provider deployment identity is missing. Reconciliation is required.",409,false,String(operation.id));
        targets.push({projectId:String(projectId),deploymentId:String(deploymentId)});
      };
      if(action==="update"||action==="update_rollback"){
        const update=action==="update"?installation?.metadata?.appliedUpdate:installation?.metadata?.rolledBackUpdate;
        if(!Array.isArray(update?.components)||!update.components.length)throw operationError("PROVIDER_RECEIPT_REQUIRED","Update component receipt is missing.",409,false,String(operation.id));
        if(update.components.includes("base"))addTarget(installation?.vercel_project_id,action==="update"?update.basePatchDeploymentId:update.restoredBaseDeploymentId);
        if(update.components.some((component:string)=>component!=="base"))addTarget(installation?.metadata?.updaterConnection?.engineProjectId,action==="update"?update.engineDeploymentId:update.restoredEngineDeploymentId);
      }else addTarget(installation?.vercel_project_id,installation?.vercel_deployment_id);
      for(const target of targets){
        const provider=await vercelApi(String(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(target.deploymentId));
        if(String(provider?.projectId||"")!==target.projectId||String(provider?.readyState||provider?.state||"").toUpperCase()!=="READY")throw operationError("PROVIDER_RECONCILIATION_REQUIRED","Provider deployment is not confirmed ready in the registered project.",409,false,String(operation.id));
      }
    }
    await finishExecutionLease(lease,"completed",action==="initialize"?{providerSettled:true,providerState:"database_verified",...lease.initialization}:{providerSettled:true,providerState:lease.notApplicable?"not_applicable":"READY",deploymentId:String(installation?.vercel_deployment_id||"")});
    operation=await patchOperation(String(operation.id),{
      state:"completed",
      completed_at:new Date().toISOString(),
      vercel_project_id:installation?.vercel_project_id||install.vercel_project_id||null,
      vercel_deployment_id:installation?.vercel_deployment_id||null,
      result:{
        installationId:installation?.installation_id||install.installation_id||null,
        releaseId:installation?.release_id||null,
        releaseVersion:installation?.release_version||null,
        projectId:installation?.vercel_project_id||null,
        deploymentId:installation?.vercel_deployment_id||null
      }
    });
    return {operation,installation,replayed:false};
  }catch(error:any){
    const code=String(error?.code||"BASE_OPERATION_FAILED");
    const detail=String(error?.message||"Base lifecycle operation failed.");
    let settled=!lease.acquisitionAttempted;
    if(lease.acquired&&!lease.authorized){
      try{await finishExecutionLease(lease,"failed",{providerSettled:true,providerState:"not_started"});settled=true;}catch{}
    }
    try{
      await patchOperation(String(operation.id),{
        ...(settled?{state:"failed",completed_at:new Date().toISOString()}:{}),
        error_code:settled?code:"OPERATION_RECONCILIATION_REQUIRED",
        error_detail:detail,
        result:{recovery:error?.updateRecovery||error?.recovery||null,authorityOperationId:lease.operationId,providerReconciliationRequired:!settled}
      });
    }catch{}
    throw Object.assign(error instanceof Error?error:new Error(detail),{operationId:String(operation.id),code:settled?code:"OPERATION_RECONCILIATION_REQUIRED"});
  }finally{clearInterval(heartbeat);}
}
