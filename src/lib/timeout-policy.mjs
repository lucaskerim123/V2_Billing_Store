// OrbitFS timeout policy v1. Copied identically across MAIN services.
// Transport budgets are not licence grants, lease durations, or retry permission.
export const TIMEOUT = Object.freeze({
  discoveryAttempt: 12_000,
  discoveryBudget: 30_000,
  recoveryDiscovery: 8_000,
  normalRead: 30_000,
  normalWrite: 30_000,
  providerRead: 20_000,
  providerWrite: 30_000,
  browser: 65_000,
  longOperation: 120_000,
  upload: 60_000,
  recoverySync: 65_000,
  credentialVerification: 45_000,
  routingBudget: 45_000,
  databaseConnect: 10_000,
  databaseStatement: 15_000,
  databaseLock: 5_000,
});
export function timeoutSignal(ms, parent) {
  const deadline = AbortSignal.timeout(ms);
  return parent ? AbortSignal.any([parent, deadline]) : deadline;
}
export function isReadMethod(method = 'GET') {
  return ['GET', 'HEAD'].includes(String(method).toUpperCase());
}
export function providerTimeout(method = 'GET') {
  return isReadMethod(method) ? TIMEOUT.providerRead : TIMEOUT.providerWrite;
}
export function normalTimeout(method = 'GET') {
  return isReadMethod(method) ? TIMEOUT.normalRead : TIMEOUT.normalWrite;
}
// Existing valid registry preferences remain authoritative for mutations.
// Ordinary reads never use legacy undersized settings as their transport limit.
export function authorityReadTimeout(configured) {
  const value = Number(configured);
  return Number.isFinite(value) ? Math.min(60_000, Math.max(TIMEOUT.normalRead, Math.floor(value))) : TIMEOUT.normalRead;
}
export function authorityWriteTimeout(configured) {
  const value = Number(configured);
  return Number.isInteger(value) && value >= 1000 && value <= 60_000 ? value : TIMEOUT.normalWrite;
}
