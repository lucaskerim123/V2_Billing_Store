import test from "node:test";
import assert from "node:assert/strict";
import {composeEngineSnapshot} from "../src/lib/orbitfs-engine-snapshot.mjs";
const file=(file,component,sha256)=>({file,component,sha256:sha256.repeat(64),size:1});
test("component snapshot replacement preserves every nonselected installed file and deletes only selected obsolete files",()=>{
 const prior=[file("package.json","shared","a"),file("src/mcp/old.ts","mcp","b"),file("src/apex/live.ts","apex","c")];
 const next=[file("package.json","shared","a"),file("src/mcp/new.ts","mcp","d"),file("src/apex/live.ts","apex","e"),file("src/studio/new.ts","studio","f")];
 const plan=composeEngineSnapshot(prior,next,["mcp"]);
 assert.deepEqual(plan.map(x=>[x.file,x.sha256,x.origin]),[["package.json","a".repeat(64),"previous"],["src/apex/live.ts","c".repeat(64),"previous"],["src/mcp/new.ts","d".repeat(64),"package"]]);
});
test("shared runtime changes require an explicitly authorized engine-shared target",()=>{
 const prior=[file("package.json","shared","a"),file("src/mcp/old.ts","mcp","b")];
 const next=[file("package.json","shared","c"),file("src/mcp/new.ts","mcp","d")];
 assert.throws(()=>composeEngineSnapshot(prior,next,["mcp"]),/shared runtime/);
 assert.deepEqual(composeEngineSnapshot(prior,next,["engine-shared","mcp"]).map(x=>x.origin),["package","package"]);
});
test("reject unsafe paths, missing inventory, duplicate paths and component reassignment",()=>{
 const shared=file("package.json","shared","a"),mcp=file("src/mcp/a.ts","mcp","b");
 assert.throws(()=>composeEngineSnapshot([], [shared,mcp],["mcp"]),/inventory/);
 assert.throws(()=>composeEngineSnapshot([shared,mcp],[shared,file("../x","mcp","a")],["mcp"]),/path/);
 assert.throws(()=>composeEngineSnapshot([shared,mcp],[shared,mcp,mcp],["mcp"]),/duplicate/i);
 assert.throws(()=>composeEngineSnapshot([shared,mcp],[shared,file(mcp.file,"apex","a")],["apex"]),/classification/);
});


test("an Update cannot provision a missing installed Engine or add-on partition",()=>{
 const shared=file("package.json","shared","a"),mcp=file("src/mcp/a.ts","mcp","b"),apex=file("src/apex/a.ts","apex","c");
 assert.throws(()=>composeEngineSnapshot([shared,mcp],[shared,mcp,apex],["apex"]),/installed.*partition/i);
 assert.throws(()=>composeEngineSnapshot([mcp],[shared,mcp],["engine-shared"]),/installed.*partition/i);
 assert.throws(()=>composeEngineSnapshot([mcp],[shared,mcp],["mcp"]),/shared runtime/i);
 assert.throws(()=>composeEngineSnapshot([shared,mcp],[shared,mcp],["mcp","mcp"]),/execution scope/i);
});
