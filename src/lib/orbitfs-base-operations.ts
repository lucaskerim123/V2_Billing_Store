import {authorityVersion} from '@/lib/authority-v2.server';
import {withExecutionLease,type ExecutionLease} from "@/lib/orbitfs-execution-context";
import {claimExecutionLease,heartbeatExecutionLease,finishExecutionLease} from "@/lib/master-api";
import {vercelApi,initializeSupabaseDatabase} from "@/lib/orbitfs-deployment";
import {createHash} from "node:crypto";
import {createDeploymentIncident} from "@/lib/orbitfs-deployment-diagnostics.mjs";
import {licenseDb} from "@/lib/license-api";
import {runCustomerDeployer,rollbackCustomerUpdate} from "@/lib/orbitfs-customer-deployer";
import type {DatabaseInitializationMode} from "@/lib/base-install-contract.mjs";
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
  }).eq("installation_id",installationId).in("state",[...ACTIVE_STATES]).lt("heartbeat_at",cutoff).is("error_code",null);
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
  const {data,error}=await licenseDb().from("orbitfs_deployment_operations").update({...patch,heartbeat_at:new Date().toISOString(),updated_at:new Date().toISOString()}).eq("id",id).in("state",[...ACTIVE_STATES]).is("detail->>manualRecoveryClaimed",null).select().single();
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
  databaseMode?:DatabaseInitializationMode;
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
    reason:input.reason||null,
    ...(action==="initialize"?{databaseProjectRef:install.supabase_project_ref||null,databaseMode:input.databaseMode||"initialize"}:{})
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
    detail:{version:input.version||null,reason:input.reason||null,...(action==="initialize"?{databaseMode:input.databaseMode||"initialize",databaseProjectRef:install.supabase_project_ref||null}:{})}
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
  const lease:ExecutionLease={operationId:String(operation.id),installationId:String(install.installation_id),acquisitionAttempted:false,acquired:false,authorized:false,reported:false,notApplicable:false,providerMutationAttempted:false,persistMutationStart:async()=>{operation=await patchOperation(String(operation.id),{detail:{...(operation?.detail||{}),providerMutationAttempted:true}});},persistClaim:async identity=>{operation=await patchOperation(String(operation.id),{detail:{...(operation?.detail||{}),authorityClaim:identity}});}};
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
    lease.stage="authorising";
    const freshInstall=await currentInstallation(String(install.id));
    if(action==="initialize"&&(freshInstall.supabase_project_ref!==install.supabase_project_ref||freshInstall.installation_id!==install.installation_id))throw operationError("INSTALLATION_TARGET_CHANGED","Database target changed after the initialization request.",409,false,String(operation.id));
    const installation=await withExecutionLease(lease,()=>action==="initialize"?initializeSupabaseDatabase(freshInstall,input.releaseId,input.databaseMode):action==="update_rollback"?rollbackCustomerUpdate(freshInstall,String(input.reason||"")):runCustomerDeployer(freshInstall,action,input.version,input.channel,input.releaseId,input.reason,async(state,detail={})=>{
      const progressPatch:any={state,detail:{...(operation?.detail||{}),...detail}};
      if(detail && typeof detail==="object"){
        if("deploymentId" in detail)progressPatch.vercel_deployment_id=(detail as any).deploymentId||null;
        if("projectId" in detail)progressPatch.vercel_project_id=(detail as any).projectId||operation?.vercel_project_id||null;
        if("migrationHeadBefore" in detail)progressPatch.migration_head_before=(detail as any).migrationHeadBefore||null;
        if("migrationHeadAfter" in detail)progressPatch.migration_head_after=(detail as any).migrationHeadAfter||null;
      }
      operation=await patchOperation(String(operation.id),progressPatch);
      lease.stage=state;
    }));
    if(!lease.acquired||!lease.authorized)throw operationError("OPERATION_AUTHORITY_UNVERIFIED","The execution did not establish authoritative ownership.",503,false,String(operation.id));
    let verifiedTarget:{projectId:string;deploymentId:string}|null=null;
    const verifiedTargets:Array<{projectId:string;deploymentId:string}>=[];
    if(action==="initialize"){
      if(!lease.databaseVerified||!lease.initialization||!installation?.database_initialized_at||String(installation.supabase_project_ref)!==lease.initialization.databaseProjectRef||String(installation.release_id)!==lease.releaseId)throw operationError("DATABASE_INITIALIZATION_RECEIPT_REQUIRED","Verified database initialization receipt is missing.",409,false,String(operation.id));
    }else if(!lease.notApplicable){
      const targets=verifiedTargets;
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
        const project=await vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(target.projectId));
        if(String(provider?.id||provider?.uid||"")!==target.deploymentId||String(provider?.projectId||"")!==target.projectId||String(provider?.readyState||provider?.state||"").toUpperCase()!=="READY"||String(project?.id||"")!==target.projectId||String(project?.targets?.production?.id||project?.targets?.production?.uid||"")!==target.deploymentId)throw operationError("PROVIDER_RECONCILIATION_REQUIRED","Exact provider deployment is not confirmed as the current ready production target.",409,false,String(operation.id));
      }
      verifiedTarget=targets[0]||null;
    }
    await finishExecutionLease(lease,"completed",action==="initialize"?{providerSettled:true,providerState:"database_verified",...lease.initialization}:{providerSettled:true,providerState:lease.notApplicable?"not_applicable":"READY",deploymentId:verifiedTarget?.deploymentId||""});
    operation=await patchOperation(String(operation.id),{
      state:"completed",
      completed_at:new Date().toISOString(),
      vercel_project_id:verifiedTarget?.projectId||null,
      vercel_deployment_id:verifiedTarget?.deploymentId||null,
      result:{
        installationId:installation?.installation_id||install.installation_id||null,
        releaseId:lease.releaseId||null,
        notApplicable:lease.notApplicable===true,
        releaseVersion:action==="update"?(lease.notApplicable?null:installation?.metadata?.appliedUpdate?.version||null):action==="update_rollback"?installation?.metadata?.rolledBackUpdate?.version||null:installation?.release_version||null,
        projectId:verifiedTarget?.projectId||null,
        deploymentId:verifiedTarget?.deploymentId||null,
        verifiedTargets
      }
    });
    return {operation,installation,replayed:false};
  }catch(error:any){
    const safeIncident=createDeploymentIncident({operationId:String(operation.id),action,state:operation.state,error});
    const detail=`${safeIncident.errorId}: ${safeIncident.title}. ${safeIncident.guidance}`;
    const code=safeIncident.originalCode||"BASE_OPERATION_FAILED";
    let settled=!lease.acquisitionAttempted;
    const rejectedProjectCreate=action==="deploy"&&!install.vercel_project_id&&error?.providerProjectCreationRejected===true&&lease.kind==="base_install"&&lease.authorized;
    if(lease.acquired&&(!lease.authorized&&!lease.authorizationAttempted||lease.providerMutationAttempted===false)){
      try{await finishExecutionLease(lease,"failed",{providerSettled:true,providerState:"not_started"});settled=true;}catch{}
    }else if(lease.acquired&&rejectedProjectCreate){
      try{await finishExecutionLease(lease,"failed",{providerSettled:true,providerState:"project_create_rejected"});settled=true;}catch{}
    }
    const incident=createDeploymentIncident({operationId:String(operation.id),action,state:operation.state,error,reconciliationRequired:!settled});
    try{
      await patchOperation(String(operation.id),{
        ...(settled?{state:"failed",completed_at:new Date().toISOString()}:{}),
        error_code:settled?code:"OPERATION_RECONCILIATION_REQUIRED",
        error_detail:detail,
        result:{...(operation.result||{}),incident,recovery:error?.updateRecovery||error?.recovery||null,authorityOperationId:lease.operationId,providerReconciliationRequired:!settled}
      });
    }catch{}
    throw Object.assign(error instanceof Error?error:new Error(detail),{operationId:String(operation.id),code:settled?code:"OPERATION_RECONCILIATION_REQUIRED",incident});
  }finally{clearInterval(heartbeat);}
}

/** Lifecycle provider mutations use the same unique active ledger as Base/Update. */
export async function runTrackedLifecycleMutation<T extends {installation:any}>(input:{
 install:any; action:"undeploy"|"uninstall"|"base_reinstall"|"domain"; jobId:string;
 options:{removeDatabase:boolean;removeStorage:boolean;releaseLicense:boolean;targetReleaseId?:string;domainAction?:string;domainMode?:string;domainName?:string};
 execute:(fresh:any)=>Promise<T>;
}):Promise<T>{
 const {install,action,jobId,options}=input;
 const key="lifecycle-"+jobId;
 const requestFingerprint=fingerprint({action,jobId,options,installationId:install.installation_id,projectId:install.vercel_project_id||null,databaseProjectRef:install.supabase_project_ref||null});
 await expireStaleBaseOperations(String(install.id));
 const previous=await operationByKey(String(install.id),key);
 if(previous){
  if(previous.request_fingerprint!==requestFingerprint)throw operationError("IDEMPOTENCY_KEY_REUSE","Lifecycle plan identity or target changed.",409,false,String(previous.id));
  // A completed job is handled by the caller using its durable result.
  throw operationError(previous.state==="completed"?"LIFECYCLE_ALREADY_COMPLETED":"OPERATION_RECONCILIATION_REQUIRED","This lifecycle job has already been submitted. Inspect its recorded result before attempting another operation.",409,false,String(previous.id));
 }
 const created=await licenseDb().from("orbitfs_deployment_operations").insert({
  installation_id:install.id,auth_user_id:install.auth_user_id,action:"lifecycle",
  idempotency_key:key,request_fingerprint:requestFingerprint,state:"requested",
  current_release_id:install.release_id||null,vercel_project_id:install.vercel_project_id||null,vercel_deployment_id:install.vercel_deployment_id||null,
  detail:{lifecycleAction:action,jobId,options,installationId:install.installation_id,databaseProjectRef:install.supabase_project_ref||null}
 }).select().single();
 if(created.error){
  if(String(created.error.code)==="23505")throw operationError("OPERATION_IN_PROGRESS","Another installation operation owns this installation.",409,true,(await activeOperation(String(install.id)))?.id||null);
  throw created.error;
 }
 let operation=created.data;
 const lease:ExecutionLease={operationId:String(operation.id),installationId:String(install.installation_id),acquisitionAttempted:false,acquired:false,authorized:false,reported:false,notApplicable:false,persistClaim:async identity=>{operation=await patchOperation(String(operation.id),{detail:{...(operation.detail||{}),authorityClaim:identity}});}};
 let running=false;
 const timer=setInterval(async()=>{
  if(running)return;running=true;
  try{await heartbeatExecutionLease(lease);await patchOperation(String(operation.id),{});}
  catch{console.error("[orbitfs/lifecycle] Operation heartbeat unavailable; ownership retained");}
  finally{running=false;}
 },15000);
 try{
  const fresh=await currentInstallation(String(install.id));
  if(fresh.installation_id!==install.installation_id||fresh.auth_user_id!==install.auth_user_id||fresh.vercel_project_id!==install.vercel_project_id||fresh.supabase_project_ref!==install.supabase_project_ref)throw operationError("INSTALLATION_TARGET_CHANGED","Lifecycle targets changed. Create a new plan.",409,false,String(operation.id));
  const binding=await licenseDb().from("license_bindings").select("license_id").eq("id",String(fresh.license_binding_id||"")).eq("auth_user_id",String(fresh.auth_user_id)).is("archived_at",null).maybeSingle();
  if(binding.error)throw binding.error;
  const licenseId=String(binding.data?.license_id||"");
  if(!licenseId)throw operationError("LICENSE_BINDING_REQUIRED","An authoritative licence binding is required.",409,false,String(operation.id));
  operation=await patchOperation(String(operation.id),{state:"authorising"});
  const result=await withExecutionLease(lease,async()=>{
   await claimExecutionLease({action:"lifecycle",installationId:lease.installationId,licenseId,releaseId:authorityVersion()==="v2"?(action==="base_reinstall"?input.options.targetReleaseId||"":""):fresh.release_id||"",lifecycleAction:action,releaseLicense:input.options.releaseLicense===true});
   return input.execute(fresh);
  });
  if(!lease.authorized||!lease.reported||!result.installation)throw operationError("LIFECYCLE_RECEIPT_REQUIRED","Lifecycle did not establish verified completion.",409,false,String(operation.id));
  await finishExecutionLease(lease,"completed",{providerSettled:true,providerState:"lifecycle_verified"});
  await patchOperation(String(operation.id),{state:"completed",completed_at:new Date().toISOString(),result:{jobId,installationId:result.installation.installation_id||null}});
  return result;
 }catch(error:any){
  let settled=!lease.acquisitionAttempted;
  if(lease.acquired&&!lease.authorized&&!lease.authorizationAttempted){
   try{await finishExecutionLease(lease,"failed",{providerSettled:true,providerState:"not_started"});settled=true;}catch{}
  }
  const incident=createDeploymentIncident({operationId:String(operation.id),action:"lifecycle",state:operation.state,error,reconciliationRequired:!settled});
  await patchOperation(String(operation.id),{...(settled?{state:"failed",completed_at:new Date().toISOString()}:{}),error_code:settled?String(error?.code||"LIFECYCLE_FAILED"):"OPERATION_RECONCILIATION_REQUIRED",error_detail:String(error?.message||"Lifecycle failed"),result:{...(operation.result||{}),incident,jobId,providerReconciliationRequired:!settled}}).catch(()=>{});
  throw Object.assign(error instanceof Error?error:new Error("Lifecycle failed"),{operationId:String(operation.id),code:settled?String(error?.code||"LIFECYCLE_FAILED"):"OPERATION_RECONCILIATION_REQUIRED",incident});
 }finally{clearInterval(timer);}
}
