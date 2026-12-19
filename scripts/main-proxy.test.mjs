import {discoverAuthoritySourceState} from '../src/lib/authority-source-state.ts';
import {parseCoreState} from '../src/lib/mini-core.ts';
import test from 'node:test';import assert from 'node:assert/strict';import {readFileSync} from 'node:fs';import ts from 'typescript';
const source=readFileSync(new URL('../src/proxy.ts',import.meta.url),'utf8'),core='https://lpopvzrgxsfedzkvjpac.supabase.co/functions/v1/mini-core',main='https://incendiarynetworks.cc/api/source-state',alternate='https://panel.incendiarynetworks.cc/api/source-state';
function loadProxy(responses={},standbyTarget){
 const compiled=ts.transpileModule(source,{compilerOptions:{module:ts.ModuleKind.CommonJS,target:ts.ScriptTarget.ES2022}}).outputText,loaded={exports:{}},calls=[];
 const nextResponse={json:(body,opts={})=>({kind:'json',body,status:opts.status??200}),next:()=>({kind:'next'}),redirect:(url,status)=>({kind:'redirect',url:String(url),status})};
 const get=async url=>{calls.push(url);const r=responses[url];if(r instanceof Error||!r)throw Error('offline');return Response.json(r)};
 new Function('exports','module','require','fetch',compiled)(loaded.exports,loaded,name=>{if(name==='next/server')return {NextResponse:nextResponse};if(name==='./lib/source-routing')return {standbyStoreUrl:async()=>standbyTarget};if(name==='./lib/authority-source-state')return {readAuthoritySourceState:()=>discoverAuthoritySourceState({fetcher:get,fetchCore:async()=>parseCoreState(await (await get(core)).json())})};throw Error(name)},get);
 return {proxy:loaded.exports.proxy,calls};
}
const request=(path='/',method='GET')=>({url:'https://orbitfsstore.vercel.app'+path,method,nextUrl:{pathname:path},headers:{get:()=>method==='GET'?'text/html':'application/json'}});
const state=(mode='main',selectedUrl='https://incendiarynetworks.cc/api/v2')=>({ok:true,core:'orbitfs-mini-core',mode,selectedUrl,apiVersion:'v2',final_authorization:false,revision:'1',syncState:'complete'});
const verifiedMain={mode:'main',apiVersion:'v2',v2ReleaseReady:true,handoverMode:false};
test('local login, page shell and connection recovery remain accessible when both APIs are offline',async()=>{
 const {proxy}=loadProxy();
 for(const [path,method] of [['/','GET'],['/admin/settings/api-connections','GET'],['/api/auth/login','POST'],['/api/admin/settings/license-master','POST'],['/api/internal/mini-core/connection','POST']])assert.equal((await proxy(request(path,method))).kind,'next');
 for(const path of ['/api/admin/orbitfs/deploy','/api/orbitfs/license-control','/api/admin/license-master/fulfill','/api/orders'])assert.equal((await proxy(request(path,'POST'))).status,503);
});
test('confirmed standby still blocks MAIN local and technical requests',async()=>{const {proxy}=loadProxy({[core]:state('fallback')});assert.equal((await proxy(request('/api/auth/login','POST'))).body.error,'SOURCE_MODE_STANDBY');});
test('technical routes require selected authority source; core itself never authorizes them',async()=>{
 const {proxy,calls}=loadProxy({[core]:state('main','https://panel.incendiarynetworks.cc/api/v2'),[alternate]:verifiedMain});
 assert.equal((await proxy(request('/api/orders','POST'))).kind,'next');assert.deepEqual(calls,[main,core,alternate]);
 const offline=loadProxy({[core]:state()});assert.equal((await offline.proxy(request('/api/orders','POST'))).status,503);
 const noCore=loadProxy({[main]:verifiedMain});assert.equal((await noCore.proxy(request('/api/orders','POST'))).kind,'next');
});
test('canonical redirect only with verified source; handover health independent',async()=>{const p=loadProxy({[main]:verifiedMain},'https://billing.incendiarynetworks.cc/cart');assert.equal((await p.proxy(request('/cart'))).kind,'redirect');const q=loadProxy();assert.equal((await q.proxy(request('/api/handover-health'))).status,200);assert.deepEqual(q.calls,[]);});
