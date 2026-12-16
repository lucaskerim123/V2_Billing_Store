import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
const s=readFileSync(new URL('../src/lib/authority-v2.server.ts',import.meta.url),'utf8');
test('workload identity forwarded only to allowlisted authority',()=>{assert.match(s,/x-vercel-oidc-token/);assert.doesNotMatch(s,/process\.env\.VERCEL_OIDC_TOKEN/);assert.match(s,/x-orbitfs-workload-identity/);assert.doesNotMatch(s,/ORBITFS_V2_SERVICE_PROOF/);assert.match(s,/redirect:'error'/);assert.ok(s.includes("headers.set('x-orbitfs-system',"+"role==='deployer'?'customer_deployer':'billing_store'"+")"));});

test('individual Billing credential does not need a signed identity for its own role; delegated executor always declares its distinct role',()=>{assert.match(s,/headers\.set\('x-orbitfs-system',role==='deployer'\?'customer_deployer':'billing_store'\);\s*if\(identity\)headers\.set\('x-orbitfs-workload-identity',identity\)/);});
