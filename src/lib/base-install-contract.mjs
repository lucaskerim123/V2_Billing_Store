const conflict=(message,code)=>{throw Object.assign(new Error(message),{status:409,code});};
const value=v=>String(v??"").trim();
// A database-pinned release alone is not an installed application.
export function hasInstalledBase(install){
  if(!install)return false;
  if(value(install.state)==="ready"&&value(install.release_id))return true;
  const updater=install.metadata?.baseUpdater;
  return Boolean(value(install.vercel_project_id)&&value(install.installation_id)&&updater?.status==="installed"&&value(updater.installationId)===value(install.installation_id)&&value(updater.baseProjectId)===value(install.vercel_project_id));
}
export function assertInitialBaseDeployment(install){
  if(hasInstalledBase(install))conflict("Base is already installed. Use System Updater or the authorized recovery flow.","SYSTEM_UPDATER_REQUIRED");
}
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

export function databaseInitializationChoice(input,projectRef){
  const mode=input?.databaseMode??"initialize";
  if(!["initialize","update","fresh"].includes(mode))conflict("Unsupported database initialization mode.","DATABASE_MODE_INVALID");
  if(mode==="fresh"&&(!value(projectRef)||input?.confirmDataLoss!==true||value(input?.confirmProjectRef)!==value(projectRef)))conflict("Confirm permanent loss of OrbitFS database records for the exact selected Supabase project.","DATABASE_RESET_CONFIRMATION_REQUIRED");
  return mode;
}
// Compare complete immutable prefix metadata, never infer a baseline from table names.
export function planExistingBaseDatabase(previous,target,recorded){
  const diverged=()=>conflict("The existing database migration history cannot be proven to extend to this release. Choose a compatible release or explicitly reset the OrbitFS database.","BASE_MIGRATION_HISTORY_DIVERGED");
  const same=(a,b)=>a?.id===b?.id&&a?.file===b?.file&&a?.sha256===b?.sha256;
  if(!Array.isArray(previous)||!previous.length||!Array.isArray(target)||previous.length>target.length||previous.some((m,i)=>!same(m,target[i])))diverged();
  const known=new Map();
  for(const r of recorded){
    if(!/^\d{14}$/.test(value(r.migration_id)))continue;
    const m=target.find(x=>x.id===r.migration_id);
    if(!m||m.file!==r.source_file||m.sha256!==r.sha256||known.has(m.id))diverged();
    known.set(m.id,m);
  }
  // Later recorded migrations must form a contiguous suffix of the proven snapshot.
  let missing=false;
  const pending=[];
  for(const m of target.slice(previous.length)){
    if(known.has(m.id)){if(missing)diverged();}
    else{missing=true;pending.push(m);}
  }
  return pending;
}
export const databaseInitializationLockSql="select pg_advisory_xact_lock(hashtext('orbitfs-base-initialize'));";
export const protectedDatabasePredicate="(to_regclass('public.license_bindings') is not null and to_regclass('public.orbitfs_installations') is not null) or (to_regclass('public.licenses') is not null and to_regclass('public.activations') is not null and to_regclass('public.installation_operations') is not null)";
export const protectedDatabaseGuardSql="do $orbitfs_service_guard$ begin if "+protectedDatabasePredicate+" then raise exception 'Protected OrbitFS service database'; end if; end; $orbitfs_service_guard$;";
// RESTRICT is intentional: unrelated objects depending on OrbitFS must not be dropped.
// Group objects by kind so internal table foreign keys do not block a clean reset.
// All changes run in the same transaction as the approved snapshot.
export const resetOrbitfsDatabaseSql=String.raw`do $orbitfs_reset$
declare group_row record; command_text text; progressed boolean; remaining integer;
begin
  loop
    progressed := false;
    remaining := 0;
    for group_row in
      select kind, string_agg(identity, ', ' order by identity) identities
      from (
        select case c.relkind when 'r' then 'TABLE' when 'p' then 'TABLE' when 'v' then 'VIEW' when 'm' then 'MATERIALIZED VIEW' when 'S' then 'SEQUENCE' end kind,
          format('%I.%I',n.nspname,c.relname) identity
        from pg_class c join pg_namespace n on n.oid=c.relnamespace
        where n.nspname in ('public','private') and c.relkind in ('r','p','v','m','S')
          and c.relname ~ '^(orbitfs_|mcp_|apex_|studio_)'
          and not exists(select 1 from pg_depend d where d.classid='pg_class'::regclass and d.objid=c.oid and d.deptype='e')
        union all
        select case p.prokind when 'p' then 'PROCEDURE' else 'FUNCTION' end,
          format('%I.%I(%s)',n.nspname,p.proname,pg_get_function_identity_arguments(p.oid))
        from pg_proc p join pg_namespace n on n.oid=p.pronamespace
        where n.nspname in ('public','private') and p.prokind in ('f','p')
          and p.proname ~ '^(orbitfs_|sync_orbitfs_|mcp_|apex_|studio_)'
          and not exists(select 1 from pg_depend d where d.classid='pg_proc'::regclass and d.objid=p.oid and d.deptype='e')
      ) owned group by kind
      order by case kind when 'VIEW' then 1 when 'MATERIALIZED VIEW' then 2 when 'TABLE' then 3 when 'FUNCTION' then 4 when 'PROCEDURE' then 5 else 6 end
    loop
      remaining := remaining + 1;
      begin
        command_text := 'DROP ' || group_row.kind || ' IF EXISTS ' || group_row.identities || ' RESTRICT';
        execute command_text;
        progressed := true;
      exception when dependent_objects_still_exist then null;
      end;
    end loop;
    exit when remaining=0;
    if not progressed then raise exception 'OrbitFS reset blocked by dependent objects outside the permitted reset scope'; end if;
  end loop;
end $orbitfs_reset$;`;
