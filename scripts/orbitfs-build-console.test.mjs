import test from "node:test";
import assert from "node:assert/strict";
import {projectBuildLogs,matchesBuildTarget} from "../src/lib/orbitfs-build-console.mjs";
test("provider log projection is identity-bound, bounded and withholds arbitrary credentials",()=>{
 const target={projectId:"prj_one",deploymentId:"dpl_one"};
 assert.equal(matchesBuildTarget({id:"dpl_one",projectId:"prj_one"},target),true);
 assert.equal(matchesBuildTarget({id:"dpl_one",projectId:"prj_other"},target),false);
 const result=projectBuildLogs([{payload:{text:"Installing dependencies..."}},{payload:{text:"Installing dependencies... SECRET=abc123"}},{payload:{text:"postgres://user:password@host/db"}}]);
 assert.equal(result[0].technical,"Installing dependencies...");
 assert.equal(result[1].technical,null);
 assert.equal(result[2].technical,null);
 assert.doesNotMatch(JSON.stringify(result),/abc123|password|postgres/);
 assert.equal(projectBuildLogs(Array.from({length:150},()=>({text:"Running build..."}))).length,80);
 assert.throws(()=>projectBuildLogs({events:[]}));
});
