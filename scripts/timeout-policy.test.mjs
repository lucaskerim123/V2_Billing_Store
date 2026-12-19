import test from 'node:test';
import assert from 'node:assert/strict';
import {TIMEOUT,timeoutSignal,providerTimeout,normalTimeout,authorityReadTimeout,authorityWriteTimeout} from '../src/lib/timeout-policy.mjs';
test('common timeouts distinguish ordinary requests, discovery, transfers and database limits',()=>{
  assert.equal(TIMEOUT.discoveryAttempt,12000);
  assert.equal(TIMEOUT.discoveryBudget,30000);
  assert.equal(TIMEOUT.recoveryDiscovery,8000);
  assert.equal(normalTimeout('GET'),30000);
  assert.equal(normalTimeout('POST'),30000);
  assert.equal(providerTimeout('HEAD'),20000);
  assert.equal(providerTimeout('POST'),30000);
  assert.equal(TIMEOUT.longOperation,120000);
  assert.ok(TIMEOUT.browser>=TIMEOUT.discoveryBudget*2);
  assert.ok(TIMEOUT.databaseLock<TIMEOUT.databaseStatement);
});
test('legacy short read settings cannot reduce cold-start allowance; deliberate registry write limits remain',()=>{
  for(const value of [undefined,'',null,'invalid',1000,5000,10000,30000,Infinity,-1])assert.equal(authorityReadTimeout(value),30000);
  assert.equal(authorityReadTimeout(45000),45000);
  assert.equal(authorityReadTimeout(999999),60000);
  assert.equal(authorityWriteTimeout(10000),10000);
  assert.equal(authorityWriteTimeout(60000),60000);
  for(const value of [undefined,null,'invalid',0,-1,Infinity,120000])assert.equal(authorityWriteTimeout(value),30000);
});
test('request deadline preserves explicit caller cancellation',()=>{
  const parent=new AbortController(),signal=timeoutSignal(30000,parent.signal);
  parent.abort(new Error('caller cancelled'));
  assert.equal(signal.aborted,true);
  assert.equal(signal.reason.message,'caller cancelled');
});
