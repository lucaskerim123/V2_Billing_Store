import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';
const read=p=>readFileSync(new URL('../'+p,import.meta.url),'utf8');
test('lifecycle receipts bind the authorized provider identity',()=>{const source=read('src/lib/authority-v2.server.ts');assert.match(source,/removal\?\.projectId!==plan\.projectId/);assert.match(source,/r\?\.previousProjectId!==plan\.projectId/);assert.match(source,/r\.domain_name!==plan\.domain\?\.domain_name/);assert.match(source,/boundIdentities\.get\(lease\)/);});
test('V2 lifecycle selects replacement target, not current release',()=>{assert.match(read('src/lib/orbitfs-base-operations.ts'),/action==="base_reinstall"\?input\.options\.targetReleaseId/);});
