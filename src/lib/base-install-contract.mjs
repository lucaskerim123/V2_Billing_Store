const conflict=(message,code)=>{throw Object.assign(new Error(message),{status:409,code});};
const value=v=>String(v??"").trim();
export function resolveInitializedBaseRelease(install,requestedId,requestedVersion,channel){
  if(!install.database_initialized_at)conflict("Initialize the selected Base database before deploying the application.","BASE_DATABASE_REQUIRED");
  const id=value(install.release_id),version=value(install.release_version);
  if(!id||!version||!value(install.release_source_commit)||! /^[a-f0-9]{64}$/i.test(value(install.release_sha256)))conflict("The initialized Base release identity is incomplete. Reconcile the installation before deployment.","BASE_DATABASE_IDENTITY_MISSING");
  if(value(install.release_channel).toLowerCase()!==value(channel).toLowerCase()||(value(requestedId)&&value(requestedId)!==id)||(value(requestedVersion)&&value(requestedVersion)!==version))conflict("Deploy the exact Base release used to initialize the database. Existing databases must use the update flow.","BASE_DATABASE_RELEASE_MISMATCH");
  return id;
}
export function assertInitializedBaseArtifact(install,release){
  resolveInitializedBaseRelease(install,release.id,release.version,release.channel);
  if(value(install.release_sha256).toLowerCase()!==value(release.checksum||release.sha256).toLowerCase()||value(install.release_source_commit)!==value(release.source_sha||release.source_commit||release.sourceCommit||release.manifest?.sourceCommit))conflict("The approved application artifact does not match the initialized database release.","BASE_DATABASE_RELEASE_MISMATCH");
}
export function assertFreshDatabaseTarget(observation,matchingMarker){
  if(typeof observation?.migration_table_exists!=="boolean"||typeof observation?.orbitfs_tables_exist!=="boolean")conflict("Could not verify the target database schema. No snapshot was applied.","BASE_DATABASE_PREFLIGHT_FAILED");
  if(!matchingMarker&&(observation.migration_table_exists||observation.orbitfs_tables_exist))conflict("Existing OrbitFS schema detected. Full snapshot replay is prohibited; use the update or recovery flow.","BASE_DATABASE_ALREADY_INITIALIZED");
}
