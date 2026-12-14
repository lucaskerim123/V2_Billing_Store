import {authorityVersion,customerNumber} from '@/lib/authority-v2.server';
import {licenseDb} from "@/lib/license-api";
import {randomUUID} from "node:crypto";
import {masterRequest,finishExecutionLease,masterExecuteDeployment,masterRecordInstallationPanelDomain,claimManualRestoration} from "@/lib/master-api";
import {vercelApi} from "@/lib/orbitfs-deployment";
import {verifiedInstalledInventory,prepareManualUpdateRestoration} from "@/lib/orbitfs-customer-deployer";
import {verifyPreservedLifecycleRecovery} from "@/lib/orbitfs-lifecycle";
import {withExecutionLease,type ExecutionLease} from "@/lib/orbitfs-execution-context";

const ACTIVE=["requested","authorising","validated","deploying","migrating","verifying","promoting"];
const STALE_MS=30*60*1000;
const COMPLETED_RELEASE_ACTIONS=["deploy","redeploy","base_update","rollback","update","update_rollback"];
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
function fail(code:string,message:string,status=409):never{throw Object.assign(new Error(message),{code,status});}
function exact(value:unknown){return String(value||"");}
function committedUpdateForReplay(install:any,operationId:string,local:any,claim:any,authority:any){
 if(!["update","update_rollback"].includes(local.action)||authority.reported_phase||!authority.authorized_at)return null;
 const rollback=local.action==="update_rollback";
 const update=rollback?install.metadata?.rolledBackUpdate:install.metadata?.appliedUpdate;
 if(update?.receiptRecoveryVersion!==1||exact(rollback?update.rollbackOperationId:update.operationId)!==operationId||exact(update.releaseId)!==exact(claim.releaseId)||!exact(update.sha256)||exact(update.sha256)!==exact(authority.authorization?.checksum)||exact(install.installation_id)!==claim.installationId||install.state!=="ready")return null;
 return update;
}
// A terminal staged build can be abandoned only when the complete authorized
// scope uses one provider project, the migration phase is known complete and
// promotion was never requested. Combined/partially promoted updates stay locked.
function interruptedUpdateSubmission(install:any,operationId:string,local:any,claim:any,authority:any){
 if(local.action!=="update"||claim.kind!=="system_update"||!authority.authorized_at||authority.finished_at||(authority.reported_phase&&authority.reported_phase!=="failed")||local.detail?.updateDatabaseCompleted!==true||install.state!=="ready"||exact(install.installation_id)!==claim.installationId)return null;
 const components=authority.authorization?.executionComponents;
 const allowed=["base","engine-shared","mcp","apex","studio"];
 if(!Array.isArray(components)||!components.length||components.some((c:unknown)=>!allowed.includes(exact(c)))||new Set(components).size!==components.length)return null;
 const base=components.includes("base");
 if(base&&components.length!==1)return null;
 const detail=local.detail;
 const prefix=base?"basePatch":"engine";
 const submission=detail[prefix+"Submission"];
 const phase=exact(detail[prefix+"Phase"]);
 const projectId=base?exact(install.vercel_project_id):exact(install.metadata?.updaterConnection?.engineProjectId);
 const previousDeploymentId=base?exact(install.vercel_deployment_id):exact(install.metadata?.updaterConnection?.engineDeploymentId);
 const startedAt=Date.parse(exact(submission?.startedAt));
 if(!["submitting","building"].includes(phase)||!projectId||!previousDeploymentId||exact(submission?.projectId)!==projectId||exact(submission?.previousDeploymentId)!==previousDeploymentId||exact(submission?.releaseId)!==claim.releaseId||exact(submission?.installationId)!==claim.installationId||!Number.isFinite(startedAt)||Date.now()-startedAt<STALE_MS)return null;
 return {operationId,installationId:claim.installationId,releaseId:claim.releaseId,projectId,previousDeploymentId,startedAt,candidateId:exact(detail[base?"basePatchDeploymentId":"engineDeploymentId"]),componentGroup:base?"base":"engine"};
}
type InterruptedSubmission={operationId:string;installationId:string;releaseId:string;projectId:string;previousDeploymentId:string;startedAt:number;candidateId:string;componentGroup:string;restored?:boolean;staged?:boolean;notStarted?:boolean;initialBase?:boolean};
function committedBaseForReplay(install:any,local:any,claim:any,authority:any){
 const saved=install.metadata?.baseUpdater,submission=local.detail?.baseSubmission;
 const checksum=exact(authority.authorization?.checksum).toLowerCase();
 if(!["deploy","redeploy","rollback"].includes(local.action)||claim.kind!==(local.action==="deploy"?"base_install":"base_recovery")||!authority.authorized_at||authority.reported_phase||authority.finished_at||authority.authorization?.recoveryFence||authority.authorization?.initializationOnly===true||JSON.stringify(authority.authorization?.executionComponents)!=='["base"]'||install.state!=="ready"||saved?.receiptRecoveryVersion!==1||saved.status!=="installed"||saved.operationId!==local.id||saved.action!==local.action||saved.installationId!==claim.installationId||exact(install.installation_id)!==claim.installationId||saved.releaseId!==claim.releaseId||exact(install.release_id)!==claim.releaseId||! /^[a-f0-9]{64}$/.test(checksum)||exact(saved.artifactSha256).toLowerCase()!==checksum||exact(install.release_sha256).toLowerCase()!==checksum||!install.vercel_project_id||saved.baseProjectId!==install.vercel_project_id||!install.vercel_deployment_id||saved.deploymentId!==install.vercel_deployment_id||submission?.operationId!==local.id||submission.installationId!==claim.installationId||submission.releaseId!==claim.releaseId||submission.projectId!==saved.baseProjectId||exact(submission.artifactSha256).toLowerCase()!==checksum||local.detail?.baseCandidateDeploymentId!==saved.deploymentId||!["registered","recording_receipt","receipt_recorded"].includes(local.detail?.baseExecutionPhase)||!install.production_url||!install.deployment_url||!install.release_version||saved.baseVersion!==install.release_version||!install.release_channel||!Number.isFinite(Date.parse(saved.registeredAt))||Date.parse(saved.registeredAt)!==Date.parse(install.last_deployment_at))return null;
 return saved;
}
function interruptedInitialBase(install:any,local:any,claim:any,authority:any):InterruptedSubmission|null{
 // Only a failed first installation with an exact pinned release and no
 // previously successful runtime is eligible. A missing candidate is not proof.
 const detail=local.detail,submission=detail?.baseSubmission,projectId=exact(install.vercel_project_id);
 const startedAt=Date.parse(exact(submission?.startedAt));
 const checksum=exact(authority.authorization?.checksum).toLowerCase();
 if(local.action!=="deploy"||claim.kind!=="base_install"||!authority.authorized_at||authority.finished_at||authority.authorization?.initializationOnly===true||(authority.reported_phase&&authority.reported_phase!=="failed")||authority.authorization?.recoveryFence||JSON.stringify(authority.authorization?.executionComponents)!=='["base"]'||install.state!=="failed"||!install.database_initialized_at||install.production_url||install.last_deployment_at||install.metadata?.baseUpdater?.status==="installed"||exact(install.installation_id)!==claim.installationId||exact(install.release_id)!==claim.releaseId||!projectId||! /^[a-f0-9]{64}$/.test(checksum)||exact(install.release_sha256).toLowerCase()!==checksum)return null;
 if(!["submitting","building"].includes(exact(detail.baseExecutionPhase))||submission?.operationId!==local.id||submission.installationId!==claim.installationId||submission.releaseId!==claim.releaseId||submission.projectId!==projectId||exact(submission.artifactSha256).toLowerCase()!==checksum||!Number.isFinite(startedAt)||Date.now()-startedAt<STALE_MS)return null;
 const previousDeploymentId=exact(submission.previousDeploymentId),candidateId=exact(detail.baseCandidateDeploymentId),mirror=exact(install.vercel_deployment_id);
 if(mirror!==previousDeploymentId&&(!candidateId||mirror!==candidateId))return null;
 return {operationId:local.id,installationId:claim.installationId,releaseId:claim.releaseId,projectId,previousDeploymentId,startedAt,candidateId,componentGroup:"base",initialBase:true};
}
function combinedInterruptedSubmissions(install:any,operationId:string,local:any,claim:any,authority:any):InterruptedSubmission[]|null{
 if(local.action!=="update"||claim.kind!=="system_update"||!authority.authorized_at||authority.finished_at||(authority.reported_phase&&authority.reported_phase!=="failed")||local.detail?.updateDatabaseCompleted!==true||install.state!=="ready"||exact(install.installation_id)!==claim.installationId)return null;
 const scope=authority.authorization?.executionComponents;
 const inventory=authority.authorization?.installedInventorySnapshot;
 const detail=local.detail;
 const planned=detail.updateStagePlanVersion===1;
 if(authority.authorization?.providerTargetReceiptVersion!==1||!inventory?.componentVersions||!Array.isArray(scope)||!scope.length||scope.some((component:unknown)=>!["base","engine-shared","mcp","apex","studio"].includes(exact(component)))||new Set(scope).size!==scope.length)return null;
 const groups=[...(scope.includes("base")?["base"]:[]),...(scope.some((component:string)=>component!=="base")?["engine"]:[])];
 if(!planned&&groups.length!==2)return null;
 if(planned&&(!Array.isArray(detail.components)||JSON.stringify([...detail.components].sort())!==JSON.stringify([...scope].sort())))return null;
 const submissions:InterruptedSubmission[]=[];
 for(const componentGroup of groups){
  const base=componentGroup==="base",prefix=base?"basePatch":"engine";
  const submission=detail[prefix+"Submission"],phase=exact(detail[prefix+"Phase"]);
  const projectId=exact(base?inventory.baseProjectId:inventory.engineProjectId);
  const previousDeploymentId=exact(base?inventory.baseDeploymentId:inventory.engineDeploymentId);
  const candidateId=exact(detail[base?"basePatchDeploymentId":"engineDeploymentId"]);
  const startedAt=Date.parse(exact(submission?.startedAt));
  if(planned&&phase==="not_started"){
   if(!projectId||!previousDeploymentId||submission||candidateId)return null;
   submissions.push({operationId,installationId:claim.installationId,releaseId:claim.releaseId,projectId,previousDeploymentId,startedAt:0,candidateId:"",componentGroup,notStarted:true});
   continue;
  }
  const restored=["promoting","promoted","committed"].includes(phase);
  const staged=planned&&phase==="staged";
  const restoration=local.result?.recovery?.[componentGroup];
  if(!["submitting","building","promoting","promoted","committed",...(planned?["staged"]:[])].includes(phase)||!projectId||!previousDeploymentId||exact(submission?.projectId)!==projectId||exact(submission?.previousDeploymentId)!==previousDeploymentId||exact(submission?.releaseId)!==claim.releaseId||exact(submission?.installationId)!==claim.installationId||!Number.isFinite(startedAt)||Date.now()-startedAt<STALE_MS)return null;
  if(staged&&!candidateId)return null;
  // Explicit reconciliation may independently verify a recorded completed
  // promotion after an operator restored it. A merely requested promotion
  // can still be in flight and is never inferred to be settled.
  const independentlyRestored=planned&&["promoted","committed"].includes(phase);
  // A definitively failed/cancelled candidate cannot complete a pending promotion.
  // READY candidates without a restoration receipt remain uncertain.
  const failedPromotionCandidate=planned&&phase==="promoting"&&authority.reported_phase==="failed"&&Boolean(candidateId);
  if(restored&&(!candidateId||(!independentlyRestored&&!failedPromotionCandidate&&(restoration?.ok!==true||exact(restoration?.restoredDeploymentId)!==previousDeploymentId))))return null;
  submissions.push({operationId,installationId:claim.installationId,releaseId:claim.releaseId,projectId,previousDeploymentId,startedAt,candidateId,componentGroup,restored:restored&&(!failedPromotionCandidate||(restoration?.ok===true&&exact(restoration?.restoredDeploymentId)===previousDeploymentId)),staged});
 }
 return submissions;
}
function samePriorInventory(expected:any,actual:any){
 if(!actual||!expected||actual.base!==true||expected.base!==true||typeof expected.engineHost!=="boolean"||actual.engineHost!==expected.engineHost)return false;
 for(const key of ["baseProjectId","baseDeploymentId",...(expected.engineHost?["engineProjectId","engineDeploymentId"]:[])])if(!expected[key]||actual[key]!==expected[key])return false;
 if(!Array.isArray(expected.addons)||!Array.isArray(actual.addons)||JSON.stringify([...actual.addons].sort())!==JSON.stringify([...expected.addons].sort()))return false;
 const versions=(value:any)=>Object.entries(value||{}).sort(([a],[b])=>a.localeCompare(b));
 const observed={...(actual.componentVersions||{})};
 if(expected.engineHost&&!Object.hasOwn(expected.componentVersions||{},"engine-shared"))delete observed["engine-shared"];
 return JSON.stringify(versions(observed))===JSON.stringify(versions(expected.componentVersions));
}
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
 const replayable=Boolean(committedUpdateForReplay(install,operationId,local,claim,authority));
 const baseSubmission=interruptedInitialBase(install,local,claim,authority);
 const baseReplay=Boolean(committedBaseForReplay(install,local,claim,authority));
 const submission=interruptedUpdateSubmission(install,operationId,local,claim,authority);
 const combinedSubmissions=combinedInterruptedSubmissions(install,operationId,local,claim,authority);
 const lifecycle=completedLifecycleReceipt(local,claim,authority,response.lifecycleReceipt);
 const domainReplay=unreportedDomainRequest(install,local,claim,authority);
 const restorationPlan=manualRestorationPlan(install,local,claim,authority);
 const restorationAvailable=ACTIVE.includes(local.state)&&stale&&leaseStale&&Boolean(restorationPlan);
 const recoverable=ACTIVE.includes(local.state)&&stale&&(terminal||(leaseStale&&!authority.authorization?.recoveryFence&&(!authority.authorized_at||authority.reported_phase==="completed"&&COMPLETED_RELEASE_ACTIONS.includes(local.action)||replayable||baseReplay||Boolean(baseSubmission)||Boolean(submission)||Boolean(combinedSubmissions)||Boolean(lifecycle)||Boolean(domainReplay))));
 return {local,claim,authority,receipt:response.receipt,lifecycle,domainReplay,stale,leaseStale,terminal,recoverable,replayable,baseReplay,baseSubmission,submission,combinedSubmissions,restorationAvailable,restorationPlan};
}
const domainHost=(value:unknown)=>exact(value).trim().toLowerCase().replace(/^https:\/\//,"").replace(/\/$/,"");
const validDomainHost=(value:string)=>value.length<=253&&/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
function unreportedDomainRequest(install:any,local:any,claim:any,authority:any){
 if(local.action!=="lifecycle"||claim.kind!=="lifecycle"||!authority.authorized_at||authority.reported_phase||authority.finished_at||authority.authorization?.lifecycleAction!=="domain"||authority.authorization?.releaseLicense!==false||local.detail?.lifecycleAction!=="domain"||exact(install.installation_id)!==claim.installationId||!install.vercel_project_id||!install.vercel_deployment_id||exact(local.vercel_project_id)!==exact(install.vercel_project_id)||exact(local.vercel_deployment_id)!==exact(install.vercel_deployment_id))return null;
 const options=local.detail?.options;
 if(!options||options.releaseLicense!==false||!["save","verify","adopt"].includes(options.domainAction))return null;
 if(options.domainAction==="save"&&!["generated","vercel","custom"].includes(options.domainMode))return null;
 const domain=domainHost(options.domainName);
 if(!(options.domainAction==="save"&&options.domainMode==="generated")&&!validDomainHost(domain))return null;
 return options;
}
async function verifyDomainAlias(install:any,projectId:string,deploymentId:string,domain:string){
 const alias=await vercelApi(exact(install.auth_user_id),"/v4/aliases/"+encodeURIComponent(domain));
 const aliasProject=exact(alias?.projectId||alias?.project?.id||alias?.deployment?.projectId);
 if(exact(alias?.deploymentId||alias?.deployment?.id)!==deploymentId||(aliasProject&&aliasProject!==projectId))fail("PROVIDER_RECONCILIATION_REQUIRED","The effective address does not route to the exact Base deployment.");
}
async function replayUnreportedDomain(install:any,local:any,claim:any,authority:any,lease:ExecutionLease){
 const options=unreportedDomainRequest(install,local,claim,authority);
 if(!options)fail("PROVIDER_RECEIPT_REQUIRED","The exact requested domain operation is unavailable.");
 const current=await masterRequest("/api/v1/installations/domain?"+new URLSearchParams({installation_id:claim.installationId,license_id:claim.licenseId}).toString(),{method:"GET",cache:"no-store"},"deployer");
 const panel=current?.panel_domain,projectId=exact(install.vercel_project_id),deploymentId=exact(install.vercel_deployment_id);
 const generated=domainHost(panel?.generated_domain),requested=domainHost(options.domainName);
 if(current?.ok!==true||current.installation_id!==claim.installationId||current.license_id!==claim.licenseId||!validDomainHost(generated)||!generated.endsWith(".vercel.app")||exact(panel.project_id)!==projectId||exact(panel.deployment_id)!==deploymentId)fail("PROVIDER_RECEIPT_REQUIRED","The current domain authority does not identify this Base deployment.");
 const mode=options.domainAction==="save"?options.domainMode:options.domainAction==="verify"?"custom":requested===generated?"generated":requested.endsWith(".vercel.app")?"vercel":"custom";
 const selected=mode==="generated"?generated:requested;
 if(!validDomainHost(selected)||(mode==="vercel"&&!selected.endsWith(".vercel.app"))||(mode==="custom"&&selected.endsWith(".vercel.app")))fail("PROVIDER_RECEIPT_REQUIRED","The requested domain mode is invalid.");
 await verifyProductionDeployment(install,projectId,deploymentId);
 let verified=true;
 if(mode==="custom"){
  const domains=await vercelApi(exact(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId)+"/domains");
  const entry=Array.isArray(domains?.domains)?domains.domains.find((item:any)=>domainHost(item?.name)===selected&&!item?.redirect&&!item?.gitBranch&&!item?.customEnvironmentId):null;
  const config=await vercelApi(exact(install.auth_user_id),"/v6/domains/"+encodeURIComponent(selected)+"/config");
  if(!entry||typeof entry.verified!=="boolean"||typeof config?.misconfigured!=="boolean")fail("PROVIDER_RECONCILIATION_REQUIRED","The requested custom domain is not attached with a known routing state.");
  verified=entry.verified===true&&entry.misconfigured!==true&&config.misconfigured===false;
  if(options.domainAction==="adopt"&&!verified)fail("PROVIDER_RECONCILIATION_REQUIRED","An adopted custom domain must be verified.");
 }
 const effective=verified?selected:generated;
 if(mode!=="custom"||!verified)await verifyDomainAlias(install,projectId,deploymentId,effective);
 // No provider mutation: replay the exact requested selection and observed routing.
 // License Manager compares the original stale heartbeat inside its transaction.
 lease.lifecycleAction="domain";
 const recorded=await withExecutionLease(lease,()=>masterRecordInstallationPanelDomain({installation_id:claim.installationId,license_id:claim.licenseId,expectedHeartbeatAt:new Date(authority.heartbeat_at).toISOString(),panel_domain:{mode,domain_name:mode==="generated"?null:selected,verified,effective_url:"https://"+effective}}));
 const receipt={operationId:local.id,installationId:claim.installationId,licenseId:claim.licenseId,action:"domain",panelDomain:recorded?.panel_domain};
 if(recorded?.ok!==true||recorded.operationId!==local.id||!receipt.panelDomain)fail("PROVIDER_RECEIPT_REQUIRED","License Manager did not confirm the recovered domain receipt.");
 await verifyCompletedLifecycle(install,local,claim,receipt);
}
function completedLifecycleReceipt(local:any,claim:any,authority:any,receipt:any){
 if(local.action!=="lifecycle"||claim.kind!=="lifecycle"||!authority.authorized_at||authority.reported_phase!=="completed"||authority.authorization?.releaseLicense!==false||!receipt)return null;
 const action=authority.authorization.lifecycleAction;
 if(!["domain","undeploy","uninstall"].includes(action)||local.detail?.lifecycleAction!==action||receipt.action!==action||receipt.operationId!==local.id||receipt.installationId!==claim.installationId||receipt.licenseId!==claim.licenseId)return null;
 if(action!=="domain"&&(!receipt.jobId||receipt.jobId!==local.detail?.jobId||receipt.releaseLicense!==false||receipt.activationStatus!=="active"||!local.detail?.options||["removeDatabase","removeStorage","releaseLicense"].some(key=>local.detail.options[key]!==false)))return null;
 return receipt;
}
async function verifyCompletedLifecycle(install:any,local:any,claim:any,receipt:any){
 if(exact(install.installation_id)!==claim.installationId)fail("PROVIDER_RECEIPT_REQUIRED","The completed lifecycle installation identity has changed.");
 if(receipt.action!=="domain"){
  const {data:job,error}=await licenseDb().from("orbitfs_lifecycle_jobs").select("*").eq("id",receipt.jobId).eq("installation_id",install.id).eq("auth_user_id",install.auth_user_id).maybeSingle();
  if(error)throw error;
  if(!job||job.action!==receipt.action||job.status!=="completed"||exact(job.result?.jobId)!==receipt.jobId||job.plan?.installationId!==claim.installationId||exact(job.plan?.resources?.panel?.projectId)!==exact(local.vercel_project_id)||exact(job.plan?.resources?.database?.projectRef)!==exact(local.detail?.databaseProjectRef))fail("PROVIDER_RECEIPT_REQUIRED","The exact completed data-preserving lifecycle job is unavailable.");
  await verifyPreservedLifecycleRecovery(install,job,claim.licenseId);
  return;
 }
 const panel=receipt.panelDomain,options=local.detail?.options||{};
 const host=(value:unknown)=>exact(value).trim().toLowerCase().replace(/^https:\/\//,"").replace(/\/$/,"");
 const validHost=(value:string)=>value.length<=253&&/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(value);
 if(!panel||!["generated","vercel","custom"].includes(panel.mode)||typeof panel.verified!=="boolean"||!["save","verify","adopt"].includes(options.domainAction)||exact(panel.project_id)!==exact(install.vercel_project_id)||exact(panel.deployment_id)!==exact(install.vercel_deployment_id))fail("PROVIDER_RECEIPT_REQUIRED","The domain receipt does not identify the registered production deployment.");
 const selected=panel.mode==="generated"?host(panel.generated_domain):host(panel.domain_name);
 if(!validHost(selected)||(options.domainAction==="save"&&(options.domainMode!==panel.mode||(panel.mode!=="generated"&&host(options.domainName)!==selected)))||(options.domainAction!=="save"&&host(options.domainName)!==selected)||(options.domainAction==="verify"&&panel.mode!=="custom"))fail("PROVIDER_RECEIPT_REQUIRED","The domain receipt differs from the requested selection.");
 const current=await masterRequest("/api/v1/installations/domain?"+new URLSearchParams({installation_id:claim.installationId,license_id:claim.licenseId}).toString(),{method:"GET",cache:"no-store"},"deployer");
 if(current?.ok!==true||current.installation_id!==claim.installationId||current.license_id!==claim.licenseId||["mode","domain_name","verified","effective_url","generated_domain","project_id","deployment_id","updated_at"].some(key=>current.panel_domain?.[key]!==panel[key]))fail("PROVIDER_RECEIPT_REQUIRED","The current domain authority differs from the exact recorded receipt.");
 await verifyProductionDeployment(install,exact(panel.project_id),exact(panel.deployment_id));
 const effective=panel.verified?selected:host(panel.generated_domain);
 if(!validHost(effective)||panel.effective_url!=="https://"+effective)fail("PROVIDER_RECEIPT_REQUIRED","The recorded effective domain is invalid.");
 if(panel.mode==="custom"&&panel.verified){
  const domains=await vercelApi(exact(install.auth_user_id),"/v9/projects/"+encodeURIComponent(panel.project_id)+"/domains");
  const entry=Array.isArray(domains?.domains)?domains.domains.find((item:any)=>host(item?.name)===selected&&!item?.redirect&&!item?.gitBranch&&!item?.customEnvironmentId):null;
  const config=await vercelApi(exact(install.auth_user_id),"/v6/domains/"+encodeURIComponent(selected)+"/config");
  if(entry?.verified!==true||entry?.misconfigured===true||config?.misconfigured!==false)fail("PROVIDER_RECONCILIATION_REQUIRED","Custom domain routing is not verified.");
 }else{
  const alias=await vercelApi(exact(install.auth_user_id),"/v4/aliases/"+encodeURIComponent(effective));
  const aliasProject=exact(alias?.projectId||alias?.project?.id||alias?.deployment?.projectId);
  if(exact(alias?.deploymentId||alias?.deployment?.id)!==exact(panel.deployment_id)||(aliasProject&&aliasProject!==exact(panel.project_id)))fail("PROVIDER_RECONCILIATION_REQUIRED","The effective address does not route to the exact Base deployment.");
 }
 if(!install.updated_at)fail("PROVIDER_RECEIPT_REQUIRED","The installation snapshot cannot be compared.");
 // Update only the mirror, never provider state. Compare the full snapshot's
 // revision so a concurrent installation change cannot be overwritten.
 const stamp=new Date().toISOString();
 const {data,error}=await licenseDb().from("orbitfs_installations").update({metadata:{...(install.metadata||{}),baseDomain:{authority:"license-manager",mode:panel.mode,domainName:panel.domain_name||null,verified:panel.verified,effectiveUrl:panel.effective_url,updatedAt:panel.updated_at,cachedAt:stamp}},production_url:panel.effective_url,updated_at:stamp}).eq("id",install.id).eq("auth_user_id",install.auth_user_id).eq("installation_id",claim.installationId).eq("vercel_project_id",panel.project_id).eq("vercel_deployment_id",panel.deployment_id).eq("updated_at",install.updated_at).select().maybeSingle();
 if(error)throw error;
 if(!data)fail("OPERATION_STATE_CHANGED","Installation changed while reconciling the domain receipt.");
}
async function verifyProductionDeployment(install:any,projectId:string,deploymentId:string){
 if(!projectId||!deploymentId)fail("PROVIDER_RECEIPT_REQUIRED","Exact project and deployment identities are required.");
 const deployment=await vercelApi(exact(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(deploymentId));
 const project=await vercelApi(exact(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId));
 if(exact(deployment?.projectId)!==projectId||exact(deployment?.id||deployment?.uid)!==deploymentId||exact(deployment?.readyState||deployment?.state).toUpperCase()!=="READY"||exact(project?.id)!==projectId||exact(project?.targets?.production?.id||project?.targets?.production?.uid)!==deploymentId)fail("PROVIDER_RECONCILIATION_REQUIRED","The exact recorded deployment is not confirmed as the current production target.");
}
async function verifyInterruptedCandidate(install:any,submission:InterruptedSubmission){
 if(submission.notStarted){
  await verifyProductionDeployment(install,submission.projectId,submission.previousDeploymentId);
  return {projectId:submission.projectId,deploymentId:"",previousDeploymentId:submission.previousDeploymentId,providerState:"not_started",componentGroup:submission.componentGroup};
 }
 const matches=(candidate:any)=>exact(candidate?.projectId)===submission.projectId&&exact(candidate?.target)==="production"&&exact(candidate?.meta?.orbitfsOperationId)===submission.operationId&&exact(candidate?.meta?.orbitfsInstallationId)===submission.installationId&&exact(candidate?.meta?.orbitfsReleaseId)===submission.releaseId&&(!submission.initialBase||candidate?.meta?.orbitfsAction==="deploy");
 let candidateId=submission.candidateId;
 if(!candidateId){
  const query=new URLSearchParams({projectId:submission.projectId,limit:"100",since:String(Math.max(0,submission.startedAt-60_000))});
  const page=await vercelApi(exact(install.auth_user_id),"/v6/deployments?"+query.toString());
  if(!Array.isArray(page?.deployments)||page?.pagination?.next)fail("PROVIDER_RECONCILIATION_REQUIRED","The provider candidate search is incomplete; ownership remains active.");
  const matching=page.deployments.filter(matches);
  if(matching.length!==1)fail("PROVIDER_RECONCILIATION_REQUIRED","Exactly one matching provider candidate is required.");
  candidateId=exact(matching[0]?.uid||matching[0]?.id);
 }
 if(!candidateId||candidateId===submission.previousDeploymentId)fail("PROVIDER_RECONCILIATION_REQUIRED","The candidate identity cannot be verified.");
 const candidate=await vercelApi(exact(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(candidateId));
 const providerState=exact(candidate?.readyState||candidate?.state).toUpperCase();
 if(exact(candidate?.id||candidate?.uid)!==candidateId||!matches(candidate)||!((submission.restored||submission.staged)?["READY","ERROR","CANCELED","CANCELLED"]:["ERROR","CANCELED","CANCELLED"]).includes(providerState))fail("PROVIDER_RECONCILIATION_REQUIRED","The exact candidate has not reached a confirmed failed terminal state. Ownership remains active.");
 if(submission.initialBase){
  const project=await vercelApi(exact(install.auth_user_id),"/v9/projects/"+encodeURIComponent(submission.projectId));
  if(exact(project?.id)!==submission.projectId||!project?.targets||typeof project.targets!=="object"||Array.isArray(project.targets)||project.targets.production!=null)fail("PROVIDER_RECONCILIATION_REQUIRED","The failed initial Base project has an unknown or existing production target.");
  if(submission.previousDeploymentId){
   const previous=await vercelApi(exact(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(submission.previousDeploymentId));
   if(exact(previous?.id||previous?.uid)!==submission.previousDeploymentId||exact(previous?.projectId)!==submission.projectId||!["ERROR","CANCELED","CANCELLED"].includes(exact(previous?.readyState||previous?.state).toUpperCase()))fail("PROVIDER_RECONCILIATION_REQUIRED","The previous initial Base attempt is not a verified failed candidate.");
  }
 }else await verifyProductionDeployment(install,submission.projectId,submission.previousDeploymentId);
 return {projectId:submission.projectId,deploymentId:candidateId,previousDeploymentId:submission.previousDeploymentId,providerState,componentGroup:submission.componentGroup};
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
 if(authority.authorization?.providerTargetReceiptVersion===1){
  const inventory=authority.authorization.installedInventorySnapshot;
  const groups=[...(scope.includes("base")?["base"]:[]),...(scope.some((component:string)=>component!=="base")?["engine"]:[])];
  const reportedTargets=receipt.provider_targets;
  if(!inventory||!reportedTargets||typeof reportedTargets!=="object"||Array.isArray(reportedTargets)||Object.keys(reportedTargets).length!==groups.length||groups.some((group,index)=>exact(reportedTargets[group]?.projectId)!==targets[index].projectId||exact(reportedTargets[group]?.deploymentId)!==targets[index].deploymentId||targets[index].projectId!==exact(group==="base"?inventory.baseProjectId:inventory.engineProjectId)||targets[index].deploymentId===exact(group==="base"?inventory.baseDeploymentId:inventory.engineDeploymentId)))fail("PROVIDER_RECEIPT_REQUIRED","The full provider target receipt differs from the exact authorized inventory.");
 }
 const predecessors=authority.authorization?.rollbackTargetSnapshot;
 if(rollback&&predecessors){
  const groups=[...(scope.includes("base")?["base"]:[]),...(scope.some((component:string)=>component!=="base")?["engine"]:[])];
  if(Object.keys(predecessors).length!==groups.length||groups.some((group,index)=>exact(predecessors[group]?.projectId)!==targets[index].projectId||exact(predecessors[group]?.deploymentId)!==targets[index].deploymentId))fail("PROVIDER_RECEIPT_REQUIRED","The rollback result differs from its exact authorized predecessor.");
 }
 const versions=authority.authorization?.targetComponentVersions;
 if(versions&&scope.some((component:string)=>receipt.components?.[component]?.version!==versions[component]||receipt.components?.[component]?.status!=="installed"))fail("PROVIDER_RECEIPT_REQUIRED","The completed component versions differ from their authorization.");
 return targets;
}
async function replayCommittedUpdate(install:any,operationId:string,local:any,claim:any,authority:any,lease:ExecutionLease){
 const update=committedUpdateForReplay(install,operationId,local,claim,authority);
 if(!update)fail("PROVIDER_RECEIPT_REQUIRED","A new-format committed Update receipt is required.");
 const rollback=local.action==="update_rollback";
 const scope=authority.authorization?.executionComponents;
 const versions=rollback?update.restoredComponentVersions:update.componentVersions;
 if(!Array.isArray(scope)||!scope.length||!versions||scope.some((component:string)=>!exact(versions[component])))fail("PROVIDER_RECEIPT_REQUIRED","Committed component versions are missing.");
 const componentState=Object.fromEntries(scope.map((component:string)=>[component,{version:exact(versions[component]),status:"installed"}]));
 const base=scope.includes("base"),engine=scope.some((component:string)=>component!=="base");
 const baseId=base?exact(rollback?update.restoredBaseDeploymentId:update.basePatchDeploymentId):null;
 const engineId=engine?exact(rollback?update.restoredEngineDeploymentId:update.engineDeploymentId):null;
 const projectId=base?exact(install.vercel_project_id):exact(install.metadata?.updaterConnection?.engineProjectId);
 const deploymentId=base?baseId:engineId;
 const providerTargets={...(base?{base:{projectId:exact(install.vercel_project_id),deploymentId:baseId}}:{}),...(engine?{engine:{projectId:exact(install.metadata?.updaterConnection?.engineProjectId),deploymentId:engineId}}:{})};
 const receipt={phase:"completed",action:rollback?"rollback":"update",release_id:claim.releaseId,project_id:projectId,deployment_id:deploymentId,components:componentState,provider_targets:providerTargets};
 const targets=completedUpdateTargets(install,operationId,local,claim,authority,receipt);
 for(const target of targets)await verifyProductionDeployment(install,target.projectId,target.deploymentId);
 const readyAt=new Date(rollback?update.rolledBackAt:update.appliedAt);
 const deploymentUrl=base?exact(install.deployment_url):exact(install.metadata?.updaterConnection?.engineHostUrl);
 if(!Number.isFinite(readyAt.getTime())||!deploymentUrl||!exact(update.version)||!exact(update.channel)||!exact(install.release_version))fail("PROVIDER_RECEIPT_REQUIRED","Committed Update release metadata is incomplete.");
 const history={id:operationId,installation_id:install.id,auth_user_id:install.auth_user_id,release_version:exact(update.version),release_id:exact(claim.releaseId),release_sha256:exact(update.sha256),source_commit:exact(update.sourceCommit)||null,vercel_deployment_id:deploymentId,panel_deployment_id:baseId,engine_deployment_id:engineId,deployment_url:deploymentUrl,action:receipt.action,release_type:"update",components:scope,status:"ready",ready_at:readyAt.toISOString()};
 // Deterministic history identity makes recovery safe even if the original
 // INSERT committed but its response was lost. Never overwrite existing history.
 const historyWrite=await licenseDb().from("orbitfs_installation_releases").upsert(history,{onConflict:"id",ignoreDuplicates:true});
 if(historyWrite.error)throw historyWrite.error;
 const {data:saved,error}=await licenseDb().from("orbitfs_installation_releases").select("*").eq("id",operationId).eq("installation_id",install.id).eq("auth_user_id",install.auth_user_id).maybeSingle();
 if(error)throw error;
 if(!saved||Object.entries(history).some(([key,value])=>key==="components"?JSON.stringify([...(Array.isArray(saved[key])?saved[key]:[])].sort())!==JSON.stringify([...scope].sort()):key==="ready_at"?new Date(saved[key]).getTime()!==readyAt.getTime():exact(saved[key])!==exact(value)))fail("PROVIDER_RECEIPT_REQUIRED","The existing operation history does not match the committed Update.");
 const input={action:receipt.action,...(rollback?{rollbackScope:"update"}:{}),phase:"completed",releaseId:claim.releaseId,installationId:claim.installationId,userRef:install.auth_user_id,licenseId:claim.licenseId,channel:exact(update.channel),baseVersion:exact(install.release_version),productVersion:exact(install.release_version),previousVersion:rollback?exact(update.version):exact(install.release_version),deploymentId,deploymentUrl,projectId,projectName:base?install.vercel_project_name:install.metadata?.updaterConnection?.engineProjectName,componentState,components:componentState,providerTargets};
 await withExecutionLease(lease,()=>masterExecuteDeployment(input));
 return receipt;
}
async function replayCommittedBase(install:any,local:any,claim:any,authority:any,lease:ExecutionLease){
 const saved=committedBaseForReplay(install,local,claim,authority);
 if(!saved)fail("PROVIDER_RECEIPT_REQUIRED","The committed Base receipt identity is incomplete.");
 const projectId=saved.baseProjectId,deploymentId=saved.deploymentId;
 await verifyProductionDeployment(install,projectId,deploymentId);
 const candidate=await vercelApi(exact(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(deploymentId));
 if(exact(candidate?.id||candidate?.uid)!==deploymentId||exact(candidate?.projectId)!==projectId||exact(candidate?.target)!=="production"||exact(candidate?.readyState||candidate?.state).toUpperCase()!=="READY"||candidate?.meta?.orbitfsOperationId!==local.id||candidate?.meta?.orbitfsInstallationId!==claim.installationId||candidate?.meta?.orbitfsReleaseId!==claim.releaseId||candidate?.meta?.orbitfsAction!==local.action)fail("PROVIDER_RECEIPT_REQUIRED","The committed Base candidate is not from this operation.");
 const history={id:local.id,installation_id:install.id,auth_user_id:install.auth_user_id,release_version:install.release_version,release_id:claim.releaseId,release_sha256:install.release_sha256,source_commit:install.release_source_commit||null,vercel_deployment_id:deploymentId,deployment_url:install.deployment_url,action:local.action,status:"ready",ready_at:new Date(saved.registeredAt).toISOString()};
 const written=await licenseDb().from("orbitfs_installation_releases").upsert(history,{onConflict:"id",ignoreDuplicates:true});
 if(written.error)throw written.error;
 const {data:record,error}=await licenseDb().from("orbitfs_installation_releases").select("*").eq("id",local.id).eq("installation_id",install.id).eq("auth_user_id",install.auth_user_id).maybeSingle();
 if(error)throw error;
 if(!record||Object.entries(history).some(([key,value])=>key==="ready_at"?Date.parse(record[key])!==Date.parse(String(value)):exact(record[key])!==exact(value)))fail("PROVIDER_RECEIPT_REQUIRED","The Base operation history differs from the committed deployment.");
 await withExecutionLease(lease,()=>masterExecuteDeployment({action:local.action,phase:"completed",releaseId:claim.releaseId,installationId:claim.installationId,userRef:install.auth_user_id,licenseId:claim.licenseId,channel:install.release_channel,productVersion:install.release_version,previousVersion:saved.previousVersion||null,deploymentId,deploymentUrl:install.deployment_url,projectId,projectName:install.vercel_project_name}));
 return deploymentId;
}
export async function reconcileOperation(install:any,operationId:string){
 const state=await inspectOperationRecovery(install,operationId);
 const {local,claim,authority,receipt}=state;
 if(!ACTIVE.includes(local.state))return {operation:local,replayed:true};
 if(!state.recoverable){
  if(!state.stale||!state.leaseStale){const next=Math.max(Date.parse(local.heartbeat_at||local.updated_at),Date.parse(authority.heartbeat_at))+STALE_MS;fail("OPERATION_RECOVERY_GRACE_PERIOD","Recovery cannot take ownership until both execution heartbeats expire. Earliest recovery check: "+(Number.isFinite(next)?new Date(next).toISOString():"unknown")+". No new deployment was started.");}
  if(state.restorationAvailable)fail("OPERATION_RESTORATION_REQUIRED","The build reached promotion but no completed receipt exists. Use Restore previous production to verify or restore the exact previous target. No rebuild or database reset is needed.");
  fail("PROVIDER_RECONCILIATION_REQUIRED","No safe terminal provider receipt was found. Ownership remains retained; the operation needs provider verification.");
 }
 let outcome=String(authority.outcome||"");
 let recoveredCandidate:Awaited<ReturnType<typeof verifyInterruptedCandidate>>|null=null;
 let recoveredCandidates:Array<Awaited<ReturnType<typeof verifyInterruptedCandidate>>>|null=null;
 if(!state.terminal){
  const lease:ExecutionLease={operationId,installationId:claim.installationId,licenseId:claim.licenseId,...(authorityVersion()==='v2'?{customerExternalId:await customerNumber(String(install.auth_user_id))}:{}),releaseId:claim.releaseId,kind:claim.kind,lifecycleAction:authority.authorization?.lifecycleAction,acquisitionAttempted:true,acquired:true,authorized:Boolean(authority.authorized_at),reported:authority.reported_phase==="completed",notApplicable:false};
  if(!authority.authorized_at){
   // Provider execution was never authorized. The local and remote heartbeats
   // are stale, and finish still verifies ownership transactionally.
   await finishExecutionLease(lease,"failed",{providerSettled:true,providerState:"not_started"},new Date(authority.heartbeat_at).toISOString());
   outcome="failed";
  }else if(state.domainReplay){
   await replayUnreportedDomain(install,local,claim,authority,lease);
   await finishExecutionLease(lease,"completed",{providerSettled:true,providerState:"lifecycle_verified"});
   outcome="completed";
  }else if(state.lifecycle){
   await verifyCompletedLifecycle(install,local,claim,state.lifecycle);
   await finishExecutionLease(lease,"completed",{providerSettled:true,providerState:"lifecycle_verified"},new Date(authority.heartbeat_at).toISOString());
   outcome="completed";
  }else if(state.baseReplay){
   const deploymentId=await replayCommittedBase(install,local,claim,authority,lease);
   await finishExecutionLease(lease,"completed",{providerSettled:true,providerState:"READY",deploymentId});
   outcome="completed";
  }else if(state.baseSubmission){
   if(authority.reported_phase==="failed"&&(!receipt||receipt.phase!=="failed"||receipt.action!=="deploy"||exact(receipt.release_id)!==exact(claim.releaseId)))fail("PROVIDER_RECEIPT_REQUIRED","The authoritative failure receipt does not match this Base install.");
   recoveredCandidate=await verifyInterruptedCandidate(install,state.baseSubmission);
   await finishExecutionLease(lease,"failed",{providerSettled:true,providerState:"initial_base_candidate_failed",deploymentId:recoveredCandidate.deploymentId},new Date(authority.heartbeat_at).toISOString());
   outcome="failed";
  }else if(state.combinedSubmissions&&!state.replayable){
   if(authority.reported_phase==="failed"&&(!receipt||receipt.phase!=="failed"||receipt.action!=="update"||exact(receipt.release_id)!==exact(claim.releaseId)))fail("PROVIDER_RECEIPT_REQUIRED","The authoritative failure receipt does not match the combined operation.");
   recoveredCandidates=[];
   for(const submission of state.combinedSubmissions)recoveredCandidates.push(await verifyInterruptedCandidate(install,submission));
   // Provider targets alone are insufficient: the Engine customer database
   // source inventory, installed add-ons and versions must also be restored.
   if(!samePriorInventory(authority.authorization.installedInventorySnapshot,await verifiedInstalledInventory(install)))fail("PROVIDER_RECONCILIATION_REQUIRED","The complete prior provider and installed component inventory has not been restored.");
   await finishExecutionLease(lease,"failed",{providerSettled:true,providerState:recoveredCandidates.length>1?"combined_prior_targets_ready":"staged_prior_target_ready",deploymentId:recoveredCandidates.find(candidate=>candidate.deploymentId)?.deploymentId||undefined},new Date(authority.heartbeat_at).toISOString());
   outcome="failed";
  }else if(state.submission&&!state.replayable){
   // No provider mutation, new deployment, promotion or database reversal.
   // The authority heartbeat must still be the same when finishing the lease.
   if(authority.reported_phase==="failed"&&(!receipt||receipt.phase!=="failed"||receipt.action!=="update"||exact(receipt.release_id)!==exact(claim.releaseId)))fail("PROVIDER_RECEIPT_REQUIRED","The authoritative failure receipt does not match the exact operation.");
   recoveredCandidate=await verifyInterruptedCandidate(install,state.submission);
   await finishExecutionLease(lease,"failed",{providerSettled:true,providerState:"candidate_failed_prior_ready",deploymentId:recoveredCandidate.deploymentId},new Date(authority.heartbeat_at).toISOString());
   outcome="failed";
  }else if(state.replayable){
   const replayed=await replayCommittedUpdate(install,operationId,local,claim,authority,lease);
   // Recording the exact terminal receipt renews the authoritative heartbeat.
   // The receipt is immutable and binds this operation; finish the same owner.
   await finishExecutionLease(lease,"completed",{providerSettled:true,providerState:"READY",deploymentId:exact(replayed.deployment_id)});
   outcome="completed";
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
 // No provider mutation, deployment or migration is triggered here. A committed Update may replay its exact receipt.
 const {data:operation,error}=await licenseDb().from("orbitfs_deployment_operations").update({state:outcome==="completed"?"completed":"failed",completed_at:new Date().toISOString(),updated_at:new Date().toISOString(),error_code:outcome==="completed"?null:"OPERATION_RECONCILED",error_detail:outcome==="completed"?null:"Authoritative terminal outcome: "+outcome,result:{...(local.result||{}),...(local.action==="lifecycle"&&local.detail?.jobId?{jobId:local.detail.jobId}:{}),authorityOperationId:operationId,authorityOutcome:outcome,providerReconciliationRequired:false,...(recoveredCandidate?{recoveredCandidate}:{}),...(recoveredCandidates?{recoveredCandidates}:{}),reconciledAt:new Date().toISOString()}}).eq("id",operationId).eq("installation_id",install.id).eq("auth_user_id",install.auth_user_id).in("state",ACTIVE).eq("heartbeat_at",local.heartbeat_at).select().maybeSingle();
 if(error)throw error;
 if(!operation)fail("OPERATION_STATE_CHANGED","Operation changed during reconciliation. Refresh before retrying.");
 return {operation,replayed:false};
}


type RestorationTarget={projectId:string;previousDeploymentId:string;candidateDeploymentId:string};
function manualRestorationPlan(install:any,local:any,claim:any,authority:any):Record<string,RestorationTarget>|null{
 const detail=local.detail,auth=authority.authorization,inventory=auth?.installedInventorySnapshot,scope=auth?.executionComponents;
 if(local.action!=="update"||claim.kind!=="system_update"||!authority.authorized_at||authority.finished_at||(authority.reported_phase&&authority.reported_phase!=="failed")||auth?.providerTargetReceiptVersion!==1||!inventory?.componentVersions||detail?.updateStagePlanVersion!==1||detail.updateDatabaseCompleted!==true||install.state!=="ready"||exact(install.installation_id)!==claim.installationId||install.metadata?.appliedUpdate?.operationId===local.id||!Array.isArray(scope)||!scope.length||scope.some((c:unknown)=>!["base","engine-shared","mcp","apex","studio"].includes(exact(c)))||new Set(scope).size!==scope.length||!Array.isArray(detail.components)||JSON.stringify([...detail.components].sort())!==JSON.stringify([...scope].sort()))return null;
 const groups=[...(scope.includes("base")?["base"]:[]),...(scope.some((c:string)=>c!=="base")?["engine"]:[])];
 const plan:Record<string,RestorationTarget>={};
 let promoted=false;
 for(const group of groups){
  const prefix=group==="base"?"basePatch":"engine";
  const phase=exact(detail[prefix+"Phase"]),submission=detail[prefix+"Submission"];
  const projectId=exact(inventory[group+"ProjectId"]),previousDeploymentId=exact(inventory[group+"DeploymentId"]),candidateDeploymentId=exact(detail[group==="base"?"basePatchDeploymentId":"engineDeploymentId"]);
  if(!["staged","promoting","promoted","committed"].includes(phase)||!projectId||!previousDeploymentId||!candidateDeploymentId||candidateDeploymentId===previousDeploymentId||exact(submission?.projectId)!==projectId||exact(submission?.previousDeploymentId)!==previousDeploymentId||exact(submission?.installationId)!==claim.installationId||exact(submission?.releaseId)!==claim.releaseId||!(Date.now()-Date.parse(exact(submission?.startedAt))>STALE_MS))return null;
  if(phase!=="staged")promoted=true;
  plan[group]={projectId,previousDeploymentId,candidateDeploymentId};
 }
 return promoted?plan:null;
}
/** Explicit customer-confirmed restoration; no new builds, migrations or resource deletion. */
export async function restoreInterruptedUpdate(install:any,operationId:string,confirmedPlan?:unknown){
 const state=await inspectOperationRecovery(install,operationId);
 const {local,claim,authority,restorationPlan:plan}=state;
 if(!state.restorationAvailable||!plan)fail("PROVIDER_RECONCILIATION_REQUIRED","No exact stale partial promotion is available for manual restoration.");
 const canonical=(value:any):unknown=>Array.isArray(value)?value.map(canonical):value&&typeof value==="object"?Object.fromEntries(Object.entries(value).sort(([a],[b])=>a.localeCompare(b)).map(([key,item])=>[key,canonical(item)])):value;
 if(confirmedPlan!==undefined&&JSON.stringify(canonical(confirmedPlan))!==JSON.stringify(canonical(plan)))fail("RECOVERY_PLAN_INVALID","The recovery plan changed. Review and confirm the exact new plan.");
 // Verify every candidate, predecessor and inventory checkpoint before claiming
 // or changing any customer infrastructure. The executor rechecks after fencing.
 const prepared=await prepareManualUpdateRestoration(install,plan,authority,local);
 const lease:ExecutionLease={operationId,installationId:claim.installationId,licenseId:claim.licenseId,...(authorityVersion()==='v2'?{customerExternalId:await customerNumber(String(install.auth_user_id))}:{}),releaseId:claim.releaseId,kind:claim.kind,lifecycleAction:authority.authorization?.lifecycleAction,acquisitionAttempted:true,acquired:true,authorized:true,reported:false,notApplicable:false,providerMutationAttempted:true,recoveryToken:randomUUID(),executionComponents:authority.authorization.executionComponents};
 await claimManualRestoration(lease,plan,new Date(authority.heartbeat_at).toISOString());
 const claimedAt=new Date().toISOString();
 const {data:claimed,error:claimError}=await licenseDb().from("orbitfs_deployment_operations").update({detail:{...local.detail,manualRecoveryClaimed:true},heartbeat_at:claimedAt,updated_at:claimedAt}).eq("id",operationId).eq("installation_id",install.id).eq("auth_user_id",install.auth_user_id).in("state",ACTIVE).eq("heartbeat_at",local.heartbeat_at).select().maybeSingle();
 if(claimError)throw claimError;
 if(!claimed)fail("OPERATION_STATE_CHANGED","The local operation changed during recovery claim; no provider mutation was performed.");
 await withExecutionLease(lease,()=>prepared.restore());
 if(!samePriorInventory(authority.authorization.installedInventorySnapshot,await verifiedInstalledInventory(install)))fail("PROVIDER_RECONCILIATION_REQUIRED","Restoration has not verified the entire prior inventory; ownership remains fenced.");
 await finishExecutionLease(lease,"failed",{providerSettled:true,providerState:"manual_restoration_verified"});
 const stamp=new Date().toISOString();
 const {data:operation,error}=await licenseDb().from("orbitfs_deployment_operations").update({state:"failed",completed_at:stamp,updated_at:stamp,error_code:"OPERATION_RESTORED",error_detail:"Prior production restored and verified; no database migrations were reversed.",result:{...(local.result||{}),authorityOperationId:operationId,authorityOutcome:"failed",providerReconciliationRequired:false,manualRestoration:plan,reconciledAt:stamp}}).eq("id",operationId).eq("installation_id",install.id).eq("auth_user_id",install.auth_user_id).in("state",ACTIVE).eq("heartbeat_at",claimedAt).select().maybeSingle();
 if(error)throw error;
 if(!operation)fail("OPERATION_STATE_CHANGED","Restoration is authoritative; reconcile the local terminal record.");
 return {operation,replayed:false};
}
