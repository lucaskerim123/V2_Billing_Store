import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
test('V2 has explicit selection and separate credential identities',()=>{const s=read('src/lib/authority-v2.server.ts');assert.match(s,/ORBITFS_AUTHORITY_API_VERSION\|\|'v2'/);assert.match(s,/BILLING_API_TOKEN/);assert.match(s,/DEPLOYER_API_TOKEN/);assert.match(s,/redirect:'error'/);assert.match(s,/V2_CONTRACT_REQUIRED/);});
test('customer artifact and package use the exact operation lease',()=>{const s=read('src/lib/authority-v2.server.ts');assert.match(s,/await v2LeaseIdentity\(lease\)/);assert.match(s,/ARTIFACT_CHECKSUM_MISMATCH/);assert.match(s,/DATABASE_PACKAGE_RELEASE_MISMATCH/);});

test('V2 recovery uses owned operation and does not require published release for terminal receipts',()=>{const s=read('src/lib/authority-v2.server.ts');assert.match(s,/v2OwnedOperation/);assert.match(s,/result.recovery_claimed!==true/);assert.match(s,/snapshot\?\.releaseId!==lease.releaseId/);});

test('Billing connection recovery uses the central revision and local superadmin permission',()=>{const cfg=read('src/lib/license-master-config.ts'),api=read('src/app/api/admin/settings/license-master/route.ts'),ui=read('src/app/admin/settings/api-connections/page.tsx'),mirror=read('src/app/api/internal/mini-core/connection/route.ts');assert.match(cfg,/resolveMainUrl/);assert.match(api,/saveCoreConnection\(requested,body.revision,auth.user.id\)/);assert.match(api,/userRpc\(auth.token,"current_role"\)!=="superadmin"/);assert.match(api,/Promise.allSettled\(\[masterProducts\(\),masterPulseState\(\)\]\)/);assert.match(ui,/Save & sync API URL/);assert.match(ui,/revision:String\(data\?\.coreRevision/);assert.doesNotMatch(ui,/Prepare selected API in Vault/);assert.match(mirror,/timingSafeEqual/);assert.match(mirror,/mini_core_mirror_connection/);assert.match(mirror,/core.revision!==body.revision/);});

test('MAIN Billing uses V2 and neutral source discovery',()=>{
 const c=read('src/lib/authority-v2.server.ts'),proxy=read('src/proxy.ts'),routing=read('src/lib/source-routing.ts');
 assert.match(c,/v!=='v2'/);
 assert.match(proxy,/readAuthoritySourceState\(\)/);
 assert.match(read('src/lib/authority-source-state.ts'),/https:\/\/incendiarynetworks\.cc/);
 assert.doesNotMatch(proxy,/incendiarynetworks\.cc\/api\/v1\/source-configuration/);
 assert.match(routing,/https:\/\/incendiarynetworks\.cc\/api\/source-routing/);
});

test('MAIN V2 uses canonical master and Mini Core credentials without merging workload roles',()=>{const s=read('src/lib/authority-v2.server.ts'),m=read('src/lib/mini-core.server.ts'),u=read('src/lib/mini-core.ts');assert.match(s,/process\.env\.MASTER_API_TOKEN/);assert.match(s,/customer_deployer/);assert.match(s,/billing_store/);assert.match(m,/process\.env\.MINI_CORE_API/);assert.doesNotMatch(m,/process\.env\.MINI_CORE_API_TOKEN/);assert.doesNotMatch(s,/process\.env\.(BILLING_API_TOKEN|DEPLOYER_API_TOKEN)/);assert.match(u,/MINI_CORE_URL='https:\/\/lpopvzrgxsfedzkvjpac\.supabase\.co\/functions\/v1\/mini-core'/);});
