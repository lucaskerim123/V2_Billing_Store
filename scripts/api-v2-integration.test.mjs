import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
test('V2 has explicit selection and separate credential identities',()=>{const s=read('src/lib/authority-v2.server.ts');assert.match(s,/ORBITFS_AUTHORITY_API_VERSION\|\|'v2'/);assert.match(s,/LICENSE_MASTER_V2_BILLING_TOKEN/);assert.match(s,/LICENSE_MASTER_V2_DEPLOYER_TOKEN/);assert.match(s,/redirect:'error'/);assert.match(s,/V2_CONTRACT_REQUIRED/);});
test('customer artifact and package use the exact operation lease',()=>{const s=read('src/lib/authority-v2.server.ts');assert.match(s,/await v2LeaseIdentity\(lease\)/);assert.match(s,/ARTIFACT_CHECKSUM_MISMATCH/);assert.match(s,/DATABASE_PACKAGE_RELEASE_MISMATCH/);});

test('V2 recovery uses owned operation and does not require published release for terminal receipts',()=>{const s=read('src/lib/authority-v2.server.ts');assert.match(s,/v2OwnedOperation/);assert.match(s,/result.recovery_claimed!==true/);assert.match(s,/snapshot\?\.releaseId!==lease.releaseId/);});

test('Billing API settings display and confirm the selected V2 authority without legacy URL override',()=>{const cfg=read('src/lib/license-master-config.ts'),api=read('src/app/api/admin/settings/license-master/route.ts'),ui=read('src/app/admin/settings/api-connections/page.tsx');assert.match(cfg,/return authorityVersion\(\)==='v2'\?v2Base\(\):TRUSTED_MASTER_BOOTSTRAP_URL/);assert.match(api,/requested!==await getMasterApiUrl\(\)/);assert.match(api,/OrbitFS License API V2/);assert.match(api,/masterHealthState\(\),masterProducts\(\),masterPulseState\(\)/);assert.match(ui,/\/api\/v2\/connections/);assert.match(ui,/Prepare selected API in Vault/);});

test('MAIN Billing uses V2 and neutral source discovery',()=>{
 const c=read('src/lib/authority-v2.server.ts'),proxy=read('src/proxy.ts'),routing=read('src/lib/source-routing.ts');
 assert.match(c,/v!=='v2'/);
 assert.match(proxy,/https:\/\/incendiarynetworks\.cc\/api\/source-state/);
 assert.doesNotMatch(proxy,/incendiarynetworks\.cc\/api\/v1\/source-configuration/);
 assert.match(routing,/https:\/\/incendiarynetworks\.cc\/api\/source-routing/);
});
