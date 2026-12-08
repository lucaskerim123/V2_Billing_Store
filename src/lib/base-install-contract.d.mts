export function hasInstalledBase(install:any):boolean;
export function assertInitialBaseDeployment(install:any):void;
export function resolveInitializedBaseRelease(install:any,requestedId:unknown,requestedVersion:unknown,channel:unknown):string;
export function assertInitializedBaseArtifact(install:any,release:any):void;
export function assertFreshDatabaseTarget(observation:any,matchingMarker:unknown):void;

export type DatabaseInitializationMode="initialize"|"update"|"fresh";
export function databaseInitializationChoice(input:any,projectRef:unknown):DatabaseInitializationMode;
export function planExistingBaseDatabase<T extends {id:string;file:string;sha256:string}>(previous:T[],target:T[],recorded:any[]):T[];
export const databaseInitializationLockSql:string;
export const protectedDatabasePredicate:string;
export const protectedDatabaseGuardSql:string;
export const resetOrbitfsDatabaseSql:string;
