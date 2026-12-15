import test from "node:test";
import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import vm from "node:vm";
import ts from "typescript";

const source=readFileSync(new URL("../src/lib/orbitfs-publication.ts",import.meta.url),"utf8");
const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText;
function fixture(components,packageComponents,{releaseType="update",reviewStatus="approved",validationStatus="passed"}={}){
 const release={id:"release-1",release_type:releaseType,version:"1.0.0",status:"draft",review_status:reviewStatus,channel:"stable",checksum:"a".repeat(64),notes:"Test changelog",manifest:{title:"OrbitFS release",components,validation:{status:validationStatus},databasePackages:{packages:packageComponents.map(component=>({component}))}}};
 const resolved=[];
 const exports={};
 const dependencies={
  "@/lib/authority-v2.server":{authorityVersion:()=>"v1"},
  "@/lib/orbitfs-database-packages":{releaseDatabasePackageReferences:r=>r.manifest.databasePackages.packages,resolveReleaseDatabasePackage:async(r,c,options)=>{assert.equal(r,release);assert.equal(options.allowCandidate,true);resolved.push(c);}},
  "@/lib/master-api":{masterRequest:async(path,options,actor)=>{assert.equal(options.method,"GET");assert.equal(actor,"billing");return path.startsWith("/api/v1/releases/")?{release}:{channels:[{channel:"stable",enabled:true,customer_visible:true}]};}},
  "@/lib/license-api":{licenseDb:()=>({from:()=>({select:()=>({eq:()=>({maybeSingle:async()=>({data:null,error:null})})})})})}
 };
 vm.runInNewContext(compiled,{exports,require:name=>{assert.ok(dependencies[name],name);return dependencies[name];}});
 return {run:()=>exports.assertCustomerPublicationReady(release.id,releaseType),release,resolved};
}
const all=["base","engine-shared","apex","mcp","studio"];
for(const [label,components,packages,releaseType] of [
 ["combined Update",all,all,"update"],
 ["Base-only Update",["base"],["base"],"update"],
 ["Engine-only Update",["engine-shared"],["engine-shared"],"update"],
 ["add-on Update",["mcp"],["engine-shared","mcp"],"update"],
 ["Base release",["base"],["base"],"base"]
])test(`${label} accepts exactly the approved database package scope`,async()=>{
 const f=fixture(components,packages,{releaseType});
 assert.equal(await f.run(),f.release);
 assert.deepEqual(f.resolved,packages);
});
for(const [label,components,packages,error,releaseType] of [
 ["combined Update missing Base",all,all.slice(1),/missing required central database packages/,"update"],
 ["Engine-only Update with extra Base",["engine-shared"],["engine-shared","base"],/exceed the approved component scope/,"update"],
 ["Base-only Update with extra Engine",["base"],["base","engine-shared"],/exceed the approved component scope/,"update"],
 ["add-on Update missing Shared Engine",["mcp"],["mcp"],/missing required central database packages/,"update"],
 ["Base release with extra Engine",["base"],["base","engine-shared"],/exceed the approved component scope/,"base"],
 ["MCP Update with extra APEX",["mcp"],["engine-shared","mcp","apex"],/exceed the approved component scope/,"update"]
])test(`${label} fails closed before package resolution`,async()=>{
 const f=fixture(components,packages,{releaseType});
 await assert.rejects(f.run(),error);
 assert.deepEqual(f.resolved,[]);
});
test("exact package scope never replaces License Manager approval and validation",async()=>{
 for(const options of [{reviewStatus:"pending"},{validationStatus:"failed"}]){
  const f=fixture(all,all,options);
  await assert.rejects(f.run(),/License Manager/);
  assert.deepEqual(f.resolved,[]);
 }
});
