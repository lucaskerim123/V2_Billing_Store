import test from 'node:test';
import assert from 'node:assert/strict';
import {discoverAuthoritySourceState} from '../src/lib/authority-source-state.ts';
const main={mode:'main',apiVersion:'v2',v2ReleaseReady:true,handoverMode:false};
const fallback={mode:'fallback',apiVersion:'v1',v2ReleaseReady:false,handoverMode:false};
const canonical='https://incendiarynetworks.cc/api/source-state';
const alternate='https://panel.incendiarynetworks.cc/api/source-state';
const disabled=async()=>{throw Error('Mini Core disabled')};
test('healthy canonical response does not wait for Mini Core',async()=>{
  const calls=[];
  const state=await discoverAuthoritySourceState({fetcher:async(url,init)=>{calls.push(url);assert.equal(init.redirect,'manual');assert.equal(init.cache,'no-store');return Response.json(main)},fetchCore:()=>{throw Error('recovery must not be queried')}});
  assert.deepEqual(state,main);assert.deepEqual(calls,[canonical]);
});
test('transient source discovery timeout retries canonical once if Mini Core disabled',async()=>{
  const calls=[];
  const state=await discoverAuthoritySourceState({fetcher:async(url)=>{calls.push(url);if(calls.length===1)throw new DOMException('timeout','TimeoutError');return Response.json(main)},fetchCore:disabled});
  assert.deepEqual(state,main);assert.deepEqual(calls,[canonical,canonical]);
});
test('verified Mini Core selects only approved MAIN alternate after transient outage',async()=>{
  const calls=[];
  const state=await discoverAuthoritySourceState({fetcher:async(url)=>{calls.push(url);return calls.length===1?new Response(null,{status:503}):Response.json(main)},fetchCore:async()=>({mode:'main',selectedUrl:'https://panel.incendiarynetworks.cc/api/v2'})});
  assert.deepEqual(state,main);assert.deepEqual(calls,[canonical,alternate]);
});
test('unapproved recovery destination cannot be used',async()=>{
  const calls=[];
  await assert.rejects(discoverAuthoritySourceState({fetcher:async(url)=>{calls.push(url);return new Response(null,{status:503})},fetchCore:async()=>({mode:'main',selectedUrl:'https://unapproved.example/api/v2'})}),/SOURCE_DISCOVERY_HTTP_503/);
  assert.deepEqual(calls,[canonical,canonical]);
});
test('confirmed fallback is returned, not retried to find MAIN',async()=>{
  let calls=0;
  assert.deepEqual(await discoverAuthoritySourceState({fetcher:async()=>{calls++;return Response.json(fallback)},fetchCore:()=>{throw Error('no recovery')}}),fallback);assert.equal(calls,1);
});
test('definitive authorization denial, redirect, rate limit and invalid state do not retry',async()=>{
  for(const response of [new Response(null,{status:403}),new Response(null,{status:429}),new Response(null,{status:307}),Response.json({...main,v2ReleaseReady:false}),new Response('not json')]){
    let calls=0;
    await assert.rejects(discoverAuthoritySourceState({fetcher:async()=>{calls++;return response},fetchCore:disabled}));
    assert.equal(calls,1);
  }
});
test('explicit caller cancellation and repeated timeout never permit operations',async()=>{
  const abort=new AbortController();abort.abort(new Error('cancelled'));let calls=0;
  await assert.rejects(discoverAuthoritySourceState({fetcher:async()=>{calls++;return Response.json(main)},signal:abort.signal}),/cancelled/);assert.equal(calls,0);
  await assert.rejects(discoverAuthoritySourceState({fetcher:async()=>{calls++;throw new DOMException('timeout','TimeoutError')},fetchCore:disabled}),/SOURCE_DISCOVERY_TIMEOUT/);assert.equal(calls,2);
});

test('verified standby recovery state can deny MAIN but cannot grant authority',async()=>{
 let calls=0;
 await assert.rejects(discoverAuthoritySourceState({fetcher:async()=>{calls++;return new Response(null,{status:503})},fetchCore:async()=>({mode:'fallback',selectedUrl:'https://incendiarynetworks.cc/api/v2'})}),/SOURCE_DISCOVERY_CORE_STANDBY/);
 assert.equal(calls,1);
});
