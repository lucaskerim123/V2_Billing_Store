export const TIMEOUT: Readonly<{
  discoveryAttempt: number; discoveryBudget: number; recoveryDiscovery: number;
  normalRead: number; normalWrite: number; providerRead: number; providerWrite: number;
  browser: number; longOperation: number; upload: number; recoverySync: number; credentialVerification: number; routingBudget: number;
  databaseConnect: number; databaseStatement: number; databaseLock: number;
}>;
export function timeoutSignal(ms: number, parent?: AbortSignal | null): AbortSignal;
export function isReadMethod(method?: string): boolean;
export function providerTimeout(method?: string): number;
export function normalTimeout(method?: string): number;
export function authorityReadTimeout(configured?: unknown): number;
export function authorityWriteTimeout(configured?: unknown): number;
