import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
test('channel changes require exact authenticated customer licence',()=>{const s=read('src/lib/authority-v2.server.ts');assert.match(s,/await customerV2BaseLicenses\(userId\)/);assert.match(s,/EXACT_BASE_LICENSE_REQUIRED/);assert.match(s,/license_id:selected.id,customer_external_id:customer/);});
test('customer route retains V1 and delegates V2 to the customer-specific client',()=>{const s=read('src/app/api/orbitfs/release-channels/route.ts');assert.match(s,/requireOrbitUser\(req\)/);assert.match(s,/customerV2ChannelChange\(user.id/);assert.match(s,/api\/v1\/release-channels\/access/);});
