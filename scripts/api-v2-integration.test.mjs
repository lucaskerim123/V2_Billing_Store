import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
test('V2 has explicit selection and separate credential identities',()=>{const s=read('src/lib/authority-v2.server.ts');assert.match(s,/ORBITFS_AUTHORITY_API_VERSION\|\|'v1'/);assert.match(s,/LICENSE_MASTER_V2_BILLING_TOKEN/);assert.match(s,/LICENSE_MASTER_V2_DEPLOYER_TOKEN/);assert.match(s,/redirect:'error'/);assert.match(s,/V2_CONTRACT_REQUIRED/);});
test('customer artifact and package use the exact operation lease',()=>{const s=read('src/lib/authority-v2.server.ts');assert.match(s,/await v2LeaseIdentity\(lease\)/);assert.match(s,/ARTIFACT_CHECKSUM_MISMATCH/);assert.match(s,/DATABASE_PACKAGE_RELEASE_MISMATCH/);});

test('V2 recovery uses owned operation and does not require published release for terminal receipts',()=>{const s=read('src/lib/authority-v2.server.ts');assert.match(s,/v2OwnedOperation/);assert.match(s,/result.recovery_claimed!==true/);assert.match(s,/snapshot\?\.releaseId!==lease.releaseId/);});
