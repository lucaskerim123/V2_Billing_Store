import assert from "node:assert/strict";
import {resolveInitializedBaseRelease,assertInitializedBaseArtifact,assertFreshDatabaseTarget} from "../src/lib/base-install-contract.mjs";
const install={database_initialized_at:"2026-01-01",release_id:"r1",release_version:"1.0.0",release_channel:"stable",release_source_commit:"abc",release_sha256:"a".repeat(64)};
const release={id:"r1",version:"1.0.0",channel:"stable",source_commit:"abc",checksum:"a".repeat(64)};
assert.equal(resolveInitializedBaseRelease(install,undefined,undefined,"stable"),"r1");
assert.doesNotThrow(()=>assertInitializedBaseArtifact(install,release));
assert.throws(()=>resolveInitializedBaseRelease({...install,database_initialized_at:null},null,null,"stable"),{code:"BASE_DATABASE_REQUIRED"});
assert.throws(()=>resolveInitializedBaseRelease(install,"r2",null,"stable"),{code:"BASE_DATABASE_RELEASE_MISMATCH"});
assert.throws(()=>assertInitializedBaseArtifact(install,{...release,checksum:"b".repeat(64)}),{code:"BASE_DATABASE_RELEASE_MISMATCH"});
assert.throws(()=>resolveInitializedBaseRelease(install,null,null,"beta"),{code:"BASE_DATABASE_RELEASE_MISMATCH"});
assert.doesNotThrow(()=>assertFreshDatabaseTarget({migration_table_exists:false,orbitfs_tables_exist:false},null));
assert.doesNotThrow(()=>assertFreshDatabaseTarget({migration_table_exists:true,orbitfs_tables_exist:true},{id:"exact"}));
assert.throws(()=>assertFreshDatabaseTarget({migration_table_exists:true,orbitfs_tables_exist:true},null),{code:"BASE_DATABASE_ALREADY_INITIALIZED"});
assert.throws(()=>assertFreshDatabaseTarget({},null),{code:"BASE_DATABASE_PREFLIGHT_FAILED"});

assert.doesNotThrow(()=>assertInitializedBaseArtifact(install,{...release,source_commit:undefined,source_sha:'abc'}));

// Regression: a single dollar delimiter produces PostgreSQL error 42601.
const {readFileSync}=await import("node:fs");
const deploymentSource=readFileSync(new URL("../src/lib/orbitfs-deployment.ts",import.meta.url),"utf8");
const guard=deploymentSource.match(/const freshTargetGuard=`([^`]+)`;/)?.[1];
assert.ok(guard,"Fresh database guard must exist");
const delimiter=guard.match(/\bdo\s+(\$[a-z_][a-z_0-9]*\$)/i)?.[1];
assert.ok(delimiter,"Fresh database guard must have a valid named dollar quote");
assert.ok(guard.endsWith("end; "+delimiter+";"),"Fresh database guard must close its PL/pgSQL block and matching quote");
assert.ok(guard.includes("pg_advisory_xact_lock")&&guard.includes("Existing OrbitFS schema: snapshot replay prohibited"),"Fresh database guard must preserve lock and replay protection");
