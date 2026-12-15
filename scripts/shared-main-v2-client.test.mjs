import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
const s=readFileSync(new URL('../src/lib/authority-v2.server.ts',import.meta.url),'utf8');
test('server-only shared MAIN proof is sent to allowlisted authority',()=>{assert.match(s,/ORBITFS_V2_SERVICE_PROOF/);assert.match(s,/headers.set\('x-orbitfs-service-proof',proof\)/);assert.match(s,/redirect:'error'/);assert.match(s,/headers.set\('x-orbitfs-system',role==='deployer'\?'customer_deployer':'billing_store'\)/);});
