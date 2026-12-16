import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {manualContext,candidateHostname,assertCandidate,productionTarget,verifiedSourceConfig,assertPinnedMainSource} from './manual-vercel-production.mjs';
const env={GITHUB_EVENT_NAME:'workflow_dispatch',GITHUB_REF:'refs/heads/main',GITHUB_REPOSITORY:'lucaskerim123/V2_Billing_Store',GITHUB_SHA:'a'.repeat(40),GITHUB_RUN_ID:'123',GITHUB_RUN_ATTEMPT:'2',VERCEL_PROJECT_ID:'prj_3ARdg4cRikU2OiMeZjZDvQ3JuEZd',VERCEL_ORG_ID:'team_W3fS0X03YCjNkD2BoqRj6Uld',VERCEL_TOKEN:'fake'};
const ctx=manualContext(env),host='example-project-id.vercel.app';
const d={id:'dpl_test',projectId:ctx.project,ownerId:ctx.team,target:'production',readyState:'READY',url:host,meta:{githubOrg:'lucaskerim123',githubRepo:'V2_Billing_Store',githubCommitRef:'main',githubCommitSha:ctx.sha,orbitfsManualRun:ctx.run}};
test('only an authorized manual MAIN context can operate',()=>{
  for(const changed of [{GITHUB_EVENT_NAME:'push'},{GITHUB_REF:'refs/heads/other'},{GITHUB_REPOSITORY:'wrong/repo'},{VERCEL_PROJECT_ID:'wrong'},{VERCEL_ORG_ID:'wrong'},{GITHUB_SHA:'bad'},{VERCEL_TOKEN:''}])
    assert.throws(()=>manualContext({...env,...changed}));
});
test('rejects non-generated or unsafe candidate URLs',()=>{
  assert.equal(candidateHostname('https://'+host),host);
  for(const url of ['http://'+host,'https://evil.example','https://'+host+'/other','https://user:pass@'+host,'https://'+host+'?x=1'])assert.throws(()=>candidateHostname(url));
});
test('only the exact READY production candidate from the same manual run is promotable',()=>{
  assert.equal(assertCandidate(d,ctx,host),d.id);
  for(const change of [{projectId:'wrong'},{ownerId:'wrong'},{target:'preview'},{readyState:'ERROR'},{url:'wrong'},{meta:{...d.meta,githubCommitSha:'b'.repeat(40)}},{meta:{...d.meta,orbitfsManualRun:'123-1'}},{meta:{...d.meta,githubRepo:'Other'}}])
    assert.throws(()=>assertCandidate({...d,...change},ctx,host));
});
test('current production is the provider target, not the latest READY deployment',()=>{
  const p={id:ctx.project,accountId:ctx.team,targets:{production:{id:'dpl_current'}},latestDeployments:[d]};
  assert.equal(productionTarget(p,ctx),'dpl_current');
  assert.throws(()=>productionTarget({...p,accountId:'wrong'},ctx));
  assert.throws(()=>productionTarget({...p,targets:undefined},ctx));
});

test('manual workflow contracts',()=>{for(const name of ['quick-redesign-deploy.yml','production-deploy.yml']){const s=readFileSync(new URL('../.github/workflows/'+name,import.meta.url),'utf8');assert.match(s,/workflow_dispatch:/);assert.match(s,/cancel-in-progress: false/);assert.match(s,/fetch-depth: 0/);assert.match(s,/manual-vercel-production.mjs state/);assert.match(s,/manual-vercel-production.mjs stage/);assert.match(s,/manual-vercel-production.mjs promote/);assert.doesNotMatch(s,/github-profile|fallback\.vercel\.app/);}});
