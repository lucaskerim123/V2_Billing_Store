import {licenseDb} from "@/lib/license-api";
import {masterRequest,finishExecutionLease} from "@/lib/master-api";
import {vercelApi} from "@/lib/orbitfs-deployment";
import type {ExecutionLease} from "@/lib/orbitfs-execution-context";

const ACTIVE=["requested","authorising","validated","deploying","migrating","verifying","promoting"];
const STALE_MS=30*60*1000;
const COMPLETED_RELEASE_ACTIONS=["deploy","redeploy","base_update","rollback","update","update_rollback"];
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const fail=(code:string,message:string,status=409)=>{throw Object.assign(new Error(message),{code,status});};
function exact(value:unknown){return String(value||"");}
export async function inspectOperationRecovery(install:any,operationId:string){
 if(!uuid.test(operationId))fail("OPERATION_ID_REQUIRED","Choose the exact operation to reconcile.",400);
 const {data:local,error}=await licenseDb().from("orbitfs_deployment_operations").select("*").eq("id",operationId).eq("installation_id",install.id).eq("auth_user_id",install.auth_user_id).maybeSingle();
 if(error)throw error;
 if(!local)fail("OPERATION_NOT_FOUND","Operation not found for this installation.",404);
 const claim=local.detail?.authorityClaim;
 if(!claim||claim.operationId!==local.id||!uuid.test(exact(claim.licenseId))||!claim.installationId||!claim.kind)fail("OPERATION_IDENTITY_UNVERIFIED","This operation has no exact persisted authority claim.");
 const response=await masterRequest("/api/v1/installations/operations?"+new URLSearchParams({installation_id:exact(claim.installationId),license_id:exact(claim.licenseId),operation_id:operationId}).toString(),{method:"GET",cache:"no-store"},"deployer");
 if(response?.ok!==true)fail("OPERATION_AUTHORITY_UNAVAILABLE","License Manager could not confirm the operation.",503);
 const authority=response.operation;
 if(!authority||authority.operation_id!==operationId||authority.license_id!==claim.licenseId||authority.installation_id!==claim.installationId||authority.operation_kind!==claim.kind||exact(authority.release_id)!==exact(claim.releaseId))fail("OPERATION_AUTHORITY_UNVERIFIED","An exact authoritative receipt is unavailable. No lock was released.");
 const stale=Date.now()-new Date(local.heartbeat_at||local.updated_at).getTime()>STALE_MS;
 const leaseStale=Date.now()-new Date(authority.heartbeat_at).getTime()>STALE_MS;
 const terminal=Boolean(authority.finished_at&&["completed","failed","reconciled"].includes(authority.outcome)&&authority.result?.providerSettled===true);
 const recoverable=ACTIVE.includes(local.state)&&stale&&(terminal||(leaseStale&&(!authority.authorized_at||authority.reported_phase==="completed"&&COMPLETED_RELEASE_ACTIONS.includes(local.action))));
 return {local,claim,authority,receipt:response.receipt,stale,leaseStale,terminal,recoverable};
}
async function verifyProductionDeployment(install:any,projectId:string,deploymentId:string){
 if(!projectId||!deploymentId)fail("PROVIDER_RECEIPT_REQUIRED","Exact project and deployment identities are required.");
 const deployment=await vercelApi(exact(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(deploymentId));
 const project=await vercelApi(exact(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId));
 if(exact(deployment?.projectId)!==projectId||exact(deployment?.id||deployment?.uid)!==deploymentId||exact(deployment?.readyState||deployment?.state).toUpperCase()!=="READY"||exact(project?.id)!==projectId||exact(project?.targets?.production?.id||project?.targets?.production?.uid)!==deploymentId)fail("PROVIDER_RECONCILIATION_REQUIRED","The exact recorded deployment is not confirmed as the current production target.");
}
function completedUpdateTargets(install:any,operationId:string,local:any,claim:any,authority:any,receipt:any){
 const rollback=local.action==="update_rollback";
 const update=rollback?install.metadata?.rolledBackUpdate:install.metadata?.appliedUpdate;
 const expected=authority.authorization?.executionComponents;
 const allowed=["base","engine-shared","mcp","apex","studio"];
 if(!Array.isArray(expected)||!expected.length||expected.some((component:unknown)=>!allowed.includes(exact(component)))||new Set(expected).size!==expected.length)fail("PROVIDER_RECEIPT_REQUIRED","The authoritative Update scope is incomplete.");
 if(!receipt||receipt.phase!=="completed"||receipt.action!==(rollback?"rollback":"update")||exact(receipt.release_id)!==exact(claim.releaseId)||exact(install.installation_id)!==claim.installationId||exact(update?.releaseId)!==exact(claim.releaseId)||exact(rollback?update?.rollbackOperationId:update?.operationId)!==operationId)fail("PROVIDER_RECEIPT_REQUIRED","The exact Update operation and completion receipt do not match.");
 const reported=receipt.components&&typeof receipt.components==="object"&&!Array.isArray(receipt.components)?Object.keys(receipt.components):[];
 const scope=Array.isArray(update?.components)?update.components:[];
 if(JSON.stringify([...expected].sort())!==JSON.stringify([...scope].sort())||JSON.stringify([...expected].sort())!==JSON.stringify(reported.sort()))fail("PROVIDER_RECEIPT_REQUIRED","The Update completion scope differs from its authorization.");
 const targets:Array<{projectId:string;deploymentId:string}>=[];
 if(scope.includes("base")){
  const deploymentId=exact(rollback?update.restoredBaseDeploymentId:update.basePatchDeploymentId);
  if(!deploymentId||deploymentId!==exact(install.vercel_deployment_id)||!install.vercel_project_id)fail("PROVIDER_RECEIPT_REQUIRED","The registered Base deployment differs from the exact Update result.");
  targets.push({projectId:exact(install.vercel_project_id),deploymentId});
 }
 if(scope.some((component:string)=>component!=="base")){
  const connection=install.metadata?.updaterConnection;
  const deploymentId=exact(rollback?update.restoredEngineDeploymentId:update.engineDeploymentId);
  if(!deploymentId||deploymentId!==exact(connection?.engineDeploymentId)||!connection?.engineProjectId)fail("PROVIDER_RECEIPT_REQUIRED","The registered Engine deployment differs from the exact Update result.");
  targets.push({projectId:exact(connection.engineProjectId),deploymentId});
 }
 if(!targets.length||exact(receipt.project_id)!==targets[0].projectId||exact(receipt.deployment_id)!==targets[0].deploymentId)fail("PROVIDER_RECEIPT_REQUIRED","The authoritative receipt does not match the recorded provider target.");
 return targets;
}
export async function reconcileOperation(install:any,operationId:string){
 const state=await inspectOperationRecovery(install,operationId);
 const {local,claim,authority,receipt}=state;
 if(!ACTIVE.includes(local.state))return {operation:local,replayed:true};
 if(!state.recoverable)fail("PROVIDER_RECONCILIATION_REQUIRED","This operation is still reporting progress or lacks a safe terminal receipt. Its lock remains active.");
 let outcome=String(authority.outcome||"");
 if(!state.terminal){
  const lease:ExecutionLease={operationId,installationId:claim.installationId,licenseId:claim.licenseId,releaseId:claim.releaseId,kind:claim.kind,acquisitionAttempted:true,acquired:true,authorized:Boolean(authority.authorized_at),reported:authority.reported_phase==="completed",notApplicable:false};
  if(!authority.authorized_at){
   // Provider execution was never authorized. The local and remote heartbeats
   // are stale, and finish still verifies ownership transactionally.
   await finishExecutionLease(lease,"failed",{providerSettled:true,providerState:"not_started"},new Date(authority.heartbeat_at).toISOString());
   outcome="failed";
  }else{
   // Completed release recovery is read-only at the provider. Verify every
   // affected component before finishing; incomplete or legacy evidence stays locked.
   if(local.action==="update"||local.action==="update_rollback"){
    const targets=completedUpdateTargets(install,operationId,local,claim,authority,receipt);
    for(const target of targets)await verifyProductionDeployment(install,target.projectId,target.deploymentId);
   }else{
    if(!receipt||receipt.phase!=="completed"||receipt.action!==local.action||exact(receipt.release_id)!==exact(claim.releaseId)||exact(install.installation_id)!==claim.installationId||exact(install.release_id)!==exact(claim.releaseId)||exact(install.vercel_project_id)!==exact(receipt.project_id)||exact(install.vercel_deployment_id)!==exact(receipt.deployment_id))fail("PROVIDER_RECEIPT_REQUIRED","The installed Base and exact License Manager completion receipt do not match.");
    await verifyProductionDeployment(install,exact(receipt.project_id),exact(receipt.deployment_id));
   }
   await finishExecutionLease(lease,"completed",{providerSettled:true,providerState:"READY",deploymentId:exact(receipt.deployment_id)},new Date(authority.heartbeat_at).toISOString());
   outcome="completed";
  }
 }
 // Compare the previous heartbeat to avoid overwriting a newer local attempt.
 // No provider mutation, retry, deployment or migration is triggered here.
 const {data:operation,error}=await licenseDb().from("orbitfs_deployment_operations").update({state:outcome==="completed"?"completed":"failed",completed_at:new Date().toISOString(),updated_at:new Date().toISOString(),error_code:outcome==="completed"?null:"OPERATION_RECONCILED",error_detail:outcome==="completed"?null:"Authoritative terminal outcome: "+outcome,result:{...(local.result||{}),authorityOperationId:operationId,authorityOutcome:outcome,providerReconciliationRequired:false,reconciledAt:new Date().toISOString()}}).eq("id",operationId).eq("installation_id",install.id).eq("auth_user_id",install.auth_user_id).in("state",ACTIVE).eq("heartbeat_at",local.heartbeat_at).select().maybeSingle();
 if(error)throw error;
 if(!operation)fail("OPERATION_STATE_CHANGED","Operation changed during reconciliation. Refresh before retrying.");
 return {operation,replayed:false};
}
