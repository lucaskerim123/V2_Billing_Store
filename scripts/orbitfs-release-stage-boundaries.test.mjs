import "./orbitfs-publication-scope.test.mjs";
import "./orbitfs-build-console.test.mjs";
import "./orbitfs-engine-snapshot.test.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
const read=path=>readFileSync(new URL("../"+path,import.meta.url),"utf8");

test("Billing final review has distinct Base and System Update workspaces and no technical approval controls",()=>{
 const nav=read("src/app/admin/AdminLayoutClient.tsx");
 const base=read("src/app/admin/orbitfs/base-deployment/page.tsx");
 const update=read("src/app/admin/orbitfs/update-release-deployer/page.tsx");
 const handoff=read("src/app/api/admin/orbitfs/release-handoff/route.ts");
 assert.ok(nav.includes('href:"/admin/orbitfs/base-deployment"'));
 assert.ok(nav.includes('href:"/admin/orbitfs/update-release-deployer"'));
 assert.ok(base.includes('releaseType:"base"'));
 assert.ok(update.includes('releaseType:"update"'));
 assert.ok(!update.includes('reviewAction("approve")'));
 assert.ok(!update.includes('reviewAction("validate")'));
 assert.ok(handoff.includes("TECHNICAL_REVIEW_IN_LICENSE_MANAGER"));
});
test("both publication flows require authoritative validation, artifact identity and enabled customer channel",()=>{
 const guard=read("src/lib/orbitfs-publication.ts");
 for(const key of ["expectedType","review_status","validation?.status","checksum","customer_visible!==true","archived_at"])assert.ok(guard.includes(key),key);
 const publish=read("src/app/api/admin/orbitfs/release-publish/route.ts");
 const control=read("src/app/api/admin/orbitfs/release-control/route.ts");
 assert.ok(publish.includes("requireOrbitAdminManage"));
 assert.ok(publish.includes("assertCustomerPublicationReady(id,expectedType||undefined)"));
 assert.ok(control.includes('if(action==="publish"||action==="republish")await assertCustomerPublicationReady(id)'));
});
test("customer updater mounts once and all existing deployment execution entry points share the operation ledger",()=>{
 const home=read("src/app/portal/orbitfs/page.tsx");
 const page=read("src/app/portal/orbitfs/releases/page.tsx");
 const layout=read("src/app/portal/orbitfs/releases/layout.tsx");
 assert.ok(home.includes('href="/portal/orbitfs/base"'));
 assert.ok(home.includes('href="/portal/orbitfs/releases"'));
 assert.ok(!home.includes("<UpdateManagement"));
 assert.ok(!page.includes("<OrbitFSUpdateReleaseSystem"));
 assert.equal((layout.match(/<OrbitFSUpdateReleaseSystem\/>/g)||[]).length,1);
 for(const route of ["src/app/api/admin/orbitfs/deploy/route.ts","src/app/api/internal/orbitfs/customer-operation/route.ts","src/app/api/orbitfs/installations/[id]/deploy/route.ts","src/app/api/orbitfs/installations/[id]/rollback-update/route.ts"]){
  const source=read(route);
  assert.ok(source.includes("runBaseLifecycleOperation({"),route);
  assert.ok(!source.includes("await runCustomerDeployer("),route);
  assert.ok(!source.includes("await rollbackCustomerUpdate("),route);
 }
});

test("tracked deployment claims bind the exact local operation to License Manager before provider execution",()=>{
 const api=read("src/lib/master-api.ts");
 const context=read("src/lib/orbitfs-execution-context.ts");
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 const executor=read("src/lib/orbitfs-customer-deployer.ts");
 assert.match(context,/AsyncLocalStorage<ExecutionLease>/);
 assert.match(api,/await lease.persistClaim\?\.\(/);
 assert.match(api,/await operationRequest\(lease,"acquire",authorityVersion\(\)==='v2'\?input:\{\}\)/);
 assert.match(api,/action==='acquire'\?await v2Acquire\(lease,extra\):await v2Settle\(lease,action,extra\)/);
 assert.match(api,/lease\?\{operationId:lease.operationId\}/);
 assert.match(ledger,/await withExecutionLease\(lease,/);
 assert.match(executor,/await claimExecutionLease\(authorizationInput\)/);
 assert.match(executor,/installedInventory:await verifiedInstalledInventory\(install\)/);
 assert.match(executor,/UPDATE_INVENTORY_CHANGED/);
});
test("stale or uncertain executions retain ownership; successful finish requires provider readiness",()=>{
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 const stale=ledger.slice(ledger.indexOf("export async function expireStaleBaseOperations"),ledger.indexOf("async function operationByKey"));
 assert.match(stale,/OPERATION_RECONCILIATION_REQUIRED/);
 assert.doesNotMatch(stale,/state:"failed"|completed_at:/);
 assert.match(ledger,/heartbeatExecutionLease\(lease\)/);
 assert.match(ledger,/provider\?\.projectId/);
 assert.match(ledger,/await finishExecutionLease\(lease,"completed"/);
 assert.match(ledger,/settled\?\{state:"failed"/);
 assert.match(ledger,/providerReconciliationRequired:!settled/);
});

test("standalone Engine updater stages customer builds and preserves rollback checkpoints without delegating to Base",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 assert.doesNotMatch(source,/callBaseInnerDeployer|fetch\s*\([^\n]*\/api\/store\/update-engine/);
 assert.match(source,/"src\/routes\/api\/store\/update-engine\/\+server\.ts"/); // Required compatibility tombstone in Base artifacts.
 const apply=source.slice(source.indexOf("async function applyEngineUpdatePayload"),source.indexOf("async function rollbackEngineUpdatePayload"));
 assert.match(apply,/autoAssignCustomDomains:false/);
 assert.ok(apply.indexOf('phase:"submitting"')<apply.indexOf('"/v13/deployments"'));
 assert.ok(apply.indexOf("await signedEngineHealth")<apply.indexOf('"/promote/"'));
 assert.match(source,/timestamp=String\(Math.floor\(Date.now\(\)\/1000\)\)/);
 assert.match(source,/ENGINE_ROLLBACK_CHECKPOINT_MISMATCH/);
 assert.match(source,/locallyCommitted=true;\s*const historyDeploymentId/);
});

test("database initialization is serialized with deployment and reports a database-only result",()=>{
 const route=read("src/app/api/orbitfs/installations/[id]/initialize/route.ts");
 const deployment=read("src/lib/orbitfs-deployment.ts");
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 const migration=read("database/migrations/20261206120000_orbitfs_database_initialization_operation.sql");
 assert.match(route,/runBaseLifecycleOperation\(\{install,action:"initialize"/);
 assert.match(route,/baseIdempotencyKey\(req,body,true\)/);
 const init=deployment.slice(deployment.indexOf("export async function initializeSupabaseDatabase"),deployment.indexOf("async function supabaseProjectKeys"));
 assert.ok(init.indexOf("initializationOnly:true")<init.indexOf("await supabaseApi(install.auth_user_id,queryPath"));
 assert.match(init,/lease.initialization.databaseSchemaSha256!==schemaAsset.sha256/);
 assert.ok(init.indexOf("await verifyDatabaseRuntimeAccess")<init.indexOf("lease.databaseVerified=true"));
 assert.match(ledger,/providerState:"database_verified"/);
 assert.match(migration,/'initialize'/);
 assert.doesNotMatch(migration,/drop index|delete from/i);
});

test("lifecycle removal cannot bypass the shared operation or reuse a mismatched plan",()=>{
 const lifecycle=read("src/lib/orbitfs-lifecycle.ts");
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 const authority=read("src/lib/master-api.ts");
 assert.match(lifecycle,/runTrackedLifecycleMutation\(\{/);
 assert.match(lifecycle,/LIFECYCLE_PLAN_STALE/);
 assert.match(lifecycle,/LIFECYCLE_PLAN_REQUIRED/);
 assert.match(lifecycle,/receipt\.data\?\.state!=="completed"/);
 const locked=lifecycle.slice(lifecycle.indexOf("async function executeLifecycleLocked"));
 assert.ok(locked.indexOf('phase:"authorize"')<locked.indexOf("await removeVercelProject"));
 assert.match(lifecycle,/Provider project deletion is not yet confirmed/);
 assert.match(ledger,/claimExecutionLease\(\{action:"lifecycle"/);
 assert.match(ledger,/providerState:"lifecycle_verified"/);
 assert.match(authority,/lease&&mutation\?\{operationId:lease.operationId\}/);
});

test("Base System Update patches stage and persist the exact provider operation before promotion",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const patch=source.slice(source.indexOf("async function applyBaseUpdatePatch"),source.indexOf("function expectedEngineProjectName"));
 assert.match(patch,/lease\.executionComponents\?\.includes\("base"\)/);
 assert.match(patch,/autoAssignCustomDomains:false/);
 assert.match(patch,/orbitfsOperationId:lease!\.operationId/);
 const submit=patch.indexOf('"/v13/deployments"');
 const wait=patch.indexOf("await waitForReady");
 const promote=patch.indexOf('"/promote/"');
 assert.ok(submit>0&&wait>submit&&promote>wait);
 assert.ok(patch.indexOf('basePatchPhase:"submitting"')>0&&patch.indexOf('basePatchPhase:"submitting"')<submit);
 assert.ok(patch.indexOf('basePatchPhase:"building"')>submit&&patch.indexOf('basePatchPhase:"building"')<wait);
 assert.ok(patch.indexOf("BASE_PATCH_STAGING_UNVERIFIED")>wait&&patch.indexOf("BASE_PATCH_STAGING_UNVERIFIED")<promote);
 assert.ok(patch.indexOf('await requireSystem("update")')<promote);
 assert.ok(patch.indexOf("await confirmProviderMutation")<promote);
 assert.ok(patch.indexOf("()=>verifyBasePatchPromotion")>promote);
 assert.match(source,/if\(basePatchAttempted&&!basePatchResult\)recovery\.base=\{ok:false,reconciliationRequired:true/);
});
test("Base patch rollback checks actual production, restores the recorded target and verifies promotion",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const restore=source.slice(source.indexOf("async function restoreBasePatchDeployment"),source.indexOf("async function applyBaseUpdatePatch"));
 const rollback=restore.indexOf('"/rollback/"');
 assert.ok(rollback>0);
 assert.ok(restore.indexOf("await verifyBasePatchDeployment")<rollback);
 assert.ok(restore.indexOf("BASE_PATCH_PRODUCTION_CHANGED")<rollback);
 assert.ok(restore.indexOf('await requireSystem("rollback")')<rollback);
 assert.ok(restore.indexOf("await confirmProviderMutation")<rollback);
 assert.ok(restore.indexOf("()=>verifyBasePatchPromotion")>rollback);
 assert.ok(restore.indexOf("await ensureSelectedBaseVercelAliasOnDeployment")>rollback);
 assert.match(source,/restoreBasePatchDeployment\(install,String\(basePatchResult\.deploymentId\),String\(basePatchResult\.previousDeploymentId\)\)/);
 assert.match(source,/expectedCurrentId!==String\(install\.vercel_deployment_id\|\|""\)/);
 assert.match(source,/restoreBasePatchDeployment\(install,expectedCurrentId,previousDeploymentId\)/);
});

test("tracked execution verifies exact production targets and records the affected provider identity",()=>{
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 const verify=ledger.slice(ledger.indexOf("let verifiedTarget:"),ledger.indexOf("return {operation,installation,replayed:false};"));
 assert.match(verify,/provider\?\.id\|\|provider\?\.uid/);
 assert.match(verify,/project\?\.targets\?\.production\?\.id/);
 assert.ok(verify.indexOf("project?.targets?.production?.id")<verify.indexOf('finishExecutionLease(lease,"completed"'));
 assert.match(verify,/deploymentId:verifiedTarget\?\.deploymentId/);
 assert.match(verify,/releaseId:lease\.releaseId/);
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 assert.match(source,/projectId:basePatchResult\?install\.vercel_project_id:verifiedEngineConnection\?\.engineProjectId/);
 assert.match(source,/projectId:panelResult\?install\.vercel_project_id:install\.metadata\?\.updaterConnection\?\.engineProjectId/);
});

import ts from "typescript";
import vm from "node:vm";

function recoveryFixture({components=["base","mcp"],rollback=false,replay=false,interrupted=false,change}={}){
 const operationId="11111111-1111-4111-8111-111111111111",licenseId="22222222-2222-4222-8222-222222222222";
 const installationId="installation-1",releaseId="release-1";
 const heartbeat=new Date(Date.now()-31*60*1000).toISOString();
 const claim={operationId,licenseId,installationId,releaseId,kind:rollback?"update_rollback":"system_update"};
 const local={id:operationId,state:"verifying",action:rollback?"update_rollback":"update",heartbeat_at:heartbeat,detail:{authorityClaim:claim}};
 const authority={operation_id:operationId,license_id:licenseId,installation_id:installationId,operation_kind:claim.kind,release_id:releaseId,heartbeat_at:heartbeat,authorized_at:heartbeat,reported_phase:replay?null:"completed",authorization:{executionComponents:[...components],checksum:"a".repeat(64)}};
 const base=components.includes("base");
 const receipt={phase:"completed",action:rollback?"rollback":"update",release_id:releaseId,project_id:base?"prj_base":"prj_engine",deployment_id:base?"dpl_base":"dpl_engine",components:Object.fromEntries(components.map(c=>[c,{status:"installed"}]))};
 const update={releaseId,operationId,rollbackOperationId:operationId,receiptRecoveryVersion:1,sha256:"a".repeat(64),version:"2.0.0",channel:"stable",sourceCommit:"abc",appliedAt:heartbeat,rolledBackAt:heartbeat,componentVersions:Object.fromEntries(components.map(c=>[c,"2.0.0"])),restoredComponentVersions:Object.fromEntries(components.map(c=>[c,"1.0.0"])),components:[...components],basePatchDeploymentId:"dpl_base",engineDeploymentId:"dpl_engine",restoredBaseDeploymentId:"dpl_base",restoredEngineDeploymentId:"dpl_engine"};
 const install={id:"local-1",installation_id:installationId,auth_user_id:"customer-1",state:"ready",release_version:"1.0.0",deployment_url:"https://base.example.test",vercel_project_id:"prj_base",vercel_deployment_id:"dpl_base",metadata:{[rollback?"rolledBackUpdate":"appliedUpdate"]:update,updaterConnection:{engineProjectId:"prj_engine",engineDeploymentId:"dpl_engine",engineHostUrl:"https://engine.example.test"}}};
 const production={prj_base:"dpl_base",prj_engine:"dpl_engine"};
 const finished=[],writes=[],reads=[],reports=[],historyWrites=[]; let historyRow=null,activeLease=null;
 const candidates=[],providerDeployments={};
 let paginationNext=null,observedInventory=null,lifecycleReceipt=null,domainAuthority=null,domainAlias=null,domainEntries=[],domainConfig=null,lifecycleJob=null;
 const mirrorWrites=[],restorationClaims=[],restorations=[];
 if(interrupted){
  authority.reported_phase="failed";
  receipt.phase="failed";
  install.metadata.appliedUpdate=null;
  local.detail.updateDatabaseCompleted=true;
  const prefix=base?"basePatch":"engine";
  const projectId=base?"prj_base":"prj_engine",previousId=base?"dpl_base":"dpl_engine";
  Object.assign(local.detail,{[prefix+"Submission"]:{projectId,previousDeploymentId:previousId,releaseId,installationId,startedAt:heartbeat},[prefix+"Phase"]:"submitting"});
  const candidate={id:"dpl_candidate",uid:"dpl_candidate",projectId,target:"production",readyState:"ERROR",meta:{orbitfsOperationId:operationId,orbitfsInstallationId:installationId,orbitfsReleaseId:releaseId}};
  candidates.push(candidate);providerDeployments[candidate.id]=candidate;
 }
 change?.({authority,receipt,update,install,production,local,candidates,providerDeployments,setPagination:value=>{paginationNext=value;},setHistory:value=>{historyRow=value;},setObservedInventory:value=>{observedInventory=value;},setLifecycleReceipt:value=>{lifecycleReceipt=value;},setDomainAuthority:value=>{domainAuthority=value;},setDomainAlias:value=>{domainAlias=value;},setDomainEntries:value=>{domainEntries=value;},setDomainConfig:value=>{domainConfig=value;},setLifecycleJob:value=>{lifecycleJob=value;}});
 function builder(){
  let patch;
  const q={select:()=>q,eq:()=>q,in:()=>q,update:value=>{patch=value;return q;},maybeSingle:async()=>{if(patch){writes.push(patch);return {data:{...local,...patch}};}return {data:local};}};
  return q;
 }
 const dependencies={
  "@/lib/authority-v2.server":{authorityVersion:()=>"v1",customerNumber:async()=>{throw Error("V1 fixture must not request V2 customer identity");}},
  "@/lib/license-api":{licenseDb:()=>({from:table=>{if(table==="orbitfs_installations"){let patch;const q={select:()=>q,eq:()=>q,update:value=>{patch=value;return q;},maybeSingle:async()=>{if(patch)mirrorWrites.push(patch);return {data:{...install,...patch}};}};return q;}if(table==="orbitfs_lifecycle_jobs"){const q={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:lifecycleJob})};return q;}if(table!=="orbitfs_installation_releases")return builder();const q={select:()=>q,eq:()=>q,maybeSingle:async()=>({data:historyRow}),upsert:async(row,options)=>{assert.equal(options.onConflict,"id");assert.equal(options.ignoreDuplicates,true);historyWrites.push(row);historyRow??=row;return {error:null};}};return q;}})},
  "@/lib/orbitfs-execution-context":{withExecutionLease:async(lease,run)=>{activeLease=lease;return run();}},
  "@/lib/orbitfs-customer-deployer":{verifiedInstalledInventory:async()=>observedInventory,prepareManualUpdateRestoration:async(installation,plan,authority)=>({restore:async()=>{assert.ok(restorationClaims.length);assert.equal(activeLease.recoveryToken,restorationClaims.at(-1).token);restorations.push(plan);}})},
  "@/lib/orbitfs-lifecycle":{verifyPreservedLifecycleRecovery:async()=>{if(!lifecycleJob?.providerVerified)throw Object.assign(new Error("Provider state unknown"),{code:"PROVIDER_RECONCILIATION_REQUIRED"});}},
  "node:crypto":{randomUUID:()=>"33333333-3333-4333-8333-333333333333"},
  "@/lib/master-api":{claimManualRestoration:async(lease,plan,expected)=>{assert.equal(expected,heartbeat);restorationClaims.push({token:lease.recoveryToken,plan});},masterRequest:async path=>path.startsWith("/api/v1/installations/domain?")?{ok:true,installation_id:installationId,license_id:licenseId,panel_domain:domainAuthority}:{ok:true,operation:authority,receipt:replay?null:receipt,lifecycleReceipt},masterRecordInstallationPanelDomain:async input=>{assert.equal(activeLease.operationId,operationId);assert.equal(input.expectedHeartbeatAt,heartbeat);reports.push(input);activeLease.reported=true;domainAuthority={...domainAuthority,...input.panel_domain};return {ok:true,operationId,installation_id:installationId,license_id:licenseId,panel_domain:domainAuthority};},masterExecuteDeployment:async input=>{assert.equal(activeLease.operationId,operationId);assert.equal(input.phase,"completed");reports.push(input);activeLease.reported=true;return {ok:true,recorded:true};},finishExecutionLease:async(...args)=>{assert.ok(args[1]!=="completed"||args[0].reported);finished.push(args);}},
  "@/lib/orbitfs-deployment":{vercelApi:async(user,path,options)=>{assert.equal(user,"customer-1");assert.ok(!options||options.method==="GET");reads.push(path);
    const id=path.split("/").at(-1);
    if(path.startsWith("/v6/deployments?"))return {deployments:candidates,pagination:{next:paginationNext}};
    if(path.startsWith("/v13/deployments/"))return providerDeployments[id]||{id,projectId:id==="dpl_base"?"prj_base":"prj_engine",readyState:"READY"};
    if(path.startsWith("/v4/aliases/"))return domainAlias;
    if(path.startsWith("/v6/domains/"))return domainConfig;
    if(path.endsWith("/domains"))return {domains:domainEntries};
    if(path.startsWith("/v9/projects/"))return {id,targets:production[id]===null?{}:{production:{id:production[id]}}};
    throw Error("unexpected provider request");
  }}
 };
 const exports={};
 const compiled=ts.transpileModule(read("src/lib/orbitfs-operation-recovery.ts"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 vm.runInNewContext(compiled,{exports,require:name=>{assert.ok(dependencies[name],name);return dependencies[name];},URLSearchParams});
 return {run:()=>exports.reconcileOperation(install,operationId),restore:plan=>exports.restoreInterruptedUpdate(install,operationId,plan),finished,writes,reads,heartbeat,reports,historyWrites,mirrorWrites,restorationClaims,restorations};
}
test("completed combined Update reconciliation verifies both current provider targets before finishing",async()=>{
 const f=recoveryFixture();
 const result=await f.run();
 assert.equal(result.operation.state,"completed");
 assert.equal(f.reads.length,4);
 assert.equal(f.finished.length,1);
 assert.equal(f.finished[0][2].deploymentId,"dpl_base");
 assert.equal(f.finished[0][3],f.heartbeat);
 assert.equal(f.writes.length,1);
});
test("Engine-only Update and rollback reconcile against the Engine project instead of Base",async()=>{
 for(const rollback of [false,true]){
  const f=recoveryFixture({components:["mcp"],rollback});
  await f.run();
  assert.deepEqual(f.reads,["/v13/deployments/dpl_engine","/v9/projects/prj_engine"]);
  assert.equal(f.finished[0][2].deploymentId,"dpl_engine");
 }
});
test("stale reconciliation retains locks on mismatched operation, scope or production target",async()=>{
 for(const [change,code] of [
  [x=>{x.update.operationId="wrong";},"PROVIDER_RECEIPT_REQUIRED"],
  [x=>{delete x.receipt.components.mcp;},"PROVIDER_RECEIPT_REQUIRED"],
  [x=>{x.production.prj_engine="another-deployment";},"PROVIDER_RECONCILIATION_REQUIRED"],
  [x=>{x.receipt.project_id="wrong";},"PROVIDER_RECEIPT_REQUIRED"],
  [x=>{x.authority.reported_phase="failed";},"PROVIDER_RECONCILIATION_REQUIRED"]
 ]){
  const f=recoveryFixture({change});
  await assert.rejects(f.run(),e=>e.code===code);
  assert.equal(f.finished.length,0);
  assert.equal(f.writes.length,0);
 }
});

test("authorization response uncertainty is recorded before sending the authority request",()=>{
 const source=read("src/lib/master-api.ts");
 const body=source.slice(source.indexOf("export async function masterExecuteDeployment"));
 assert.ok(body.indexOf('lease.authorizationAttempted=true')<body.indexOf('await masterRequest("/api/v1/deployer"'));
});
test("update and rollback commit attempts never send a contradictory failure receipt",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const update=source.slice(source.indexOf("let basePatchResult:any=null"),source.indexOf("const parsed=await readBasePackage(release);",source.indexOf("let basePatchResult:any=null")));
 const rollback=source.slice(source.indexOf("export async function rollbackCustomerUpdate"),source.indexOf("type OperationProgress"));
 assert.ok(update.indexOf("localCommitAttempted=true")<update.indexOf('.from("orbitfs_installations").update(patch)'));
 assert.ok(rollback.indexOf("rollbackCommitAttempted=true")<rollback.indexOf('.from("orbitfs_installations").update(patch)'));
 assert.match(update,/if\(localCommitAttempted\|\|locallyCommitted\).*completionReconciliationRequired:true/);
 assert.match(rollback,/if\(rollbackCommitAttempted\).*completionReconciliationRequired:true/);
 assert.match(source,/error\?\.orbitfsFailureReported===true\|\|error\?\.completionReconciliationRequired===true/);
 assert.match(update,/id:currentExecutionLease\(\)!\.operationId/);
 assert.match(rollback,/id:currentExecutionLease\(\)!\.operationId/);
});
test("lost completion response is repaired with idempotent history and exact receipt, never redeployment",async()=>{
 for(const rollback of [false,true]){
  const f=recoveryFixture({replay:true,rollback});
  const result=await f.run();
  assert.equal(result.operation.state,"completed");
  assert.equal(f.reads.length,4);
  assert.equal(f.historyWrites.length,1);
  assert.equal(f.historyWrites[0].id,"11111111-1111-4111-8111-111111111111");
  assert.equal(f.historyWrites[0].release_type,"update");
  assert.equal(f.reports.length,1);
  assert.equal(f.reports[0].action,rollback?"rollback":"update");
  assert.equal(f.reports[0].componentState.mcp.version,rollback?"1.0.0":"2.0.0");
  assert.equal(f.finished.length,1);
 }
});
test("receipt replay refuses uncertain or mismatched committed metadata",async()=>{
 for(const change of [
  x=>{x.update.sha256="wrong";},
  x=>{x.update.receiptRecoveryVersion=0;},
  x=>{x.update.operationId="wrong";},
  x=>{x.production.prj_engine="unknown";},
  x=>{x.update.componentVersions={};},
  x=>{x.setHistory({id:"wrong"});}
 ]){
  const f=recoveryFixture({replay:true,change});
  await assert.rejects(f.run(),e=>["PROVIDER_RECEIPT_REQUIRED","PROVIDER_RECONCILIATION_REQUIRED"].includes(e.code));
  assert.equal(f.finished.length,0);
  assert.equal(f.reports.length,0);
 }
});

test("preflight failures release only operations that have not started customer mutation",async()=>{
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 assert.match(ledger,/providerMutationAttempted:false/);
 assert.match(ledger,/lease\.acquired&&\(!lease\.authorized&&!lease\.authorizationAttempted\|\|lease\.providerMutationAttempted===false\)/);
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const update=source.slice(source.indexOf("let basePatchResult:any=null"),source.indexOf("const parsed=await readBasePackage(release);",source.indexOf("let basePatchResult:any=null")));
 assert.ok(update.indexOf("await markUpdateMutation()")<update.indexOf("await applyUpdateBaseDatabaseMigrations"));
 for(const name of ["restoreBasePatchDeployment","rollbackEngineUpdatePayload"]){
  const start=source.indexOf("async function "+name);
  const end=source.indexOf("\nasync function ",start+1);
  const body=source.slice(start,end);
  assert.ok(body.indexOf("await markUpdateMutation()")>0);
  assert.ok(body.indexOf("await markUpdateMutation()")<body.indexOf('"/rollback/"'));
 }
 const exports={};
 const compiled=ts.transpileModule(read("src/lib/orbitfs-execution-context.ts"),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const {AsyncLocalStorage}=await import("node:async_hooks");
 vm.runInNewContext(compiled,{exports,require:name=>{assert.equal(name,"node:async_hooks");return {AsyncLocalStorage};}});
 let persisted=0;
 const lease={acquired:true,authorized:true,providerMutationAttempted:false,persistMutationStart:async()=>{persisted++;}};
 await exports.withExecutionLease(lease,async()=>{await exports.markUpdateMutation();await exports.markUpdateMutation();});
 assert.equal(lease.providerMutationAttempted,true);
 assert.equal(persisted,1);
 await assert.rejects(exports.markUpdateMutation(),e=>e.code==="OPERATION_CONTEXT_REQUIRED");
 const denied={acquired:true,authorized:false,providerMutationAttempted:false};
 await assert.rejects(exports.withExecutionLease(denied,()=>exports.markUpdateMutation()),e=>e.code==="OPERATION_CONTEXT_REQUIRED");
});

test("lost candidate response can settle a failed single-target build without redeploying",async()=>{
 for(const components of [["base"],["mcp"]]){
  const f=recoveryFixture({interrupted:true,components});
  const result=await f.run();
  assert.equal(result.operation.state,"failed");
  assert.equal(f.finished.length,1);
  assert.equal(f.finished[0][1],"failed");
  assert.equal(f.finished[0][2].providerState,"candidate_failed_prior_ready");
  assert.equal(f.finished[0][3],f.heartbeat);
  assert.equal(f.reports.length,0);
  assert.equal(f.writes.length,1);
  assert.equal(result.operation.result.recoveredCandidate.deploymentId,"dpl_candidate");
 }
});
test("interrupted candidate recovery refuses ambiguity, live candidates, changed production and unknown database outcomes",async()=>{
 for(const change of [
  x=>{x.candidates.length=0;},
  x=>{x.candidates.push({...x.candidates[0],uid:"duplicate",id:"duplicate"});},
  x=>{x.setPagination(123);},
  x=>{x.providerDeployments.dpl_candidate.readyState="READY";},
  x=>{x.providerDeployments.dpl_candidate.readyState="BUILDING";},
  x=>{x.providerDeployments.dpl_candidate.meta.orbitfsInstallationId="wrong";},
  x=>{x.production.prj_base="dpl_candidate";},
  x=>{x.local.detail.updateDatabaseCompleted=false;},
  x=>{x.local.detail.basePatchPhase="promoting";},
  x=>{x.local.detail.basePatchSubmission.projectId="wrong";}
 ]){
  const f=recoveryFixture({interrupted:true,components:["base"],change});
  await assert.rejects(f.run(),e=>["PROVIDER_RECEIPT_REQUIRED","PROVIDER_RECONCILIATION_REQUIRED"].includes(e.code));
  assert.equal(f.finished.length,0);
  assert.equal(f.reports.length,0);
  assert.equal(f.writes.length,0);
 }
});
test("combined or partially promoted updates are not automatically settled as failed builds",async()=>{
 const f=recoveryFixture({interrupted:true,components:["base","mcp"]});
 await assert.rejects(f.run(),e=>e.code==="PROVIDER_RECONCILIATION_REQUIRED");
 assert.equal(f.finished.length,0);
});

test("interrupted recovery verifies the known candidate directly and handles a missing failure receipt",async()=>{
 const f=recoveryFixture({interrupted:true,components:["base"],change:x=>{x.authority.reported_phase=null;x.local.detail.basePatchDeploymentId="dpl_candidate";x.local.detail.basePatchPhase="building";x.candidates.length=0;}});
 const result=await f.run();
 assert.equal(result.operation.state,"failed");
 assert.equal(f.finished[0][3],f.heartbeat);
 assert.ok(!f.reads.some(path=>path.startsWith("/v6/deployments?")));
 assert.equal(result.operation.result.recoveredCandidate.deploymentId,"dpl_candidate");
});
test("submission checkpoints precede provider calls and require completed migrations",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const base=source.slice(source.indexOf("async function applyBaseUpdatePatch"),source.indexOf("function expectedEngineProjectName"));
 assert.ok(base.indexOf("basePatchSubmission:")>0&&base.indexOf("basePatchSubmission:")<base.indexOf('"/v13/deployments"'));
 const engine=source.slice(source.indexOf("async function applyEngineUpdatePayload"),source.indexOf("async function rollbackEngineUpdatePayload"));
 assert.ok(engine.indexOf('enginePhase:"submitting"')>0&&engine.indexOf('enginePhase:"submitting"')<engine.indexOf('"/v13/deployments"'));
 assert.ok(engine.indexOf('enginePhase:"promoting"')<engine.indexOf('"/promote/"'));
 const update=source.slice(source.indexOf("let basePatchResult:any=null"));
 assert.ok(update.indexOf("updateDatabaseCompleted:true")>update.indexOf("await applyCustomerDatabaseMigrations"));
 assert.ok(update.indexOf("updateDatabaseCompleted:true")<update.indexOf("await applyBaseUpdatePatch"));
});


test("Base patch ancestry is checked before the customer database mutation boundary",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const preflight=source.slice(source.indexOf("async function prepareBaseUpdatePatch"),source.indexOf("async function applyBaseUpdatePatch"));
 assert.match(preflight,/head=assertBasePatchSuccessor/);
 assert.match(preflight,/assertBasePatchSuccessor\(head,patch\?\.baseSource/);
 assert.match(preflight,/install\.release_sha256/);
 const prepared=source.indexOf("const preparedBase=appliesBase?await prepareBaseUpdatePatch");
 assert.ok(prepared>0&&prepared<source.indexOf("await markUpdateMutation()",prepared));
 assert.ok(prepared<source.indexOf("await applyUpdateBaseDatabaseMigrations",prepared));
 assert.match(source,/UPDATE_AUTHORITY_CHECKSUM_MISMATCH/);
 assert.match(source,/UPDATE_AUTHORITY_VERSION_MISMATCH/);
 assert.match(source,/installedInventorySnapshot/);
});
test("completed receipt recovery verifies both authorized project groups",async()=>{
 const pin=x=>{
  x.authority.authorization.providerTargetReceiptVersion=1;
  x.authority.authorization.installedInventorySnapshot={baseProjectId:"prj_base",baseDeploymentId:"dpl_old_base",engineProjectId:"prj_engine",engineDeploymentId:"dpl_old_engine"};
  x.receipt.provider_targets={base:{projectId:"prj_base",deploymentId:"dpl_base"},engine:{projectId:"prj_engine",deploymentId:"dpl_engine"}};
 };
 const f=recoveryFixture({change:pin});
 const result=await f.run();
 assert.equal(result.operation.state,"completed");
 assert.equal(f.finished.length,1);
 for(const change of [
  x=>{delete x.receipt.provider_targets.engine;},
  x=>{x.receipt.provider_targets.engine.projectId="other";},
  x=>{x.receipt.provider_targets.engine.deploymentId="other";},
  x=>{x.authority.authorization.installedInventorySnapshot.engineDeploymentId="dpl_engine";}
 ]){
  const invalid=recoveryFixture({change:x=>{pin(x);change(x);}});
  await assert.rejects(invalid.run(),e=>e.code==="PROVIDER_RECEIPT_REQUIRED");
  assert.equal(invalid.finished.length,0);
 }
 const replay=recoveryFixture({replay:true,change:pin});
 await replay.run();
 assert.equal(replay.reports[0].providerTargets.base.deploymentId,"dpl_base");
 assert.equal(replay.reports[0].providerTargets.engine.deploymentId,"dpl_engine");
});


test("forward component updates use the exact installed version and channel before any mutation",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const inventory=source.slice(source.indexOf("export async function verifiedInstalledInventory"),source.indexOf("async function verifiedSelectedEngineHostUrl"));
 assert.match(inventory,/active\.deploymentId/);
 assert.match(inventory,/active\.releaseId/);
 assert.match(inventory,/chain\.at\(-1\)\?\.version/);
 const start=source.indexOf("const pinnedVersions=");
 const mutation=source.indexOf("await markUpdateMutation()",start);
 for(const code of ["UPDATE_COMPONENT_DOWNGRADE_FORBIDDEN","BASE_COMPATIBILITY_CHANNEL_MISMATCH","INSTALLED_COMPONENT_VERSION_REQUIRED"])assert.ok(source.indexOf(code,start)>start&&source.indexOf(code,start)<mutation);
 const preflight=source.slice(source.indexOf("async function prepareDirectEngineUpdate"),source.indexOf("async function signedEngineHealth"));
 assert.doesNotMatch(preflight,/await writeEngineCheckpoint/);
 assert.match(source,/activeBasePatchChain\.at\(-2\)\?\.version\|\|install\.release_version/);
});


test("combined rollback validates both targets and all predecessor versions before any provider rollback",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const rollback=source.slice(source.indexOf("export async function rollbackCustomerUpdate"),source.indexOf("type OperationProgress"));
 const firstMutation=rollback.indexOf("engineResult=await rollbackEngineUpdatePayload");
 assert.ok(firstMutation>0);
 for(const check of ["await verifyBasePatchDeployment","await prepareEngineRollback","UPDATE_ROLLBACK_VERSION_UNVERIFIED","UPDATE_ROLLBACK_PREDECESSOR_MISMATCH"])assert.ok(rollback.indexOf(check)>0&&rollback.indexOf(check)<firstMutation,check);
});
test("rollback recovery refuses a different predecessor than the authoritative snapshot",async()=>{
 const pin=x=>{x.authority.authorization.rollbackTargetSnapshot={base:{projectId:"prj_base",deploymentId:"dpl_base"},engine:{projectId:"prj_engine",deploymentId:"dpl_engine"}};};
 const f=recoveryFixture({rollback:true,change:pin});
 await f.run();
 assert.equal(f.finished.length,1);
 const invalid=recoveryFixture({rollback:true,change:x=>{pin(x);x.authority.authorization.rollbackTargetSnapshot.engine.deploymentId="other";}});
 await assert.rejects(invalid.run(),e=>e.code==="PROVIDER_RECEIPT_REQUIRED");
 assert.equal(invalid.finished.length,0);
});


function restoredCombinedFixture(change){
 return recoveryFixture({interrupted:true,components:["base","mcp"],change:x=>{
  const {authority,local,candidates,providerDeployments}=x;
  const inventory={base:true,baseProjectId:"prj_base",baseDeploymentId:"dpl_base",engineHost:true,engineProjectId:"prj_engine",engineDeploymentId:"dpl_engine",addons:["mcp"],componentVersions:{base:"1.0.0",mcp:"1.0.0"}};
  authority.authorization.providerTargetReceiptVersion=1;
  authority.authorization.installedInventorySnapshot=inventory;
  x.setObservedInventory(structuredClone(inventory));
  const baseCandidate=candidates[0];
  baseCandidate.readyState="READY";
  local.detail.basePatchPhase="promoted";
  local.detail.basePatchDeploymentId=baseCandidate.id;
  local.result={recovery:{base:{ok:true,restoredDeploymentId:"dpl_base"},engine:{ok:false,reconciliationRequired:true}}};
  const engineCandidate={...baseCandidate,id:"dpl_engine_candidate",uid:"dpl_engine_candidate",projectId:"prj_engine",readyState:"ERROR"};
  candidates.push(engineCandidate);providerDeployments[engineCandidate.id]=engineCandidate;
  local.detail.engineSubmission={...local.detail.basePatchSubmission,projectId:"prj_engine",previousDeploymentId:"dpl_engine"};
  local.detail.enginePhase="building";
  local.detail.engineDeploymentId=engineCandidate.id;
  change?.(x);
 }});
}
test("combined Update can settle only when all candidate states and restored prior inventory are verified",async()=>{
 const f=restoredCombinedFixture();
 const result=await f.run();
 assert.equal(result.operation.state,"failed");
 assert.equal(result.operation.result.recoveredCandidates.length,2);
 assert.equal(f.finished[0][2].providerState,"combined_prior_targets_ready");
 assert.equal(f.finished[0][3],f.heartbeat);
 assert.equal(f.reports.length,0);
});
test("combined recovery retains ownership for a live promotion, missing restoration receipt, or changed inventory",async()=>{
 for(const change of [
  x=>{x.production.prj_base="dpl_candidate";},
  x=>{x.local.result.recovery.base.ok=false;},
  x=>{x.providerDeployments.dpl_engine_candidate.readyState="BUILDING";},
  x=>{x.setObservedInventory({...x.authority.authorization.installedInventorySnapshot,componentVersions:{base:"1.0.0",mcp:"9.0.0"}});},
  x=>{x.local.detail.engineSubmission.releaseId="wrong";}
 ]){
  const f=restoredCombinedFixture(change);
  await assert.rejects(f.run(),e=>["PROVIDER_RECEIPT_REQUIRED","PROVIDER_RECONCILIATION_REQUIRED"].includes(e.code));
  assert.equal(f.finished.length,0);
  assert.equal(f.writes.length,0);
 }
});


test("combined Updates stage both candidates before either production promotion",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const update=source.slice(source.indexOf("let basePatchResult:any=null"),source.indexOf("const parsed=await readBasePackage(release);",source.indexOf("let basePatchResult:any=null")));
 const baseStage=update.indexOf("stagedBase=await applyBaseUpdatePatch");
 const engineStage=update.indexOf("stagedEngine=await applyEngineUpdatePayload");
 const basePromote=update.indexOf("basePatchResult=await stagedBase.promote()");
 const enginePromote=update.indexOf("engineResult=await stagedEngine.promote()");
 assert.ok(baseStage>0&&engineStage>baseStage&&basePromote>engineStage&&enginePromote>basePromote);
 for(const [start,end,phase] of [["async function applyBaseUpdatePatch","function expectedEngineProjectName","basePatchPhase"],["async function applyEngineUpdatePayload","async function prepareEngineRollback","enginePhase"]]){
  const body=source.slice(source.indexOf(start),source.indexOf(end));
  const stage=body.indexOf(phase+':"staged"'),deferred=body.indexOf("promote:async()=>"),promotion=body.indexOf('"/promote/"');
  assert.ok(stage>0&&deferred>stage&&promotion>deferred);
  assert.ok(body.indexOf("await heartbeatExecutionLease",deferred)<promotion);
 }
});


test("an interrupted stage plan reconciles a staged Base and unsubmitted Engine only with complete prior inventory",async()=>{
 const f=restoredCombinedFixture(x=>{
  x.local.detail.updateStagePlanVersion=1;
  x.local.detail.components=["base","mcp"];
  x.local.detail.basePatchPhase="staged";
  x.local.detail.enginePhase="not_started";
  delete x.local.detail.engineSubmission;
  delete x.local.detail.engineDeploymentId;
  x.local.result=null;
 });
 const result=await f.run();
 assert.equal(result.operation.state,"failed");
 assert.equal(result.operation.result.recoveredCandidates.length,2);
 assert.equal(result.operation.result.recoveredCandidates[1].providerState,"not_started");
 assert.equal(f.finished.length,1);
});
test("staged recovery cannot treat a recorded submission as never started",async()=>{
 const f=restoredCombinedFixture(x=>{
  x.local.detail.updateStagePlanVersion=1;
  x.local.detail.components=["base","mcp"];
  x.local.detail.basePatchPhase="staged";
  x.local.detail.enginePhase="not_started";
 });
 await assert.rejects(f.run(),e=>e.code==="PROVIDER_RECONCILIATION_REQUIRED");
 assert.equal(f.finished.length,0);
});
test("partial promotion failure keeps exact candidate recovery handles and renews authority before mutations",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 assert.match(source,/if\(stagedBase&&!basePatchResult\)\{try\{recovery\.base=await stagedBase\.recover/);
 assert.match(source,/if\(stagedEngine&&!engineResult\)\{try\{recovery\.engine=await stagedEngine\.recover/);
 assert.match(source,/if\(hostId===deploymentId\)\{[\s\S]*?await commitEngineInventory/);
 assert.match(source,/if\(production\.id!==deploymentId\)fail\("Engine promotion outcome remains uncertain"/);
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 assert.match(ledger,/\.eq\("id",id\)\.in\("state",\[\.\.\.ACTIVE_STATES\]\)/);
});


test("domain routing and health synchronization use exact current production and never adopt unrelated aliases",()=>{
 const route=read("src/app/api/orbitfs/installations/[id]/domain/route.ts");
 const deployment=read("src/lib/orbitfs-deployment.ts");
 const ui=read("src/app/portal/orbitfs/base/BaseManagementClient.tsx");
 const domain=route.slice(route.indexOf("async function domainState"),route.indexOf("async function checkAlias"));
 assert.match(domain,/productionVerified/);
 assert.match(domain,/alias\?\.deploymentId/);
 assert.match(domain,/dns\?\.configured&&dns\?\.configError===null/);
 assert.match(domain,/providerDrift:state\.verified&&!providerVerified/);
 const sync=deployment.slice(deployment.indexOf("export async function syncDeployment"));
 assert.match(sync,/project\?\.targets\?\.production\?\.id/);
 assert.match(sync,/order\("created_at",\{ascending:false\}\)\.limit\(1\)/);
 assert.match(sync,/\.eq\("vercel_deployment_id",install\.vercel_deployment_id\)/);
 assert.match(deployment,/currentProjectId&&currentProjectId!==projectId/);
 assert.match(deployment,/preference\.verified&&selected/);
 assert.match(ui,/baseDomainState\?\.providerDrift===true/);
});


function domainRecoveryFixture(change){
 return recoveryFixture({change:x=>{
  const {authority,local,install}=x;
  local.action="lifecycle";local.detail.authorityClaim.kind="lifecycle";local.detail.lifecycleAction="domain";
  local.vercel_project_id=install.vercel_project_id;local.vercel_deployment_id=install.vercel_deployment_id;
  local.detail.options={domainAction:"save",domainMode:"vercel",domainName:"chosen.vercel.app",releaseLicense:false};
  authority.operation_kind="lifecycle";authority.authorization={lifecycleAction:"domain",releaseLicense:false};
  const panel={mode:"vercel",domain_name:"chosen.vercel.app",verified:true,effective_url:"https://chosen.vercel.app",generated_domain:"base.vercel.app",project_id:"prj_base",deployment_id:"dpl_base",updated_at:authority.heartbeat_at};
  const receipt={operationId:local.id,action:"domain",installationId:install.installation_id,licenseId:authority.license_id,panelDomain:panel};
  x.setLifecycleReceipt(receipt);x.setDomainAuthority({...panel});x.setDomainAlias({projectId:"prj_base",deploymentId:"dpl_base"});
  install.updated_at=authority.heartbeat_at;
  change?.(x,receipt,panel);
 }});
}
test("completed domain receipt restores the Billing mirror without changing provider configuration",async()=>{
 const f=domainRecoveryFixture();
 const result=await f.run();
 assert.equal(result.operation.state,"completed");
 assert.equal(f.finished[0][2].providerState,"lifecycle_verified");
 assert.equal(f.finished[0][3],f.heartbeat);
 assert.equal(f.mirrorWrites[0].production_url,"https://chosen.vercel.app");
 assert.equal(f.mirrorWrites[0].metadata.baseDomain.domainName,"chosen.vercel.app");
 assert.equal(f.reports.length,0);
});
test("domain recovery refuses changed authority, alias routing and unrelated receipt identity",async()=>{
 for(const change of [
  x=>x.setDomainAlias({projectId:"prj_other",deploymentId:"dpl_base"}),
  x=>x.setDomainAlias({projectId:"prj_base",deploymentId:"dpl_other"}),
  (x,receipt,panel)=>x.setDomainAuthority({...panel,domain_name:"other.vercel.app"}),
  (x,receipt)=>{receipt.operationId="wrong";},
  x=>{x.local.detail.options.domainName="wrong.vercel.app";}
 ]){
  const f=domainRecoveryFixture(change);
  await assert.rejects(f.run(),e=>["PROVIDER_RECEIPT_REQUIRED","PROVIDER_RECONCILIATION_REQUIRED"].includes(e.code));
  assert.equal(f.finished.length,0);assert.equal(f.mirrorWrites.length,0);
 }
});
test("verified externally restored promotion can reconcile without the dead executor's restoration receipt",async()=>{
 const f=restoredCombinedFixture(x=>{
  x.local.detail.updateStagePlanVersion=1;x.local.detail.components=["base","mcp"];
  x.local.result=null;
 });
 const result=await f.run();
 assert.equal(result.operation.state,"failed");
 assert.equal(result.operation.result.recoveredCandidates.length,2);
 assert.equal(f.finished.length,1);
});
test("an uncertain promoting request without a restoration receipt cannot be treated as restored",async()=>{
 const f=restoredCombinedFixture(x=>{
  x.local.detail.updateStagePlanVersion=1;x.local.detail.components=["base","mcp"];
  x.local.detail.basePatchPhase="promoting";x.local.result=null;
 });
 await assert.rejects(f.run(),e=>e.code==="PROVIDER_RECONCILIATION_REQUIRED");
 assert.equal(f.finished.length,0);
});


function preservedLifecycleFixture(change){
 return recoveryFixture({change:x=>{
  const {authority,local,install}=x;
  local.action="lifecycle";local.detail.authorityClaim.kind="lifecycle";local.detail.lifecycleAction="undeploy";
  local.detail.jobId="job-1";local.detail.databaseProjectRef="db-1";local.vercel_project_id="prj_base";
  local.detail.options={removeDatabase:false,removeStorage:false,releaseLicense:false};
  authority.operation_kind="lifecycle";authority.authorization={lifecycleAction:"undeploy",releaseLicense:false};
  const receipt={operationId:local.id,installationId:install.installation_id,licenseId:authority.license_id,action:"undeploy",jobId:"job-1",releaseLicense:false,activationStatus:"active"};
  const job={id:"job-1",action:"undeploy",status:"completed",providerVerified:true,result:{jobId:"job-1"},plan:{installationId:install.installation_id,resources:{panel:{projectId:"prj_base"},database:{projectRef:"db-1"}}}};
  install.vercel_project_id=null;install.vercel_deployment_id=null;install.state="awaiting_vercel";
  x.setLifecycleReceipt(receipt);x.setLifecycleJob(job);
  change?.(x,receipt,job);
 }});
}
test("completed data-preserving lifecycle job can release its exact authority lock without repeating deletion",async()=>{
 const f=preservedLifecycleFixture();
 const result=await f.run();
 assert.equal(result.operation.state,"completed");
 assert.equal(result.operation.result.jobId,"job-1");
 assert.equal(f.finished[0][2].providerState,"lifecycle_verified");
 assert.equal(f.finished[0][3],f.heartbeat);
 assert.equal(f.reports.length,0);
});
test("lifecycle recovery rejects destructive, incomplete or unverified jobs",async()=>{
 for(const change of [
  x=>{x.local.detail.options.removeDatabase=true;},
  (x,receipt)=>{receipt.releaseLicense=true;},
  (x,receipt)=>{receipt.activationStatus="released";},
  (x,receipt,job)=>{job.status="partial";},
  (x,receipt,job)=>{job.providerVerified=false;},
  (x,receipt,job)=>{job.plan.resources.panel.projectId="wrong";}
 ]){
  const f=preservedLifecycleFixture(change);
  await assert.rejects(f.run(),e=>["PROVIDER_RECEIPT_REQUIRED","PROVIDER_RECONCILIATION_REQUIRED"].includes(e.code));
  assert.equal(f.finished.length,0);assert.equal(f.writes.length,0);
 }
});


test("unreported domain changes recover only an already verified requested provider address",async()=>{
 const f=domainRecoveryFixture((x,receipt,panel)=>{
  x.authority.reported_phase=null;x.setLifecycleReceipt(null);
  x.setDomainAuthority({...panel,mode:"generated",domain_name:null,effective_url:"https://base.vercel.app"});
 });
 const result=await f.run();
 assert.equal(result.operation.state,"completed");
 assert.equal(f.reports.length,1);
 assert.equal(f.reports[0].panel_domain.domain_name,"chosen.vercel.app");
 assert.equal(f.mirrorWrites[0].production_url,"https://chosen.vercel.app");
 assert.equal(f.finished[0][2].providerState,"lifecycle_verified");
});
test("missing domain receipt cannot authorize another provider change or unknown routing",async()=>{
 const f=domainRecoveryFixture((x,receipt,panel)=>{
  x.authority.reported_phase=null;x.setLifecycleReceipt(null);
  x.setDomainAuthority({...panel,mode:"generated",domain_name:null,effective_url:"https://base.vercel.app"});
  x.setDomainAlias({projectId:"prj_other",deploymentId:"dpl_other"});
 });
 await assert.rejects(f.run(),e=>["PROVIDER_RECEIPT_REQUIRED","PROVIDER_RECONCILIATION_REQUIRED"].includes(e.code));
 assert.equal(f.reports.length,0);
 assert.equal(f.finished.length,0);
 assert.equal(f.mirrorWrites.length,0);
});


test("unreported custom domain recovers a pending routing selection only through its verified generated fallback",async()=>{
 const f=domainRecoveryFixture((x,receipt,panel)=>{
  x.authority.reported_phase=null;x.setLifecycleReceipt(null);
  x.local.detail.options={domainAction:"save",domainMode:"custom",domainName:"customer.example.test",releaseLicense:false};
  x.setDomainAuthority({...panel,mode:"generated",domain_name:null,effective_url:"https://base.vercel.app"});
  x.setDomainEntries([{name:"customer.example.test",verified:false}]);x.setDomainConfig({misconfigured:true});
 });
 await f.run();
 assert.equal(f.reports[0].panel_domain.verified,false);
 assert.equal(f.mirrorWrites[0].production_url,"https://base.vercel.app");
});
test("domain replay refuses a changed local deployment identity and missing custom DNS evidence",async()=>{
 for(const change of [
  x=>{x.local.vercel_deployment_id="wrong";},
  x=>{x.local.detail.options={domainAction:"save",domainMode:"custom",domainName:"customer.example.test",releaseLicense:false};x.setDomainEntries([{name:"customer.example.test",verified:true}]);x.setDomainConfig(null);}
 ]){
  const f=domainRecoveryFixture((x,receipt,panel)=>{
   x.authority.reported_phase=null;x.setLifecycleReceipt(null);
   x.setDomainAuthority({...panel,mode:"generated",domain_name:null,effective_url:"https://base.vercel.app"});
   change(x);
  });
  await assert.rejects(f.run(),e=>["PROVIDER_RECEIPT_REQUIRED","PROVIDER_RECONCILIATION_REQUIRED"].includes(e.code));
  assert.equal(f.reports.length,0);assert.equal(f.finished.length,0);
 }
});


test("Engine alias rebind refuses unrelated or unverified existing deployment ownership",async()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const start=source.indexOf("async function rebindSelectedEngineVercelAlias"),end=source.indexOf("\n}",start)+2;
 const compiled=ts.transpileModule(source.slice(start,end),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 for(const alias of [{projectId:"prj_other",deploymentId:"dpl_other"},{deploymentId:"dpl_other"}]){
  let writes=0;
  const run=vm.runInNewContext(compiled+"\nrebindSelectedEngineVercelAlias",{vercelApi:async(user,path,options)=>{if(options?.method==="POST")writes++;return alias;},currentExecutionLease:()=>({acquired:true,authorized:true}),heartbeatExecutionLease:async()=>{},fail:(message,status,code)=>{throw Object.assign(new Error(message),{code,status});}});
  await assert.rejects(run({auth_user_id:"u"},{domainMode:"vercel",domainName:"engine.vercel.app"},"dpl_new","prj_engine"),e=>e.code==="ENGINE_VERCEL_ALIAS_UNAVAILABLE");
  assert.equal(writes,0);
 }
});
test("Engine alias rebind is idempotent and verifies the exact updated deployment",async()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const start=source.indexOf("async function rebindSelectedEngineVercelAlias"),end=source.indexOf("\n}",start)+2;
 const compiled=ts.transpileModule(source.slice(start,end),{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText;
 for(const initial of ["dpl_old","dpl_new"]){
  let target=initial,writes=0,heartbeats=0;
  const run=vm.runInNewContext(compiled+"\nrebindSelectedEngineVercelAlias",{vercelApi:async(user,path,options)=>{if(options?.method==="POST"){writes++;target="dpl_new";}return {projectId:"prj_engine",deploymentId:target};},currentExecutionLease:()=>({acquired:true,authorized:true}),heartbeatExecutionLease:async()=>{heartbeats++;},fail:(message,status,code)=>{throw Object.assign(new Error(message),{code,status});}});
  await run({auth_user_id:"u"},{domainMode:"vercel",domainName:"engine.vercel.app"},"dpl_new","prj_engine");
  assert.equal(writes,initial==="dpl_new"?0:1);
  assert.equal(heartbeats,writes);
 }
});


function manualRestorationFixture(change){
 return restoredCombinedFixture(x=>{
  x.local.detail.updateStagePlanVersion=1;x.local.detail.components=["base","mcp"];
  x.local.detail.enginePhase="committed";
  x.local.result=null;
  x.providerDeployments.dpl_engine_candidate.readyState="READY";
  change?.(x);
 });
}
test("manual restoration claims exact stale authority before execution and verifies complete prior inventory",async()=>{
 const f=manualRestorationFixture();
 const result=await f.restore();
 assert.equal(result.operation.state,"failed");
 assert.equal(f.restorationClaims.length,1);
 assert.equal(f.restorations.length,1);
 assert.equal(f.restorationClaims[0].plan.base.previousDeploymentId,"dpl_base");
 assert.equal(f.restorationClaims[0].plan.engine.candidateDeploymentId,"dpl_engine_candidate");
 assert.equal(f.finished[0][2].providerState,"manual_restoration_verified");
 assert.equal(f.finished[0][0].recoveryToken,f.restorationClaims[0].token);
});
test("manual restoration rejects recent, completed, or mismatched original operations",async()=>{
 for(const change of [
  x=>{x.authority.heartbeat_at=new Date().toISOString();},
  x=>{x.authority.reported_phase="completed";},
  x=>{x.local.detail.basePatchSubmission.previousDeploymentId="other";},
  x=>{x.local.detail.engineDeploymentId="";},
  x=>{x.local.detail.updateDatabaseCompleted=false;}
 ]){
  const f=manualRestorationFixture(change);
  await assert.rejects(f.restore(),e=>["PROVIDER_RECONCILIATION_REQUIRED","RECOVERY_PLAN_INVALID"].includes(e.code));
  assert.equal(f.restorationClaims.length,0);assert.equal(f.restorations.length,0);
 }
});
test("manual restoration retains authority if the restored inventory does not match",async()=>{
 const f=manualRestorationFixture(x=>x.setObservedInventory({...x.authority.authorization.installedInventorySnapshot,componentVersions:{base:"99.0.0"}}));
 await assert.rejects(f.restore(),e=>e.code==="PROVIDER_RECONCILIATION_REQUIRED");
 assert.equal(f.restorationClaims.length,1);assert.equal(f.finished.length,0);
});


test("manual restoration refuses a changed confirmed plan before claiming authority",async()=>{
 const f=manualRestorationFixture();
 await assert.rejects(f.restore({base:{projectId:"prj_base",previousDeploymentId:"different",candidateDeploymentId:"dpl_candidate"}}),e=>e.code==="RECOVERY_PLAN_INVALID");
 assert.equal(f.restorationClaims.length,0);
 assert.equal(f.restorations.length,0);
});
test("customer restoration confirmation is separate from read-only reconciliation and pins the exact plan",()=>{
 const route=read("src/app/api/orbitfs/installations/[id]/operations/reconcile/route.ts");
 const ui=read("src/app/portal/orbitfs/releases/UpdateReleaseClient.tsx");
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 const recovery=read("src/lib/orbitfs-operation-recovery.ts");
 assert.match(route,/body\.confirmRestoration!==true/);
 assert.match(route,/restoreInterruptedUpdate\(install,String\(body\.operationId\|\|""\),body\.restorationPlan\)/);
 assert.match(ui,/restorationPlan:confirmation\?\.restorationPlan/);
 assert.match(ledger,/\.is\("detail->>manualRecoveryClaimed",null\)/);
 const body=recovery.slice(recovery.indexOf("export async function restoreInterruptedUpdate"));
 assert.ok(body.indexOf("await claimManualRestoration")<body.indexOf("manualRecoveryClaimed:true"));
 assert.ok(body.indexOf("manualRecoveryClaimed:true")<body.indexOf("await withExecutionLease"));
 assert.ok(body.indexOf("await verifiedInstalledInventory")<body.indexOf("await finishExecutionLease"));
});


function manualExecutorFixture({engine=false,change}={}){
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const start=source.indexOf("export async function prepareManualUpdateRestoration"),end=source.indexOf("async function prepareEngineRollback",start);
 const compiled=ts.transpileModule(source.slice(start,end),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
 const operationId="11111111-1111-4111-8111-111111111111",installationId="installation-1",releaseId="update-1";
 const inventory={baseProjectId:"prj_base",baseDeploymentId:"dpl_base",engineProjectId:"prj_engine",engineDeploymentId:"dpl_engine",componentVersions:{base:"1.0.0",mcp:"1.0.0"}};
 const install={installation_id:installationId,auth_user_id:"customer-1",vercel_project_id:"prj_base",vercel_deployment_id:"dpl_base",metadata:{}};
 const authority={operation_id:operationId,installation_id:installationId,release_id:releaseId,authorization:{installedInventorySnapshot:inventory,executionComponents:engine?["base","mcp"]:["base"]}};
 const local={id:operationId,detail:{basePatchPhase:"promoted",enginePhase:"committed"}};
 const plan={base:{projectId:"prj_base",previousDeploymentId:"dpl_base",candidateDeploymentId:"dpl_next_base"},...(engine?{engine:{projectId:"prj_engine",previousDeploymentId:"dpl_engine",candidateDeploymentId:"dpl_next_engine"}}:{})};
 const production={prj_base:"dpl_next_base",prj_engine:"dpl_next_engine"};
 const meta={orbitfsOperationId:operationId,orbitfsInstallationId:installationId,orbitfsReleaseId:releaseId};
 const priorEngine={releaseId:"engine-old",deploymentId:"dpl_engine",componentVersions:{mcp:"1.0.0"},fileInventory:[{file:"a"}]};
 const checkpoint={format:"orbitfs-billing-engine-checkpoint-v1",operationId,installationId,releaseId,projectId:"prj_engine",previousDeploymentId:"dpl_engine",candidateDeploymentId:"dpl_next_engine",previousHost:{},previousEngine:priorEngine,components:["mcp"]};
 const host={projectId:"prj_engine",deploymentId:"dpl_next_engine"};
 let active={releaseId,deploymentId:"dpl_next_engine",componentVersions:{mcp:"2.0.0"}};
 let lease=null;
 const writes=[];
 change?.({plan,production,meta,checkpoint,host,authority,local,install});
 const provider=async(_install,projectId,deploymentId)=>({id:deploymentId,projectId,target:"production",meta,url:"provider.vercel.app"});
 const exports={};
 const vmContext={exports,fail:(message,status,code)=>{throw Object.assign(new Error(message),{status,code});},
  currentExecutionLease:()=>lease,
  heartbeatExecutionLease:async l=>{assert.equal(l?.recoveryToken,"fence");},
  verifyBasePatchDeployment:provider,verifyEngineDeployment:async(i,id,p)=>provider(i,p,id),
  basePatchProduction:async(i,p)=>production[p],
  productionEngineDeployment:async(i,p)=>({id:production[p],project:{name:"engine"}}),
  verifyBasePatchPromotion:async(i,p,d)=>assert.equal(production[p],d),
  verifyPromotedEngine:async(i,p,d)=>assert.equal(production[p],d),
  ensureSelectedBaseVercelAliasOnDeployment:async()=>{},
  restoreBasePatchDeployment:async(i,c,p)=>{assert.equal(production.prj_base,c);writes.push("base:"+p);production.prj_base=p;},
  readEngineSetting:async(i,key)=>key==="updates.active_release"?{engine:active}:checkpoint,
  checkpointKey:id=>"checkpoint:"+id,
  selectedEngineHostState:async()=>host,
  verifiedSelectedEngineHostUrl:async()=>"https://engine.vercel.app",
  requireSystem:async()=>{throw Error("Ordinary rollback authorization must not be called under an exact recovery fence");},
  confirmProviderMutation:async(submit,verify)=>{await submit();await verify();},
  vercelApi:async(u,path,opts)=>{assert.equal(opts.method,"POST");assert.ok(["/v9/projects/prj_engine/rollback/dpl_engine","/v9/projects/prj_base/rollback/dpl_base"].includes(path));if(path.includes("prj_base")){writes.push("base:dpl_base");production.prj_base="dpl_base";}else{writes.push("engine:dpl_engine");production.prj_engine="dpl_engine";}},
  rebindSelectedEngineVercelAlias:async()=>{},signedEngineHealth:async()=>{},
  commitEngineInventory:async(i,id,patch,restored)=>{assert.equal(id,"dpl_next_engine");assert.equal(patch.deploymentId,"dpl_engine");writes.push("inventory:dpl_engine");host.deploymentId=patch.deploymentId;active=restored;},
  writeEngineCheckpoint:async(i,id,value)=>{assert.equal(id,operationId);assert.equal(value.phase,"rolled_back");writes.push("checkpoint");},
  normalizedHttpsOrigin:value=>value
 };
 vm.runInNewContext(compiled,vmContext);
 return {prepare:()=>exports.prepareManualUpdateRestoration(install,plan,authority,local),authorize:()=>{lease={operationId,installationId,releaseId,acquired:true,authorized:true,recoveryToken:"fence"};},writes,production};
}
test("actual manual restoration executor preflights all targets before mutating and restores only the original predecessors",async()=>{
 const f=manualExecutorFixture({engine:true});
 const prepared=await f.prepare();
 assert.equal(f.writes.length,0);
 await assert.rejects(prepared.restore(),e=>e.code==="PROVIDER_RECONCILIATION_REQUIRED");
 assert.equal(f.writes.length,0);
 f.authorize();
 await prepared.restore();
 assert.deepEqual(f.writes,["engine:dpl_engine","inventory:dpl_engine","checkpoint","base:dpl_base"]);
 assert.equal(f.production.prj_base,"dpl_base");
 assert.equal(f.production.prj_engine,"dpl_engine");
});
test("actual restoration executor rejects unrelated production and invalid Engine checkpoint before any mutation",async()=>{
 for(const change of [
  x=>{x.production.prj_engine="unrelated";},
  x=>{x.checkpoint.previousEngine.componentVersions.mcp="9.0.0";},
  x=>{x.meta.orbitfsOperationId="other";},
  x=>{x.local.detail.basePatchPhase="staged";}
 ]){
  const f=manualExecutorFixture({engine:true,change});
  await assert.rejects(f.prepare(),e=>e.code==="PROVIDER_RECONCILIATION_REQUIRED");
  assert.equal(f.writes.length,0);
 }
});


function updateReviewFixture(){
 const compile=(path,require)=>{const exports={};vm.runInNewContext(ts.transpileModule(read(path),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,require});return exports;};
 const versions=compile("src/lib/orbitfs-version.ts",()=>{throw Error("Unexpected dependency")});
 const {previewUpdateReview}=compile("src/lib/orbitfs-update-review.ts",name=>{assert.equal(name,"./orbitfs-version");return versions;});
 const install={id:"local",vercel_project_id:"prj_base",vercel_deployment_id:"dpl_base",release_version:"1.0",release_id:"baseline"};
 const binding={license_product_key:"orbitfs_base",components:{orbitfs_mcp:true}};
 const snapshot={installationId:"local",inventory:{base:true,baseProjectId:"prj_base",baseDeploymentId:"dpl_base",engineHost:false,addons:[],componentVersions:{base:"1.0"}}};
 const release={components:["base","mcp"],manifest:{minimumBaseVersion:"1.0",componentVersions:{base:"1.1",mcp:"2.0"}}};
 return {previewUpdateReview,install,binding,snapshot,release};
}
test("customer Update review shows installed-only scope and component versions, not missing add-on installation",()=>{
 const {previewUpdateReview,install,binding,snapshot,release}=updateReviewFixture();
 const result=previewUpdateReview(release,snapshot,install,binding,"stable");
 assert.equal(result.ready,true);
 assert.equal(result.rows[0].state,"eligible");
 assert.equal(result.rows[0].installedVersion,"1.0");
 assert.equal(result.rows[0].targetVersion,"1.1");
 assert.equal(result.rows[1].state,"not_installed");
});
test("customer Update review rejects stale inventory, unknown targets, missing versions, downgrade and incompatible Base",()=>{
 const {previewUpdateReview,install,binding,snapshot,release}=updateReviewFixture();
 for(const [r,s,i,channel] of [
  [release,{...snapshot,installationId:"other"},install,"stable"],
  [release,snapshot,{...install,vercel_deployment_id:"other"},"stable"],
  [{...release,components:["unknown"]},snapshot,install,"stable"],
  [{...release,manifest:{...release.manifest,componentVersions:{}}},snapshot,install,"stable"],
  [{...release,manifest:{...release.manifest,componentVersions:{base:"0.9"}}},snapshot,install,"stable"],
  [{...release,manifest:{...release.manifest,operatorMinimumBaseVersion:"2.0"}},snapshot,install,"stable"],
  [{...release,manifest:{...release.manifest,baseCompatibilityChannel:"beta"}},snapshot,install,"stable"],
  [{...release,components:["mcp"]},snapshot,install,"stable"]
 ])assert.equal(previewUpdateReview(r,s,i,binding,channel).ready,false);
});
test("customer Update review distinguishes installed Engine components, licence and verified version evidence",()=>{
 const {previewUpdateReview,install,binding,snapshot,release}=updateReviewFixture();
 const engine={...snapshot,inventory:{...snapshot.inventory,engineHost:true,engineProjectId:"prj_engine",engineDeploymentId:"dpl_engine",addons:["mcp","apex"],componentVersions:{base:"1.0",mcp:"1.0","engine-shared":"1.0"}}};
 const r={components:["engine-shared","mcp","apex"],manifest:{minimumBaseVersion:"1.0",componentVersions:{"engine-shared":"1.1",mcp:"2.0",apex:"1.1"}}};
 const result=previewUpdateReview(r,engine,install,binding,"stable");
 assert.equal(result.ready,true);
 assert.equal(result.rows[2].state,"not_licensed");
 const licensed={...binding,components:{...binding.components,orbitfs_apex:true}};
 assert.equal(previewUpdateReview(r,engine,install,licensed,"stable").ready,false);
});


test("full Base recovery cannot select another published release or discard an active Base patch",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const body=source.slice(source.indexOf("export async function runCustomerDeployer"));
 assert.match(body,/action==="redeploy"\|\|action==="rollback"/);
 assert.match(body,/BASE_PATCH_RECOVERY_REQUIRED/);
 assert.match(body,/BASE_REDEPLOY_RELEASE_MISMATCH/);
 assert.match(body,/action==="redeploy"\?String\(install\.release_id\|\|""\):releaseId/);
 assert.match(body,/String\(install\.release_sha256\|\|""\)\.toLowerCase\(\)/);
 const customerRoute=read("src/app/api/orbitfs/installations/[id]/base/[action]/route.ts");
 const legacyRoute=read("src/app/api/orbitfs/installations/[id]/deploy/route.ts");
 assert.doesNotMatch(customerRoute,/releaseId=undefined;\s*version=undefined;/);
 assert.doesNotMatch(legacyRoute,/releaseId=undefined;\s*version=undefined;/);
});
test("customer review is provider-scoped and interrupted recovery is available without an applied Update",()=>{
 const ui=read("src/app/portal/orbitfs/releases/UpdateReleaseClient.tsx");
 const inventory=read("src/app/api/orbitfs/installations/[id]/inventory/route.ts");
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 assert.match(ui,/inventoryReady&&compatible/);
 assert.match(ui,/request===inventoryRequest\.current/);
 assert.match(ui,/blockingBaseOperation&&<div className="orbitV5UpdateHint" role="status"><b>Unfinished operation/);
 assert.match(ui,/confirmation\?\.installationId!==install\.id\|\|activeOperation\?\.id!==operationId/);
 assert.match(ui,/response\.operation\?\.result\?\.notApplicable===true/);
 assert.match(ledger,/notApplicable:lease\.notApplicable===true/);
 assert.match(inventory,/baseBaselineChannel:String\(release\.channel\)/);
});

test("released registry controls are separate from current installations and removal delegates to License Manager only",()=>{
 const route=read("src/app/api/admin/orbitfs/installations/route.ts");
 const ui=read("src/app/admin/orbitfs/installations/page.tsx");
 const api=read("src/lib/master-api.ts");
 assert.match(route,/masterInstallations\(100,!releasedOnly,releasedOnly\?"released":undefined\)/);
 assert.match(route,/if\(!releasedOnly\)for\(const local of localRows\.data\|\|\[\]\)/);
 assert.match(route,/authority_status:remote\.status/);
 assert.match(route,/operation_active:remote\.operation_active/);
 assert.match(route,/if\(action==="delete"/);
 assert.match(route,/body\.confirmRemoval!==true/);
 assert.match(route,/result\?\.historyRetained!==true/);
 assert.match(route,/result\?\.infrastructureChanged!==false/);
 assert.match(api,/qs\.set\("status",status\)/);
 assert.match(ui,/scope==="released"/);
 assert.match(ui,/confirmRemoval:true/);
 assert.match(ui,/item\.operation_active===false/);
 assert.doesNotMatch(route,/\.delete\(\)|\/v9\/projects|supabaseApi\(/);
});


test("database initialization exposes explicit preserve or fresh reset choices with exact target confirmation",async()=>{
 const {databaseInitializationChoice,planExistingBaseDatabase}=await import("../src/lib/base-install-contract.mjs");
 assert.equal(databaseInitializationChoice({}, "project-ref"),"initialize");
 assert.equal(databaseInitializationChoice({databaseMode:"update"},"project-ref"),"update");
 assert.throws(()=>databaseInitializationChoice({databaseMode:"fresh"},"project-ref"),e=>e.code==="DATABASE_RESET_CONFIRMATION_REQUIRED");
 assert.throws(()=>databaseInitializationChoice({databaseMode:"fresh",confirmDataLoss:true,confirmProjectRef:"wrong"},"project-ref"),e=>e.code==="DATABASE_RESET_CONFIRMATION_REQUIRED");
 assert.equal(databaseInitializationChoice({databaseMode:"fresh",confirmDataLoss:true,confirmProjectRef:"project-ref"},"project-ref"),"fresh");
 const old=[{id:"20260101000000",file:"a.sql",sha256:"a".repeat(64)}];
 const next=[...old,{id:"20260102000000",file:"b.sql",sha256:"b".repeat(64)}];
 assert.deepEqual(planExistingBaseDatabase(old,next,[]),[next[1]]);
 assert.deepEqual(planExistingBaseDatabase(old,next,[{migration_id:next[1].id,source_file:next[1].file,sha256:next[1].sha256}]),[]);
 assert.throws(()=>planExistingBaseDatabase(old,[{...old[0],sha256:"c".repeat(64)}],[]),e=>e.code==="BASE_MIGRATION_HISTORY_DIVERGED");
 assert.throws(()=>planExistingBaseDatabase(old,next,[{migration_id:next[1].id,source_file:next[1].file,sha256:"c".repeat(64)}]),e=>e.code==="BASE_MIGRATION_HISTORY_DIVERGED");
 assert.throws(()=>planExistingBaseDatabase(next,old,[]),e=>e.code==="BASE_MIGRATION_HISTORY_DIVERGED");
});
test("fresh database reset is scoped, transactional and explicitly fenced from provider mutation",()=>{
 const deployment=read("src/lib/orbitfs-deployment.ts");
 const reset=read("src/lib/base-install-contract.mjs");
 const route=read("src/app/api/orbitfs/installations/[id]/initialize/route.ts");
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 const portal=read("src/app/portal/orbitfs/base/BaseManagementClient.tsx");
 assert.match(reset,/RESTRICT/);
 assert.doesNotMatch(reset,/drop schema|drop database|cascade/i);
 assert.match(deployment,/databaseMode==="fresh"/);
 assert.match(deployment,/databaseMode==="update"/);
 assert.match(deployment,/await markUpdateMutation\(\)/);
 assert.match(deployment,/DATABASE_PROJECT_IN_USE/);
 assert.match(deployment,/DATABASE_SERVICE_PROJECT_FORBIDDEN/);
 assert.match(route,/databaseInitializationChoice/);
 assert.match(ledger,/databaseMode:input\.databaseMode/);
 assert.match(portal,/confirmDataLoss:true/);
 assert.match(portal,/Update existing database/);
});


test("Vercel project creation does not send unsupported nodeVersion; project update retains Node 22",async()=>{
 const source=read("src/lib/orbitfs-deployment.ts");
 const start=source.indexOf("export async function ensureVercelProject"),end=source.indexOf("async function upsertVercelEnv",start);
 const exports={};const requests=[];
 const install={id:"local",installation_id:"ofs_test",auth_user_id:"customer"};
 const db={from:()=>({update:patch=>({eq:()=>({select:()=>({single:async()=>({data:{...install,...patch}})})})})})};
 vm.runInNewContext(ts.transpileModule(source.slice(start,end),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,billingOrbitfsConfig:async()=>({panel_project_prefix:"orbitfs"}),vercelAccessToken:async()=>({teamId:"team_customer"}),vercelApi:async(user,path,options)=>{requests.push({path,method:options.method,body:JSON.parse(options.body)});return {id:"prj_customer",name:"orbitfs-ofs_test"};},licenseDb:()=>db,event:async()=>{}});
 await exports.ensureVercelProject(install);
 assert.equal(requests[0].path,"/v11/projects");
 assert.equal(requests[0].method,"POST");
 assert.equal(Object.hasOwn(requests[0].body,"nodeVersion"),false);
 const protection=source.slice(source.indexOf("export async function ensureStandardPanelProtection"),start);
 assert.match(protection,/method:"PATCH",body:JSON\.stringify\(\{nodeVersion:"22\.x"\}\)/);
});
test("only a definitive rejected project creation is settled without retaining an uncertain provider lock",()=>{
 const source=read("src/lib/orbitfs-deployment.ts");
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 assert.match(source,/code:"VERCEL_PROJECT_CREATE_REJECTED"/);
 assert.match(source,/providerProjectCreationRejected:true/);
 assert.match(ledger,/action==="deploy"&&!install\.vercel_project_id&&error\?\.providerProjectCreationRejected===true/);
});


test("deployer incident registry preserves original failure independently from recovery and never returns raw provider secrets",async()=>{
 const {createDeploymentIncident}=await import("../src/lib/orbitfs-deployment-diagnostics.mjs");
 const raw='Vercel API 400: {"error":{"code":"bad_request","message":"Invalid request: should NOT have additional property \x60nodeVersion\x60."},"token":"secret-value"}';
 const incident=createDeploymentIncident({operationId:"op-1",action:"deploy",state:"validated",error:{code:"VERCEL_PROJECT_CREATE_REJECTED",status:400,message:raw},reconciliationRequired:true,occurredAt:"2026-12-07T00:00:00Z"});
 assert.equal(incident.errorId,"OFS-3101");
 assert.equal(incident.incidentId,"op-1");
 assert.equal(incident.originalCode,"VERCEL_PROJECT_CREATE_REJECTED");
 assert.equal(incident.recoveryState,"reconciliation_required");
 assert.equal(incident.httpStatus,400);
 assert.doesNotMatch(JSON.stringify(incident),/secret-value|Invalid request/);
});
test("existing schema and definitive project rejection are distinct diagnostic failures",async()=>{
 const {createDeploymentIncident}=await import("../src/lib/orbitfs-deployment-diagnostics.mjs");
 const a=createDeploymentIncident({operationId:"op-a",action:"initialize",error:{code:"BASE_DATABASE_ALREADY_INITIALIZED"},reconciliationRequired:false});
 const b=createDeploymentIncident({operationId:"op-b",action:"deploy",error:{code:"VERCEL_PROJECT_CREATE_REJECTED",message:"Other invalid request"},reconciliationRequired:false});
 assert.equal(a.errorId,"OFS-2102");
 assert.equal(a.recoveryState,"database_choice_required");
 assert.equal(b.errorId,"OFS-3102");
 assert.equal(b.recoveryState,"review_required");
});
test("progress feed correlates exact operation events and exposes no raw detail or fabricated percentage",async()=>{
 const {deploymentProgress}=await import("../src/lib/orbitfs-deployment-diagnostics.mjs");
 const row={id:"op-1",action:"deploy",state:"deploying",created_at:"2026-12-07T00:00:00Z",heartbeat_at:"2026-12-07T00:00:15Z",detail:{fileCount:50,secret:"not-visible"},result:{},error_code:null};
 const feed=deploymentProgress(row,[
 {id:"e1",event_type:"deployment.uploading",status:"info",created_at:"2026-12-07T00:00:02Z",detail:{operationId:"op-1",fileCount:50,token:"not-visible"},message:"private"},
 {id:"e2",event_type:"deployment.completed",status:"ok",created_at:"2026-12-07T00:00:04Z",detail:{operationId:"other"}},
 {id:"e3",event_type:"deployment.created",status:"info",created_at:"2026-12-07T00:00:05Z",detail:{}}
 ],"2026-12-07T00:00:20Z");
 assert.equal(feed.events.length,1);
 assert.equal(feed.events[0].fileCount,50);
 assert.equal(feed.state,"deploying");
 assert.equal(feed.lastActivityAt,"2026-12-07T00:00:02Z");
 assert.equal(feed.heartbeatAt,row.heartbeat_at);
 assert.equal(feed.observedAt,"2026-12-07T00:00:20Z");
 assert.doesNotMatch(JSON.stringify(feed),/not-visible|private|percentage|percentComplete/);
});


test("progress route scopes both operation and events to authenticated installation and never returns raw details",()=>{
 const route=read("src/app/api/orbitfs/installations/[id]/operations/[operationId]/progress/route.ts");
 assert.match(route,/await requireOrbitUser\(req\)/);
 assert.match(route,/await loadInstallation\(id,user\.id\)/);
 assert.match(route,/\.eq\("id",operationId\)\.eq\("installation_id",install\.id\)\.eq\("auth_user_id",user\.id\)/);
 assert.match(route,/\.eq\("detail->>operationId",operationId\)/);
 assert.match(route,/deploymentProgress\(operation,rows\.slice\(0,200\)\)/);
 assert.match(route,/verifiedAuthorityIncident\(operation,remote\)/);
 assert.doesNotMatch(route,/\.insert\(|\.update\(|\.delete\(|claimExecutionLease|vercelApi\(/);
 const ledger=read("src/lib/orbitfs-base-operations.ts");
 assert.match(ledger,/incident=createDeploymentIncident/);
 assert.match(ledger,/providerReconciliationRequired:!settled/);
 const deployment=read("src/lib/orbitfs-deployment.ts");
 assert.match(deployment,/lease\?\.installationId===String\(install\.installation_id\)/);
});


test("Base Deployer tracks the exact operation through the read-only timeline including database initialization",()=>{
 const ui=read("src/app/portal/orbitfs/base/BaseManagementClient.tsx");
 const panel=read("src/components/OrbitfsOperationProgress.tsx");
 assert.match(ui,/progressOperation\.installation_id===install\.id/);
 assert.match(ui,/OrbitfsOperationProgress key=\{progressOperation\.id\}/);
 assert.match(ui,/\["init","deploy","base_update","rollback","redeploy"\]\.includes\(busy\)/);
 assert.match(panel,/result\.operationId!==operationId/);
 assert.match(panel,/setTimeout\(\(\)=>void read\(\),3000\)/);
 assert.match(panel,/setTimeout\(\(\)=>controller\.abort\(\),12000\)/);
 assert.match(panel,/Last verified results are retained/);
 assert.match(panel,/navigator\.clipboard\.writeText\(JSON\.stringify\(feed,null,2\)\)/);
 assert.doesNotMatch(panel,/percentComplete|Math\.random|role="progressbar"/);
});


test("provider observations require exact deployment and project identity and expose only recognized build states",async()=>{
 const {providerBuildObservation}=await import("../src/lib/orbitfs-deployment-diagnostics.mjs");
 const target={projectId:"prj_customer",deploymentId:"dpl_candidate"};
 const provider={id:target.deploymentId,projectId:target.projectId,readyState:"BUILDING",meta:{token:"private"}};
 assert.deepEqual(providerBuildObservation(provider,target),{projectId:"prj_customer",deploymentId:"dpl_candidate",providerState:"BUILDING"});
 assert.equal(providerBuildObservation({...provider,id:"dpl_other"},target),null);
 assert.equal(providerBuildObservation({...provider,projectId:"prj_other"},target),null);
 assert.equal(providerBuildObservation({...provider,readyState:"unknown"},target),null);
 assert.equal(providerBuildObservation({...provider,readyState:"CANCELLED"},target).providerState,"CANCELED");
 assert.doesNotMatch(JSON.stringify(providerBuildObservation(provider,target)),/private|meta/);
});
test("recorded build observations retain separate deployment identities and never imply production promotion",async()=>{
 const {deploymentProgress}=await import("../src/lib/orbitfs-deployment-diagnostics.mjs");
 const row={id:"op-1",action:"update",state:"verifying",created_at:"2026-12-07T00:00:00Z",heartbeat_at:"2026-12-07T00:00:15Z",result:{}};
 const events=[
  {id:"e1",event_type:"provider.build.observed",status:"info",created_at:"2026-12-07T00:00:02Z",detail:{operationId:row.id,projectId:"prj_base",deploymentId:"dpl_base",providerState:"BUILDING",componentGroup:"base",secret:"private"}},
  {id:"e2",event_type:"provider.build.observed",status:"ok",created_at:"2026-12-07T00:00:03Z",detail:{operationId:row.id,projectId:"prj_base",deploymentId:"dpl_base",providerState:"READY",componentGroup:"base"}},
  {id:"e3",event_type:"provider.build.observed",status:"info",created_at:"2026-12-07T00:00:04Z",detail:{operationId:row.id,projectId:"prj_engine",deploymentId:"dpl_engine",providerState:"QUEUED",componentGroup:"engine"}},
  {id:"e4",event_type:"provider.build.observed",status:"info",created_at:"2026-12-07T00:00:05Z",detail:{operationId:row.id,projectId:"prj_engine",deploymentId:"dpl_engine",providerState:"MADE_UP",componentGroup:"engine"}}
 ];
 const feed=deploymentProgress(row,events,"2026-12-07T00:00:20Z");
 assert.equal(feed.events.length,3);
 assert.equal(feed.providerBuilds.length,2);
 assert.equal(feed.providerBuilds.find(x=>x.componentGroup==="base").providerState,"READY");
 assert.equal(feed.providerBuilds.find(x=>x.componentGroup==="engine").providerState,"QUEUED");
 assert.equal(feed.state,"verifying");
 assert.doesNotMatch(JSON.stringify(feed),/private|percentComplete/);
});


test("Base submission checkpoints retain exact operation identity, measured uploads and stale ownership",async()=>{
 const {executionCheckpoint,providerBuildObservation}=await import("../src/lib/orbitfs-deployment-diagnostics.mjs");
 const row={id:"op-1",action:"deploy",state:"deploying",heartbeat_at:"2026-12-07T00:00:00Z",detail:{baseExecutionPhase:"submitting",fileCount:20,uploadedFileCount:20,baseSubmission:{operationId:"op-1",installationId:"install-1",releaseId:"release-1",projectId:"prj_one",startedAt:"2026-12-07T00:00:00Z",artifactSha256:"a".repeat(64),secret:"not-visible"}}};
 const checkpoint=executionCheckpoint(row,"2026-12-07T00:31:00Z");
 assert.equal(checkpoint.reconciliationRequired,true);
 assert.equal(checkpoint.submission.candidateDeploymentId,null);
 assert.equal(checkpoint.uploadedFileCount,20);
 assert.doesNotMatch(JSON.stringify(checkpoint),/not-visible|artifactSha256/);
 assert.equal(executionCheckpoint({...row,id:"op-2"},"2026-12-07T00:00:10Z").submission,null);
 assert.equal(executionCheckpoint({...row,detail:{...row.detail,uploadedFileCount:21}},"2026-12-07T00:00:10Z").uploadedFileCount,null);
 assert.equal(providerBuildObservation({id:"dpl_one",projectId:"prj_one",readyState:"BLOCKED"},{projectId:"prj_one",deploymentId:"dpl_one"}).providerState,"BLOCKED");
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const base=source.slice(source.indexOf("  const baseLease=currentExecutionLease();"));
 assert.ok(base.indexOf('baseExecutionPhase:"submitting"')<base.indexOf('"/v13/deployments",{method:"POST"'));
 assert.ok(base.indexOf('baseExecutionPhase:"building"')<base.indexOf('const mirror=await licenseDb()'));
});


test("initial Base installation is distinct from an installed application's Update or recovery",async()=>{
 const {hasInstalledBase,assertInitialBaseDeployment}=await import("../src/lib/base-install-contract.mjs");
 const prepared={installation_id:"inst",release_id:"rel",database_initialized_at:"2026-12-08",vercel_project_id:"prj",state:"failed"};
 assert.equal(hasInstalledBase(prepared),false);
 assert.doesNotThrow(()=>assertInitialBaseDeployment(prepared));
 assert.throws(()=>assertInitialBaseDeployment({...prepared,state:"ready"}),{code:"SYSTEM_UPDATER_REQUIRED"});
 const installed={...prepared,metadata:{baseUpdater:{status:"installed",installationId:"inst",baseProjectId:"prj"}}};
 assert.throws(()=>assertInitialBaseDeployment(installed),{code:"SYSTEM_UPDATER_REQUIRED"});
 assert.doesNotThrow(()=>assertInitialBaseDeployment({...installed,vercel_project_id:null,state:"configuring"}));
 assert.doesNotThrow(()=>assertInitialBaseDeployment({...installed,installation_id:"new-inst"}));
 const executor=read("src/lib/orbitfs-customer-deployer.ts");
 assert.ok(executor.includes('if(action==="deploy"){\n    assertInitialBaseDeployment(install);'));
});


test("failed Vercel build retains provider code without embedding raw log or error text",()=>{
 const executor=read("src/lib/orbitfs-customer-deployer.ts");
 const wait=executor.slice(executor.indexOf("async function waitForReady("),executor.indexOf("async function registerInstalledBaseRoute("));
 assert.doesNotMatch(wait,/last\?\.errorMessage|last\?\.error\?\.message|deploymentDiagnostics\(/);
 assert.match(wait,/VERCEL_DEPLOYMENT_FAILED/);
 const master=read("src/lib/master-api.ts");
 assert.match(master,/const \{error:rawError,errorCode,httpStatus,\.\.\.receiptInput\}=input/);
 assert.match(master,/JSON\.stringify\(\{\.\.\.receiptInput,phase/);
});


test("authority incident projection rejects unrelated receipts and retains local lock",async()=>{
 const {verifiedAuthorityIncident}=await import("../src/lib/orbitfs-deployment-diagnostics.mjs");
 const checksum="a".repeat(64);
 const row={id:"op-one",action:"deploy",state:"deploying",error_code:"OPERATION_RECONCILIATION_REQUIRED",detail:{authorityClaim:{operationId:"op-one",installationId:"install-one",licenseId:"license-one",releaseId:"release-one",kind:"base_install"}}};
 const remote={ok:true,operation:{operation_id:"op-one",installation_id:"install-one",license_id:"license-one",operation_kind:"base_install",release_id:"release-one",reported_phase:"failed",authorization:{checksum}},receipt:{phase:"failed",release_id:"release-one",incident:{version:1,authority:"license-manager",incidentId:"op-one",operationId:"op-one",installationId:"install-one",releaseId:"release-one",artifactSha256:checksum,errorId:"OFS-4101",originalCode:"BUILD_UTILS_SPAWN_1",title:"Provider build failed",guidance:"Review build",recoveryState:"review_required",secret:"private"}}};
 const incident=verifiedAuthorityIncident(row,remote);
 assert.equal(incident.authority,"license-manager");
 assert.equal(incident.recoveryState,"reconciliation_required");
 assert.doesNotMatch(JSON.stringify(incident),/private/);
 assert.equal(verifiedAuthorityIncident(row,{...remote,operation:{...remote.operation,license_id:"other"}}),null);
 assert.equal(verifiedAuthorityIncident(row,{...remote,receipt:{...remote.receipt,incident:{...remote.receipt.incident,artifactSha256:"b".repeat(64)}}}),null);
});


function initialBaseRecoveryFixture(change){
 return recoveryFixture({components:["base"],change:x=>{
  const {install,authority,local,receipt,production,candidates,providerDeployments}=x;
  const checksum="a".repeat(64),deploymentId="dpl_candidate";
  local.action="deploy";local.detail.authorityClaim.kind="base_install";authority.operation_kind="base_install";
  authority.reported_phase="failed";receipt.phase="failed";receipt.action="deploy";
  Object.assign(install,{state:"failed",database_initialized_at:local.heartbeat_at,release_id:receipt.release_id,release_sha256:checksum,vercel_deployment_id:deploymentId,production_url:null,last_deployment_at:null,metadata:{}});
  local.detail.baseSubmission={operationId:local.id,installationId:install.installation_id,releaseId:receipt.release_id,projectId:install.vercel_project_id,previousDeploymentId:null,artifactSha256:checksum,startedAt:local.heartbeat_at};
  local.detail.baseCandidateDeploymentId=deploymentId;local.detail.baseExecutionPhase="building";
  const candidate={id:deploymentId,uid:deploymentId,projectId:install.vercel_project_id,target:"production",readyState:"ERROR",meta:{orbitfsOperationId:local.id,orbitfsInstallationId:install.installation_id,orbitfsReleaseId:receipt.release_id,orbitfsAction:"deploy"}};
  candidates.push(candidate);providerDeployments[deploymentId]=candidate;
  production.prj_base=null;change?.(x);
 }});
}
test("failed initial Base build reconciles its exact terminal candidate without creating or resetting infrastructure",async()=>{
 const f=initialBaseRecoveryFixture();
 const result=await f.run();
 assert.equal(result.operation.state,"failed");
 assert.equal(f.finished[0][2].providerState,"initial_base_candidate_failed");
 assert.equal(f.finished[0][3],f.heartbeat);
 assert.equal(f.mirrorWrites.length,0);
 assert.equal(f.reports.length,0);
});
test("initial Base reconciliation retains locks on ambiguous candidates, existing production, and wrong checksums",async()=>{
 for(const change of [
  x=>{x.providerDeployments.dpl_candidate.readyState="READY";},
  x=>{x.production.prj_base="dpl_existing";},
  x=>{x.local.detail.baseSubmission.artifactSha256="b".repeat(64);},
  x=>{x.providerDeployments.dpl_candidate.meta.orbitfsOperationId="other";},
  x=>{x.install.metadata.baseUpdater={status:"installed"};},
  x=>{x.local.detail.baseCandidateDeploymentId=null;x.install.vercel_deployment_id=null;x.candidates.push({...x.candidates[0],id:"dpl_other",uid:"dpl_other"});}
 ]){
  const f=initialBaseRecoveryFixture(change);
  await assert.rejects(f.run(),e=>e.code==="PROVIDER_RECONCILIATION_REQUIRED");
  assert.equal(f.finished.length,0);
  assert.equal(f.writes.length,0);
 }
});
test("lost initial Base submission response reconciles a unique exact failed candidate only",async()=>{
 const f=initialBaseRecoveryFixture(x=>{x.local.detail.baseExecutionPhase="submitting";x.local.detail.baseCandidateDeploymentId=null;x.install.vercel_deployment_id=null;});
 await f.run();
 assert.equal(f.finished[0][2].deploymentId,"dpl_candidate");
 assert.ok(f.reads.some(path=>path.startsWith("/v6/deployments?")));
});


function committedBaseRecoveryFixture(change){
 return initialBaseRecoveryFixture(x=>{
  const {install,authority,local,production,providerDeployments}=x;
  const deploymentId=install.vercel_deployment_id;
  authority.reported_phase=null;
  Object.assign(install,{state:"ready",production_url:"https://base.example.test",last_deployment_at:local.heartbeat_at,release_channel:"stable",release_source_commit:"abc"});
  install.metadata.baseUpdater={receiptRecoveryVersion:1,status:"installed",operationId:local.id,action:"deploy",installationId:install.installation_id,releaseId:install.release_id,artifactSha256:install.release_sha256,baseProjectId:install.vercel_project_id,deploymentId,baseVersion:install.release_version,registeredAt:install.last_deployment_at,previousVersion:null};
  local.detail.baseExecutionPhase="registered";
  providerDeployments[deploymentId].readyState="READY";
  production.prj_base=deploymentId;
  change?.(x);
 });
}
test("committed Base receipt can be replayed without another deployment or duplicate history",async()=>{
 const f=committedBaseRecoveryFixture();
 const result=await f.run();
 assert.equal(result.operation.state,"completed");
 assert.equal(f.historyWrites.length,1);
 assert.equal(f.historyWrites[0].id,"11111111-1111-4111-8111-111111111111");
 assert.equal(f.reports.length,1);
 assert.equal(f.reports[0].action,"deploy");
 assert.equal(f.reports[0].deploymentId,"dpl_candidate");
 assert.equal(f.finished.length,1);
});
test("committed Base receipt replay refuses changed production and mismatched candidate identity",async()=>{
 for(const change of [
  x=>{x.production.prj_base="other";},
  x=>{x.providerDeployments.dpl_candidate.meta.orbitfsAction="redeploy";},
  x=>{x.install.metadata.baseUpdater.operationId="other";},
  x=>{x.setHistory({id:"wrong"});}
 ]){
  const f=committedBaseRecoveryFixture(change);
  await assert.rejects(f.run(),e=>["PROVIDER_RECONCILIATION_REQUIRED","PROVIDER_RECEIPT_REQUIRED"].includes(e.code));
  assert.equal(f.finished.length,0);
  assert.equal(f.reports.length,0);
 }
});
test("Base local commit uncertainty never sends a contradictory failed receipt",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const base=source.slice(source.indexOf("const baseLease=currentExecutionLease()"));
 assert.ok(base.indexOf("baseCommitAttempted=true")<base.indexOf('.from("orbitfs_installations").update(patch)'));
 assert.match(base,/if\(baseCommitAttempted\).*completionReconciliationRequired:true/);
 assert.match(base,/id:baseLease!\.operationId/);
});

test("acknowledged upload progress is monotonic and ends at the actual count",async()=>{
 const {runAcknowledgedUploads}=await import("../src/lib/orbitfs-upload-progress.mjs");
 const completed=new Set(),reports=[];
 const total=61;
 const count=await runAcknowledgedUploads(total,async index=>{completed.add(index);},async(acknowledged,expected)=>{assert.equal(expected,total);assert.ok(acknowledged<=completed.size);assert.ok(!reports.length||acknowledged>reports.at(-1));reports.push(acknowledged);},{now:()=>0});
 assert.equal(count,total);
 assert.deepEqual(reports,[25,50,61]);
});
test("failed upload stops new calls and waits for in-flight provider calls before reporting failure",async()=>{
 const {runAcknowledgedUploads}=await import("../src/lib/orbitfs-upload-progress.mjs");
 let release;const pending=new Promise(resolve=>{release=resolve;});
 const started=[];let settled=false;
 const work=runAcknowledgedUploads(10,async index=>{started.push(index);if(index===0)throw Error("upload rejected");await pending;},undefined,{concurrency:2});
 const rejected=assert.rejects(work,/upload rejected/).then(()=>{settled=true;});
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(settled,false);
 assert.deepEqual(started,[0,1]);
 release();await rejected;
 assert.deepEqual(started,[0,1]);
});

test("deployment settings are pinned to packaged application source and reject conflicting or injected provider fields",async()=>{
 const {resolveDeploymentSettings,deploymentSettingsMatch}=await import('../src/lib/orbitfs-deployment-settings.mjs');
 const base={engines:{node:"22.x"},scripts:{build:"node tools/prepare-license-runtime.mjs && vite build"},dependencies:{"@sveltejs/adapter-vercel":"6.3.4"}};
 const files=pkg=>[{file:"package.json",data:Buffer.from(JSON.stringify(pkg)).toString("base64")}];
 const settings={framework:"sveltekit",installCommand:"npm ci",buildCommand:"npm run build",nodeVersion:"22.x"};
 assert.deepEqual(resolveDeploymentSettings(files(base),settings,"base"),settings);
 assert.equal(deploymentSettingsMatch(files(base),settings,settings,"base"),true);
 assert.equal(deploymentSettingsMatch(files(base),settings,{...settings,nodeVersion:undefined},"base"),false);
 assert.equal(resolveDeploymentSettings(files({...base,engines:undefined}),{framework:"sveltekit"},"base").nodeVersion,"22.x");
 for(const bad of [{...settings,nodeVersion:"24.x"},{...settings,buildCommand:"arbitrary command"},{...settings,rootDirectory:"other"}])assert.throws(()=>resolveDeploymentSettings(files(base),bad,"base"),{code:"DEPLOYMENT_SETTINGS_INVALID"});
 assert.throws(()=>resolveDeploymentSettings(files({...base,engines:{node:"24.x"}}),settings,"base"),{code:"DEPLOYMENT_SETTINGS_INVALID"});
 const engine={...base,scripts:{build:"vite build"},dependencies:{},devDependencies:base.dependencies};
 assert.deepEqual(resolveDeploymentSettings(files(engine),settings,"engine"),settings);
 assert.throws(()=>resolveDeploymentSettings(files(engine),settings,"base"));
});

test("Base preflight never marks an existing installation failed before customer mutation",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const base=source.slice(source.indexOf("const baseLease=currentExecutionLease()"));
 assert.ok(base.indexOf("await markUpdateMutation()")<base.indexOf("install=await ensureVercelProject(install)"));
 assert.ok(base.indexOf("await markUpdateMutation()")<base.indexOf("await ensureStandardPanelProtection(install)"));
 const failure=source.slice(source.indexOf("async function reportDeploymentFailure"),source.indexOf("export async function rollbackCustomerUpdate"));
 assert.match(failure,/currentExecutionLease\(\)\?\.providerMutationAttempted===false/);
 assert.match(failure,/last_error:message/);
 assert.doesNotMatch(failure,/const message=errorMessage\(error,/);
});

test("admin diagnostics are read-only and bound to the selected installation and licence",()=>{
 const route=read("src/app/api/admin/orbitfs/installations/diagnostics/route.ts");
 assert.match(route,/await requireOrbitAdmin\(req\)/);
 assert.match(route,/\.eq\("license_id",licenseId\)/);
 assert.match(route,/\.eq\("detail->authorityClaim->>licenseId",licenseId\)/);
 assert.match(route,/\.eq\("detail->authorityClaim->>installationId",install.installation_id\)/);
 assert.match(route,/deploymentProgress\(row,events.slice\(0,200\)\)/);
 assert.doesNotMatch(route,/export async function POST|\.update\(|\.delete\(|\.insert\(/);
 const registry=read("src/app/api/admin/orbitfs/installations/route.ts");
 assert.doesNotMatch(registry,/last_error:local\??\.last_error\|\|null/);
});

test("provider status polling redacts failure observations and cannot overwrite a newer installation",()=>{
 const source=read("src/lib/orbitfs-deployment.ts");
 const failure=source.slice(source.indexOf('if(["ERROR","CANCELED","CANCELLED"].includes(state)){',source.indexOf("export async function syncDeployment")),source.indexOf('if(state!=="READY")return install;',source.indexOf("export async function syncDeployment")));
 assert.doesNotMatch(failure,/result\?\.errorMessage|result\?\.error\?\.message/);
 assert.match(failure,/\.eq\("updated_at",install.updated_at\)/);
 assert.match(failure,/\.eq\("vercel_deployment_id",install.vercel_deployment_id\)/);
 assert.match(failure,/if\(!data\)return loadInstallation/);
 assert.match(failure,/if\(install.state!=="failed"\|\|install.health_status!=="failed"\)await event/);
});

test("published Updates remain reviewable even when execution evidence is incomplete",()=>{
 const ui=read("src/app/portal/orbitfs/releases/UpdateReleaseClient.tsx");
 assert.match(ui,/const selectable=!installed&&!older;/);
 assert.match(ui,/const canInstall=Boolean\(selected&&baseReady&&inventoryReady&&compatible/);
 const review=read("src/lib/orbitfs-update-review.ts");
 assert.match(review,/if\(minimumBase&&\(minimum===null\|\|minimum<0\)\)/);
 assert.match(review,/installed or target version evidence missing/);
});

test("Billing Admin is the sole optional minimum Base policy source",()=>{const review=read("src/lib/orbitfs-update-review.ts");const executor=read("src/lib/orbitfs-customer-deployer.ts");assert.match(review,/const minimumBase=String\(manifest\?\.operatorMinimumBaseVersion/);assert.match(executor,/const requiredBase=String\(release\.manifest\?\.operatorMinimumBaseVersion/);assert.doesNotMatch(executor,/const artifactMinimum=/);assert.doesNotMatch(read("src/app/portal/orbitfs/releases/UpdateReleaseClient.tsx"),/Approved minimum Base version unavailable/);});

test("combined Update permits Base while deferring the unverified installed Engine group",()=>{
 const {previewUpdateReview,install,binding,snapshot}=updateReviewFixture();
 const inventory={...snapshot,inventory:{...snapshot.inventory,engineHost:true,engineProjectId:"prj_engine",engineDeploymentId:"dpl_engine",addons:["mcp"],componentVersions:{base:"1.0",mcp:"1.0"}}};
 const release={components:["base","engine-shared","mcp"],manifest:{componentVersions:{base:"1.0","engine-shared":"1.0",mcp:"2.0"}}};
 const result=previewUpdateReview(release,inventory,install,binding,"stable");
 assert.equal(result.ready,true);
 assert.equal(result.rows[0].state,"eligible");
 assert.equal(result.rows[1].state,"deferred_engine");
 assert.equal(result.rows[2].state,"deferred_engine");
 assert.equal(previewUpdateReview({...release,components:["engine-shared","mcp"]},inventory,install,binding,"stable").ready,false);
 assert.equal(previewUpdateReview(release,{...inventory,inventory:{...inventory.inventory,componentVersions:{base:"1.0",mcp:"3.0"}}},install,binding,"stable").ready,false);
});

async function verifyProviderResponse(parse){
 const response=(body,status=200)=>({status,text:async()=>body});
 assert.equal(await parse(response(""),"/v10/projects/prj_x/promote/dpl_x","POST"),null);
 assert.equal(await parse(response(""),"/v9/projects/prj_x/rollback/dpl_x","POST"),null);
 assert.equal((await parse(response('{"id":"dpl_x"}'),"/v13/deployments","POST")).id,"dpl_x");
 for(const [body,path,method] of [["","/v13/deployments","POST"],["","/v9/projects/prj_x","GET"],["{","/v10/projects/prj_x/promote/dpl_x","POST"]]){
  await assert.rejects(parse(response(body),path,method),e=>e.code==="VERCEL_RESPONSE_INVALID");
 }
}
test("Vercel mutation acknowledgements do not require a JSON body but identity reads do",async()=>{
 const source=read("src/lib/orbitfs-deployment.ts");
 const helper=source.slice(source.indexOf("export async function parseVercelSuccessResponse"),source.indexOf("export async function vercelApi")).replace("export ","").replace("response:Response,path:string,method:string","response,path,method");
 await verifyProviderResponse(new Function(helper+";return parseVercelSuccessResponse")());
});

test("progress distinguishes interrupted promotion from active execution",()=>{
 const source=read("src/lib/orbitfs-deployment-diagnostics.mjs");
 const fn=new Function(source.slice(source.indexOf("export function operationProgressLabel")).replace("export ","")+";return operationProgressLabel")();
 assert.equal(fn("promoting",true),"Reconciliation required");
 assert.equal(fn("promoting",false),"promoting");
 assert.equal(fn("completed",false),"completed");
 const recovery=read("src/lib/orbitfs-operation-recovery.ts");
 assert.match(recovery,/OPERATION_RECOVERY_GRACE_PERIOD/);
 assert.match(recovery,/OPERATION_RESTORATION_REQUIRED/);
});

test("promotion acknowledgement loss is settled by exact provider verification without a second mutation",async()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const helper=source.slice(source.indexOf("export async function confirmProviderMutation"),source.indexOf("async function verifyBasePatchPromotion")).replace("export ","").replace("submit:()=>Promise<unknown>,verify:()=>Promise<unknown>","submit,verify").replace("rejected:unknown","rejected");
 const confirm=new Function(helper+";return confirmProviderMutation")();
 let submissions=0,verified=0;
 const lost=async()=>{submissions++;throw Error("Unexpected end of JSON input");};
 await confirm(lost,async()=>{verified++;});
 assert.equal(submissions,1);assert.equal(verified,1);
 await assert.rejects(confirm(lost,async()=>{throw Error("Wrong production target");}));
 assert.equal(submissions,2);
});

test("failed promotion with terminal failed candidate and verified prior inventory releases ownership",async()=>{
 const f=restoredCombinedFixture(x=>{
  x.local.detail.updateStagePlanVersion=1;x.local.detail.components=["base","mcp"];
  x.local.detail.basePatchPhase="promoting";x.local.result=null;
  x.candidates[0].readyState="ERROR";
 });
 const result=await f.run();
 assert.equal(result.operation.state,"failed");
 assert.equal(f.finished.length,1);
});

test("READY candidate with uncertain promotion and predecessor still active requires fenced explicit restoration",async()=>{
 const f=manualExecutorFixture({change:x=>{x.local.detail.basePatchPhase="promoting";x.production.prj_base="dpl_base";}});
 const prepared=await f.prepare();assert.equal(f.writes.length,0);
 await assert.rejects(prepared.restore(),e=>e.code==="PROVIDER_RECONCILIATION_REQUIRED");
 f.authorize();await prepared.restore();assert.deepEqual(f.writes,["base:dpl_base"]);
});
test("missing shared version is reconstructed only from the exact approved shared file partition",()=>{
 const source=read("src/lib/orbitfs-customer-deployer.ts");
 const start=source.indexOf("export function sharedEngineVersionFromEvidence"),end=source.indexOf("async function recoverSharedEngineVersion",start);
 const exports={};vm.runInNewContext(ts.transpileModule(source.slice(start,end),{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,{exports,compareOrbitReleaseVersions:(a,b)=>a===b?0:null});
 const files=[{file:"package.json",component:"shared",sha256:"a".repeat(64),size:2}],versions={"engine-shared":"1.2.3"},host={releaseId:"r",deploymentId:"d",projectId:"p"},active={...host,fileInventory:files},provider={id:"d",projectId:"p",meta:{orbitfsReleaseId:"r"}},release={id:"r",review_status:"approved",checksum:"b".repeat(64),manifest:{componentVersions:versions}},artifact={artifactSha256:release.checksum,root:{format:"orbitfs-update-bundle-v3",componentVersions:versions,payloads:{engine:{componentVersions:versions,files}}}};
 const recover=exports.sharedEngineVersionFromEvidence;
 assert.equal(recover(active,host,provider,release,artifact),"1.2.3");
 assert.equal(recover({...active,fileInventory:[{...files[0],sha256:"c".repeat(64)}]},host,provider,release,artifact),null);
 assert.equal(recover(active,host,{...provider,meta:{orbitfsReleaseId:"wrong"}},release,artifact),null);
 assert.equal(recover(active,host,provider,release,{...artifact,artifactSha256:"wrong"}),null);
});
