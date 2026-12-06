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
 assert.match(api,/await operationRequest\(lease,"acquire"\)/);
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
 assert.ok(patch.indexOf("await verifyBasePatchPromotion")>promote);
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
 assert.ok(restore.indexOf("await verifyBasePatchPromotion")>rollback);
 assert.ok(restore.indexOf("await ensureSelectedBaseVercelAliasOnDeployment")>rollback);
 assert.match(source,/restoreBasePatchDeployment\(install,String\(basePatchResult\.deploymentId\),String\(basePatchResult\.previousDeploymentId\)\)/);
 assert.match(source,/expectedCurrentId!==String\(install\.vercel_deployment_id\|\|""\)/);
 assert.match(source,/restoreBasePatchDeployment\(install,expectedCurrentId,previousDeploymentId\)/);
});
