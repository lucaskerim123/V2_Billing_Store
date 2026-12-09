// Diagnostic projection only. Never use a diagnostic classification to authorize
// mutations, retries, or release an operation lease.
const registry=Object.freeze({
 "OFS-1101":["Connection credentials rejected","Reconnect the provider or contact support if the connection configuration is invalid.","reconnect_required"],
 "OFS-2101":["Database schema rejected","The approved schema or migration needs review before another attempt.","review_required"],
 "OFS-2102":["Existing OrbitFS database detected","Choose the verified database update or explicitly confirmed fresh installation flow.","database_choice_required"],
 "OFS-2103":["Database initialization or verification failed","Inspect the recorded database checkpoint before choosing recovery.","review_required"],
 "OFS-3101":["Vercel Node.js configuration rejected","The Deployer configuration requires correction. Preserve the initialized database.","review_required"],
 "OFS-3102":["Vercel project configuration rejected","Review the project settings and recorded provider outcome before retrying.","review_required"],
 "OFS-4101":["Provider build failed","Inspect the build result and recover the existing deployment; do not reset the database.","review_required"],
 "OFS-5101":["Base runtime registration failed","Verify the deployed runtime and setup registration endpoint.","review_required"],
 "OFS-6101":["Compatible Engine Update unavailable","Check the published release and installed component inventory.","review_required"],
 "OFS-6102":["Engine registration failed","Verify the registered Engine connection and authority API.","review_required"],
 "OFS-6103":["Engine operation already active","Inspect the current Engine operation before starting another.","operation_active"],
 "OFS-6104":["Shared Engine authorization mapping missing","Review the authoritative component mapping.","review_required"],
 "OFS-6105":["Update scope rejected","Review the installed and authorized component scope.","review_required"],
 "OFS-7101":["Operation requires reconciliation","Verify the recorded provider outcome before starting another operation.","reconciliation_required"],
 "OFS-7102":["Installation operation already active","Follow the existing operation's progress.","operation_active"],
 "OFS-8001":["Execution authorization rejected","Review licence eligibility and authoritative operation controls.","review_required"],
 "OFS-9001":["Execution could not complete","Review this incident with support before retrying.","review_required"]
});
const safeCode=value=>{const s=String(value??"");return /^(?:[A-Z][A-Z0-9_]{0,79}|[0-9A-Z]{5})$/.test(s)?s:"UNCLASSIFIED_ERROR";};
const safeId=value=>{const s=String(value??"");return /^[A-Za-z0-9_-]{1,200}$/.test(s)?s:null;};
const safeDate=value=>typeof value==="string"&&Number.isFinite(Date.parse(value))?value:null;
const safeCount=value=>Number.isSafeInteger(value)&&value>=0?value:null;
const safeStatus=value=>Number.isInteger(value)&&value>=100&&value<=599?value:null;
const phases=new Set(["requested","authorising","validated","deploying","migrating","verifying","promoting","completed","failed"]);
const actions=new Set(["initialize","deploy","redeploy","rollback","base_update","update","update_rollback","lifecycle"]);
const recoveries=new Set(["reconnect_required","review_required","database_choice_required","operation_active","reconciliation_required"]);
function classify(code,message,action){
 if(/nodeVersion/i.test(message)&&/Invalid request|additional property/i.test(message))return "OFS-3101";
 if(code==="BASE_DATABASE_ALREADY_INITIALIZED"||/Existing OrbitFS schema detected/i.test(message))return "OFS-2102";
 if(code==="42601"||/\b42601\b/.test(message))return "OFS-2101";
 if(/invalid.client.secret|invalid_client/i.test(message))return "OFS-1101";
 if(code==="VERCEL_PROJECT_CREATE_REJECTED")return "OFS-3102";
 if(/BUILD_UTILS_SPAWN_1|VERCEL_DEPLOYMENT_FAILED/.test(code)||/BUILD_UTILS_SPAWN_1|build failed|Vercel deployment failed/i.test(message))return "OFS-4101";
 if(/BASE_SETUP_ROUTE_(?:REGISTRATION_FAILED|UNAVAILABLE)/.test(code)||/setup registration/i.test(message))return "OFS-5101";
 if(/no published Engine-backed Update/i.test(message))return "OFS-6101";
 if(/Engine registration/i.test(message))return "OFS-6102";
 if(/Shared Engine deployment already in progress/i.test(message))return "OFS-6103";
 if(/engine-shared.*(?:mapping|authorization)/i.test(message))return "OFS-6104";
 if(/UPDATE_(?:COMPONENT|SCOPE)|COMPONENT_SCOPE/.test(code))return "OFS-6105";
 if(/RECONCILIATION_REQUIRED|RECEIPT_REQUIRED/.test(code))return "OFS-7101";
 if(code==="OPERATION_IN_PROGRESS")return "OFS-7102";
 if(/LICENSE_|AUTHORITY_|NOT_AUTHORIZED|FORBIDDEN/.test(code))return "OFS-8001";
 if(action==="initialize"||/DATABASE_|MIGRATION_/.test(code))return "OFS-2103";
 return "OFS-9001";
}
export function createDeploymentIncident({operationId,action,state,error,reconciliationRequired=false,occurredAt=new Date().toISOString()}){
 const originalCode=safeCode(error?.code);
 const errorId=classify(originalCode,String(error?.message??""),action);
 const [title,guidance,recovery]=registry[errorId];
 return {version:1,errorId,incidentId:safeId(operationId),originalCode,action:actions.has(action)?action:null,stage:phases.has(state)?state:null,httpStatus:safeStatus(error?.status),occurredAt:safeDate(occurredAt),title,guidance,recoveryState:reconciliationRequired?"reconciliation_required":recovery};
}
// Authority receipts are read-only evidence. Never use them to release locks.
export function verifiedAuthorityIncident(row,remote){
 const claim=row?.detail?.authorityClaim;
 const op=remote?.operation,receipt=remote?.receipt,incident=receipt?.incident;
 if(remote?.ok!==true||!claim||claim.operationId!==row.id||op?.operation_id!==row.id||op.installation_id!==claim.installationId||op.license_id!==claim.licenseId||op.operation_kind!==claim.kind||op.release_id!==claim.releaseId||op.reported_phase!=="failed"||receipt?.phase!=="failed"||receipt.release_id!==claim.releaseId||incident?.version!==1||incident.authority!=="license-manager"||incident.incidentId!==row.id||incident.operationId!==row.id||incident.installationId!==claim.installationId||incident.releaseId!==claim.releaseId||! /^[a-f0-9]{64}$/i.test(String(op.authorization?.checksum||""))||incident.artifactSha256!==String(op.authorization.checksum).toLowerCase()||!/^OFS-\d{4}$/.test(String(incident.errorId||""))||typeof incident.title!=="string"||incident.title.length>200||typeof incident.guidance!=="string"||incident.guidance.length>500||!recoveries.has(incident.recoveryState))return null;
 const active=phases.has(row.state)&&!["completed","failed"].includes(row.state);
 return {version:1,authority:"license-manager",errorId:incident.errorId,incidentId:row.id,originalCode:safeCode(incident.originalCode),action:actions.has(row.action)?row.action:null,stage:phases.has(incident.stage)?incident.stage:null,httpStatus:safeStatus(incident.httpStatus),occurredAt:safeDate(incident.occurredAt),title:incident.title,guidance:incident.guidance,recoveryState:active&&(row.error_code==="OPERATION_RECONCILIATION_REQUIRED"||row.result?.providerReconciliationRequired===true)?"reconciliation_required":incident.recoveryState};
}
function persistedIncident(row){
 const incident=row?.result?.incident;
 if(incident?.version===1&&Object.hasOwn(registry,incident.errorId)&&incident.incidentId===row.id){
  const [title,guidance,defaultRecovery]=registry[incident.errorId];
  const active=row.state!=="completed"&&row.state!=="failed";
  return {version:1,errorId:incident.errorId,incidentId:safeId(row.id),originalCode:safeCode(incident.originalCode),action:actions.has(row.action)?row.action:null,stage:phases.has(incident.stage)?incident.stage:null,httpStatus:safeStatus(incident.httpStatus),occurredAt:safeDate(incident.occurredAt),title,guidance,recoveryState:active&&row.result?.providerReconciliationRequired===true?"reconciliation_required":recoveries.has(incident.recoveryState)&&incident.recoveryState!=="reconciliation_required"?incident.recoveryState:defaultRecovery};
 }
 if(!row.error_code)return null;
 return createDeploymentIncident({operationId:row.id,action:row.action,state:row.state,error:{code:row.error_code,message:row.error_detail},reconciliationRequired:row.state!=="failed"&&row.state!=="completed"&&row.error_code==="OPERATION_RECONCILIATION_REQUIRED",occurredAt:row.completed_at||row.updated_at});
}
const providerStates=new Set(["QUEUED","INITIALIZING","BUILDING","READY","ERROR","CANCELED","BLOCKED"]);
export function providerBuildObservation(provider,target){
 const projectId=safeId(target?.projectId),deploymentId=safeId(target?.deploymentId);
 if(!projectId||!deploymentId||String(provider?.id||provider?.uid||"")!==deploymentId||String(provider?.projectId||"")!==projectId)return null;
 const raw=String(provider?.readyState||provider?.state||"").toUpperCase();
 const providerState=raw==="CANCELLED"?"CANCELED":raw;
 return providerStates.has(providerState)?{projectId,deploymentId,providerState}:null;
}
const providerLabels={QUEUED:"Provider build queued",INITIALIZING:"Provider initializing build",BUILDING:"Provider building application",READY:"Provider build ready — routing and runtime verification separate",ERROR:"Provider build failed",CANCELED:"Provider build canceled",BLOCKED:"Provider blocked the build"};
const eventLabels=Object.freeze({
 "provider.build.observed":"Provider build status observed",
 "database.initializing":"Initializing approved database schema",
 "database.fresh_reset":"Confirmed fresh database initialization",
 "database.existing_updated":"Existing database migrations applied",
 "database.runtime_secret_resynchronized":"Runtime connection synchronized",
 "database.runtime_access_verified":"Database runtime permissions verified",
 "database.ready":"Database verified",
 "database.failed":"Database initialization failed",
 "database.verify_failed":"Database verification failed",
 "database.runtime_access_failed":"Database runtime permissions failed",
 "database.release_artifact_failed":"Database package verification failed",
 "database.migration.started":"Applying database migration",
 "database.migration.completed":"Database migration applied",
 "database.migration.failed":"Database migration failed",
 "base.database.migration.started":"Applying Base migration",
 "base.database.migration.completed":"Base migration applied",
 "base.database.migration.failed":"Base migration failed",
 "vercel.project_ready":"Vercel project recorded",
 "supabase.runtime_credentials_attested":"Runtime configuration attested",
 "deployment.uploading":"Submitting verified application files",
 "deployment.upload.completed":"Verified application files uploaded",
 "deployment.started":"Deployment requested",
 "deployment.created":"Provider deployment created",
 "deployment.completed":"Provider deployment ready",
 "deployment.failed":"Deployment failed",
 "deployment.rollback.completed":"Base rollback completed",
 "update.started":"System Update started",
 "update.database.completed":"Update database checks completed",
 "update.base.started":"Base patch execution started",
 "update.base.completed":"Base patch execution completed",
 "update.engine.started":"Engine Update execution started",
 "update.engine.completed":"Engine Update execution completed",
 "update.recording":"Recording Update result",
 "update.completed":"Update completed",
 "update.recovery":"Update recovery reported",
 "update.rollback.started":"Update rollback started",
 "update.rollback.completed":"Update rollback completed"
});
const basePhases=Object.freeze({project_creating:"Creating Vercel project",project_recorded:"Project recorded",configuring:"Configuring project",configured:"Configuration returned successfully",uploading:"Uploading files",uploaded:"File uploads acknowledged",submitting:"Deployment submission started; outcome may be unknown",building:"Candidate recorded; provider build pending",build_ready:"Provider build ready; runtime verification pending",registering:"Registering Base setup route",registered:"Setup route registration confirmed",recording_receipt:"Recording authority receipt",receipt_recorded:"Authority receipt recorded; terminal verification pending"});
export function executionCheckpoint(row,observedAt){
 const detail=row?.detail||{};
 const active=phases.has(row?.state)&&!["completed","failed"].includes(row.state);
 const stamp=safeDate(row?.heartbeat_at);
 const now=safeDate(observedAt);
 const heartbeatStale=Boolean(active&&stamp&&now&&Date.parse(now)-Date.parse(stamp)>30*60*1000);
 const baseAction=["deploy","redeploy","rollback"].includes(row?.action);
 const phase=baseAction&&Object.hasOwn(basePhases,detail.baseExecutionPhase)?detail.baseExecutionPhase:null;
 const submission=detail.baseSubmission;
 const valid=Boolean(baseAction&&submission?.operationId===row.id&&safeId(submission.installationId)&&safeId(submission.releaseId)&&safeId(submission.projectId)&&safeDate(submission.startedAt)&&/^[a-f0-9]{64}$/i.test(String(submission.artifactSha256||"")));
 const fileCount=baseAction?safeCount(detail.fileCount):null;
 const count=baseAction?safeCount(detail.uploadedFileCount):null;
 return {heartbeatStale,reconciliationRequired:Boolean(active&&(heartbeatStale||row.error_code==="OPERATION_RECONCILIATION_REQUIRED"||row.result?.providerReconciliationRequired===true)),phase,label:phase?basePhases[phase]:null,submission:valid?{projectId:submission.projectId,releaseId:submission.releaseId,startedAt:submission.startedAt,candidateDeploymentId:safeId(detail.baseCandidateDeploymentId)}:null,fileCount,uploadedFileCount:count!==null&&fileCount!==null&&count<=fileCount?count:null};
}
export function deploymentProgress(row,events,observedAt=new Date().toISOString()){
 const related=(Array.isArray(events)?events:[]).filter(event=>event?.detail?.operationId===row.id&&safeDate(event.created_at)&&Object.hasOwn(eventLabels,event.event_type)).sort((a,b)=>Date.parse(a.created_at)-Date.parse(b.created_at)||String(a.id).localeCompare(String(b.id))).flatMap(event=>{
  const detail=event.detail;
  const build=event.event_type==="provider.build.observed"?providerBuildObservation({id:detail.deploymentId,projectId:detail.projectId,readyState:detail.providerState},detail):null;
  const componentGroup=["base","engine"].includes(detail.componentGroup)?detail.componentGroup:null;
  if(event.event_type==="provider.build.observed"&&(!build||!componentGroup))return [];
  return [{id:safeId(event.id),type:event.event_type,label:build?providerLabels[build.providerState]:eventLabels[event.event_type],status:build?(build.providerState==="READY"?"ok":["ERROR","CANCELED","BLOCKED"].includes(build.providerState)?"error":"info"):["info","ok","warning","error"].includes(event.status)?event.status:"info",createdAt:event.created_at,
  fileCount:safeCount(detail.fileCount),migrationCount:safeCount(detail.databaseMigrationCount),...(build?{...build,componentGroup}:{})}];
 });
 const builds=new Map();
 for(const event of related)if(event.type==="provider.build.observed")builds.set(event.projectId+":"+event.deploymentId,{projectId:event.projectId,deploymentId:event.deploymentId,providerState:event.providerState,componentGroup:event.componentGroup,observedAt:event.createdAt});
 const providerBuilds=[...builds.values()];
 return {version:1,operationId:safeId(row.id),action:actions.has(row.action)?row.action:null,state:phases.has(row.state)?row.state:null,startedAt:safeDate(row.created_at),completedAt:safeDate(row.completed_at),heartbeatAt:safeDate(row.heartbeat_at),lastActivityAt:related.at(-1)?.createdAt||null,observedAt:safeDate(observedAt),projectId:safeId(row.vercel_project_id),deploymentId:safeId(row.vercel_deployment_id),incident:persistedIncident(row),checkpoint:executionCheckpoint(row,observedAt),providerBuilds,events:related};
}

export function operationProgressLabel(state,reconciliationRequired){
 return reconciliationRequired&&state!=="completed"&&state!=="failed"?"Reconciliation required":state?String(state).replaceAll("_"," "):"Checking";
}
