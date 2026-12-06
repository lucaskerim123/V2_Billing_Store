import test from "node:test";
import assert from "node:assert/strict";
import {composeBaseReleaseFiles,assertBasePatchSuccessor} from "../src/lib/base-update-patches.mjs";

const files=rows=>rows.map(([file,data])=>({file,data}));
const asObject=rows=>Object.fromEntries(rows.map(row=>[row.file,row.data]));

test("successive Base updates preserve previously patched files",()=>{
  const base=files([["src/a.ts","a0"],["src/b.ts","b0"],["src/removed.ts","old"]]);
  const first={files:files([["src/a.ts","a1"]]),deletePaths:["src/removed.ts"]};
  const second={files:files([["src/b.ts","b2"]]),deletePaths:[]};
  const result=asObject(composeBaseReleaseFiles(base,[first],second));
  assert.deepEqual(result,{"src/a.ts":"a1","src/b.ts":"b2"});
});

test("newer patch overrides an earlier patch of the same file",()=>{
  const base=files([["src/a.ts","a0"]]);
  const first={files:files([["src/a.ts","a1"]]),deletePaths:[]};
  const second={files:files([["src/a.ts","a2"]]),deletePaths:[]};
  assert.deepEqual(asObject(composeBaseReleaseFiles(base,[first],second)),{"src/a.ts":"a2"});
});

test("removing a rolled-back patch from history restores original Base files",()=>{
  const base=files([["src/a.ts","a0"]]);
  const first={files:files([["src/a.ts","a1"]]),deletePaths:[]};
  assert.deepEqual(asObject(composeBaseReleaseFiles(base,[],first)),{"src/a.ts":"a1"});
  assert.deepEqual(asObject(composeBaseReleaseFiles(base,[],{files:[],deletePaths:[]})),{"src/a.ts":"a0"});
});

test("later successful patches can restore a deleted file",()=>{
  const base=files([["src/a.ts","a0"]]);
  const first={files:[],deletePaths:["src/a.ts"]};
  const second={files:files([["src/a.ts","a2"]]),deletePaths:[]};
  assert.deepEqual(asObject(composeBaseReleaseFiles(base,[first],second)),{"src/a.ts":"a2"});
});


const baseHead={releaseId:"base-1",version:"1.0.0",sourceCommit:"a".repeat(40)};
const nextPatch={repository:"lucaskerim123/V1-vercel-base",ref:"main",baselineReleaseId:"base-1",baselineVersion:"1.0.0",baselineSourceCommit:"a".repeat(40),commit:"b".repeat(40)};
test("Base patch must extend the exact installed release and commit",()=>{
 const next=assertBasePatchSuccessor(baseHead,nextPatch,{releaseId:"update-1",version:"1.0.1"});
 assert.deepEqual(next,{releaseId:"update-1",version:"1.0.1",sourceCommit:"b".repeat(40)});
 assert.deepEqual(assertBasePatchSuccessor(next,{...nextPatch,baselineReleaseId:"update-1",baselineVersion:"1.0.1",baselineSourceCommit:"b".repeat(40),commit:"c".repeat(40)},{releaseId:"update-2",version:"1.0.2"}),{releaseId:"update-2",version:"1.0.2",sourceCommit:"c".repeat(40)});
});
test("Base patch cannot skip, replay, or change the installed baseline",()=>{
 for(const patch of [
  {...nextPatch,baselineReleaseId:"another"},
  {...nextPatch,baselineVersion:"1.0.2"},
  {...nextPatch,baselineSourceCommit:"c".repeat(40)},
  {...nextPatch,commit:"a".repeat(40)},
  {...nextPatch,commit:"not-a-sha"},
  null
 ])assert.throws(()=>assertBasePatchSuccessor(baseHead,patch,{releaseId:"update-1",version:"1.0.1"}),/baseline/i);
 assert.throws(()=>assertBasePatchSuccessor(baseHead,nextPatch,{releaseId:"base-1",version:"1.0.0"}),/baseline/i);
});
