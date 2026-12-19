import {TIMEOUT} from './timeout-policy.mjs';
import {authorityVersion,v2HistoricalRelease,installationIdentity} from '@/lib/authority-v2.server';
import {resolveDeploymentSettings,deploymentSettingsMatch} from "@/lib/orbitfs-deployment-settings.mjs";
import {providerBuildObservation,createDeploymentIncident} from "@/lib/orbitfs-deployment-diagnostics.mjs";
import {runAcknowledgedUploads} from "@/lib/orbitfs-upload-progress.mjs";
import {currentExecutionLease,markUpdateMutation} from "@/lib/orbitfs-execution-context";
import {compareOrbitReleaseVersions} from "@/lib/orbitfs-version";
import {selectApplicableUpdateTargets} from "@/lib/orbitfs-update-targets.mjs";
import {composeBaseReleaseFiles,assertBasePatchSuccessor} from "@/lib/base-update-patches.mjs";
import {gunzipSync} from "node:zlib";
import {createHash,createHmac} from "node:crypto";
import {composeEngineSnapshot,type EngineInventoryFile} from "@/lib/orbitfs-engine-snapshot.mjs";
import {licenseDb} from "@/lib/license-api";
import {claimExecutionLease,heartbeatExecutionLease,masterDownloadReleaseArtifact,masterExecuteDeployment,masterReleases,masterRequest,type MasterDeploymentResult} from "@/lib/master-api";
import {releaseDatabasePackageReferences,releaseHasDatabasePackageContract,resolveReleaseDatabasePackage} from "@/lib/orbitfs-database-packages";
import {billingOrbitfsConfig,configureVercel,resolveProductionUrl,refreshBasePanelUrlEnv,ensureSelectedBaseVercelAliasOnDeployment,checkPublicPanelHealth,ensureStandardPanelProtection,customerInstallationDbSecret,customerVercelCredentials,ensureVercelProject,ensureCustomerDatabaseRuntimeAccess,event,requireSystem,supabaseApi,vercelApi,type DeployAction} from "@/lib/orbitfs-deployment";
import {resolveInitializedBaseRelease,assertInitializedBaseArtifact,assertInitialBaseDeployment} from "@/lib/base-install-contract.mjs";
import {customerReleaseChannels} from "@/lib/orbitfs-release-channels";
import {reportDevPanelReleaseEvent} from "@/lib/dev-panel-events";
import {errorMessage} from "@/lib/error-message";
import {billingCustomerUserFilter} from "@/lib/billing-customer-identity.mjs";

const MAX_FILES=5000,MAX_FILE_BYTES=25*1024*1024,MAX_TOTAL_BYTES=70*1024*1024;
const ORBITFS_UPDATER_PROTOCOL=2;
const SAFE_PATH=/^(?!\/)(?!.*(?:^|\/)\.\.(?:\/|$))(?!.*(?:^|\/)(?:\.git|\.vercel|node_modules)(?:\/|$))[A-Za-z0-9._@+\-\/\[\]()=]+$/;
type ReleaseFile={file:string;data:string;encoding?:string;sha256?:string;size?:number;component?:string};
type Package={format?:string;schemaVersion?:number;version:string;releaseId?:string;sourceCommit?:string;components?:string[];projectSettings?:Record<string,unknown>;files:ReleaseFile[];[key:string]:any};
type UpdateBundle={format:"orbitfs-update-bundle-v3";schemaVersion:number;version:string;sourceCommit?:string;components:string[];minimumBaseVersion?:string;minimumUpdaterProtocol?:number;minimumEngineDeployerProtocol?:number;checkpointRequired?:boolean;updateScope?:string;executor?:string;baseBaseline?:unknown;payloads:{engine:Package|null;panel?:Package|null};[key:string]:any};
type ParsedArtifact={root:Package|UpdateBundle;artifactSha256:string};
const fail=(message:string,status=400,code="ORBITFS_DEPLOYMENT_FAILED",retryable=status>=500):never=>{throw Object.assign(new Error(message),{status,code,retryable})};
const checksum=(buf:Buffer)=>createHash("sha256").update(buf).digest("hex");
const sha1=(buf:Buffer)=>createHash("sha1").update(buf).digest("hex");
function decodedReleaseFile(file:{file:string;data:string;sha256?:string;size?:number}){
  const bytes=Buffer.from(String(file.data||""),"base64");
  if(file.size!==undefined&&Number(file.size)!==bytes.byteLength)fail(`Release file size mismatch before Vercel upload: ${file.file}`,422);
  if(file.sha256&&String(file.sha256).toLowerCase()!==checksum(bytes))fail(`Release file checksum mismatch before Vercel upload: ${file.file}`,422);
  return bytes;
}
function isDatabaseOnlyBaseFile(path:string){
  const value=String(path||"").replaceAll("\\","/");
  // SQL assets belong to the Supabase/database phase, never the Vercel app payload.
  // Filter by file type rather than directory so release packages can safely move
  // database helper files without causing a customer Vercel deployment failure.
  return /\.sql$/i.test(value);
}
function baseVercelDeploymentFiles(files:Array<{file:string;data:string;sha256:string;size:number}>){
  const deploymentFiles=files.filter(file=>!isDatabaseOnlyBaseFile(file.file));
  if(!deploymentFiles.length)fail("Base release contains no deployable application files",422);
  if(deploymentFiles.some(file=>/\.sql$/i.test(file.file)))fail("Base Vercel payload contains a database SQL asset",422);
  return deploymentFiles;
}
function validateDeployableBaseFiles(files:Array<{file:string;data:string;sha256:string;size:number}>){
  const byPath=new Map(files.map(file=>[file.file,file]));
  for(const required of ["package.json","package-lock.json","svelte.config.js","vite.config.ts","tools/prepare-license-runtime.mjs","deployment/base-environment.json"]){
    if(!byPath.has(required))fail(`Base release is missing required Vercel build file: ${required}`,422);
  }
  for(const jsonPath of ["package.json","package-lock.json"]){
    try{JSON.parse(decodedReleaseFile(byPath.get(jsonPath)!).toString("utf8"))}
    catch{fail(`Base release contains invalid JSON in ${jsonPath}`,422)}
  }
  const pkg=JSON.parse(decodedReleaseFile(byPath.get("package.json")!).toString("utf8"));
  if(String(pkg?.scripts?.build||"")!=="node tools/prepare-license-runtime.mjs && vite build")fail("Base release package.json has an unexpected production build script",422);
  if(!pkg?.dependencies?.["@sveltejs/adapter-vercel"])fail("Base release is missing @sveltejs/adapter-vercel",422);
  const lock=JSON.parse(decodedReleaseFile(byPath.get("package-lock.json")!).toString("utf8"));
  if(!Number.isInteger(Number(lock?.lockfileVersion))||Number(lock.lockfileVersion)<2)fail("Base release package-lock.json is not a supported npm lockfile",422);
  if(![...byPath.keys()].some(path=>path.startsWith("src/")))fail("Base release is missing application source files",422);
  if(!byPath.has("supabase/customer-schema.sql"))fail("Base release is missing the customer database snapshot",422);
  for(const required of [
    "src/lib/server/vercel-engine-provision.ts",
    "src/lib/server/engine-host.ts",
    "src/lib/server/engine-release-client.ts",
    "src/lib/server/engine-update-planner.ts",
    "src/lib/server/license.ts",
    "src/lib/server/runtime-secrets.ts",
    "src/routes/api/engine-host/+server.ts",
    "src/routes/api/engine-host/[action]/+server.ts",
    "src/routes/api/engine-host/launch/+server.ts",
    "src/routes/api/engine-license/+server.ts",
    "src/routes/api/license/activate/+server.ts",
    "src/routes/api/license/status/+server.ts",
    "src/hooks.server.ts",
    "src/routes/setup/+page.svelte",
    "src/routes/setup/owner/+page.svelte",
    "src/routes/api/setup/[...rest]/+server.ts",
    "src/routes/api/setup/status/+server.ts",
    "src/routes/api/setup/owner/+server.ts",
    "src/routes/api/store/update-engine/+server.ts"
  ])if(!byPath.has(required))fail(`Base release is missing required runtime/deployer file: ${required}`,422);
  const environment=JSON.parse(decodedReleaseFile(byPath.get("deployment/base-environment.json")!).toString("utf8"));
  const environmentNames=new Set((Array.isArray(environment?.variables)?environment.variables:[]).map((item:any)=>String(item?.name||"")));
  for(const requiredEnvironment of ["SUPABASE_URL","SUPABASE_PUBLISHABLE_KEY","SUPABASE_SECRET_KEY","ORBITFS_SUPABASE_CONNECTION_ATTESTATION","ORBITFS_DB_SECRET"]){
    if(!environmentNames.has(requiredEnvironment))fail(`Base release environment contract is missing ${requiredEnvironment}`,422);
  }
  const innerSource=decodedReleaseFile(byPath.get("src/lib/server/vercel-engine-provision.ts")!).toString("utf8");
  for(const marker of [
    "ORBITFS_SUPABASE_CONNECTION_ATTESTATION",
    "ENGINE_SUPABASE_PROJECT_MISMATCH",
    "ENGINE_SUPABASE_PUBLISHABLE_KEY_MISMATCH",
    "ENGINE_SUPABASE_SERVER_KEY_MISMATCH",
    "ENGINE_DATABASE_PUBLISHABLE_KEY_REJECTED",
    "ENGINE_DATABASE_SERVER_KEY_REJECTED"
  ]){
    if(!innerSource.includes(marker))fail(`Base release Inner Engine deployer is missing Supabase safeguard: ${marker}`,422);
  }
  baseVercelDeploymentFiles(files);
}
async function uploadVercelDeploymentFiles(userId:string,files:Array<{file:string;data:string;sha256:string;size:number}>,onProgress?:(acknowledged:number,total:number)=>Promise<void>){
  const {token,teamId}=await customerVercelCredentials(userId);
  const uploaded=new Array<{file:string;sha:string;size:number}>(files.length);
  const requestUrl=(path:string)=>{const url=new URL(path,"https://api.vercel.com");if(teamId)url.searchParams.set("teamId",String(teamId));return url.toString()};
  const uploadOne=async(file:{file:string;data:string;sha256:string;size:number},index:number)=>{
    const bytes=decodedReleaseFile(file);
    const digest=sha1(bytes);
    let response=await fetch(requestUrl("/v2/files"),{
      method:"POST",
      headers:{authorization:`Bearer ${token}`,"content-type":"application/octet-stream","content-length":String(bytes.length),"x-vercel-digest":digest},
      body:new Uint8Array(bytes),
      signal:AbortSignal.timeout(TIMEOUT.upload)
    });
    if(!response.ok&&response.status===404){
      response=await fetch(requestUrl("/v2/now/files"),{
        method:"POST",
        headers:{authorization:`Bearer ${token}`,"content-type":"application/octet-stream","content-length":String(bytes.length),"x-now-digest":digest},
        body:new Uint8Array(bytes),
        signal:AbortSignal.timeout(TIMEOUT.upload)
      });
    }
    if(!response.ok&&response.status!==409){
      // Provider responses may contain private values; preserve the HTTP
      // status without copying arbitrary response content into incident records.
      fail(`Vercel file upload rejected (HTTP ${response.status})`,response.status>=500?502:response.status,"VERCEL_FILE_UPLOAD_FAILED");
    }
    uploaded[index]={file:file.file,sha:digest,size:bytes.length};
  };
  await runAcknowledgedUploads(files.length,index=>uploadOne(files[index],index),onProgress);
  return uploaded;
}

const releaseType=(action:DeployAction)=>action==="update"?"update":"base";

async function exactRelease(releaseId:string,install?:any):Promise<any>{
  const history=authorityVersion()==='v2'&&install?await installationIdentity(String(install.installation_id)):null;
  const result=history?await v2HistoricalRelease(releaseId,history):await masterRequest(`/api/v1/releases/${encodeURIComponent(releaseId)}`,{method:"GET",cache:"no-store"},"deployer");
  const release=result?.release||result;
  if(!release?.id)fail("Release was not found in License Manager",404);
  return release;
}
async function publishedRelease(version:string|undefined,action:DeployAction,channel="stable",releaseId?:string,install?:any):Promise<any>{
  if(action==="redeploy"&&releaseId){
    const release=await exactRelease(releaseId,install);
    if(String(release.release_type||"").toLowerCase()!=="base")fail("Redeploy requires a Base release",409);
    if(String(release.channel||channel).toLowerCase()!==channel)fail("Selected release channel does not match the installation channel",409);
    if(String(release.review_status||"").toLowerCase()!=="approved"||!String(release.checksum||release.sha256||"").trim())fail("Installed Base release is not verified for redeployment",409);
    return release;
  }
  // Deployment authorization must always resolve live License Manager state.
  // A cached release list can retain a just-withdrawn revision and cause redeploy
  // to authorize the wrong immutable release id.
  const rows=await masterReleases("orbitfs_base",channel,releaseType(action),"deployer",true,false);
  const releases=(Array.isArray(rows?.releases)?rows.releases:Array.isArray(rows)?rows:[]).filter((r:any)=>String(r.status||"").toLowerCase()==="published"&&String(r.review_status||"").toLowerCase()==="approved"&&!r.archived_at);
  const wanted=releaseId?releases.find((r:any)=>String(r.id)===String(releaseId)):version?releases.find((r:any)=>String(r.version)===version):releases[0];
  if(!wanted?.id)fail(releaseId?`Selected published ${releaseType(action)} release is no longer available in License Manager`:version?`Published ${releaseType(action)} release ${version} was not found in License Manager`:`No approved published ${releaseType(action)} release is available`,404);
  if(String(wanted.channel||channel).toLowerCase()!==channel)fail("Selected release channel does not match the installation channel",409);
  return wanted;
}

function gunzipArtifact(bytes:Buffer){try{return gunzipSync(bytes)}catch{throw Object.assign(new Error("Release artifact is not a valid OrbitFS gzip package"),{status:422})}}
function expectedSource(release:any){return String(release?.source_sha||release?.source_commit||release?.manifest?.sourceCommit||"").trim()}
function parseArtifact(raw:Buffer,release:any):Package|UpdateBundle{
  try{
    const value:any=JSON.parse(raw.toString("utf8"));
    if(!value||typeof value!=="object"||!value.version)fail("Release package manifest is incomplete",422);
    if(String(value.version)!==String(release.version))fail("Release package version does not match License Master",422);
    const expected=expectedSource(release),actual=String(value.sourceCommit||"").trim();
    if(expected&&actual&&expected!==actual)fail("Release package source commit does not match License Master",422);
    if(value.format==="orbitfs-update-bundle-v3"){
      if(Number(value.schemaVersion)!==3||!Array.isArray(value.components)||!value.components.length||!value.payloads||typeof value.payloads!=="object")fail("Update bundle manifest is incomplete",422);
      return value as UpdateBundle;
    }
    if(value.format&&String(value.format)!=="orbitfs-base-deployment-v2")fail("Release package format is not supported by the customer deployer",422);
    if(!Array.isArray(value.files)||!value.files.length)fail("Release package file list is incomplete",422);
    return value as Package;
  }catch(error){
    if(error instanceof Error&&"status" in error)throw error;
    throw Object.assign(new Error("Release package contains invalid JSON"),{status:422});
  }
}
function validateFiles(files:ReleaseFile[],label:string){
  if(!Array.isArray(files)||files.length<1||files.length>MAX_FILES)fail(`${label} file count is invalid`,422);
  let total=0;
  const seen=new Set<string>();
  const normalized=files.map((entry:any)=>{
    const file=String(entry?.file||"").replaceAll("\\","/");
    if(!SAFE_PATH.test(file)||seen.has(file))fail(`Unsafe or duplicate ${label} path: ${file}`,422);
    seen.add(file);
    if(entry.encoding!=="base64"||typeof entry.data!=="string")fail(`${label} file ${file} is not base64 encoded`,422);
    const data=Buffer.from(entry.data,"base64");
    if(data.byteLength>MAX_FILE_BYTES)fail(`${label} file ${file} exceeds the file size limit`,413);
    total+=data.byteLength;
    const actual=checksum(data);
    if(entry.sha256&&String(entry.sha256).toLowerCase()!==actual)fail(`${label} checksum mismatch for ${file}`,422);
    if(entry.size!==undefined&&Number(entry.size)!==data.byteLength)fail(`${label} size mismatch for ${file}`,422);
    return {file,data:data.toString("base64"),sha256:actual,size:data.byteLength,component:entry.component?String(entry.component):undefined};
  });
  if(total>MAX_TOTAL_BYTES)fail(`${label} exceeds the total file size limit`,413);
  return normalized;
}
async function readArtifact(release:any):Promise<ParsedArtifact>{
  const artifact=await masterDownloadReleaseArtifact(String(release.id));
  if(artifact.bytes.byteLength>75*1024*1024)fail("Release artifact exceeds the customer deployer size limit",413);
  const digest=checksum(artifact.bytes);
  const expected=String(release.sha256||release.checksum||release.artifactSha256||"").trim().toLowerCase();
  if(!/^[a-f0-9]{64}$/.test(expected)||expected!==digest)fail("Release artifact checksum does not match License Master metadata",422);
  const raw=gunzipArtifact(artifact.bytes);
  if(raw.byteLength>MAX_TOTAL_BYTES*3)fail("Release package exceeds the customer deployer unpacked size limit",413);
  return {root:parseArtifact(raw,release),artifactSha256:digest};
}
function validateBaseRuntimeOwnership(pkg:Package,release:any){
  const ownership=(pkg as any).runtimeOwnership&&typeof (pkg as any).runtimeOwnership==="object"&&!Array.isArray((pkg as any).runtimeOwnership)?(pkg as any).runtimeOwnership:{};
  const excluded=Array.isArray(ownership.excludedUpdateTargets)?ownership.excludedUpdateTargets.map((value:any)=>String(value||"").trim().toLowerCase()).filter(Boolean).sort():[];
  if(String(ownership.base||"")!=="base-deployer-updater"||String(ownership.innerDeployer||"")!=="base"||!["base-inner-deployer-v1","orbitfs-updater-v2"].includes(String(ownership.engineUpdaterExecutor||""))||excluded.join(",")!==["apex","mcp","studio"].sort().join(",")){
    fail("Base package does not declare the required Base / inner-deployer ownership boundary",422,"BASE_RUNTIME_OWNERSHIP_INVALID");
  }
  const packagedProtocol=Number((pkg as any).engineDeployerProtocol??(pkg as any).releaseInfo?.engineDeployerProtocol??0);
  const authorityProtocol=Number(release?.manifest?.engineDeployerProtocol??0);
  if(!Number.isInteger(packagedProtocol)||packagedProtocol<1)fail("Base package does not declare a valid inner-deployer protocol",422,"BASE_ENGINE_DEPLOYER_PROTOCOL_MISSING");
  if(authorityProtocol&&packagedProtocol!==authorityProtocol)fail("Base package inner-deployer protocol does not match License Manager",422,"BASE_ENGINE_DEPLOYER_PROTOCOL_MISMATCH");
}
function requireEngineUpdatePayload(bundle:UpdateBundle):Package{
  const payloads=(bundle as any).payloads;
  if(!payloads||typeof payloads!=="object"||Array.isArray(payloads)){
    fail("Update Bundle payloads are missing or invalid",422,"ENGINE_RELEASE_PAYLOAD_MISSING");
  }
  const engine=(payloads as {engine?:unknown}).engine;
  if(!engine||typeof engine!=="object"||Array.isArray(engine)){
    fail("Update Bundle has no Shared Engine payload",422,"ENGINE_RELEASE_PAYLOAD_MISSING");
  }
  return engine as Package;
}
async function readBasePackage(release:any):Promise<{pkg:Package;files:Array<{file:string;data:string;sha256:string;size:number}>;artifactSha256:string}>{
  const parsed=await readArtifact(release);
  if((parsed.root as any).format==="orbitfs-update-bundle-v3")fail("Base deployment cannot use an Update Bundle artifact",422);
  const pkg=parsed.root as Package;
  const releaseComponents=[...(Array.isArray(release?.manifest?.components)?release.manifest.components:[])].map((x:any)=>String(x||"").trim().toLowerCase()).filter(Boolean).sort();
  const packageComponents=[...(Array.isArray(pkg.components)?pkg.components:[])].map(x=>String(x||"").trim().toLowerCase()).filter(Boolean).sort();
  if(releaseComponents.length&&packageComponents.length&&releaseComponents.join(",")!==packageComponents.join(","))fail("Release package components do not match License Manager",422);

  const manifest=release?.manifest&&typeof release.manifest==="object"?release.manifest:{};
  validateBaseRuntimeOwnership(pkg,release);
  const expectedSchemaVersion=String(manifest.databaseSchemaVersion||manifest.releaseInfo?.databaseSchemaVersion||"").trim();
  const expectedSchemaHash=String(manifest.databaseSchemaSha256||manifest.releaseInfo?.databaseSchemaSha256||"").trim().toLowerCase();
  const expectedSchemaPath=String(manifest.databaseSchemaPath||manifest.releaseInfo?.databaseSchemaPath||"").trim();
  const expectedMigrationCount=Number(manifest.databaseMigrationCount??manifest.releaseInfo?.databaseMigrationCount??0);
  const expectedLatestMigration=String(manifest.databaseLatestMigration||manifest.releaseInfo?.databaseLatestMigration||"").trim();

  if(!expectedSchemaVersion||!/^[a-f0-9]{64}$/.test(expectedSchemaHash)||expectedSchemaPath!=="supabase/customer-schema.sql"||!Number.isInteger(expectedMigrationCount)||expectedMigrationCount<1||!/^\d{14}$/.test(expectedLatestMigration)){
    fail(`Published Base release ${release.version} is missing its verified customer database snapshot metadata`,422);
  }

  const packageSchemaVersion=String((pkg as any).databaseSchemaVersion||(pkg as any).releaseInfo?.databaseSchemaVersion||"").trim();
  const packageSchemaHash=String((pkg as any).databaseSchemaSha256||(pkg as any).releaseInfo?.databaseSchemaSha256||"").trim().toLowerCase();
  const packageSchemaPath=String((pkg as any).databaseSchemaPath||(pkg as any).releaseInfo?.databaseSchemaPath||"").trim();
  const packageMigrationCount=Number((pkg as any).databaseMigrationCount??(pkg as any).releaseInfo?.databaseMigrationCount??0);
  const packageLatestMigration=String((pkg as any).databaseLatestMigration||(pkg as any).releaseInfo?.databaseLatestMigration||"").trim();

  if(packageSchemaVersion!==expectedSchemaVersion||packageSchemaHash!==expectedSchemaHash||packageSchemaPath!==expectedSchemaPath||packageMigrationCount!==expectedMigrationCount||packageLatestMigration!==expectedLatestMigration){
    fail("Base package customer database metadata does not match License Manager",422);
  }

  const files=validateFiles(pkg.files,"Base package");
  if(!deploymentSettingsMatch(files,pkg.projectSettings,manifest.projectSettings,"base"))fail("Base project settings do not match the approved release artifact",422,"DEPLOYMENT_SETTINGS_INVALID");
  const schemaFile=files.find(file=>file.file===expectedSchemaPath);
  if(!schemaFile||schemaFile.sha256!==expectedSchemaHash)fail("Base package customer database snapshot is missing or has the wrong checksum",422);

  validateDeployableBaseFiles(files);
  return {pkg,files,artifactSha256:parsed.artifactSha256};
}
async function readCurrentBasePackageForRedeploy(release:any):Promise<{pkg:Package;files:Array<{file:string;data:string;sha256:string;size:number}>;artifactSha256:string}>{
  const parsed=await readArtifact(release);
  if((parsed.root as any).format==="orbitfs-update-bundle-v3")fail("Base redeploy cannot use an Update Bundle artifact",422);
  const pkg=parsed.root as Package;
  validateBaseRuntimeOwnership(pkg,release);
  const files=validateFiles(pkg.files,"Installed Base package");
  if(!deploymentSettingsMatch(files,pkg.projectSettings,release?.manifest?.projectSettings,"base"))fail("Installed Base project settings do not match the approved release artifact",422,"DEPLOYMENT_SETTINGS_INVALID");
  validateDeployableBaseFiles(files);
  return {pkg,files,artifactSha256:parsed.artifactSha256};
}
type DatabaseMigration={id:string;file:string;component?:string;encoding:"base64";data:string;size:number;sha256:string};
function sqlLiteral(value:unknown){return "'"+String(value??"").replaceAll("'","''")+"'";}
function invalidSqlSequenceTargets(sql:string){
  const constraintNames=new Set([...String(sql||"").matchAll(/\b(?:add\s+constraint|constraint)\s+"?([a-z0-9_]+)"?\s+(?:primary\s+key|unique)\b/ig)].map(match=>String(match[1]||"").toLowerCase()));
  return [...new Set([...String(sql||"").matchAll(/\b(?:pg_catalog\.)?setval\s*\(\s*'([^']+)'\s*(?:::regclass)?/ig)].map(match=>String(match[1]||"").replaceAll('"',"")).filter(target=>{
    const relation=target.split(".").at(-1)?.toLowerCase()||"";
    return relation.endsWith("_pkey")||constraintNames.has(relation);
  }))];
}
function managementRows(value:any):any[]{
  if(Array.isArray(value)){
    if(value.length===1&&value[0]&&typeof value[0]==="object"){
      const nested=managementRows(value[0]);if(nested.length)return nested;
    }
    return value;
  }
  if(!value||typeof value!=="object")return [];
  for(const key of ["rows","data","result","results"]){
    const candidate=(value as any)[key];
    if(Array.isArray(candidate))return candidate;
    if(candidate&&typeof candidate==="object"){const nested=managementRows(candidate);if(nested.length)return nested;}
  }
  return [];
}
async function resolveUpdateDatabaseMigrations(release:any,bundle:UpdateBundle,executionComponents:string[]){
  if(!releaseHasDatabasePackageContract(release))fail("Update requires immutable License Manager database package references",409,"UPDATE_DATABASE_PACKAGE_MISSING");

  const refs=releaseDatabasePackageReferences(release);
  const engineTargets=executionComponents.map(value=>String(value||"").trim().toLowerCase()).filter(value=>["engine-shared","mcp","apex","studio"].includes(value));
  if(!engineTargets.length)return {migrations:[],skippedByEntitlement:[],source:"license-manager-database-packages" as const};
  // The Master Database System publishes one immutable package per selected
  // target. Resolve the complete set before any customer database or Vercel
  // mutation; a missing add-on package must never be treated as "no migrations".
  const allowedPackages=new Set(["engine-shared",...engineTargets]);
  const selected=refs.filter(ref=>allowedPackages.has(ref.component));
  for(const component of allowedPackages){
    if(!selected.some(ref=>ref.component===component)){
      fail("Approved Update release is missing its Master Database package for "+component,409,"UPDATE_DATABASE_PACKAGE_MISSING");
    }
  }
  const skippedByEntitlement=refs.filter(ref=>ref.component!=="base"&&!allowedPackages.has(ref.component)).map(ref=>`package:${ref.component}`);
  const migrations:DatabaseMigration[]=[];
  const seen=new Set<string>();
  let total=0;

  for(const ref of selected){
    const resolved=await resolveReleaseDatabasePackage(release,ref.component);
    const payload=resolved.payload;
    const raw=Array.isArray(payload?.migrations)?payload.migrations:[];
    if(Number(payload?.migrationCount)!==raw.length)fail(`Database package migration count mismatch: ${ref.component}`,422,"DATABASE_PACKAGE_MIGRATION_COUNT_MISMATCH");
    const expectedComponent=ref.component==="engine-shared"?"shared":ref.component;
    for(const migration of raw){
      const id=String(migration?.id||"").trim();
      const file=String(migration?.file||"").replaceAll("\\","/");
      if(!/^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/.test(id)||seen.has(id))fail("Database package contains an invalid or duplicate migration id",422);
      seen.add(id);
      const match=file.match(/^supabase\/migrations\/(shared|apex|mcp|studio)\/(\d{14}_[A-Za-z0-9._-]+)\.sql$/);
      if(!match||match[1]!==expectedComponent||String(migration?.component||"").trim().toLowerCase()!==expectedComponent||migration?.encoding!=="base64"||typeof migration?.data!=="string"){
        fail(`Invalid ${ref.component} customer database migration: ${file||id}`,422);
      }
      const bytes=Buffer.from(migration.data,"base64");
      total+=bytes.byteLength;
      if(bytes.byteLength>2*1024*1024||total>8*1024*1024)fail("Customer database migration payload is too large",413);
      const sha=checksum(bytes);
      if(Number(migration.size)!==bytes.byteLength||String(migration.sha256||"").toLowerCase()!==sha)fail(`Customer database migration checksum mismatch: ${file}`,422);
      const sqlText=bytes.toString("utf8");
      if(/\b(?:begin|commit|rollback)\s*;/i.test(sqlText))fail(`Database migration contains unsupported explicit transaction control: ${file}`,422);
      if(/\b(?:drop\s+table|drop\s+schema|truncate\s+(?:table\s+)?|alter\s+table[\s\S]{0,300}?drop\s+column)\b/i.test(sqlText))fail(`Destructive customer database migration is not permitted in an Update release: ${file}`,422);
      const invalidSequenceTargets=invalidSqlSequenceTargets(sqlText);
      if(invalidSequenceTargets.length)fail(`Update migration ${file} contains invalid setval() sequence target(s): ${invalidSequenceTargets.join(", ")}.`,422,"UPDATE_MIGRATION_SEQUENCE_TARGET_INVALID",false);
      migrations.push({id,file,component:expectedComponent,encoding:"base64",data:migration.data,size:bytes.byteLength,sha256:sha});
    }
  }

  if((bundle as any)?.releaseAnalysis?.flags?.schemaChanged===true&&!migrations.length){
    fail("Update contains database/schema changes but no applicable License Manager database migration",422);
  }
  migrations.sort((a,b)=>a.file.split("/").at(-1)!.localeCompare(b.file.split("/").at(-1)!)||a.file.localeCompare(b.file));
  return {migrations,skippedByEntitlement,source:"license-manager-database-packages" as const};
}

function validateDatabaseContract(bundle:UpdateBundle){
  const database=(bundle as any).database;
  if(!database||typeof database!=="object"||Array.isArray(database))fail("Update Bundle database migration contract is missing",422);
  const migrations:Array<any>=Array.isArray(database.migrations)?database.migrations:[];
  if(database.format!=="orbitfs-db-migrations-v1"||database.mode!=="shared-panel"||database.provider!=="supabase")fail("Update Bundle database migration contract is invalid",422);
  if(Number(database.migrationCount||0)!==migrations.length||Number((bundle as any).databaseMigrationCount||0)!==migrations.length)fail("Update Bundle database migration count is invalid",422);
  const seen=new Set<string>();let total=0;
  const normalized:DatabaseMigration[]=migrations.map((migration:any)=>{
    const id=String(migration?.id||"").trim(),file=String(migration?.file||"").replaceAll("\\","/");
    if(!/^[0-9A-Za-z][0-9A-Za-z._-]{0,127}$/.test(id)||seen.has(id))fail("Update Bundle contains an invalid or duplicate database migration id",422);
    seen.add(id);
    if(!/^supabase\/migrations\/[A-Za-z0-9._\/-]+\.sql$/.test(file)||migration?.encoding!=="base64"||typeof migration?.data!=="string")fail(`Invalid customer database migration: ${file||id}`,422);
    const sql=Buffer.from(migration.data,"base64");total+=sql.byteLength;
    if(sql.byteLength>2*1024*1024||total>8*1024*1024)fail("Customer database migration payload is too large",413);
    const sha=checksum(sql);
    if(Number(migration.size)!==sql.byteLength||String(migration.sha256||"").toLowerCase()!==sha)fail(`Customer database migration checksum mismatch: ${file}`,422);
    const sqlText=sql.toString("utf8");
    if(/\b(?:begin|commit|rollback)\s*;/i.test(sqlText))fail(`Database migration contains unsupported explicit transaction control: ${file}`,422);
    if(/\b(?:drop\s+table|drop\s+schema|truncate\s+(?:table\s+)?|alter\s+table[\s\S]{0,300}?drop\s+column)\b/i.test(sqlText))fail(`Destructive customer database migration is not permitted in an Update release: ${file}`,422);
    const invalidSequenceTargets=invalidSqlSequenceTargets(sqlText);
    if(invalidSequenceTargets.length)fail(`Update migration ${file} contains invalid setval() sequence target(s): ${invalidSequenceTargets.join(", ")}. Rebuild and republish the Update package.`,422,"UPDATE_MIGRATION_SEQUENCE_TARGET_INVALID",false);
    return {id,file,component:String(migration.component||"shared").trim().toLowerCase()||"shared",encoding:"base64" as const,data:migration.data,size:sql.byteLength,sha256:sha};
  });
  const engine=(bundle as any)?.payloads?.engine;
  if(engine&&JSON.stringify(engine.database||null)!==JSON.stringify(database))fail("Update Bundle database contract does not match its Engine payload",422);
  if((bundle as any)?.releaseAnalysis?.flags?.schemaChanged===true&&!normalized.length)fail("Update contains database/schema changes but no customer database migration",422);
  return normalized;
}
async function applyCustomerDatabaseMigrations(install:any,release:any,bundle:UpdateBundle,executionComponents:string[]){
  const resolved=await resolveUpdateDatabaseMigrations(release,bundle,executionComponents);
  const migrations=resolved.migrations;
  const skippedByEntitlement=resolved.skippedByEntitlement;
  if(!install.supabase_project_ref)fail("Customer Supabase project is not configured for database migrations",409);
  const project=String(install.supabase_project_ref);
  const query=async(sql:string)=>supabaseApi(String(install.auth_user_id),`/projects/${encodeURIComponent(project)}/database/query`,{method:"POST",body:JSON.stringify({query:sql})});
  await query(`create table if not exists public.orbitfs_schema_migrations (
    migration_id text primary key,
    sha256 text not null,
    component text not null default 'shared',
    source_file text not null,
    release_id text,
    release_version text,
    applied_at timestamptz not null default now()
  );
  alter table public.orbitfs_schema_migrations enable row level security;
  revoke all on public.orbitfs_schema_migrations from anon, authenticated;
  grant all on public.orbitfs_schema_migrations to service_role;`);
  if(!migrations.length)return {required:0,applied:0,skipped:0,ids:[] as string[],skippedByEntitlement};
  const existingRaw=await query("select migration_id,sha256 from public.orbitfs_schema_migrations order by applied_at asc;");
  const rows=managementRows(existingRaw);
  const existing=new Map(rows.filter((row:any)=>row&&row.migration_id).map((row:any)=>[String(row.migration_id),String(row.sha256||"").toLowerCase()]));
  let applied=0,skipped=0;const ids:string[]=[];
  for(const migration of migrations){
    const known=existing.get(migration.id);
    if(known){
      if(known!==migration.sha256)fail(`Customer database migration ${migration.id} was previously applied with a different checksum. Publish a new migration instead of changing migration history.`,409);
      skipped++;ids.push(migration.id);continue;
    }
    const sql=Buffer.from(migration.data,"base64").toString("utf8");
    await event(install,"database.migration.started","info",`Applying database migration ${migration.id}`,{releaseId:release.id,releaseVersion:release.version,file:migration.file,component:migration.component,sha256:migration.sha256});
    try{
      await query(`begin;
${sql}
insert into public.orbitfs_schema_migrations(migration_id,sha256,component,source_file,release_id,release_version,applied_at)
values (${sqlLiteral(migration.id)},${sqlLiteral(migration.sha256)},${sqlLiteral(migration.component||"shared")},${sqlLiteral(migration.file)},${sqlLiteral(release.id)},${sqlLiteral(release.version)},now());
commit;`);
    }catch(error){
      await event(install,"database.migration.failed","error",`Database migration ${migration.id} failed`,{releaseId:release.id,file:migration.file,error:error instanceof Error?error.message:String(error)});
      throw error;
    }
    applied++;ids.push(migration.id);existing.set(migration.id,migration.sha256);
    await event(install,"database.migration.completed","ok",`Database migration ${migration.id} applied`,{releaseId:release.id,file:migration.file,component:migration.component,sha256:migration.sha256});
  }
  return {required:migrations.length,applied,skipped,ids,skippedByEntitlement};
}

type BaseMigration={id:string;file:string;size:number;sha256:string;data:string};
async function releaseBaseMigrationChain(release:any):Promise<BaseMigration[]|null>{
  if(!releaseHasDatabasePackageContract(release))fail("Base requires an immutable License Manager database package reference",409,"BASE_DATABASE_PACKAGE_MISSING");
  const resolved=await resolveReleaseDatabasePackage(release,"base");
  const payload=resolved.payload;
  const raw=Array.isArray(payload?.migrations)?payload.migrations:[];
  if(Number(payload?.migrationCount)!==raw.length||!raw.length)fail("License Manager Base database package migration history is invalid",422,"BASE_DATABASE_PACKAGE_HISTORY_INVALID");
  const seen=new Set<string>();
  let previousId="";
  const chain:BaseMigration[]=raw.map((migration:any,index:number)=>{
    const file=String(migration?.file||"").replaceAll("\\","/");
    const match=file.match(/^supabase\/migrations\/(\d{14})_[A-Za-z0-9._-]+\.sql$/);
    const id=match?.[1]||"";
    if(!id||seen.has(id)||String(migration?.component||"").toLowerCase()!=="base"||migration?.encoding!=="base64"||typeof migration?.data!=="string"){
      fail(`Invalid License Manager Base database migration: ${file||String(migration?.id||"")}`,422);
    }
    seen.add(id);
    const bytes=Buffer.from(migration.data,"base64");
    const sha=checksum(bytes);
    if(Number(migration.size)!==bytes.byteLength||String(migration.sha256||"").toLowerCase()!==sha)fail(`Base database package migration checksum mismatch: ${file}`,422);
    const sqlText=bytes.toString("utf8");
    if(/\b(?:begin|commit|rollback)\s*;/i.test(sqlText))fail(`Base migration contains unsupported explicit transaction control: ${file}`,422);
    const invalidSequenceTargets=invalidSqlSequenceTargets(sqlText);
    if(invalidSequenceTargets.length)fail(`Base migration ${file} contains invalid setval() sequence target(s): ${invalidSequenceTargets.join(", ")}.`,422,"BASE_MIGRATION_SEQUENCE_TARGET_INVALID",false);
    if(index>0&&id<=previousId)fail("Base migration ids must be strictly increasing",422);
    previousId=id;
    return {id,file,size:bytes.byteLength,sha256:sha,data:migration.data};
  });
  return chain;
}
function packagedBaseMigrationEntries(files:Array<{file:string;data:string;sha256:string;size:number}>){
  return files.flatMap(file=>{
    const match=file.file.match(/^supabase\/migrations\/([0-9]{14})_[A-Za-z0-9._-]+\.sql$/);
    return match?[{id:match[1],file:file.file,size:file.size,sha256:file.sha256}]:[];
  }).sort((a,b)=>a.id.localeCompare(b.id)||a.file.localeCompare(b.file));
}
function validateBaseMigrationChain(pkg:Package,files:Array<{file:string;data:string;sha256:string;size:number}>):BaseMigration[]{
  const declared=Array.isArray((pkg as any).databaseMigrations)?(pkg as any).databaseMigrations:[];
  const count=Number((pkg as any).databaseMigrationCount??(pkg as any).releaseInfo?.databaseMigrationCount??0);
  const latest=String((pkg as any).databaseLatestMigration||(pkg as any).releaseInfo?.databaseLatestMigration||"").trim();
  if(!Number.isInteger(count)||count<1||!/^[0-9]{14}$/.test(latest))fail("Base release database migration chain is incomplete",422);
  const inferred=packagedBaseMigrationEntries(files);
  if(inferred.length!==count)fail("Base release database migration count does not match its packaged migration files",422);
  const source=declared.length?declared:inferred;
  if(source.length!==count)fail("Base release database migration chain is incomplete",422);
  const byPath=new Map(files.map(file=>[file.file,file]));
  const seen=new Set<string>();
  const normalized:BaseMigration[]=source.map((migration:any,index:number)=>{
    const id=String(migration?.id||"").trim(),file=String(migration?.file||"").replaceAll("\\","/");
    if(!/^[0-9]{14}$/.test(id)||seen.has(id))fail("Base release contains an invalid or duplicate migration id",422);
    seen.add(id);
    const match=file.match(/^supabase\/migrations\/([0-9]{14})_[A-Za-z0-9._-]+\.sql$/);
    if(!match||match[1]!==id)fail(`Base migration path does not match its id: ${file||id}`,422);
    const packaged=byPath.get(file);
    if(!packaged)fail(`Base migration is missing from the deployment package: ${file}`,422);
    const packagedFile=packaged as {file:string;data:string;sha256:string;size:number};
    const sha=String(migration?.sha256||packagedFile.sha256||"").trim().toLowerCase();
    const size=Number(migration?.size??packagedFile.size);
    if(!/^[a-f0-9]{64}$/.test(sha)||sha!==packagedFile.sha256||size!==packagedFile.size)fail(`Base migration checksum mismatch: ${file}`,422);
    const sqlText=Buffer.from(packagedFile.data,"base64").toString("utf8");
    const invalidSequenceTargets=invalidSqlSequenceTargets(sqlText);
    if(invalidSequenceTargets.length)fail(`Base migration ${file} contains invalid setval() sequence target(s): ${invalidSequenceTargets.join(", ")}. Rebuild and republish the Base package.`,422,"BASE_MIGRATION_SEQUENCE_TARGET_INVALID",false);
    if(index>0&&id<=String(source[index-1]?.id||""))fail("Base migration ids must be strictly increasing",422);
    return {id,file,size:packagedFile.size,sha256:sha,data:packagedFile.data};
  });
  if(normalized.at(-1)?.id!==latest)fail("Base release latest migration does not match its migration chain",422);
  return normalized;
}
function baseDatabaseSnapshotHash(release:any){
  const manifest=release?.manifest&&typeof release.manifest==="object"?release.manifest:{};
  return String(manifest.databaseSchemaSha256||manifest.releaseInfo?.databaseSchemaSha256||"").trim().toLowerCase();
}
async function currentBaseMigrationBaseline(currentRelease:any,target:BaseMigration[]){
  const source=currentRelease?.manifest&&typeof currentRelease.manifest==="object"?currentRelease.manifest:{};
  let count=Number(source.databaseMigrationCount??source.releaseInfo?.databaseMigrationCount??0);
  let latest=String(source.databaseLatestMigration||source.releaseInfo?.databaseLatestMigration||"").trim();
  let declared=Array.isArray(source.databaseMigrations)?source.databaseMigrations:[];
  const manifestCountValid=Number.isInteger(count)&&count>0;
  const manifestLatestValid=/^[0-9]{14}$/.test(latest);
  const centralChain=await releaseBaseMigrationChain(currentRelease);
  if(centralChain){
    const packageCount=centralChain.length,packageLatest=centralChain.at(-1)?.id||"";
    if(manifestCountValid&&count!==packageCount)fail("Installed Base release migration count does not match its License Manager database package",409);
    if(manifestLatestValid&&latest!==packageLatest)fail("Installed Base release latest migration does not match its License Manager database package",409);
    count=packageCount;
    latest=packageLatest;
    declared=centralChain;
  }else if(!manifestCountValid||!manifestLatestValid||declared.length<count){
    const parsed=await readArtifact(currentRelease);
    if((parsed.root as any).format==="orbitfs-update-bundle-v3")fail("Installed Base release points to an Update Bundle",409);
    const pkg=parsed.root as Package;
    const files=validateFiles(pkg.files,"Installed Base package");
    const chain=(await releaseBaseMigrationChain(currentRelease))??validateBaseMigrationChain(pkg,files);
    const packageCount=chain.length,packageLatest=chain.at(-1)?.id||"";
    if(manifestCountValid&&count!==packageCount)fail("Installed Base release migration count does not match its immutable package",409);
    if(manifestLatestValid&&latest!==packageLatest)fail("Installed Base release latest migration does not match its immutable package",409);
    count=packageCount;
    latest=packageLatest;
    declared=chain;
  }
  if(!Number.isInteger(count)||count<1||count>target.length||!/^[0-9]{14}$/.test(latest))fail("Installed Base release does not contain enough migration baseline metadata for an automatic Base update",409);
  if(target[count-1]?.id!==latest)fail("Target Base release does not extend the installed Base migration history",409);
  if(declared.length<count)fail("Installed Base migration metadata is incomplete",409);
  for(let index=0;index<count;index++){
    const before=declared[index],after=target[index];
    if(String(before?.id||"")!==after.id||String(before?.file||"").replaceAll("\\","/")!==after.file||String(before?.sha256||"").toLowerCase()!==after.sha256){
      fail(`Base migration history diverged at ${after.id}. Published migrations are immutable.`,409);
    }
  }
  return {count,latest};
}
async function installedBaseMigrationBaseline(install:any,currentRelease:any,target:BaseMigration[]){
  if(currentRelease){
    try{return {...await currentBaseMigrationBaseline(currentRelease,target),source:"release"}}
    catch(error:any){
      // If the installed release still exists but its immutable metadata is invalid,
      // do not hide that corruption behind the legacy installation fallback.
      if(String(error?.message||"").includes("migration")||Number(error?.status||0)===422)throw error;
    }
  }

  const history=await licenseDb().from("orbitfs_deployment_events")
    .select("detail,created_at")
    .eq("installation_id",String(install.id))
    .eq("event_type","database.ready")
    .eq("status","ok")
    .order("created_at",{ascending:false})
    .limit(1)
    .maybeSingle();
  if(history.error)throw history.error;
  const detail=history.data?.detail&&typeof history.data.detail==="object"?history.data.detail:{};
  const count=Number((detail as any).databaseMigrationCount??0);
  const latest=String((detail as any).databaseLatestMigration||"").trim();
  if(!Number.isInteger(count)||count<1||count>target.length||!/^[0-9]{14}$/.test(latest)){
    fail("Installed Base migration baseline is unavailable. The retired release record and installation database-ready history do not provide a safe immutable migration prefix.",409,"BASE_MIGRATION_BASELINE_MISSING");
  }
  if(target[count-1]?.id!==latest){
    fail(`Target Base release does not extend the installed database migration history. Installed latest migration is ${latest}; target prefix resolves to ${target[count-1]?.id||"missing"}.`,409,"BASE_MIGRATION_HISTORY_DIVERGED");
  }
  return {count,latest,source:"installation_database_ready"};
}
async function applyBaseDatabaseMigrations(install:any,currentRelease:any,targetRelease:any,pkg:Package,files:Array<{file:string;data:string;sha256:string;size:number}>){
  if(!install.supabase_project_ref)fail("Customer Supabase project is not configured for Base migrations",409);
  const currentSchemaHash=baseDatabaseSnapshotHash(currentRelease);
  const targetSchemaHash=baseDatabaseSnapshotHash(targetRelease);
  if(/^[a-f0-9]{64}$/.test(currentSchemaHash)&&currentSchemaHash===targetSchemaHash){
    await event(install,"base.database.migration.skipped","ok","Base database schema snapshot is unchanged; no forward migration is required.",{
      fromReleaseId:String(currentRelease.id),
      toReleaseId:String(targetRelease.id),
      databaseSchemaSha256:targetSchemaHash
    });
    return {baseline:null,target:null,required:0,seeded:0,applied:0,skipped:0,ids:[] as string[],mode:"schema_unchanged"};
  }
  const chain=validateBaseMigrationChain(pkg,files);
  const baseline=await installedBaseMigrationBaseline(install,currentRelease,chain);
  const project=String(install.supabase_project_ref);
  const query=async(sql:string)=>supabaseApi(String(install.auth_user_id),`/projects/${encodeURIComponent(project)}/database/query`,{method:"POST",body:JSON.stringify({query:sql})});
  await query(`create table if not exists public.orbitfs_schema_migrations (
    migration_id text primary key,
    sha256 text not null,
    component text not null default 'shared',
    source_file text not null,
    release_id text,
    release_version text,
    applied_at timestamptz not null default now()
  );
  alter table public.orbitfs_schema_migrations enable row level security;
  revoke all on public.orbitfs_schema_migrations from anon, authenticated;
  grant all on public.orbitfs_schema_migrations to service_role;`);
  const existingRaw=await query("select migration_id,sha256,source_file from public.orbitfs_schema_migrations order by applied_at asc;");
  const rows=managementRows(existingRaw);
  const existing=new Map(rows.filter((row:any)=>row&&row.migration_id).map((row:any)=>[String(row.migration_id),{sha256:String(row.sha256||"").toLowerCase(),sourceFile:String(row.source_file||"")}]));
  let seeded=0,applied=0,skipped=0;const ids:string[]=[];

  for(let index=0;index<baseline.count;index++){
    const migration=chain[index],known=existing.get(migration.id);
    if(known){
      if(known.sha256!==migration.sha256||known.sourceFile!==migration.file)fail(`Installed Base migration ${migration.id} conflicts with the published immutable migration history.`,409);
      skipped++;ids.push(migration.id);continue;
    }
    await query(`insert into public.orbitfs_schema_migrations(migration_id,sha256,component,source_file,release_id,release_version,applied_at)
values (${sqlLiteral(migration.id)},${sqlLiteral(migration.sha256)},'shared',${sqlLiteral(migration.file)},${sqlLiteral(currentRelease?.id||install.release_id||"legacy-installed-base")},${sqlLiteral(currentRelease?.version||install.release_version||"unknown")},coalesce(${sqlLiteral(install.database_initialized_at||new Date().toISOString())}::timestamptz,now()))
on conflict (migration_id) do nothing;`);
    existing.set(migration.id,{sha256:migration.sha256,sourceFile:migration.file});seeded++;ids.push(migration.id);
  }

  for(let index=baseline.count;index<chain.length;index++){
    const migration=chain[index],known=existing.get(migration.id);
    if(known){
      if(known.sha256!==migration.sha256||known.sourceFile!==migration.file)fail(`Customer database migration ${migration.id} was previously applied with different immutable metadata.`,409);
      skipped++;ids.push(migration.id);continue;
    }
    const sql=Buffer.from(migration.data,"base64").toString("utf8");
    if(/\b(?:begin|commit|rollback)\s*;/i.test(sql))fail(`Base migration contains unsupported explicit transaction control: ${migration.file}`,422);
    if(/\b(?:drop\s+table|drop\s+schema|truncate\s+(?:table\s+)?|alter\s+table[\s\S]{0,300}?drop\s+column)\b/i.test(sql))fail(`Destructive Base migration requires a deliberately designed migration path and cannot be auto-applied: ${migration.file}`,422);
    await event(install,"base.database.migration.started","info",`Applying Base migration ${migration.id}`,{releaseId:targetRelease.id,releaseVersion:targetRelease.version,file:migration.file,sha256:migration.sha256});
    try{
      await query(`begin;
${sql}
insert into public.orbitfs_schema_migrations(migration_id,sha256,component,source_file,release_id,release_version,applied_at)
values (${sqlLiteral(migration.id)},${sqlLiteral(migration.sha256)},'shared',${sqlLiteral(migration.file)},${sqlLiteral(targetRelease.id)},${sqlLiteral(targetRelease.version)},now());
commit;`);
    }catch(error){
      await event(install,"base.database.migration.failed","error",`Base migration ${migration.id} failed`,{releaseId:targetRelease.id,file:migration.file,error:error instanceof Error?error.message:String(error)});
      throw error;
    }
    applied++;ids.push(migration.id);existing.set(migration.id,{sha256:migration.sha256,sourceFile:migration.file});
    await event(install,"base.database.migration.completed","ok",`Base migration ${migration.id} applied`,{releaseId:targetRelease.id,file:migration.file,sha256:migration.sha256});
  }
  return {baseline:baseline.count,target:chain.length,required:Math.max(0,chain.length-baseline.count),seeded,applied,skipped,ids};
}
async function applyUpdateBaseDatabaseMigrations(install:any,release:any){
  const installedReleaseId=String(install.release_id||"").trim();
  if(!installedReleaseId)fail("Installed Base release identity is missing for Base database migration planning",409,"BASE_MIGRATION_BASELINE_MISSING");
  const currentRelease=await exactRelease(installedReleaseId);
  const chain=await releaseBaseMigrationChain(release);
  const migrations=chain?.length
    ? chain
    : fail("Approved Base-targeted Update is missing its Base database package migration chain",409,"UPDATE_BASE_DATABASE_PACKAGE_MISSING");
  const files=migrations.map(migration=>({file:migration.file,data:migration.data,size:migration.size,sha256:migration.sha256}));
  const packageView={
    version:String(release.version||""),
    files,
    databaseMigrationCount:migrations.length,
    databaseLatestMigration:migrations.at(-1)?.id||"",
    databaseMigrations:migrations.map(migration=>({id:migration.id,file:migration.file,size:migration.size,sha256:migration.sha256}))
  } as Package;
  return applyBaseDatabaseMigrations(install,currentRelease,release,packageView,files);
}
async function waitForReady(install:any,id:string,projectId:string,componentGroup:"base"|"engine"="base"):Promise<any>{
  const userId=String(install.auth_user_id);
  const deadline=Date.now()+Math.max(120000,Number(process.env.ORBITFS_CUSTOMER_DEPLOY_TIMEOUT_MS||600000));let last:any=null,lastObserved="";
  while(Date.now()<deadline){
    last=await vercelApi(userId,`/v13/deployments/${encodeURIComponent(id)}`,{method:"GET"});
    if(String(last?.id||last?.uid||"")!==id||String(last?.projectId||"")!==projectId)fail("Provider build identity does not match the recorded deployment and project",409,"PROVIDER_RECONCILIATION_REQUIRED");
    const observation=providerBuildObservation(last,{projectId,deploymentId:id});
    const state=String(last?.readyState||last?.state||"").toUpperCase();
    if(observation&&observation.providerState!==lastObserved){
      await event(install,"provider.build.observed",state==="READY"?"ok":["ERROR","CANCELED","CANCELLED","BLOCKED"].includes(state)?"error":"info","Provider build status observed",{...observation,componentGroup});
      lastObserved=observation.providerState;
    }
    if(state==="READY")return last;
    if(["ERROR","CANCELED","CANCELLED","BLOCKED"].includes(state)){
      // Provider messages and log text may contain environment values. The
      // authenticated build console exposes only allowlisted lines separately.
      const native=String(last?.errorCode||last?.error?.code||"");
      const code=/^[A-Z][A-Z0-9_]{0,79}$/.test(native)?native:"VERCEL_DEPLOYMENT_FAILED";
      const error=Object.assign(new Error(`Vercel deployment failed (${state}). Review the operation build console.`),{status:502,code,deploymentId:id});
      throw error;
    }
    await new Promise(r=>setTimeout(r,15000));
  }
  return last;
}
async function registerInstalledBaseRoute(baseUrl:string,install:any,deploymentId:string){
  const secret=await customerInstallationDbSecret(String(install.id));
  const target=String(baseUrl||"").trim().replace(/\/+$/,"");
  if(!target)fail("Deployed Base URL is unavailable for first-time setup registration",502,"BASE_SETUP_ROUTE_UNAVAILABLE",true);
  const response=await fetch(`${target}/api/setup/register-installation`,{
    method:"POST",
    headers:{"content-type":"application/json","x-orbitfs-db-secret":secret,"x-orbitfs-installation-id":String(install.installation_id||"")},
    body:JSON.stringify({installationRoute:"billing_store",registeredBy:"billing_store",deploymentId,projectId:String(install.vercel_project_id||"")}),
    cache:"no-store",
    signal:AbortSignal.timeout(TIMEOUT.normalWrite)
  });
  const body:any=await response.json().catch(()=>({}));
  if(!response.ok)fail(`Deployed Base setup registration returned HTTP ${response.status}. Verify the recorded runtime and setup route.`,response.status<500?response.status:502,"BASE_SETUP_ROUTE_REGISTRATION_FAILED",response.status>=500);
  if(body?.installation?.route!=="billing_store")fail("Deployed Base did not confirm the Billing Store installation route",502,"BASE_SETUP_ROUTE_REGISTRATION_FAILED",true);
  return body;
}
async function basePatchProduction(install:any,projectId:string){
  const project=await vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId));
  const deploymentId=String(project?.targets?.production?.id||project?.targets?.production?.uid||"");
  if(String(project?.id||"")!==projectId||!deploymentId)fail("Base production identity could not be verified",409,"BASE_PATCH_PRODUCTION_UNVERIFIED");
  return deploymentId;
}
async function verifyBasePatchDeployment(install:any,projectId:string,deploymentId:string){
  const deployment=await vercelApi(String(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(deploymentId));
  if(String(deployment?.id||deployment?.uid||"")!==deploymentId||String(deployment?.projectId||"")!==projectId||String(deployment?.readyState||deployment?.state||"").toUpperCase()!=="READY")fail("Base deployment identity or readiness could not be verified",409,"BASE_PATCH_DEPLOYMENT_UNVERIFIED");
  return deployment;
}
export async function confirmProviderMutation(submit:()=>Promise<unknown>,verify:()=>Promise<unknown>){
  // Never retry a mutation whose response was lost. The exact observed target
  // is the source of truth, not the transport acknowledgement.
  let rejected:unknown;
  try{await submit();}catch(error){rejected=error;}
  try{await verify();}catch(error){throw rejected||error;}
}

async function verifyBasePatchPromotion(install:any,projectId:string,deploymentId:string){
  for(let attempt=0;attempt<20;attempt++){
    if(await basePatchProduction(install,projectId)===deploymentId)return;
    await new Promise(resolve=>setTimeout(resolve,3000));
  }
  fail("Base production did not converge to the recorded deployment",503,"BASE_PATCH_PROMOTION_UNVERIFIED");
}
async function restoreBasePatchDeployment(install:any,expectedCurrentId:string,targetId:string,fencedRecovery=false){
  const projectId=String(install.vercel_project_id||"");
  if(!projectId||!expectedCurrentId||!targetId||targetId===expectedCurrentId)fail("Exact Base rollback identities are required",409,"BASE_PATCH_ROLLBACK_TARGET_INVALID");
  await verifyBasePatchDeployment(install,projectId,targetId);
  if(await basePatchProduction(install,projectId)!==expectedCurrentId)fail("Base production changed; reconcile before rollback",409,"BASE_PATCH_PRODUCTION_CHANGED");
  const lease=currentExecutionLease();
  if(fencedRecovery){if(!lease?.acquired||!lease.authorized||!lease.recoveryToken||lease.installationId!==String(install.installation_id)||!lease.executionComponents?.includes("base"))fail("Exact fenced recovery authority is required",409,"OPERATION_CONTEXT_REQUIRED");}
  else await requireSystem("rollback");
  await markUpdateMutation();
  await heartbeatExecutionLease(currentExecutionLease()!);
  await confirmProviderMutation(()=>vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId)+"/rollback/"+encodeURIComponent(targetId),{method:"POST",body:JSON.stringify({})}),()=>verifyBasePatchPromotion(install,projectId,targetId));
  await ensureSelectedBaseVercelAliasOnDeployment(install,targetId);
  return await verifyBasePatchDeployment(install,projectId,targetId);
}
async function prepareBaseUpdatePatch(install:any,release:any,patch:any){
  const lease=currentExecutionLease();
  if(!lease?.acquired||!lease.authorized||lease.installationId!==String(install.installation_id)||lease.releaseId!==String(release.id)||!lease.executionComponents?.includes("base"))fail("Base patch requires the exact tracked and authorized operation",409,"OPERATION_CONTEXT_REQUIRED");
  const projectId=String(install.vercel_project_id||""),previousDeploymentId=String(install.vercel_deployment_id||"");
  if(!projectId||!previousDeploymentId)fail("Existing Base deployment identity is missing",409,"BASE_PROJECT_NOT_FOUND");
  await verifyBasePatchDeployment(install,projectId,previousDeploymentId);
  if(await basePatchProduction(install,projectId)!==previousDeploymentId)fail("Base production changed; reconcile before updating",409,"BASE_PATCH_PRODUCTION_CHANGED");
  const installedReleaseId=String(install.release_id||"").trim();
  if(!installedReleaseId)fail("Installed Base release identity is missing",409,"BASE_INSTALLATION_REQUIRED");
  const installedRelease=await exactRelease(installedReleaseId);
  if(String(installedRelease.id)!==installedReleaseId||installedRelease.release_type!=="base"||String(installedRelease.version)!==String(install.release_version)||String(installedRelease.review_status)!=="approved")fail("Installed Base release does not match its approved baseline",409,"BASE_UPDATE_PATCH_BASELINE_MISMATCH");
  const current=await readCurrentBasePackageForRedeploy(installedRelease);
  if(String(install.release_sha256||"").toLowerCase()!==current.artifactSha256.toLowerCase())fail("Installed Base artifact checksum differs from its approved baseline",409,"BASE_UPDATE_PATCH_BASELINE_MISMATCH");
  let head={releaseId:installedReleaseId,version:String(installedRelease.version),sourceCommit:expectedSource(installedRelease)};
  const patchFiles=Array.isArray(patch?.files)&&patch.files.length?validateFiles(patch.files,"Base update patch"):[];
  const deletePaths=Array.isArray(patch?.deletePaths)?patch.deletePaths.map((value:any)=>String(value||"").replaceAll("\\","/").trim()).filter(Boolean):[];
  if(!patchFiles.length&&!deletePaths.length)fail("Base update patch contains no changes",422,"UPDATE_BASE_PATCH_EMPTY");
  if(patchFiles.some(file=>/\.sql$/i.test(file.file))||deletePaths.some((file:string)=>/\.sql$/i.test(file)))fail("Base SQL changes must use Update database migrations, not the Base file patch",422,"UPDATE_BASE_PATCH_SQL_INVALID");

  // Reconstruct the complete active Base from the immutable full Base
  // artifact followed by every successful Update patch. Starting from the
  // original Base for each Update would silently discard earlier patches.
  const previousPatches:Array<{files:any[];deletePaths:string[]}>=[];
  const patchChain=Array.isArray(install.metadata?.baseUpdater?.patchChain)
    ?install.metadata.baseUpdater.patchChain:[];
  if(patchChain.length>100)fail("Base update patch history exceeds safe replay limit",409,"BASE_UPDATE_PATCH_CHAIN_LIMIT");
  const seenPrior=new Set<string>();
  for(const entry of patchChain){
    const priorId=String(entry?.releaseId||"").trim();
    if(!priorId||seenPrior.has(priorId))fail("Base update patch history is invalid",409,"BASE_UPDATE_PATCH_CHAIN_INVALID");
    seenPrior.add(priorId);
    const priorRelease=await exactRelease(priorId);
    if(String(priorRelease.id)!==priorId||priorRelease.release_type!=="update"||priorRelease.review_status!=="approved"||String(priorRelease.version)!==String(entry.version)||String(expectedSource(priorRelease))!==String(entry.sourceCommit||""))fail("Base update history does not match the approved release identity",409,"BASE_UPDATE_PATCH_CHAIN_INVALID");
    const priorArtifact=await readArtifact(priorRelease);
    const priorBundle:any=priorArtifact.root;
    if(priorBundle.format!=="orbitfs-update-bundle-v3"||!priorBundle.payloads?.panel)
      fail("Previous Base Update artifact is unavailable for reconstructing this installation",409,"BASE_UPDATE_PATCH_CHAIN_INVALID");
    const priorPatch=priorBundle.payloads.panel;
    head=assertBasePatchSuccessor(head,priorPatch.baseSource,{releaseId:priorId,version:String(priorRelease.version)});
    const previousFiles=Array.isArray(priorPatch.files)&&priorPatch.files.length?validateFiles(priorPatch.files,"Previous Base update patch"):[];
    const previousDeletes=Array.isArray(priorPatch.deletePaths)?priorPatch.deletePaths.map((value:any)=>String(value||"").trim()):[];
    previousPatches.push({files:previousFiles,deletePaths:previousDeletes});
  }
  if(seenPrior.has(String(release.id)))fail("This Base patch is already in the installed chain",409,"BASE_UPDATE_PATCH_ALREADY_APPLIED");
  assertBasePatchSuccessor(head,patch?.baseSource,{releaseId:String(release.id),version:String(release.version)});
  const mergedFiles=composeBaseReleaseFiles(current.files,previousPatches,{files:patchFiles,deletePaths});
  validateDeployableBaseFiles(mergedFiles);
  const projectSettings=resolveDeploymentSettings(mergedFiles,current.pkg.projectSettings,"base");
  return {projectId,previousDeploymentId,current,mergedFiles,patchFiles,deletePaths,projectSettings};
}
async function applyBaseUpdatePatch(install:any,release:any,bundle:UpdateBundle,patch:any,channel:string,progress?:OperationProgress,prepared?:Awaited<ReturnType<typeof prepareBaseUpdatePatch>>){
  const lease=currentExecutionLease();
  if(!lease?.acquired||!lease.authorized||lease.installationId!==String(install.installation_id)||lease.releaseId!==String(release.id)||!lease.executionComponents?.includes("base")||!progress||!prepared)fail("Base patch requires the exact tracked and authorized preflight",409,"OPERATION_CONTEXT_REQUIRED");
  const {projectId,previousDeploymentId,current,mergedFiles,patchFiles,deletePaths,projectSettings}=prepared!;
  if(await basePatchProduction(install,projectId)!==previousDeploymentId)fail("Base production changed since patch preflight",409,"BASE_PATCH_PRODUCTION_CHANGED");
  await heartbeatExecutionLease(lease!);
  await refreshBasePanelUrlEnv(install);
  const deploymentFiles=baseVercelDeploymentFiles(mergedFiles);
  const uploadedFiles=await uploadVercelDeploymentFiles(String(install.auth_user_id),deploymentFiles);
  const body:any={
    name:install.vercel_project_name||`orbitfs-${String(install.installation_id||"").slice(-8)}`.toLowerCase(),
    project:projectId,target:"production",autoAssignCustomDomains:false,files:uploadedFiles,
    projectSettings,
    meta:{
      orbitfsReleaseId:String(release.id),orbitfsVersion:String(release.version),orbitfsAction:"update-base-patch",
      orbitfsChannel:channel,orbitfsSourceCommit:String(bundle.sourceCommit||expectedSource(release)),
      orbitfsInstallationRoute:"billing_store_updater",orbitfsInstallationId:String(install.installation_id),orbitfsOperationId:lease!.operationId
    }
  };
  if(await basePatchProduction(install,projectId)!==previousDeploymentId)fail("Base production changed before submission",409,"BASE_PATCH_PRODUCTION_CHANGED");
  await progress!("deploying",{basePatchPhase:"submitting",basePatchProjectId:projectId,basePatchPreviousDeploymentId:previousDeploymentId,basePatchReleaseId:String(release.id),basePatchSubmission:{projectId,previousDeploymentId,releaseId:String(release.id),installationId:String(install.installation_id),startedAt:new Date().toISOString()}});
  await heartbeatExecutionLease(lease!);
  const created=await vercelApi(String(install.auth_user_id),"/v13/deployments",{method:"POST",body:JSON.stringify(body)});
  if(!created?.id&&!created?.uid)fail("Vercel did not confirm the Base candidate; reconcile before retrying",503,"BASE_PATCH_RECONCILIATION_REQUIRED");
  const deploymentId=String(created.id||created.uid);
  await progress!("deploying",{basePatchPhase:"building",basePatchDeploymentId:deploymentId});
  await waitForReady(install,deploymentId,projectId,"base");
  const ready=await verifyBasePatchDeployment(install,projectId,deploymentId);
  if(String(ready.target||"")!=="production"||String(ready.meta?.orbitfsOperationId||"")!==lease!.operationId||String(ready.meta?.orbitfsInstallationId||"")!==String(install.installation_id)||String(ready.meta?.orbitfsReleaseId||"")!==String(release.id)||ready?.checksConclusion==="failed"||ready?.checks?.["deployment-alias"]?.state==="failed")fail("Base candidate did not match the authorized operation or pass build validation",409,"BASE_PATCH_STAGING_UNVERIFIED");
  if(await basePatchProduction(install,projectId)!==previousDeploymentId)fail("Base production changed during staging",409,"BASE_PATCH_PRODUCTION_CHANGED");
  await progress!("verifying",{basePatchPhase:"staged",basePatchDeploymentId:deploymentId});
  let promotionRequested=false;
  return {deploymentId,previousDeploymentId,recover:async()=>{
    if(!promotionRequested){
      if(await basePatchProduction(install,projectId)!==previousDeploymentId)fail("Base production changed during staging",409,"BASE_PATCH_PRODUCTION_CHANGED");
      return {ok:true,stagedOnly:true,restoredDeploymentId:previousDeploymentId};
    }
    // A lost response may still have promoted the exact candidate. Only restore
    // it if it is the verified current target; never guess an outcome.
    await restoreBasePatchDeployment(install,deploymentId,previousDeploymentId);
    return {ok:true,restoredDeploymentId:previousDeploymentId};
  },promote:async()=>{
  await verifyBasePatchDeployment(install,projectId,deploymentId);
  if(await basePatchProduction(install,projectId)!==previousDeploymentId)fail("Base production changed before explicit promotion",409,"BASE_PATCH_PRODUCTION_CHANGED");
  await requireSystem("update");
  await progress!("promoting",{basePatchPhase:"promoting",basePatchDeploymentId:deploymentId});
  await heartbeatExecutionLease(lease!);
  promotionRequested=true;
  await confirmProviderMutation(()=>vercelApi(String(install.auth_user_id),"/v10/projects/"+encodeURIComponent(projectId)+"/promote/"+encodeURIComponent(deploymentId),{method:"POST",body:JSON.stringify({})}),()=>verifyBasePatchPromotion(install,projectId,deploymentId));
  const selectedBaseAlias=await ensureSelectedBaseVercelAliasOnDeployment(install,deploymentId);
  await progress!("verifying",{basePatchPhase:"promoted",basePatchDeploymentId:deploymentId});
  const productionUrl=selectedBaseAlias?`https://${selectedBaseAlias}`:await resolveProductionUrl({...install,vercel_deployment_id:deploymentId},ready);
  const deploymentUrl=productionUrl||(ready?.url?`https://${String(ready.url).replace(/^https?:\/\//,"")}`:install.deployment_url);
  return {deploymentId,deploymentUrl,previousDeploymentId,fileCount:deploymentFiles.length,patchFileCount:patchFiles.length,deleteCount:deletePaths.length};
  }};
}

function expectedEngineProjectName(installationId:string){
  const suffix=String(installationId||"").toLowerCase().replace(/[^a-z0-9]/g,"").slice(0,10)||"host";
  return ("orbitfs-engine-"+suffix).slice(0,100);
}
function verifiedInnerDeployment(deployment:any,installationId:string){
  const meta=deployment?.meta&&typeof deployment.meta==="object"?deployment.meta:{};
  return String(meta.orbitfsInstallationId||"").trim()===String(installationId||"").trim() &&
    /^\d+$/.test(String(meta.orbitfsEngineDeployerProtocol||"").trim()) &&
    String(meta.installationRoute||"").trim().length>0 &&
    String(meta.orbitfsDistribution||"").trim().length>0;
}
function normalizedHttpsOrigin(value:any){
  try{
    const url=new URL(String(value||"").trim());
    if(url.protocol!=="https:"||url.username||url.password||url.pathname!=="/"||url.search||url.hash)return null;
    return url.origin;
  }catch{return null}
}
async function selectedEngineHostState(install:any,strict=false){
  if(!install?.supabase_project_ref||!install?.database_initialized_at){if(strict)fail("Customer database is unavailable for inventory",409,"UPDATER_INVENTORY_UNAVAILABLE");return null;}
  try{
    const result=await supabaseApi(String(install.auth_user_id),`/projects/${encodeURIComponent(String(install.supabase_project_ref))}/database/query`,{
      method:"POST",
      body:JSON.stringify({query:"select value from public.orbitfs_settings where scope_type='global' and scope_id='' and key='engine_host.shared' limit 1;"})
    });
    const row=managementRows(result)[0]||null;
    const state=row?.value&&typeof row.value==="object"&&!Array.isArray(row.value)?row.value:null;
    if(!state)return null;
    if(String(state.installationId||"").trim()!==String(install.installation_id||"").trim()){if(strict)fail("Engine inventory belongs to another installation",409,"ENGINE_INSTALLATION_MISMATCH");return null;}
    return state;
  }catch(error){if(strict)throw error;return null}
}
// Read the installed flags from the Base-owned customer database. Entitlement
// alone never makes an add-on an update target. Query failures are explicit so
// we do not silently apply a partial Engine/add-on update.
async function selectedInstalledAddons(install:any):Promise<string[]>{
  if(!install?.supabase_project_ref||!install?.database_initialized_at)
    fail("Base customer database is not initialized for add-on inventory",409,"UPDATER_ADDON_INVENTORY_UNAVAILABLE");
  let rows:any[];
  try{
    const response=await supabaseApi(String(install.auth_user_id),
      "/projects/"+encodeURIComponent(String(install.supabase_project_ref))+"/database/query",{
      method:"POST",
      body:JSON.stringify({query:"select id from public.orbitfs_addons where installed=true and id in ('mcp','apex','studio');"})
    });
    rows=managementRows(response);
  }catch(error:any){
    fail("Could not verify installed add-ons from the Base customer database",503,"UPDATER_ADDON_INVENTORY_UNAVAILABLE",true);
  }
  return [...new Set(rows!.map(row=>String(row?.id||"").trim().toLowerCase()).filter(id=>["mcp","apex","studio"].includes(id)))];
}
export function sharedEngineVersionFromEvidence(active:any,host:any,provider:any,release:any,artifact:any):string|null{
  const releaseId=String(host?.releaseId||""),deploymentId=String(host?.deploymentId||"");
  if(!releaseId||!deploymentId||String(active?.releaseId||"")!==releaseId||String(active?.deploymentId||"")!==deploymentId||String(provider?.id||provider?.uid||"")!==deploymentId||String(provider?.projectId||"")!==String(host?.projectId||"")||String(provider?.meta?.orbitfsReleaseId||"")!==releaseId||String(release?.id||"")!==releaseId||release?.review_status!=="approved"||artifact?.artifactSha256!==String(release?.sha256||release?.checksum||"").toLowerCase()||artifact?.root?.format!=="orbitfs-update-bundle-v3")return null;
  const payload=artifact.root.payloads?.engine,version=payload?.componentVersions?.["engine-shared"];
  if(typeof version!=="string"||compareOrbitReleaseVersions(version,version)===null||release.manifest?.componentVersions?.["engine-shared"]!==version||artifact.root.componentVersions?.["engine-shared"]!==version)return null;
  const partition=(rows:any)=>{
    if(!Array.isArray(rows))return null;
    const selected=rows.filter(row=>row?.component==="shared");
    if(!selected.length||new Set(selected.map(row=>row.file)).size!==selected.length||selected.some(row=>typeof row.file!=="string"||!/^[a-f0-9]{64}$/.test(String(row.sha256||""))||!Number.isSafeInteger(row.size)||row.size<0))return null;
    return JSON.stringify(selected.map(row=>[row.file,row.sha256,row.size]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
  };
  const prior=partition(active.fileInventory),approved=partition(payload?.files);
  return prior&&prior===approved?version:null;
}
async function recoverSharedEngineVersion(active:any,host:any,provider:any):Promise<string|null>{
  const known=active?.componentVersions?.["engine-shared"];
  if(typeof known==="string"&&compareOrbitReleaseVersions(known,known)!==null)return known;
  if(!active||!host?.releaseId||String(active.releaseId)!==String(host.releaseId)||String(active.deploymentId)!==String(host.deploymentId)||String(provider?.meta?.orbitfsReleaseId||"")!==String(host.releaseId))return null;
  try{const release=await exactRelease(String(host.releaseId));const artifact=await readArtifact(release);return sharedEngineVersionFromEvidence(active,host,provider,release,artifact);}catch{return null;}
}

export async function verifiedInstalledInventory(install:any){
  const baseProjectId=String(install.vercel_project_id||"").trim(),baseDeploymentId=String(install.vercel_deployment_id||"").trim();
  if(!baseProjectId||!baseDeploymentId)fail("A registered Base project and deployment are required for updates",409,"BASE_INSTALLATION_REQUIRED");
  const base=await vercelApi(String(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(baseDeploymentId));
  if(String(base?.id||base?.uid||"")!==baseDeploymentId||String(base?.projectId||"")!==baseProjectId||String(base?.readyState||base?.state||"").toUpperCase()!=="READY")fail("The registered Base deployment is not ready in its recorded project",409,"BASE_INVENTORY_UNVERIFIED");
  const baseProject=await vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(baseProjectId));
  if(String(baseProject?.id||"")!==baseProjectId||String(baseProject?.targets?.production?.id||baseProject?.targets?.production?.uid||"")!==baseDeploymentId)fail("The registered Base deployment is not the current provider production target",409,"BASE_PRODUCTION_CHANGED");
  const chain=Array.isArray(install.metadata?.baseUpdater?.patchChain)?install.metadata.baseUpdater.patchChain:[];
  const baseVersion=String(chain.at(-1)?.version||install.release_version||"").trim();
  if(compareOrbitReleaseVersions(baseVersion,baseVersion)===null)fail("Installed Base version is unavailable",409,"INSTALLED_COMPONENT_VERSION_REQUIRED");
  const componentVersions:Record<string,string>={base:baseVersion};
  const state=await selectedEngineHostState(install,true);
  const addons=await selectedInstalledAddons(install);
  const connection=install.metadata?.updaterConnection;
  const registeredProject=String(state?.projectId||"").trim(),registeredDeployment=String(state?.deploymentId||"").trim();
  if(state?.pendingDeploymentId||state?.pendingReleaseId)fail("An Engine deployment or submission is pending; reconcile before updating",409,"ENGINE_OPERATION_PENDING");
  if(!registeredProject&&!registeredDeployment){
    if(addons.length||connection?.engineProjectId)fail("Engine inventory is inconsistent with the registered customer state",409,"ENGINE_INVENTORY_UNVERIFIED");
    return {base:true,baseProjectId,baseDeploymentId,engineHost:false,addons:[] as string[],componentVersions};
  }
  if(!registeredProject||!registeredDeployment)fail("Engine project or deployment identity is incomplete",409,"ENGINE_INVENTORY_UNVERIFIED");
  const engine=await vercelApi(String(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(registeredDeployment));
  if(String(engine?.id||engine?.uid||"")!==registeredDeployment||String(engine?.projectId||"")!==registeredProject||String(engine?.readyState||engine?.state||"").toUpperCase()!=="READY"||!verifiedInnerDeployment(engine,String(install.installation_id)))fail("The registered Engine deployment provenance or readiness could not be verified",409,"ENGINE_INVENTORY_UNVERIFIED");
  const production=await productionEngineDeployment(install,registeredProject);
  if(production.id!==registeredDeployment)fail("The registered Engine deployment is not the current provider production target",409,"ENGINE_PRODUCTION_CHANGED");
  const active=(await readEngineSetting(install,"updates.active_release"))?.engine;
  if(active&&String(active.deploymentId||"")===registeredDeployment&&String(active.releaseId||"")===String(state?.releaseId||"")){
    for(const component of ["engine-shared",...addons]){
      const version=active.componentVersions?.[component];
      if(typeof version==="string"&&compareOrbitReleaseVersions(version,version)!==null)componentVersions[component]=version;
    }
    if(!componentVersions["engine-shared"]){const recovered=await recoverSharedEngineVersion(active,state,engine);if(recovered)componentVersions["engine-shared"]=recovered;}
  }
  return {base:true,baseProjectId,baseDeploymentId,engineHost:true,engineProjectId:registeredProject,engineDeploymentId:registeredDeployment,addons,componentVersions};
}
async function verifiedSelectedEngineHostUrl(install:any,state:any,projectId:string,projectName:string,deploymentId:string|null){
  const selected=normalizedHttpsOrigin(state?.hostUrl);
  if(!selected)return null;
  if(state?.projectId&&String(state.projectId)!==projectId)return null;
  if(state?.projectName&&String(state.projectName)!==projectName)return null;
  const host=new URL(selected).hostname.toLowerCase();
  const allowed=new Set<string>([`${projectName.toLowerCase()}.vercel.app`]);
  let project:any=null;
  try{project=await vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId))}catch{}
  for(const alias of Array.isArray(project?.alias)?project.alias:[])allowed.add(String(alias||"").replace(/^https?:\/\//i,"").replace(/\/$/,"").toLowerCase());
  if(deploymentId){
    try{
      const deployment=await vercelApi(String(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(deploymentId));
      for(const alias of Array.isArray(deployment?.alias)?deployment.alias:[])allowed.add(String(alias||"").replace(/^https?:\/\//i,"").replace(/\/$/,"").toLowerCase());
    }catch{}
  }
  try{
    const result=await vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId)+"/domains");
    for(const domain of Array.isArray(result?.domains)?result.domains:[]){
      if(domain?.verified===false||domain?.misconfigured===true)continue;
      const name=String(domain?.name||"").trim().toLowerCase();
      if(name)allowed.add(name);
    }
  }catch{}
  return allowed.has(host)?selected:null;
}
async function recordSharedEngineDeploymentState(install:any,deploymentId:string,deploymentUrl:string|null){
  if(!install?.supabase_project_ref||!install?.database_initialized_at)return;
  const stamp=new Date().toISOString();
  const sql=`update public.orbitfs_settings
set value=coalesce(value,'{}'::jsonb)||jsonb_build_object(
  'state','ready',
  'deploymentId',${sqlLiteral(deploymentId)}::text,
  'deploymentUrl',${deploymentUrl?sqlLiteral(deploymentUrl)+"::text":"null"},
  'lastSyncAt',${sqlLiteral(stamp)}::text,
  'lastHealthAt',${sqlLiteral(stamp)}::text,
  'lastError',null,
  'updatedAt',${sqlLiteral(stamp)}::text
),
updated_at=${sqlLiteral(stamp)}::timestamptz
where scope_type='global' and scope_id='' and key='engine_host.shared'
returning key;`;
  const result=await supabaseApi(String(install.auth_user_id),`/projects/${encodeURIComponent(String(install.supabase_project_ref))}/database/query`,{
    method:"POST",body:JSON.stringify({query:sql})
  });
  if(!managementRows(result).length)fail("Shared Engine Host state is missing from the customer database",409,"ENGINE_HOST_STATE_MISSING");
}

async function rebindSelectedEngineVercelAlias(install:any,state:any,deploymentId:string,projectId:string){
  if(String(state?.domainMode||"")!=="vercel")return;
  const domain=String(state?.domainName||"").trim().toLowerCase();
  if(!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.vercel\.app$/.test(domain))fail("Stored Engine Vercel address is invalid",409,"ENGINE_VERCEL_ALIAS_INVALID");
  let existing:any=null;
  try{existing=await vercelApi(String(install.auth_user_id),"/v4/aliases/"+encodeURIComponent(domain));}
  catch(error:any){if(Number(error?.status)!==404)throw error;}
  const existingProject=String(existing?.projectId||existing?.project?.id||existing?.deployment?.projectId||"").trim();
  const existingDeployment=String(existing?.deploymentId||existing?.deployment?.id||"").trim();
  if((existingProject&&existingProject!==projectId)||(existingDeployment&&existingDeployment!==deploymentId&&!existingProject)||(existing&&!existingDeployment&&!existingProject))fail("The selected Engine address belongs to another or unverified Vercel project",409,"ENGINE_VERCEL_ALIAS_UNAVAILABLE");
  if(existingDeployment===deploymentId&&(!existingProject||existingProject===projectId))return;
  const lease=currentExecutionLease();
  if(!lease?.acquired||!lease.authorized)fail("Engine alias reassignment requires authoritative execution ownership",409,"OPERATION_CONTEXT_REQUIRED");
  await heartbeatExecutionLease(lease!);
  await vercelApi(String(install.auth_user_id),"/v2/deployments/"+encodeURIComponent(deploymentId)+"/aliases",{method:"POST",body:JSON.stringify({alias:domain,redirect:null})});
  const alias=await vercelApi(String(install.auth_user_id),"/v4/aliases/"+encodeURIComponent(domain));
  const aliasDeploymentId=String(alias?.deploymentId||alias?.deployment?.id||"").trim();
  const aliasProjectId=String(alias?.projectId||alias?.project?.id||alias?.deployment?.projectId||"").trim();
  if(aliasDeploymentId!==deploymentId||(aliasProjectId&&aliasProjectId!==projectId))fail("Selected Engine Vercel address was not moved to the new deployment",502,"ENGINE_VERCEL_ALIAS_REBIND_FAILED",true);
}

async function updaterConnection(install:any){
  const metadata=install?.metadata&&typeof install.metadata==="object"?install.metadata:{};
  const existing=metadata.updaterConnection&&typeof metadata.updaterConnection==="object"?metadata.updaterConnection:{};
  const selectedState=await selectedEngineHostState(install);
  if(existing.linked===true&&existing.autoVerified===true&&existing.provenance==="inner-deployer-v1"&&existing.engineProjectId&&existing.engineProjectName&&/^https:\/\//i.test(String(existing.engineHostUrl||""))){
    const engineProjectId=String(existing.engineProjectId),engineProjectName=String(existing.engineProjectName);
    const currentDeploymentId=String(existing.engineDeploymentId||selectedState?.deploymentId||"").trim()||null;
    const selectedHost=await verifiedSelectedEngineHostUrl(install,selectedState,engineProjectId,engineProjectName,currentDeploymentId);
    const engineHostUrl=selectedHost||String(existing.engineHostUrl).replace(/\/$/,"");
    if(engineHostUrl!==String(existing.engineHostUrl).replace(/\/$/,"")||currentDeploymentId!==String(existing.engineDeploymentId||"").trim()){
      const now=new Date().toISOString();
      const connection={...existing,engineHostUrl,engineDeploymentId:currentDeploymentId,domainMode:selectedState?.domainMode||existing.domainMode||null,domainName:selectedState?.domainName||existing.domainName||null,domainVerified:selectedState?.domainVerified!==false,updatedAt:now,verifiedAt:now};
      await licenseDb().from("orbitfs_installations").update({metadata:{...metadata,updaterConnection:connection},updated_at:now}).eq("id",install.id).eq("auth_user_id",install.auth_user_id);
    }
    return {engineProjectId,engineProjectName,engineHostUrl,engineDeploymentId:currentDeploymentId};
  }

  const installationId=String(install?.installation_id||"").trim();
  if(!installationId)fail("OrbitFS installation identity is missing",409,"UPDATER_INSTALLATION_ID_MISSING");
  const name=expectedEngineProjectName(installationId);
  let project:any=null;
  try{project=await vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(name))}
  catch(error:any){
    if(Number(error?.status||0)!==404)throw error;
  }
  if(!project?.id||String(project.name||"")!==name){
    fail("This installation has no Shared Engine Host created by the Inner Deployer. Manually created Engine projects cannot use the OrbitFS Updater.",409,"UPDATER_INNER_DEPLOYER_REQUIRED");
  }
  const deploymentResponse:any=await vercelApi(String(install.auth_user_id),"/v6/deployments?projectId="+encodeURIComponent(String(project.id))+"&target=production&limit=20");
  const deployments=Array.isArray(deploymentResponse?.deployments)?deploymentResponse.deployments:[];
  let verified:any=null;
  for(const row of deployments.slice(0,10)){
    if(verifiedInnerDeployment(row,installationId)){verified=row;break}
    const id=String(row?.uid||row?.id||"").trim();
    if(!id)continue;
    try{
      const detail=await vercelApi(String(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(id));
      if(verifiedInnerDeployment(detail,installationId)){verified=detail;break}
    }catch{}
  }
  if(!verified)fail("The Shared Engine Host was not created by the Inner Deployer, so this installation cannot use the OrbitFS Updater.",409,"UPDATER_INNER_DEPLOYER_REQUIRED");
  const aliases=Array.isArray(verified.alias)?verified.alias:[];
  const engineDeploymentId=String(verified.uid||verified.id||selectedState?.deploymentId||"").trim()||null;
  const selectedHost=await verifiedSelectedEngineHostUrl(install,selectedState,String(project.id),name,engineDeploymentId);
  const engineHostUrl=selectedHost||"https://"+String(aliases[0]||project.alias?.[0]||name+".vercel.app").replace(/^https?:\/\//i,"").replace(/\/$/,"");
  const now=new Date().toISOString();
  const connection={
    ...existing,
    linked:true,autoVerified:true,provenance:"inner-deployer-v1",
    engineProjectId:String(project.id),engineProjectName:name,engineHostUrl,
    engineDeploymentId,
    domainMode:selectedState?.domainMode||null,domainName:selectedState?.domainName||null,domainVerified:selectedState?.domainVerified!==false,
    verifiedAt:now,linkedAt:existing.linkedAt||now,updatedAt:now
  };
  await licenseDb().from("orbitfs_installations").update({
    metadata:{...metadata,updaterConnection:connection},updated_at:now
  }).eq("id",install.id).eq("auth_user_id",install.auth_user_id);
  return {engineProjectId:String(project.id),engineProjectName:name,engineHostUrl,engineDeploymentId};
}

async function sharedEngineHostHealthy(hostUrl:string){
  const url=String(hostUrl||"").trim();
  if(!/^https?:\/\//i.test(url))return false;
  try{
    const response=await fetch(url,{method:"GET",cache:"no-store",redirect:"follow",signal:AbortSignal.timeout(TIMEOUT.providerRead)});
    return response.status<500;
  }catch{return false}
}
// Billing is the executor; License Manager is the sole release and lease authority.
// Customer provider credentials never leave this execution layer.
function engineExecutionLease(install:any,releaseId:string,components?:string[]){
  const lease=currentExecutionLease();
  if(!lease?.acquired||!lease.authorized||lease.installationId!==String(install.installation_id)||lease.releaseId!==releaseId)fail("Engine execution requires the exact active License Manager operation",409,"OPERATION_CONTEXT_REQUIRED");
  if(components&&JSON.stringify([...components].sort())!==JSON.stringify([...(lease!.executionComponents||[])].filter(c=>c!=="base").sort()))fail("Engine execution targets differ from authority scope",409,"UPDATE_SCOPE_INVALID");
  return lease!;
}
async function engineSettingsQuery(install:any,query:string){
  if(!install.supabase_project_ref||!install.database_initialized_at)fail("Customer database is unavailable",409,"UPDATER_INVENTORY_UNAVAILABLE");
  const response=await supabaseApi(String(install.auth_user_id),"/projects/"+encodeURIComponent(String(install.supabase_project_ref))+"/database/query",{method:"POST",body:JSON.stringify({query})});
  return managementRows(response);
}
async function readEngineSetting(install:any,key:string){
  return (await engineSettingsQuery(install,"select value from public.orbitfs_settings where scope_type='global' and scope_id='' and key="+sqlLiteral(key)+" limit 1;"))[0]?.value??null;
}
function checkpointKey(id:string){if(!/^[a-f0-9-]{36}$/i.test(id))fail("Invalid Engine recovery operation identity",409,"ENGINE_CHECKPOINT_INVALID");return "updates.billing_engine_checkpoint."+id;}
function jsonSql(value:unknown){return sqlLiteral(JSON.stringify(value))+"::jsonb";}
async function writeEngineCheckpoint(install:any,id:string,value:any){
  await engineSettingsQuery(install,"insert into public.orbitfs_settings(scope_type,scope_id,key,value,updated_at) values('global','',"+sqlLiteral(checkpointKey(id))+","+jsonSql(value)+",now()) on conflict(scope_type,scope_id,key) do update set value=excluded.value,updated_at=now();");
}
async function productionEngineDeployment(install:any,projectId:string){
  const project=await vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId));
  if(String(project?.id||"")!==projectId)fail("Engine project identity could not be verified",409,"ENGINE_PROJECT_MISMATCH");
  const id=String(project?.targets?.production?.id||project?.targets?.production?.uid||"").trim();
  if(!id)fail("Vercel did not report the current production Engine deployment",409,"ENGINE_PRODUCTION_UNVERIFIED");
  return {project,id};
}
async function verifyEngineDeployment(install:any,id:string,projectId:string){
  const provider=await vercelApi(String(install.auth_user_id),"/v13/deployments/"+encodeURIComponent(id));
  if(String(provider?.id||provider?.uid||"")!==id||String(provider?.projectId||"")!==projectId||String(provider?.readyState||provider?.state||"").toUpperCase()!=="READY"||!verifiedInnerDeployment(provider,String(install.installation_id)))fail("Engine deployment identity, readiness or provenance could not be verified",409,"ENGINE_INVENTORY_UNVERIFIED");
  return provider;
}
function flattenEngineFileTree(nodes:unknown){
  const result=new Map<string,string>();
  const visit=(items:unknown,prefix="")=>{
    if(!Array.isArray(items))fail("Vercel returned an incomplete Engine source tree",409,"ENGINE_SOURCE_INVENTORY_UNAVAILABLE");
    for(const node of items as any[]){
      const name=String(node?.name||"");
      if(!name||name==="."||name===".."||name.includes("/")||name.includes("\\"))fail("Vercel returned an invalid Engine source tree",409,"ENGINE_SOURCE_INVENTORY_UNAVAILABLE");
      const path=prefix?prefix+"/"+name:name;
      if(node.type==="directory")visit(node.children,path);
      else if(node.type==="file"&&node.uid&&!result.has(path))result.set(path,String(node.uid));
      else fail("Vercel returned an incomplete or duplicate Engine file identity",409,"ENGINE_SOURCE_INVENTORY_UNAVAILABLE");
    }
  };
  visit(nodes);return result;
}
async function retainedEngineFile(install:any,previousDeploymentId:string,uid:string,entry:EngineInventoryFile){
  const {token,teamId}=await customerVercelCredentials(String(install.auth_user_id));
  const url=new URL("/v7/deployments/"+encodeURIComponent(previousDeploymentId)+"/files/"+encodeURIComponent(uid),"https://api.vercel.com");
  if(teamId)url.searchParams.set("teamId",String(teamId));
  const response=await fetch(url,{headers:{authorization:"Bearer "+token,accept:"application/octet-stream"},cache:"no-store",redirect:"error",signal:AbortSignal.timeout(TIMEOUT.upload)});
  if(!response.ok)fail("Unable to retrieve retained Engine file "+entry.file,409,"ENGINE_SOURCE_INVENTORY_UNAVAILABLE");
  const body=Buffer.from(await response.arrayBuffer());
  const candidates=[body];
  // The file-content API can return binary or a base64 representation.
  // Only accept bytes that match the previously recorded exact checksum.
  if(body.length<=MAX_FILE_BYTES*2){
    const raw=body.toString("utf8");
    if(/^[A-Za-z0-9+/]*={0,2}$/.test(raw))candidates.push(Buffer.from(raw,"base64"));
    if(response.headers.get("content-type")?.includes("json")){
      try{const value=JSON.parse(raw);const data=typeof value==="string"?value:value?.content??value?.data;if(typeof data==="string")candidates.push(Buffer.from(data,"base64"));}catch{}
    }
  }
  const bytes=candidates.find(value=>value.length===entry.size&&checksum(value)===entry.sha256);
  if(!bytes)fail("Retained Engine file does not match its recorded checksum: "+entry.file,409,"ENGINE_SOURCE_CHECKSUM_MISMATCH");
  return {...entry,data:bytes!.toString("base64")};
}
async function prepareDirectEngineUpdate(install:any,release:any,engine:Package,components:string[]){
  const lease=engineExecutionLease(install,String(release.id),components);
  const host=await selectedEngineHostState(install,true);
  const active=await readEngineSetting(install,"updates.active_release");
  const prior=active?.engine;
  const projectId=String(host?.projectId||""),previousDeploymentId=String(host?.deploymentId||"");
  if(!projectId||!previousDeploymentId||host?.pendingDeploymentId||!prior||String(prior.deploymentId||"")!==previousDeploymentId||String(prior.releaseId||"")!==String(host.releaseId||""))fail("The Engine host and active source inventory do not match; reconcile before updating",409,"ENGINE_SOURCE_INVENTORY_UNAVAILABLE");
  const {project,id}=await productionEngineDeployment(install,projectId);
  if(id!==previousDeploymentId)fail("Engine production deployment changed outside OrbitFS",409,"ENGINE_PRODUCTION_CHANGED");
  const priorProvider=await verifyEngineDeployment(install,previousDeploymentId,projectId);
  const hostUrl=await verifiedSelectedEngineHostUrl(install,host,projectId,String(project.name||""),previousDeploymentId);
  if(!hostUrl)fail("Registered Engine domain is not verified against the existing project",409,"ENGINE_DOMAIN_UNVERIFIED");
  const policy=engine.executionPolicy||{};
  if(policy.artifact!=="complete-engine-snapshot"||policy.fileClassification!=="component"||policy.componentFiles!=="apply-only-when-authorized")fail("Engine package does not provide a complete classified snapshot",422,"ENGINE_PACKAGE_POLICY_INVALID");
  if(!Array.isArray(engine.files)||engine.files.some((row:any)=>!/^[a-f0-9]{64}$/i.test(String(row?.sha256||""))||!Number.isSafeInteger(row?.size)||row.size<0))fail("Engine package files must carry exact checksums and byte counts",422,"ENGINE_FILE_INTEGRITY_REQUIRED");
  const incoming=validateFiles(engine.files,"Engine update payload").map(row=>({...row,component:String(row.component||"")}));
  const plan=composeEngineSnapshot(prior.fileInventory,incoming,components);
  const tree=await vercelApi(String(install.auth_user_id),"/v6/deployments/"+encodeURIComponent(previousDeploymentId)+"/files");
  const source=flattenEngineFileTree(Array.isArray(tree)?tree:tree?.files);
  if(source.size!==prior.fileInventory.length||prior.fileInventory.some((row:any)=>!source.has(String(row.file))))fail("Vercel source inventory differs from the registered Engine snapshot",409,"ENGINE_SOURCE_INVENTORY_UNAVAILABLE");
  const nextByPath=new Map(incoming.map(row=>[row.file,row]));
  const files:Array<{file:string;data:string;sha256:string;size:number;component:string}>=[];
  let cursor=0;
  await Promise.all(Array.from({length:Math.min(6,plan.length)},async()=>{
    while(true){
      const index=cursor++;if(index>=plan.length)return;
      const row=plan[index],same=nextByPath.get(row.file);
      const bytes=row.origin==="package"||(same?.sha256===row.sha256&&same.size===row.size)?same:await retainedEngineFile(install,previousDeploymentId,source.get(row.file)!,row);
      if(!bytes||typeof bytes.data!=="string")fail("Engine source bytes are unavailable",409,"ENGINE_SOURCE_INVENTORY_UNAVAILABLE");
      files[index]={file:row.file,data:bytes!.data!,sha256:row.sha256,size:row.size,component:row.component};
    }
  }));
  if(!deploymentSettingsMatch(incoming,engine.projectSettings,release?.manifest?.payloads?.engine?.projectSettings,"engine"))fail("Engine project settings do not match the approved release artifact",422,"DEPLOYMENT_SETTINGS_INVALID");
  const projectSettings=resolveDeploymentSettings(files,engine.projectSettings,"engine");
  const componentVersions={...(prior.componentVersions||{})};
  if(!componentVersions["engine-shared"]){const recovered=await recoverSharedEngineVersion(prior,host,priorProvider);if(recovered)componentVersions["engine-shared"]=recovered;}
  for(const component of components){
    const version=String(engine.componentVersions?.[component]||"").trim();
    if(!version)fail("Approved Engine component version is missing: "+component,422,"ENGINE_COMPONENT_VERSION_REQUIRED");
    componentVersions[component]=version;
  }
  const priorHost={releaseId:host.releaseId,releaseVersion:host.releaseVersion,releaseChannel:host.releaseChannel,releaseSha256:host.releaseSha256,releaseSourceCommit:host.releaseSourceCommit,releaseFileCount:host.releaseFileCount,distribution:host.distribution,updaterConnected:host.updaterConnected,updaterProvider:host.updaterProvider,updaterProtocol:host.updaterProtocol,deploymentId:previousDeploymentId,deploymentUrl:host.deploymentUrl};
  const previousEngine={version:prior.version,releaseId:prior.releaseId,sha256:prior.sha256,sourceCommit:prior.sourceCommit,components:prior.components,componentVersions:prior.componentVersions,fileInventory:prior.fileInventory,deploymentId:previousDeploymentId,activatedAt:prior.activatedAt};
  const checkpoint={format:"orbitfs-billing-engine-checkpoint-v1",operationId:lease.operationId,installationId:String(install.installation_id),projectId,previousDeploymentId,releaseId:String(release.id),components,previousEngine,previousHost:priorHost,candidateDeploymentId:null,phase:"prepared",createdAt:new Date().toISOString()};
  return {host,hostUrl,projectId,projectName:String(project.name),previousDeploymentId,files,componentVersions,checkpoint,projectSettings};
}
async function signedEngineHealth(install:any,url:string,projectId:string){
  const origin=normalizedHttpsOrigin(url);
  if(!origin)fail("Engine validation URL is invalid",409,"ENGINE_HEALTH_UNVERIFIED");
  const secret=await customerInstallationDbSecret(String(install.id)),timestamp=String(Math.floor(Date.now()/1000));
  const signature=createHmac("sha256",secret).update(timestamp+".").digest("hex");
  const response=await fetch(origin+"/api/host/link",{method:"GET",headers:{"x-orbitfs-engine-secret":secret,"x-orbitfs-timestamp":timestamp,"x-orbitfs-signature":signature},cache:"no-store",redirect:"error",signal:AbortSignal.timeout(TIMEOUT.providerRead)});
  const body=await response.json().catch(()=>null);
  if(!response.ok||body?.ok!==true||String(body.state?.installationId||"")!==String(install.installation_id)||String(body.state?.projectId||"")!==projectId)fail("Engine runtime did not confirm its registered installation and project",502,"ENGINE_HEALTH_UNVERIFIED");
}
async function verifyPromotedEngine(install:any,projectId:string,deploymentId:string){
  for(let attempt=0;attempt<20;attempt++){
    const production=await productionEngineDeployment(install,projectId);
    if(production.id===deploymentId)return;
    await new Promise(resolve=>setTimeout(resolve,3000));
  }
  fail("Engine production alias did not converge to the authorized deployment",503,"ENGINE_PROMOTION_UNVERIFIED");
}
async function commitEngineInventory(install:any,expectedDeploymentId:string,hostPatch:any,engine:any,components:string[]){
  // Atomically update the shared state and the active-release inventory.
  // Only the selected add-ons' release metadata changes; settings and data stay intact.
  const stamp=new Date().toISOString(),installationId=String(install.installation_id);
  const allowed=components.filter(component=>["mcp","apex","studio"].includes(component));
  const addonStatements=allowed.map(component=>{
    const runtime={engineReleaseId:String(engine.releaseId),engineVersion:String(engine.componentVersions?.[component]||""),engineDeploymentId:String(engine.deploymentId),engineHostUrl:String(hostPatch.hostUrl||"")};
    return "update public.orbitfs_addons set runtime=coalesce(runtime,'{}'::jsonb)||"+jsonSql(runtime)+",updated_at=now() where installed=true and id="+sqlLiteral(component)+"; if not found then raise exception 'Installed Engine component changed during execution'; end if;";
  }).join("\n");
  const sql="do $orbitfs_engine$ begin "+
    "update public.orbitfs_settings set value=coalesce(value,'{}'::jsonb)||"+jsonSql({...hostPatch,lastSyncAt:stamp,lastHealthAt:stamp,lastError:null,updatedAt:stamp})+",updated_at=now() where scope_type='global' and scope_id='' and key='engine_host.shared' and value->>'installationId'="+sqlLiteral(installationId)+" and value->>'deploymentId'="+sqlLiteral(expectedDeploymentId)+"; if not found then raise exception 'Engine host changed during execution'; end if; "+
    "update public.orbitfs_settings set value=coalesce(value,'{}'::jsonb)||"+jsonSql({engineReleaseVersion:engine.version,engine})+",updated_at=now() where scope_type='global' and scope_id='' and key='updates.active_release' and value->'engine'->>'deploymentId'="+sqlLiteral(expectedDeploymentId)+"; if not found then raise exception 'Engine source inventory changed during execution'; end if; "+
    addonStatements+" end; $orbitfs_engine$;";
  await engineSettingsQuery(install,sql);
}
async function applyEngineUpdatePayload(install:any,release:any,bundle:UpdateBundle,engine:Package,channel:string,components:string[],prepared:Awaited<ReturnType<typeof prepareDirectEngineUpdate>>,progress?:OperationProgress){
  const lease=engineExecutionLease(install,String(release.id),components);
  const {host,hostUrl,projectId,projectName,previousDeploymentId,files,componentVersions,checkpoint,projectSettings}=prepared;
  const initial=await productionEngineDeployment(install,projectId);
  if(initial.id!==previousDeploymentId)fail("Engine production changed after authorization",409,"ENGINE_PRODUCTION_CHANGED");
  await heartbeatExecutionLease(lease);
  await writeEngineCheckpoint(install,lease.operationId,checkpoint);
  const uploaded=await uploadVercelDeploymentFiles(String(install.auth_user_id),files);
  const metadataEnv={ORBITFS_APP_VERSION:String(release.version),ORBITFS_ENGINE_RELEASE_ID:String(release.id),ORBITFS_RELEASE_CHANNEL:channel,ORBITFS_UPDATE_CHANNEL:channel,ORBITFS_BASE_VERSION:String(install.release_version)};
  if(!progress)fail("Engine update requires a durable operation progress recorder",409,"OPERATION_CONTEXT_REQUIRED");
  const engineSubmission={projectId,previousDeploymentId,releaseId:String(release.id),installationId:String(install.installation_id),startedAt:new Date().toISOString()};
  await writeEngineCheckpoint(install,lease.operationId,{...checkpoint,phase:"submitting",submission:engineSubmission});
  await progress!("deploying",{enginePhase:"submitting",engineSubmission,engineProjectId:projectId,enginePreviousDeploymentId:previousDeploymentId,engineCheckpointId:lease.operationId});
  await heartbeatExecutionLease(lease);
  const created=await vercelApi(String(install.auth_user_id),"/v13/deployments",{method:"POST",body:JSON.stringify({
    name:projectName,project:projectId,target:"production",autoAssignCustomDomains:false,files:uploaded,
    env:metadataEnv,build:{env:metadataEnv},
    projectSettings,
    meta:{orbitfsDistribution:"orbitfs-store-package-v1",orbitfsInstallationId:String(install.installation_id),orbitfsReleaseVersion:String(release.version),orbitfsReleaseId:String(release.id),orbitfsEngineDeployerProtocol:String(host.updaterProtocol||1),installationRoute:"billing_store",orbitfsExecutor:"orbitfs-updater-v2",orbitfsOperationId:lease.operationId}
  })});
  const deploymentId=String(created?.id||created?.uid||"");
  if(!deploymentId)fail("Vercel did not confirm the Engine candidate; reconcile before retrying",503,"ENGINE_DEPLOYMENT_RECONCILIATION_REQUIRED");
  const staged={...checkpoint,submission:engineSubmission,candidateDeploymentId:deploymentId,phase:"building"};
  await writeEngineCheckpoint(install,lease.operationId,staged);
  await progress!("deploying",{enginePhase:"building",engineProjectId:projectId,engineDeploymentId:deploymentId,enginePreviousDeploymentId:previousDeploymentId,engineCheckpointId:lease.operationId});
  await waitForReady(install,deploymentId,projectId,"engine");
  const ready=await verifyEngineDeployment(install,deploymentId,projectId);
  if(String(ready.target||"")!=="production"||String(ready.meta?.orbitfsOperationId||"")!==lease.operationId||String(ready.meta?.orbitfsInstallationId||"")!==String(install.installation_id)||String(ready.meta?.orbitfsReleaseId||"")!==String(release.id)||ready?.checksConclusion==="failed"||ready?.checks?.["deployment-alias"]?.state==="failed")fail("Engine candidate did not match the exact operation or pass production build validation",409,"ENGINE_STAGING_UNVERIFIED");
  if((await productionEngineDeployment(install,projectId)).id!==previousDeploymentId)fail("The Engine candidate changed production before explicit promotion",409,"ENGINE_STAGING_UNVERIFIED");
  const deploymentUrl=normalizedHttpsOrigin("https://"+String(ready.url||"").replace(/^https?:\/\//,""));
  if(!deploymentUrl||!new URL(deploymentUrl).hostname.endsWith(".vercel.app"))fail("Engine staged deployment URL is invalid",409,"ENGINE_STAGING_UNVERIFIED");
  await signedEngineHealth(install,deploymentUrl!,projectId);
  await writeEngineCheckpoint(install,lease.operationId,{...staged,phase:"staged"});
  await progress!("verifying",{enginePhase:"staged",engineProjectId:projectId,engineDeploymentId:deploymentId,engineCheckpointId:lease.operationId});
  let promotionRequested=false;
  return {deploymentId,previousDeploymentId,recover:async()=>{
    const production=await productionEngineDeployment(install,projectId);
    const liveHost=await selectedEngineHostState(install,true);
    const active=(await readEngineSetting(install,"updates.active_release"))?.engine;
    const hostId=String(liveHost?.deploymentId||""),inventoryId=String(active?.deploymentId||"");
    if(String(liveHost?.projectId||"")!==projectId||hostId!==inventoryId||![previousDeploymentId,deploymentId].includes(hostId))fail("Engine recovery inventory is ambiguous",409,"ENGINE_ROLLBACK_CHECKPOINT_MISMATCH");
    if(!promotionRequested){
      if(production.id!==previousDeploymentId||hostId!==previousDeploymentId)fail("Engine production changed during staging",409,"ENGINE_PRODUCTION_CHANGED");
      return {ok:true,stagedOnly:true,restoredDeploymentId:previousDeploymentId};
    }
    if(production.id!==deploymentId)fail("Engine promotion outcome remains uncertain",409,"ENGINE_ROLLBACK_TARGET_MISMATCH");
    await verifyEngineDeployment(install,deploymentId,projectId);
    const prior=await verifyEngineDeployment(install,previousDeploymentId,projectId);
    if(!await verifiedSelectedEngineHostUrl(install,liveHost,projectId,projectName,deploymentId))fail("Engine recovery domain cannot be verified",409,"ENGINE_DOMAIN_UNVERIFIED");
    await requireSystem("rollback");
    await heartbeatExecutionLease(lease);
    await vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId)+"/rollback/"+encodeURIComponent(previousDeploymentId),{method:"POST",body:JSON.stringify({})});
    await verifyPromotedEngine(install,projectId,previousDeploymentId);
    await rebindSelectedEngineVercelAlias(install,liveHost,previousDeploymentId,projectId);
    await signedEngineHealth(install,hostUrl!,projectId);
    // The inventory transaction may already have committed, or never started.
    // Restore only when the exact candidate was recorded; otherwise preserve
    // the already verified prior inventory. Never reverse database migrations.
    if(hostId===deploymentId){
      await heartbeatExecutionLease(lease);
      await commitEngineInventory(install,deploymentId,{...checkpoint.previousHost,hostUrl,deploymentId:previousDeploymentId,deploymentUrl:normalizedHttpsOrigin("https://"+String(prior.url||"").replace(/^https?:\/\//,"")),state:"ready"},{...checkpoint.previousEngine,deploymentId:previousDeploymentId},components);
    }
    await writeEngineCheckpoint(install,lease.operationId,{...staged,phase:"rolled_back",rolledBackAt:new Date().toISOString(),rollbackOperationId:lease.operationId});
    return {ok:true,restoredDeploymentId:previousDeploymentId};
  },promote:async()=>{
  await verifyEngineDeployment(install,deploymentId,projectId);
  if((await productionEngineDeployment(install,projectId)).id!==previousDeploymentId)fail("Engine production changed before explicit promotion",409,"ENGINE_PRODUCTION_CHANGED");
  await requireSystem("update");
  await writeEngineCheckpoint(install,lease.operationId,{...staged,phase:"promoting"});
  await progress!("promoting",{enginePhase:"promoting",engineProjectId:projectId,engineDeploymentId:deploymentId,engineCheckpointId:lease.operationId});
  await heartbeatExecutionLease(lease);
  promotionRequested=true;
  // This is part of the customer's explicit authorized Update operation,
  // not an automatic build/commit deployment.
  await confirmProviderMutation(()=>vercelApi(String(install.auth_user_id),"/v10/projects/"+encodeURIComponent(projectId)+"/promote/"+encodeURIComponent(deploymentId),{method:"POST",body:JSON.stringify({})}),()=>verifyPromotedEngine(install,projectId,deploymentId));
  await rebindSelectedEngineVercelAlias(install,host,deploymentId,projectId);
  await signedEngineHealth(install,hostUrl!,projectId);
  const version=String(release.version),sourceCommit=String(bundle.sourceCommit||expectedSource(release)||""),sha256=String(release.checksum||release.sha256||"");
  const nextEngine={version,releaseId:String(release.id),sha256,sourceCommit,components:[...new Set([...(checkpoint.previousEngine.components||[]),...components])],componentVersions,fileInventory:files.map(({file,component,sha256,size})=>({file,component,sha256,size})),deploymentId,activatedAt:new Date().toISOString()};
  await heartbeatExecutionLease(lease);
  await commitEngineInventory(install,previousDeploymentId,{state:"ready",hostUrl,deploymentId,deploymentUrl,releaseVersion:version,releaseId:String(release.id),releaseChannel:channel,releaseSha256:sha256,releaseSourceCommit:sourceCommit,releaseFileCount:files.length,distribution:"orbitfs-store-package-v1",updaterConnected:true,pendingDeploymentId:null,pendingDeploymentUrl:null,pendingReleaseId:null,pendingReleaseVersion:null,pendingReleaseInventory:null,pendingReleaseComponents:[],pendingReleaseComponentVersions:{}},nextEngine,components);
  await writeEngineCheckpoint(install,lease.operationId,{...staged,phase:"committed"});
  await progress!("verifying",{enginePhase:"committed",engineProjectId:projectId,engineDeploymentId:deploymentId,engineCheckpointId:lease.operationId});
  return {deploymentId,deploymentUrl,hostUrl,state:"ready",previousDeploymentId,componentVersions,checkpointId:lease.operationId,updatePlan:{executor:"orbitfs-updater-v2",components,projectId}};
  }};
}
/** Preflight every original provider target before a customer-confirmed recovery.
 * This does not submit new builds, run migrations, or change provider state. */
export async function prepareManualUpdateRestoration(install:any,plan:Record<string,{projectId:string;previousDeploymentId:string;candidateDeploymentId:string}>,authority:any,local:any){
  const operationId=String(local.id),installationId=String(install.installation_id),releaseId=String(authority.release_id);
  const inventory=authority.authorization?.installedInventorySnapshot;
  const components=(authority.authorization?.executionComponents||[]).filter((component:string)=>component!=="base");
  const invalid=(message:string)=>fail(message,409,"PROVIDER_RECONCILIATION_REQUIRED");
  if(!inventory||String(authority.operation_id)!==operationId||String(authority.installation_id)!==installationId||String(install.vercel_project_id)!==String(inventory.baseProjectId)||String(install.vercel_deployment_id)!==String(inventory.baseDeploymentId)||install.metadata?.appliedUpdate?.operationId===operationId)invalid("The committed Billing installation differs from its pinned predecessor");
  const checks:Array<()=>Promise<void>>=[];
  // Require all source identities and current production pointers to be known.
  // An unrelated deployment is never restored over.
  for(const [group,target] of Object.entries(plan)){
    const {projectId,previousDeploymentId,candidateDeploymentId}=target;
    const candidate=group==="base"?await verifyBasePatchDeployment(install,projectId,candidateDeploymentId):await verifyEngineDeployment(install,candidateDeploymentId,projectId);
    if(candidate.target!=="production"||String(candidate.meta?.orbitfsOperationId||"")!==operationId||String(candidate.meta?.orbitfsInstallationId||"")!==installationId||String(candidate.meta?.orbitfsReleaseId||"")!==releaseId)invalid("The candidate does not match its recorded Update");
    const phase=String(local.detail?.[group==="base"?"basePatchPhase":"enginePhase"]||"");
    const prior=group==="base"?await verifyBasePatchDeployment(install,projectId,previousDeploymentId):await verifyEngineDeployment(install,previousDeploymentId,projectId);
    const production=group==="base"?await basePatchProduction(install,projectId):(await productionEngineDeployment(install,projectId)).id;
    if(![previousDeploymentId,candidateDeploymentId].includes(production)||(phase==="staged"&&production!==previousDeploymentId))invalid("Production is unrelated or the promotion outcome is still uncertain");
    if(group==="base"){
      checks.push(async()=>{
        const current=await basePatchProduction(install,projectId);
        if(current!==production&&current!==previousDeploymentId)invalid("Base production changed after recovery preflight");
        if(current===candidateDeploymentId)await restoreBasePatchDeployment(install,candidateDeploymentId,previousDeploymentId,true);
        else{
          if(phase==="promoting"){
            await heartbeatExecutionLease(currentExecutionLease()!);
            await vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId)+"/rollback/"+encodeURIComponent(previousDeploymentId),{method:"POST",body:JSON.stringify({})});
          }
          await verifyBasePatchPromotion(install,projectId,previousDeploymentId);
          await heartbeatExecutionLease(currentExecutionLease()!);
          await ensureSelectedBaseVercelAliasOnDeployment(install,previousDeploymentId);
        }
      });
    }else{
      const checkpoint=await readEngineSetting(install,checkpointKey(operationId));
      const host=await selectedEngineHostState(install,true);
      const active=(await readEngineSetting(install,"updates.active_release"))?.engine;
      const hostId=String(host?.deploymentId||"");
      const versions=(value:any)=>JSON.stringify(Object.entries(value||{}).sort(([a],[b])=>a.localeCompare(b)));
      const priorVersions=Object.fromEntries(Object.entries(inventory.componentVersions||{}).filter(([key])=>key!=="base"));
      const checkpointVersions={...(checkpoint?.previousEngine?.componentVersions||{})};
      if(priorVersions["engine-shared"]&&!checkpointVersions["engine-shared"]){const recovered=await recoverSharedEngineVersion(checkpoint?.previousEngine,{...checkpoint?.previousHost,projectId,deploymentId:previousDeploymentId},prior);if(recovered)checkpointVersions["engine-shared"]=recovered;}
      if(checkpoint?.format!=="orbitfs-billing-engine-checkpoint-v1"||checkpoint.operationId!==operationId||checkpoint.installationId!==installationId||checkpoint.releaseId!==releaseId||checkpoint.projectId!==projectId||checkpoint.previousDeploymentId!==previousDeploymentId||checkpoint.candidateDeploymentId!==candidateDeploymentId||!checkpoint.previousHost||!checkpoint.previousEngine||checkpoint.previousEngine.deploymentId!==previousDeploymentId||!Array.isArray(checkpoint.previousEngine.fileInventory)||!checkpoint.previousEngine.fileInventory.length||Object.entries(priorVersions).some(([key,value])=>checkpointVersions[key]!==value)||JSON.stringify([...(checkpoint.components||[])].sort())!==JSON.stringify([...components].sort())||String(host?.projectId||"")!==projectId||String(active?.deploymentId||"")!==hostId||![previousDeploymentId,candidateDeploymentId].includes(hostId)||host.pendingDeploymentId||host.pendingReleaseId)invalid("Engine predecessor or inventory checkpoint is not exact");
      if(hostId===previousDeploymentId&&(String(active.releaseId)!==String(checkpoint.previousEngine.releaseId)||versions(active.componentVersions)!==versions(checkpoint.previousEngine.componentVersions)))invalid("Prior Engine inventory differs from the recorded checkpoint");
      if(hostId===candidateDeploymentId&&String(active.releaseId)!==releaseId)invalid("Engine candidate inventory differs from the authorized release");
      const project=(await productionEngineDeployment(install,projectId)).project;
      const hostUrl=await verifiedSelectedEngineHostUrl(install,host,projectId,String(project.name||""),hostId);
      if(!hostUrl)invalid("Engine recovery domain cannot be verified");
      checks.push(async()=>{
        const lease=currentExecutionLease()!;
        const current=(await productionEngineDeployment(install,projectId)).id;
        const liveHost=await selectedEngineHostState(install,true);
        const liveInventory=(await readEngineSetting(install,"updates.active_release"))?.engine;
        if((current!==production&&current!==previousDeploymentId)||String(liveHost?.projectId||"")!==projectId||String(liveHost?.deploymentId||"")!==hostId||String(liveInventory?.deploymentId||"")!==hostId)invalid("Engine provider or inventory changed after recovery preflight");
        await heartbeatExecutionLease(lease);
        if(current===candidateDeploymentId){
          await confirmProviderMutation(()=>vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId)+"/rollback/"+encodeURIComponent(previousDeploymentId),{method:"POST",body:JSON.stringify({})}),()=>verifyPromotedEngine(install,projectId,previousDeploymentId));
        }else if(phase==="promoting"){
          await vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId)+"/rollback/"+encodeURIComponent(previousDeploymentId),{method:"POST",body:JSON.stringify({})});
        }
        await verifyPromotedEngine(install,projectId,previousDeploymentId);
        await rebindSelectedEngineVercelAlias(install,liveHost,previousDeploymentId,projectId);
        await signedEngineHealth(install,hostUrl!,projectId);
        await heartbeatExecutionLease(lease);
        if(hostId===candidateDeploymentId)await commitEngineInventory(install,candidateDeploymentId,{...checkpoint.previousHost,hostUrl,deploymentId:previousDeploymentId,deploymentUrl:normalizedHttpsOrigin("https://"+String(prior.url||"").replace(/^https?:\/\//,"")),state:"ready"},{...checkpoint.previousEngine,deploymentId:previousDeploymentId},components);
        await writeEngineCheckpoint(install,operationId,{...checkpoint,phase:"rolled_back",rolledBackAt:new Date().toISOString(),rollbackOperationId:operationId});
      });
    }
  }
  return {restore:async()=>{
    const lease=currentExecutionLease();
    if(!lease?.acquired||!lease.authorized||!lease.recoveryToken||lease.operationId!==operationId||lease.installationId!==installationId||lease.releaseId!==releaseId)invalid("Manual restoration requires exact fenced authority");
    // The exact License Manager recovery fence authorizes this continuation, not a new rollback.
    await heartbeatExecutionLease(lease!);
    // Restore Engine before Base to keep the original Base/Engine relationship.
    for(const restore of checks.reverse()){await heartbeatExecutionLease(lease!);await restore();}
  }};
}
async function prepareEngineRollback(install:any,previousDeploymentId:string|null,attemptedReleaseId?:string){
  const targetId=String(previousDeploymentId||"").trim();
  const releaseId=String(attemptedReleaseId||install.metadata?.appliedUpdate?.releaseId||"").trim();
  const lease=engineExecutionLease(install,releaseId);
  if(!targetId)fail("No previous Engine deployment was recorded",409,"ENGINE_ROLLBACK_TARGET_MISSING");
  const checkpointId=String(attemptedReleaseId?lease.operationId:install.metadata?.appliedUpdate?.engineCheckpointId||"");
  if(!checkpointId)fail("The applied update has no direct Engine recovery checkpoint; reconcile the legacy installation first",409,"ENGINE_ROLLBACK_CHECKPOINT_MISSING");
  const checkpoint=await readEngineSetting(install,checkpointKey(checkpointId));
  if(checkpoint?.format!=="orbitfs-billing-engine-checkpoint-v1"||checkpoint.installationId!==String(install.installation_id)||checkpoint.releaseId!==releaseId||checkpoint.previousDeploymentId!==targetId||!checkpoint.previousEngine||!checkpoint.previousHost)fail("Engine rollback does not match the recorded installation and release checkpoint",409,"ENGINE_ROLLBACK_CHECKPOINT_MISMATCH");
  const host=await selectedEngineHostState(install,true),projectId=String(host?.projectId||"");
  if(projectId!==checkpoint.projectId)fail("Engine rollback project differs from its checkpoint",409,"ENGINE_PROJECT_MISMATCH");
  const currentId=String(host?.deploymentId||"");
  const production=await productionEngineDeployment(install,projectId);
  if(production.id!==currentId||currentId!==String(checkpoint.candidateDeploymentId||""))fail("Current Engine production does not match the recorded update; reconcile before rolling back",409,"ENGINE_ROLLBACK_TARGET_MISMATCH");
  const target=await verifyEngineDeployment(install,targetId,projectId);
  const hostUrl=await verifiedSelectedEngineHostUrl(install,host,projectId,String(production.project.name||""),currentId);
  if(!hostUrl)fail("Registered Engine domain could not be verified",409,"ENGINE_DOMAIN_UNVERIFIED");
  return {targetId,lease,checkpointId,checkpoint,host,projectId,currentId,target,hostUrl};
}
async function rollbackEngineUpdatePayload(install:any,previousDeploymentId:string|null,attemptedReleaseId?:string,prepared?:Awaited<ReturnType<typeof prepareEngineRollback>>){
  const {targetId,lease,checkpointId,checkpoint,host,projectId,currentId,target,hostUrl}=prepared||await prepareEngineRollback(install,previousDeploymentId,attemptedReleaseId);
  if((await productionEngineDeployment(install,projectId)).id!==currentId||String((await selectedEngineHostState(install,true))?.deploymentId||"")!==currentId)fail("Engine production or inventory changed after rollback preflight",409,"ENGINE_ROLLBACK_TARGET_MISMATCH");
  await requireSystem("rollback");
  await markUpdateMutation();
  await heartbeatExecutionLease(currentExecutionLease()!);
  await confirmProviderMutation(()=>vercelApi(String(install.auth_user_id),"/v9/projects/"+encodeURIComponent(projectId)+"/rollback/"+encodeURIComponent(targetId),{method:"POST",body:JSON.stringify({})}),()=>verifyPromotedEngine(install,projectId,targetId));
  await rebindSelectedEngineVercelAlias(install,host,targetId,projectId);
  await signedEngineHealth(install,hostUrl!,projectId);
  const restored={...checkpoint.previousEngine,deploymentId:targetId};
  await commitEngineInventory(install,currentId,{...checkpoint.previousHost,hostUrl,deploymentId:targetId,deploymentUrl:normalizedHttpsOrigin("https://"+String(target.url||"").replace(/^https?:\/\//,"")),state:"ready"},restored,checkpoint.components||[]);
  await writeEngineCheckpoint(install,checkpointId,{...checkpoint,phase:"rolled_back",rolledBackAt:new Date().toISOString(),rollbackOperationId:lease.operationId});
  return {deploymentId:targetId,hostUrl,state:"ready",componentVersions:restored.componentVersions||{},restoredVersion:restored.version};
}

async function previousDeployment(install:any):Promise<{vercel_deployment_id:string;deployment_url:string|null;release_version:string;release_id:string;created_at:string}>{const {data,error}=await licenseDb().from("orbitfs_installation_releases").select("vercel_deployment_id,deployment_url,release_version,release_id,created_at,action").eq("installation_id",install.id).eq("status","ready").eq("release_type","base").neq("action","update").not("vercel_deployment_id","is",null).order("created_at",{ascending:false}).limit(5);if(error)throw error;const previous=(data||[]).find((r:any)=>String(r.release_id||"")!==String(install.release_id||""));if(!previous)throw Object.assign(new Error("No previous successful Base deployment is available for rollback"),{status:409});if(!previous.vercel_deployment_id||!previous.release_id||!previous.release_version)throw Object.assign(new Error("Previous Base deployment record is incomplete and cannot be rolled back"),{status:409});return {vercel_deployment_id:String(previous.vercel_deployment_id),deployment_url:previous.deployment_url?String(previous.deployment_url):null,release_version:String(previous.release_version),release_id:String(previous.release_id),created_at:String(previous.created_at||"")}}

async function runBaseUpdateDeployment(install:any,release:any,requestedChannel:string,authorityLicenseId:string,progress?:OperationProgress){
  const currentReleaseId=String(install.release_id||"").trim(),currentVersion=String(install.release_version||"").trim();
  const projectId=String(install.vercel_project_id||"").trim(),previousDeploymentId=String(install.vercel_deployment_id||"").trim();
  if(!currentReleaseId||!currentVersion)fail("Install OrbitFS Base before running a Base update",409,"BASE_INSTALLATION_REQUIRED");
  if(!projectId||!previousDeploymentId)fail("The existing Base Vercel project/deployment identity is missing. Base update will not create a replacement project.",409,"BASE_PROJECT_NOT_FOUND");
  const comparison=compareOrbitReleaseVersions(String(release.version||""),currentVersion);
  if(comparison===null)fail("Base versions could not be compared safely",409,"BASE_VERSION_COMPARISON_FAILED");
  const versionComparison=comparison as number;
  if(versionComparison===0)fail("This Base version is already installed. Use Redeploy current Base instead.",409,"BASE_ALREADY_INSTALLED");
  if(versionComparison<0)fail("Base update cannot downgrade an installation. Use the explicit Base rollback route.",409,"BASE_DOWNGRADE_REQUIRES_ROLLBACK");

  const currentRelease=await exactRelease(currentReleaseId);
  if(String(currentRelease.release_type||"").toLowerCase()!=="base")fail("Installed release identity is not a Base release",409,"BASE_RELEASE_IDENTITY_INVALID");
  const target=await readBasePackage(release);
  const targetSchemaVersion=String((target.pkg as any).databaseSchemaVersion||(target.pkg as any).releaseInfo?.databaseSchemaVersion||"").trim();
  if(!targetSchemaVersion)fail("Target Base release does not declare a customer database schema version",422,"ARTIFACT_INVALID");

  let createdDeploymentId="";
  let migrations:any=null;
  await licenseDb().from("orbitfs_installations").update({state:"updating",last_error:null,updated_at:new Date().toISOString()}).eq("id",install.id);
  await event(install,"base.update.started","info",`Updating OrbitFS Base ${currentVersion} → ${release.version}`,{fromReleaseId:currentReleaseId,toReleaseId:String(release.id),projectId});

  try{
    await progress?.("validated",{fromReleaseId:currentReleaseId,toReleaseId:String(release.id),projectId,fromVersion:currentVersion,toVersion:String(release.version)});
    await progress?.("migrating",{fromVersion:currentVersion,toVersion:String(release.version)});
    migrations=await applyBaseDatabaseMigrations(install,currentRelease,release,target.pkg,target.files);
    const deploymentInstall={...install,schema_version:targetSchemaVersion};
    await configureVercel(deploymentInstall,String(release.version),undefined,requestedChannel,String(release.id),target.artifactSha256,String(target.pkg.sourceCommit||expectedSource(release)));

    const uploadedFiles=await uploadVercelDeploymentFiles(String(install.auth_user_id),baseVercelDeploymentFiles(target.files));
    const body:any={
      name:install.vercel_project_name||`orbitfs-${String(install.installation_id||"").slice(-8)}`.toLowerCase(),
      project:projectId,
      target:"production",
      files:uploadedFiles,
      projectSettings:resolveDeploymentSettings(target.files,target.pkg.projectSettings,"base"),
      meta:{orbitfsReleaseId:String(release.id),orbitfsVersion:String(release.version),orbitfsAction:"base_update",orbitfsChannel:requestedChannel,orbitfsSourceCommit:String(target.pkg.sourceCommit||expectedSource(release)),orbitfsInstallationRoute:"billing_store"}
    };
    await progress?.("deploying",{projectId,fileCount:target.files.length,databaseMigrations:migrations});
    await event(install,"base.update.deploying","info",`Deploying Base ${release.version} to the existing Vercel project`,{projectId,fileCount:target.files.length,databaseMigrations:migrations});
    await ensureStandardPanelProtection(install);
    const created=await vercelApi(String(install.auth_user_id),"/v13/deployments",{method:"POST",body:JSON.stringify(body)});
    if(!created?.id&&!created?.uid)fail("Vercel did not return a Base update deployment id",502);
    createdDeploymentId=String(created.id||created.uid);
    await licenseDb().from("orbitfs_installations").update({vercel_deployment_id:createdDeploymentId,state:"updating",last_error:null,updated_at:new Date().toISOString()}).eq("id",install.id);
    await progress?.("verifying",{projectId,deploymentId:createdDeploymentId});

    const ready=await waitForReady(install,createdDeploymentId,projectId,"base");
    if(String(ready?.readyState||ready?.state||"").toUpperCase()!=="READY")fail("Base update deployment did not become ready within the deployment window",504,"VERCEL_DEPLOY_FAILED",true);
    const deploymentUrl=ready?.url?`https://${String(ready.url).replace(/^https?:\/\//,"")}`:String(install.deployment_url||"");
    if(!deploymentUrl)fail("Vercel Base update did not return a deployment URL",502,"VERCEL_DEPLOY_FAILED",true);

    const selectedBaseAlias=await ensureSelectedBaseVercelAliasOnDeployment(install,createdDeploymentId);
    const productionUrl=selectedBaseAlias?`https://${selectedBaseAlias}`:await resolveProductionUrl(install,ready);
    const settings=await billingOrbitfsConfig();
    if(productionUrl&&!await checkPublicPanelHealth(productionUrl,settings.health_path||"/api/health")){
      await event(install,"base.update.public_health","warning","Production domain is not publicly healthy; check Vercel protection and application health",{productionUrl});
    }

    await configureVercel(deploymentInstall,String(release.version),productionUrl||undefined,requestedChannel,String(release.id),target.artifactSha256,String(target.pkg.sourceCommit||expectedSource(release)));
    const completedAt=new Date().toISOString();
    const metadata={...(install.metadata&&typeof install.metadata==="object"?install.metadata:{}),baseUpdater:{installationId:String(install.installation_id),baseProjectId:String(install.vercel_project_id||""),status:"installed",registeredAt:completedAt,releaseId:String(release.id),baseVersion:String(release.version),patchChain:[]},lastBaseUpdate:{fromVersion:currentVersion,toVersion:String(release.version),fromReleaseId:currentReleaseId,toReleaseId:String(release.id),databaseMigrations:migrations,completedAt}};
    const patch:any={
      metadata,
      schema_version:targetSchemaVersion,
      release_channel:requestedChannel,
      vercel_deployment_id:createdDeploymentId,
      deployment_url:deploymentUrl,
      production_url:productionUrl,
      health_status:"unknown",
      release_version:String(release.version),
      release_id:String(release.id),
      release_sha256:target.artifactSha256,
      release_source_commit:String(target.pkg.sourceCommit||expectedSource(release)||"")||null,
      previous_release_version:currentVersion,
      last_deployment_at:completedAt,
      last_error:null,
      state:"ready"
    };
    const {data,error}=await licenseDb().from("orbitfs_installations").update(patch).eq("id",install.id).select().single();
    if(error)throw error;
    const history=await licenseDb().from("orbitfs_installation_releases").insert({
      installation_id:install.id,
      auth_user_id:install.auth_user_id,
      release_version:String(release.version),
      release_id:String(release.id),
      release_sha256:target.artifactSha256,
      source_commit:String(target.pkg.sourceCommit||expectedSource(release)||"")||null,
      vercel_deployment_id:createdDeploymentId,
      panel_deployment_id:createdDeploymentId,
      deployment_url:deploymentUrl,
      action:"base_update",
      release_type:"base",
      components:["base"],
      status:"ready",
      ready_at:completedAt
    });
    if(history.error)throw history.error;
    const customerResult=await licenseDb().from("customers").select("id,auth_user_id,user_id,customer_number,name,email").or(billingCustomerUserFilter(String(install.auth_user_id))).limit(1).maybeSingle();
    const customer=customerResult.data||null;
    await masterExecuteDeployment({action:"base_update",phase:"completed",releaseId:String(release.id),installationId:install.installation_id,userRef:install.auth_user_id,licenseId:authorityLicenseId,channel:requestedChannel,productVersion:String(release.version),previousVersion:currentVersion,deploymentId:createdDeploymentId,deploymentUrl,projectId,projectName:install.vercel_project_name,componentState:{base:{version:String(release.version),status:"installed"}},components:{base:{version:String(release.version),status:"installed"}},customerIdentity:{customerId:customer?.id||null,customerNumber:customer?.customer_number||null,customerName:customer?.name||null,customerEmail:customer?.email||null,installationId:install.installation_id}});
    await event(data,"base.update.completed","ok",`OrbitFS Base updated from ${currentVersion} to ${release.version}`,{releaseId:String(release.id),deploymentId:createdDeploymentId,projectId,databaseMigrations:migrations});
    return data;
  }catch(error:any){
    const message=errorMessage(error,"Base update failed");
    const recovery:any={databaseMigrations:migrations?"forward migrations retained":"not started",freshDeploymentRestore:false,environmentRestored:false};
    let restoredDeploymentId=previousDeploymentId;
    let restoredDeploymentUrl=String(install.production_url||install.deployment_url||"");
    try{
      const previousPackage=await readBasePackage(currentRelease);
      await configureVercel(install,currentVersion,restoredDeploymentUrl||undefined,requestedChannel,currentReleaseId,previousPackage.artifactSha256,String(previousPackage.pkg.sourceCommit||expectedSource(currentRelease)));
      recovery.environmentRestored=true;
      const recoveryDeploymentFiles=baseVercelDeploymentFiles(previousPackage.files);
      const uploadedFiles=await uploadVercelDeploymentFiles(String(install.auth_user_id),recoveryDeploymentFiles);
      const recoveryBody:any={
        name:install.vercel_project_name||`orbitfs-${String(install.installation_id||"").slice(-8)}`.toLowerCase(),
        project:projectId,
        target:"production",
        files:uploadedFiles,
        projectSettings:resolveDeploymentSettings(previousPackage.files,previousPackage.pkg.projectSettings,"base"),
        meta:{orbitfsReleaseId:currentReleaseId,orbitfsVersion:currentVersion,orbitfsAction:"base_update_recovery",orbitfsChannel:requestedChannel,orbitfsSourceCommit:String(previousPackage.pkg.sourceCommit||expectedSource(currentRelease)),orbitfsInstallationRoute:"billing_store"}
      };
      const restored=await vercelApi(String(install.auth_user_id),"/v13/deployments",{method:"POST",body:JSON.stringify(recoveryBody)});
      if(!restored?.id&&!restored?.uid)fail("Vercel did not return a Base recovery deployment id",502);
      restoredDeploymentId=String(restored.id||restored.uid);
      const restoredReady=await waitForReady(install,restoredDeploymentId,projectId,"base");
      if(String(restoredReady?.readyState||restoredReady?.state||"").toUpperCase()!=="READY")fail("Base recovery deployment did not become ready",502);
      restoredDeploymentUrl=restoredReady?.url?`https://${String(restoredReady.url).replace(/^https?:\/\//,"")}`:restoredDeploymentUrl;
      await configureVercel(install,currentVersion,restoredDeploymentUrl||undefined,requestedChannel,currentReleaseId,previousPackage.artifactSha256,String(previousPackage.pkg.sourceCommit||expectedSource(currentRelease)));
      recovery.freshDeploymentRestore=true;
      recovery.restoredDeploymentId=restoredDeploymentId;
    }catch(restoreError:any){
      recovery.restoreError=errorMessage(restoreError,"Base recovery deployment failed");
    }
    const recoveryReady=recovery.freshDeploymentRestore===true;
    await Promise.allSettled([
      licenseDb().from("orbitfs_installations").update({vercel_deployment_id:restoredDeploymentId||null,deployment_url:restoredDeploymentUrl||install.deployment_url||null,state:recoveryReady?"ready":"failed",last_error:message,updated_at:new Date().toISOString()}).eq("id",install.id),
      masterExecuteDeployment({action:"base_update",phase:"failed",releaseId:String(release.id),installationId:install.installation_id,userRef:install.auth_user_id,licenseId:authorityLicenseId,channel:requestedChannel,productVersion:String(release.version),previousVersion:currentVersion,projectId,projectName:install.vercel_project_name,error:message}),
      event(install,"base.update.failed",recoveryReady?"warning":"error",message,{fromVersion:currentVersion,toVersion:String(release.version),projectId,recovery})
    ]);
    throw Object.assign(error instanceof Error?error:new Error(message),{orbitfsFailureReported:true,recovery});
  }
}

async function reportDeploymentFailure(install:any,input:{action:DeployAction;releaseId:string;licenseId:string;channel:string;productVersion?:string},error:unknown){
  const lease=currentExecutionLease();
  const incident=createDeploymentIncident({operationId:lease?.operationId,action:input.action,state:lease?.stage,error});
  const message=`${incident.errorId}: ${incident.title}. ${incident.guidance}`;
  await Promise.allSettled([
    masterExecuteDeployment({action:input.action,phase:"failed",releaseId:input.releaseId,installationId:install.installation_id,userRef:install.auth_user_id,licenseId:input.licenseId,channel:input.channel,productVersion:input.productVersion,previousVersion:install.release_version||null,projectId:install.vercel_project_id||null,projectName:install.vercel_project_name||null,error:errorMessage(error,"Deployment failed"),errorCode:incident.originalCode,httpStatus:incident.httpStatus}),
    // Update execution is separate from Base installation health. A rejected
    // or failed Update must never overwrite an otherwise valid Base install
    // as failed; Update state is reported through deployment authority + events.
    ...(input.action==="update"||currentExecutionLease()?.providerMutationAttempted===false?[]:[
      licenseDb().from("orbitfs_installations").update({state:"failed",last_error:message}).eq("id",install.id)
    ]),
    event(install,input.action==="base_update"?"base.update.failed":input.action==="update"?"update.failed":input.action==="rollback"?"deployment.rollback.failed":"deployment.failed","error",message,{action:input.action,releaseId:input.releaseId})
  ]);
}

export async function rollbackCustomerUpdate(install:any,reason:string){
  const rollbackReason=String(reason||"").trim();
  if(!rollbackReason)fail("A rollback reason is required",400);
  await requireSystem("rollback");
  const applied=install?.metadata?.appliedUpdate&&typeof install.metadata.appliedUpdate==="object"?install.metadata.appliedUpdate:null;
  const releaseId=String(applied?.releaseId||"").trim(),releaseVersion=String(applied?.version||"").trim();
  if(!releaseId||!releaseVersion)fail("No applied Update release is available to roll back",409);
  const components:string[]=[...new Set<string>((Array.isArray(applied?.components)?applied.components:[]).map((value:any)=>String(value||"").trim().toLowerCase()).filter(Boolean))];
  if(!components.length)fail("Applied Update component history is incomplete",409);
  const channel=String(applied?.channel||install.release_channel||"stable").trim().toLowerCase();
  const bindingResult=await licenseDb().from("license_bindings").select("license_id").eq("id",String(install.license_binding_id||"")).eq("auth_user_id",String(install.auth_user_id||"")).is("archived_at",null).maybeSingle();
  if(bindingResult.error)throw bindingResult.error;
  const authorityLicenseId=String(bindingResult.data?.license_id||"").trim();
  if(!authorityLicenseId)fail("This installation is not linked to an authoritative Billing licence",409,"LICENSE_BINDING_REQUIRED");
  const wantsPanel=components.includes("base"),wantsEngine=components.some((component:string)=>component!=="base");
  const activeBasePatchChain=Array.isArray(install.metadata?.baseUpdater?.patchChain)?install.metadata.baseUpdater.patchChain:[];
  if(wantsPanel&&String(activeBasePatchChain.at(-1)?.releaseId||"")!==releaseId)
    fail("Base patch rollback history does not match the latest applied Update",409,"BASE_UPDATE_ROLLBACK_CHAIN_MISMATCH");
  const authorizationInput={action:"rollback",rollbackScope:"update",releaseId,installationId:install.installation_id,userRef:install.auth_user_id,licenseId:authorityLicenseId,channel,productVersion:String(install.release_version||""),previousVersion:releaseVersion,projectId:install.vercel_project_id,components};
  await claimExecutionLease(authorizationInput);
  const authorization=await masterExecuteDeployment({...authorizationInput,updaterProtocol:ORBITFS_UPDATER_PROTOCOL,providerTargetReceiptVersion:1,installedInventory:await verifiedInstalledInventory(install)});
  const authorized=[...(authorization.componentPlan?.executionComponents||[])].sort();
  if(JSON.stringify(authorized)!==JSON.stringify([...components].sort()))fail("Rollback must match the exact applied component scope",409,"UPDATE_ROLLBACK_SCOPE_MISMATCH");
  // Validate every rollback target, checkpoint and version before touching either provider project.
  const baseRollbackId=wantsPanel?String(applied?.basePreviousDeploymentId||""):null;
  const baseCurrentId=wantsPanel?String(applied?.basePatchDeploymentId||""):null;
  if(wantsPanel){
    if(!install.vercel_project_id||!baseRollbackId||!baseCurrentId||baseCurrentId!==String(install.vercel_deployment_id||"")||baseCurrentId===baseRollbackId)fail("The exact applied Base and its predecessor must be recorded",409,"BASE_PATCH_ROLLBACK_TARGET_INVALID");
    await verifyBasePatchDeployment(install,String(install.vercel_project_id),baseRollbackId!);
    if(await basePatchProduction(install,String(install.vercel_project_id))!==baseCurrentId)fail("Base production changed before rollback",409,"BASE_PATCH_PRODUCTION_CHANGED");
  }
  const preparedEngineRollback=wantsEngine?await prepareEngineRollback(install,String(applied?.enginePreviousDeploymentId||"")||null):undefined;
  const restoreVersions=Object.fromEntries(components.map(component=>[component,String(component==="base"?(activeBasePatchChain.at(-2)?.version||install.release_version||""):(preparedEngineRollback?.checkpoint.previousEngine.componentVersions?.[component]||""))]));
  if(Object.values(restoreVersions).some(version=>compareOrbitReleaseVersions(version,version)===null))fail("The exact predecessor component versions must be recorded before rollback",409,"UPDATE_ROLLBACK_VERSION_UNVERIFIED");
  const pinnedVersions=authorization.componentPlan?.targetComponentVersions;
  if(pinnedVersions&&(Object.keys(pinnedVersions).length!==components.length||components.some(component=>pinnedVersions[component]!==restoreVersions[component])))fail("Rollback versions do not match License Manager predecessor authority",409,"UPDATE_ROLLBACK_VERSION_UNVERIFIED");
  const pinnedTargets=authorization.componentPlan?.rollbackTargetSnapshot;
  if(pinnedTargets&&((wantsPanel&&(pinnedTargets.base?.projectId!==String(install.vercel_project_id)||pinnedTargets.base?.deploymentId!==baseRollbackId))||(wantsEngine&&(pinnedTargets.engine?.projectId!==preparedEngineRollback?.projectId||pinnedTargets.engine?.deploymentId!==preparedEngineRollback?.targetId))))fail("Rollback provider targets do not match License Manager predecessor authority",409,"UPDATE_ROLLBACK_PREDECESSOR_MISMATCH");
  await event(install,"update.rollback.started","info",`Rolling back OrbitFS Update ${releaseVersion}`,{releaseId,components,reason:rollbackReason});
  let engineResult:any=null,panelResult:any=null;
  let rollbackCommitAttempted=false;
  try{
    if(wantsEngine){
      const previousEngineDeploymentId=String(applied?.enginePreviousDeploymentId||"").trim()||null;
      engineResult=await rollbackEngineUpdatePayload(install,previousEngineDeploymentId,undefined,preparedEngineRollback);
    }
    if(wantsPanel){
      if(!install.vercel_project_id)fail("Customer Vercel project is unavailable for Base patch rollback",409);
      const previousDeploymentId=String(applied?.basePreviousDeploymentId||"").trim();
      if(!previousDeploymentId)fail("No previous Base deployment was recorded for this Update",409,"UPDATE_BASE_ROLLBACK_TARGET_MISSING");
      const expectedCurrentId=String(applied?.basePatchDeploymentId||"");
      if(expectedCurrentId!==String(install.vercel_deployment_id||""))fail("Applied Base patch does not match the registered deployment",409,"BASE_PATCH_ROLLBACK_TARGET_INVALID");
      const restored=await restoreBasePatchDeployment(install,expectedCurrentId,previousDeploymentId);
      const restoredUrl=await resolveProductionUrl(install,restored);
      panelResult={vercel_deployment_id:previousDeploymentId,deployment_url:restoredUrl||(restored?.url?"https://"+String(restored.url).replace(/^https?:\/\//,""):install.deployment_url||null)};
    }
    const completedAt=new Date().toISOString();
    if(wantsEngine&&components.some(component=>component!=="base"&&engineResult?.componentVersions?.[component]!==restoreVersions[component]))fail("Restored Engine inventory differs from its preflight",409,"UPDATE_ROLLBACK_VERSION_UNVERIFIED");
    const restoredComponentState=Object.fromEntries(components.map(component=>[component,{version:restoreVersions[component],status:"installed"}]));
    const rolledBackUpdate={...applied,receiptRecoveryVersion:1,rollbackOperationId:currentExecutionLease()?.operationId||null,restoredComponentVersions:Object.fromEntries(Object.entries(restoredComponentState).map(([component,value])=>[component,value.version])),rolledBackAt:completedAt,rollbackReason,restoredEngineDeploymentId:engineResult?.deploymentId||null,restoredBaseDeploymentId:panelResult?.vercel_deployment_id||null,databaseMigrations:"retained-forward-compatible"};
    const metadata={
      ...(install.metadata&&typeof install.metadata==="object"?install.metadata:{}),
      appliedUpdate:null,
      rolledBackUpdate,
      ...(wantsPanel?{baseUpdater:{
        ...((install.metadata?.baseUpdater&&typeof install.metadata.baseUpdater==="object")?install.metadata.baseUpdater:{}),
        patchChain:activeBasePatchChain.slice(0,-1),
        lastUpdatedAt:completedAt,
        lastUpdateReleaseId:activeBasePatchChain.at(-2)?.releaseId||null,
        lastUpdateVersion:activeBasePatchChain.at(-2)?.version||null
      }}:{}),
      ...(engineResult?{updaterConnection:{
        ...((install.metadata?.updaterConnection&&typeof install.metadata.updaterConnection==="object")?install.metadata.updaterConnection:{}),
        linked:true,
        engineDeploymentId:engineResult.deploymentId||null,
        engineHostUrl:engineResult.hostUrl||install.metadata?.updaterConnection?.engineHostUrl||null,
        updatedAt:completedAt
      }}:{})
    };
    const patch:any={metadata,last_deployment_at:completedAt,last_error:null,state:"ready"};
    if(panelResult){patch.vercel_deployment_id=panelResult.vercel_deployment_id;patch.deployment_url=panelResult.deployment_url||install.deployment_url;}
    rollbackCommitAttempted=true;
    const {data,error}=await licenseDb().from("orbitfs_installations").update(patch).eq("id",install.id).select().single();
    if(error)throw error;
    const history=await licenseDb().from("orbitfs_installation_releases").insert({id:currentExecutionLease()!.operationId,installation_id:install.id,auth_user_id:install.auth_user_id,release_version:releaseVersion,release_id:releaseId,release_sha256:String(applied?.sha256||"")||null,source_commit:String(applied?.sourceCommit||"")||null,vercel_deployment_id:panelResult?.vercel_deployment_id||engineResult?.deploymentId||null,panel_deployment_id:panelResult?.vercel_deployment_id||null,engine_deployment_id:engineResult?.deploymentId||null,deployment_url:panelResult?.deployment_url||engineResult?.hostUrl||null,action:"rollback",release_type:"update",components,status:"ready",ready_at:completedAt});
    if(history.error)throw history.error;
    await masterExecuteDeployment({action:"rollback",rollbackScope:"update",phase:"completed",releaseId,installationId:install.installation_id,userRef:install.auth_user_id,licenseId:authorityLicenseId,channel,productVersion:String(install.release_version||""),previousVersion:releaseVersion,deploymentId:panelResult?.vercel_deployment_id||engineResult?.deploymentId||null,deploymentUrl:panelResult?.deployment_url||engineResult?.hostUrl||null,projectId:panelResult?install.vercel_project_id:install.metadata?.updaterConnection?.engineProjectId,projectName:panelResult?install.vercel_project_name:install.metadata?.updaterConnection?.engineProjectName,componentState:restoredComponentState,components:restoredComponentState,providerTargets:{...(panelResult?{base:{projectId:String(install.vercel_project_id),deploymentId:panelResult.vercel_deployment_id}}:{}),...(engineResult?{engine:{projectId:String(install.metadata?.updaterConnection?.engineProjectId),deploymentId:engineResult.deploymentId}}:{})}});
    await event(data,"update.rollback.completed","ok",`OrbitFS Update ${releaseVersion} rolled back`,{releaseId,components,reason:rollbackReason,engine:engineResult,panel:panelResult,databaseMigrations:"retained-forward-compatible"});
    return data;
  }catch(error){
    if(rollbackCommitAttempted)throw Object.assign(error instanceof Error?error:new Error(errorMessage(error,"Update rollback receipt failed")),{completionReconciliationRequired:true,updateRecovery:{reconciliationRequired:true,reason:"Rollback commit was attempted; reconcile the exact installed state and completion receipt"}});
    const message=error instanceof Error?error.message:String(error||"Update rollback failed");
    await Promise.allSettled([
      masterExecuteDeployment({action:"rollback",rollbackScope:"update",phase:"failed",releaseId,installationId:install.installation_id,userRef:install.auth_user_id,licenseId:authorityLicenseId,channel,productVersion:String(install.release_version||""),previousVersion:releaseVersion,components,error:message}),
      // A failed Update rollback must not overwrite the independently verified Base state.
      event(install,"update.rollback.failed","error",message,{releaseId,components,reason:rollbackReason,engine:engineResult,panel:panelResult})
    ]);
    throw error;
  }
}

type OperationProgress=(state:"validated"|"deploying"|"migrating"|"verifying"|"promoting",detail?:Record<string,unknown>)=>Promise<void>;

export async function runCustomerDeployer(install:any,action:DeployAction,version?:string,channel?:string,releaseId?:string,reason?:string,progress?:OperationProgress){
  const requestedChannel=String(channel||install.release_channel||"stable").trim().toLowerCase();
  if(!/^[a-z0-9][a-z0-9_-]{0,31}$/.test(requestedChannel))fail("Invalid release channel",400);
  const allowedChannels=await customerReleaseChannels(String(install.auth_user_id),install.license_binding_id||null);
  if(!allowedChannels.includes(requestedChannel))fail(`Release channel "${requestedChannel}" is not available for this installation's licence`,403);
  await requireSystem(action==="rollback"?"rollback":action==="base_update"?"base_update":action==="update"?"update":"deploy");
  const bindingResult=await licenseDb().from("license_bindings").select("license_id").eq("id",String(install.license_binding_id||"")).eq("auth_user_id",String(install.auth_user_id||"")).is("archived_at",null).maybeSingle();
  if(bindingResult.error)throw bindingResult.error;
  const authorityLicenseId=String(bindingResult.data?.license_id||"").trim();
  if(!authorityLicenseId)fail("This installation is not linked to an authoritative Billing licence",409,"LICENSE_BINDING_REQUIRED");

  // Full Base recovery must never bypass the System Updater or discard a
  // successfully installed patch. Force reinstall is a separate lifecycle.
  if(action==="redeploy"||action==="rollback"){
    const patchChain=install.metadata?.baseUpdater?.patchChain;
    if((Array.isArray(patchChain)&&patchChain.length>0)||(patchChain!=null&&!Array.isArray(patchChain))||install.metadata?.appliedUpdate?.components?.includes?.("base"))fail("Recover the installed Base patch through System Updater before attempting full Base recovery.",409,"BASE_PATCH_RECOVERY_REQUIRED");
    if(action==="redeploy"&&(!install.vercel_project_id||!install.release_id||!install.release_version||!install.release_sha256||(releaseId&&releaseId!==String(install.release_id))||(version&&version!==String(install.release_version))))fail("Redeploy must use the exact recorded installed Base baseline; use System Updater for changes.",409,"BASE_REDEPLOY_RELEASE_MISMATCH");
  }
  let rollbackTarget:any=null;
  let rollbackReason="";
  if(action==="rollback"){
    rollbackReason=String(reason||"").trim();
    if(!rollbackReason)fail("A rollback reason is required",400);
    const previous=await previousDeployment(install);
    const rolledBackReleaseId=String(install.release_id||"").trim();
    const rolledBackVersion=String(install.release_version||"").trim();
    if(!rolledBackReleaseId||!rolledBackVersion)fail("Current Base release metadata is incomplete and cannot be recorded as rolled back",409);
    if(install.release_channel&&String(install.release_channel)!==requestedChannel)fail("Installation release channel does not match the requested rollback channel",409);
    rollbackTarget=await exactRelease(previous.release_id,install);
    if(String(rollbackTarget.release_type||"").toLowerCase()!=="base")fail("Rollback target is not a Base release",409);
    if(String(rollbackTarget.review_status||"").toLowerCase()!=="approved"||!String(rollbackTarget.checksum||rollbackTarget.sha256||"").trim())fail("Previous Base release is not a verified rollback artifact",409);
    await event(install,"deployment.rollback.started","info",`Restoring Base ${previous.release_version} as a fresh deployment`,{reason:rollbackReason,targetReleaseId:previous.release_id,previousDeploymentId:previous.vercel_deployment_id});
  }

  // Redeploy is a recovery of the exact installed baseline, not an upgrade.
  // Rollback is the only Base action allowed to restore a different approved historical artifact.
  const effectiveReleaseId=action==="deploy"?resolveInitializedBaseRelease(install,releaseId,version,requestedChannel):action==="redeploy"?String(install.release_id||""):releaseId;
  const effectiveVersion=action==="redeploy"?String(install.release_version||""):version;
  const release=rollbackTarget||await publishedRelease(effectiveVersion,action,requestedChannel,effectiveReleaseId,install);
  if(action==="redeploy"&&(String(release.id)!==String(install.release_id)||String(release.version)!==String(install.release_version)||String(release.checksum||release.sha256||"").toLowerCase()!==String(install.release_sha256||"").toLowerCase()))fail("Redeploy artifact differs from the exact installed Base baseline.",409,"BASE_REDEPLOY_RELEASE_MISMATCH");
  if(action==="deploy"){
    assertInitialBaseDeployment(install);
    assertInitializedBaseArtifact(install,release);
    // Never create a duplicate production deployment while an earlier attempt
    // is still running. A failed build may be retried in the existing project.
    if(install.vercel_deployment_id){
      const prior=await vercelApi(install.auth_user_id,`/v13/deployments/${encodeURIComponent(String(install.vercel_deployment_id))}`);
      const priorState=String(prior?.readyState||prior?.state||"").toUpperCase();
      if(priorState==="READY")fail("The existing deployment is already ready. Refresh installation status instead of retrying.",409,"BASE_DEPLOYMENT_ALREADY_READY");
      if(!["ERROR","CANCELED","CANCELLED"].includes(priorState))fail("The existing deployment has not reached a failed terminal state. Refresh its status before retrying.",409,"BASE_DEPLOYMENT_NOT_TERMINAL",true);
      if(String(prior?.id||prior?.uid||"")!==String(install.vercel_deployment_id)||!install.vercel_project_id||String(prior?.projectId||"")!==String(install.vercel_project_id))fail("The previous deployment does not belong to this installation's project.",409,"BASE_PROJECT_MISMATCH");
    }
  }
  // Authorization must succeed before touching the customer's deployment.
  // Persist the authoritative rejection code so a refresh explains the failed
  // preflight instead of leaving an ambiguous, apparently running Update.
  let deploymentAuthorization:MasterDeploymentResult|null=null;
  try{
    const authorizationInput={action,releaseId:release.id,installationId:install.installation_id,userRef:install.auth_user_id,licenseId:authorityLicenseId,channel:requestedChannel,productVersion:String(release.version),previousVersion:install.release_version||null,projectId:install.vercel_project_id||null,projectName:install.vercel_project_name||null};
    await claimExecutionLease(authorizationInput);
    deploymentAuthorization=await masterExecuteDeployment({...authorizationInput,...(action==="update"?{updaterProtocol:ORBITFS_UPDATER_PROTOCOL,providerTargetReceiptVersion:1,installedInventory:await verifiedInstalledInventory(install)}:{})});
  }catch(error:any){
    const code=String(error?.code||"LICENSE_MANAGER_AUTHORIZATION_FAILED").trim();
    const message=errorMessage(error,"License Manager declined deployment authorization");
    const eventType=action==="update"?"update.authorization.failed":action==="base_update"?"base.update.authorization.failed":"deployment.authorization.failed";
    // An authorization rejection is not a failed deployment. Keep the
    // installed version and state intact and preserve the authority's code.
    try{
      await event(install,eventType,"error",`License Manager authorization rejected: ${message} [${code}]`,
        {action,releaseId:String(release.id),releaseVersion:String(release.version),code,httpStatus:Number(error?.status)||null});
    }catch(eventError){console.error("Could not record License Manager authorization rejection",eventError)}
    throw error;
  }
  if(action!=="base_update")await progress?.("validated",{releaseId:String(release.id),releaseVersion:String(release.version),projectId:install.vercel_project_id||null});
  let baseCommitAttempted=false;
  try{
  if(action==="base_update")return await runBaseUpdateDeployment(install,release,requestedChannel,authorityLicenseId,progress);
  if(action==="update"){
    const parsed=await readArtifact(release);
    if((parsed.root as any).format!=="orbitfs-update-bundle-v3")fail("Published Update release is not an OrbitFS Update Bundle v3",422);
    const bundle=parsed.root as UpdateBundle;
    if(String(deploymentAuthorization?.release?.artifactSha256||"").toLowerCase()!==parsed.artifactSha256.toLowerCase())fail("The downloaded artifact differs from the exact authorized release checksum",409,"UPDATE_AUTHORITY_CHECKSUM_MISMATCH");
    const allowedUpdateComponents=new Set(["base","engine-shared","apex","mcp","studio"]);
    const normalizeComponent=(value:unknown)=>{
      const component=String(value||"").trim().toLowerCase();
      return component==="orbitfs_base"||component==="core"?"base":component==="orbitfs_mcp"?"mcp":component==="orbitfs_apex"?"apex":component==="orbitfs_studio"?"studio":component;
    };
    const bundleComponents=[...new Set(bundle.components.map(normalizeComponent).filter(Boolean))];
    if(!bundleComponents.length||bundleComponents.some(value=>!allowedUpdateComponents.has(value)))fail("Update Bundle contains an unsupported deployment target",422,"UPDATE_SCOPE_INVALID");
    const legacyEngineOnlyScope=bundle.updateScope==="engine-components-only-v1";
    const updaterScope=bundle.updateScope==="deployed-system-v2"||bundle.updateScope==="deployed-system-v1"||legacyEngineOnlyScope;
    if(!updaterScope)fail("Update Bundle scope does not match its deployed-system targets",422,"UPDATE_SCOPE_INVALID");
    const legacyExecutor=bundle.executor==="orbitfs-base-inner-deployer-v1";
    if(bundle.executor!=="orbitfs-updater-v2"&&!legacyExecutor)fail("Update Bundle is not assigned to the OrbitFS Updater",422,"UPDATE_EXECUTOR_INVALID");
    if(!legacyExecutor){
      const requiredUpdaterProtocol=Number(bundle.minimumUpdaterProtocol||0);
      if(!Number.isInteger(requiredUpdaterProtocol)||requiredUpdaterProtocol<1)fail("Update Bundle is missing a valid minimum Updater protocol",422,"UPDATE_UPDATER_PROTOCOL_INVALID");
      if(requiredUpdaterProtocol>ORBITFS_UPDATER_PROTOCOL)fail(`Update ${release.version} requires Updater protocol ${requiredUpdaterProtocol}, but this Updater provides protocol ${ORBITFS_UPDATER_PROTOCOL}.`,409,"UPDATE_UPDATER_PROTOCOL_UNSUPPORTED");
    }
    if(bundle.baseBaseline!==undefined&&bundle.baseBaseline!==null)fail("Update Bundle contains unsupported Base baseline data",422,"UPDATE_SCOPE_INVALID");

    const releaseComponents=(Array.isArray(release?.manifest?.components)?release.manifest.components:[]).map(normalizeComponent).filter(Boolean).sort();
    if(releaseComponents.length&&(releaseComponents.some((value:string)=>!allowedUpdateComponents.has(value))||releaseComponents.join(",")!==bundleComponents.slice().sort().join(",")))fail("Update Bundle targets do not match License Manager targets",422,"UPDATE_SCOPE_INVALID");

    const authoritativeComponents:string[]=Array.isArray(deploymentAuthorization?.componentPlan?.executionComponents)
      ?deploymentAuthorization.componentPlan.executionComponents.map(normalizeComponent).filter(Boolean)
      :[];
    if(authoritativeComponents.some(value=>!allowedUpdateComponents.has(value)))fail("License Manager returned an unsupported Update target",502,"UPDATE_AUTHORITY_SCOPE_INVALID");
    // Licensing authority supplies the maximum permitted targets; it does not
    // assert that Shared Engine has been installed by the Base Inner Deployer.
    // A Base-only installation must be able to apply the Base portion of a
    // combined Update Bundle without trying to provision an absent Engine.
    const engineTargetsAuthorized=authoritativeComponents.some(component=>component!=="base");
    const installedEngineState=engineTargetsAuthorized?await selectedEngineHostState(install):null;
    const engineObservation=selectApplicableUpdateTargets(
      authoritativeComponents,bundleComponents,installedEngineState,install.metadata?.updaterConnection
    );
    const installedAddons=engineObservation.engineInstalled&&authoritativeComponents.some(component=>["mcp","apex","studio"].includes(component))
      ?await selectedInstalledAddons(install):[];
    const selectedTargets=selectApplicableUpdateTargets(
      authoritativeComponents,
      bundleComponents,
      installedEngineState,
      install.metadata?.updaterConnection,
      installedAddons
    );
    const components:string[]=selectedTargets.components;
    if(JSON.stringify([...components].sort())!==JSON.stringify([...authoritativeComponents].sort()))fail("Installed component state changed after authorization; reconcile before applying this update",409,"UPDATE_INVENTORY_CHANGED");
    const skippedComponents=bundleComponents.filter(component=>!components.includes(component));
    const pinnedVersions=deploymentAuthorization?.componentPlan?.targetComponentVersions;
    if(pinnedVersions&&(Object.keys(pinnedVersions).length!==components.length||components.some(component=>typeof bundle.componentVersions?.[component]!=="string"||pinnedVersions[component]!==bundle.componentVersions[component])))fail("Update component versions differ from the exact authority snapshot",409,"UPDATE_AUTHORITY_VERSION_MISMATCH");
    const pinnedInventory=deploymentAuthorization?.componentPlan?.installedInventorySnapshot;
    const verified=await verifiedInstalledInventory(install);
    if(pinnedInventory){
      const canonical=(value:any)=>JSON.stringify(Object.entries({...value,addons:[...(value.addons||[])].sort(),...(value.componentVersions?{componentVersions:Object.entries(value.componentVersions).sort(([a],[b])=>a.localeCompare(b))}:{})}).sort(([a],[b])=>a.localeCompare(b)));
      // Older authority servers do not yet echo the version inventory.
      const observed=pinnedInventory.componentVersions?verified:Object.fromEntries(Object.entries(verified).filter(([key])=>key!=="componentVersions"));
      if(canonical(pinnedInventory)!==canonical(observed))fail("Installed provider inventory differs from the exact authority snapshot",409,"UPDATE_INVENTORY_CHANGED");
    }
    for(const component of components){
      const previous=verified.componentVersions[component],next=bundle.componentVersions?.[component];
      if(!previous||compareOrbitReleaseVersions(previous,previous)===null)fail("Installed component version is unavailable: "+component,409,"INSTALLED_COMPONENT_VERSION_REQUIRED");
      const comparison=compareOrbitReleaseVersions(next,previous);
      if(comparison===null)fail("Approved component version is invalid: "+component,422,"UPDATE_COMPONENT_VERSION_REQUIRED");
      if(comparison!==null&&comparison<0)fail("Forward Updates cannot downgrade "+component+" from "+previous+" to "+next,409,"UPDATE_COMPONENT_DOWNGRADE_FORBIDDEN");
    }
    const compatibilityChannel=String(bundle.baseCompatibilityChannel||"").trim().toLowerCase();
    if(compatibilityChannel){
      const installedBaseRelease=await exactRelease(String(install.release_id||""));
      if(String(installedBaseRelease.channel||"").toLowerCase()!==compatibilityChannel)fail("Installed Base release is not in the required compatibility channel",409,"BASE_COMPATIBILITY_CHANNEL_MISMATCH");
    }
    if(deploymentAuthorization?.notApplicable===true||!components.length){
      await event(install,"update.skipped","ok",`OrbitFS Update ${release.version} has no applicable targets for this installation`,{releaseId:release.id,releaseComponents:bundleComponents,skippedComponents,componentPlan:deploymentAuthorization?.componentPlan||null});
      return {...install,updateSkipped:true,updateVersion:String(release.version),skippedComponents};
    }

    const installedBase=String(install.release_version||"").trim();
    if(!installedBase)fail("Deploy OrbitFS Base before applying an Update release",409,"BASE_INSTALLATION_REQUIRED");
    if(!install.vercel_project_id)fail("The existing OrbitFS Base Vercel project is unavailable for this Update",409,"BASE_PROJECT_NOT_FOUND");
    const requiredBase=String(release.manifest?.operatorMinimumBaseVersion||"").trim();
    const baseComparison=requiredBase?compareOrbitReleaseVersions(installedBase,requiredBase):0;
    if(requiredBase&&(baseComparison===null||baseComparison<0))fail(`Update ${release.version} requires Base ${requiredBase} or newer; this installation is Base ${installedBase}.`,409,"BASE_VERSION_TOO_OLD");

    const panel=bundle.payloads?.panel??null;
    const engine=bundle.payloads?.engine??null;
    const appliesBase=components.includes("base");
    const engineComponents=components.filter(component=>component!=="base");
    const appliesEngine=engineComponents.length>0;
    if(appliesBase&&!panel)fail("Update targets Base files but has no Base patch payload",422,"UPDATE_BASE_PAYLOAD_REQUIRED");
    if(!appliesBase&&panel&&!skippedComponents.includes("base"))fail("Update contains a Base patch outside the declared release targets",422,"UPDATE_SCOPE_INVALID");
    if(appliesEngine&&!engine)fail("Update targets Engine/addons but has no Engine payload",422,"UPDATE_ENGINE_PAYLOAD_REQUIRED");
    if(!appliesEngine&&engine&&!skippedComponents.some(component=>component!=="base"))fail("Update contains an Engine payload without an Engine/addon target",422,"UPDATE_SCOPE_INVALID");
    if(engine)validateFiles((engine as Package).files,"Engine update payload");

    // Validate the entire Base patch ancestry and reconstructed files before
    // any customer migrations or provider mutations, including combined Updates.
    const preparedBase=appliesBase?await prepareBaseUpdatePatch(install,release,panel):undefined;
    let verifiedEngineConnection:any=null;
    let preparedEngine:Awaited<ReturnType<typeof prepareDirectEngineUpdate>>|null=null;
    if(appliesEngine){
      preparedEngine=await prepareDirectEngineUpdate(install,release,engine!,engineComponents);
      verifiedEngineConnection={engineProjectId:preparedEngine.projectId,engineProjectName:preparedEngine.projectName,engineHostUrl:preparedEngine.hostUrl,engineDeploymentId:preparedEngine.previousDeploymentId};
      await event(install,"update.engine.preflight","ok","Inner Deployer provenance and Shared Engine Host connection verified before addon database changes",{
        releaseId:release.id,
        releaseVersion:release.version,
        components:engineComponents,
        provenance:"inner-deployer-v1",
        engineProjectId:verifiedEngineConnection.engineProjectId,
        engineProjectName:verifiedEngineConnection.engineProjectName,
        engineHostUrl:verifiedEngineConnection.engineHostUrl,
        engineDeploymentId:verifiedEngineConnection.engineDeploymentId||null
      });
    }

    if(appliesBase&&releaseHasDatabasePackageContract(release)){
      const baseChain=await releaseBaseMigrationChain(release);
      if(!baseChain||!baseChain.length)fail("Approved Base-targeted Update is missing its Base database package",409,"UPDATE_BASE_DATABASE_PACKAGE_MISSING");
    }
    const previewMigrations=(await resolveUpdateDatabaseMigrations(release,bundle,releaseHasDatabasePackageContract(release)?engineComponents:components)).migrations;
    const applicableMigrations=previewMigrations;
    await event(install,"update.started","info",`Applying OrbitFS Update ${release.version} to the existing deployment`,{releaseId:release.id,components,checksum:parsed.artifactSha256,databaseMigrationCount:applicableMigrations.length,skippedComponents});

    let basePatchResult:any=null;
    let stagedBase:Awaited<ReturnType<typeof applyBaseUpdatePatch>>|undefined;
    let stagedEngine:Awaited<ReturnType<typeof applyEngineUpdatePayload>>|undefined;
    let basePatchAttempted=false;
    let engineResult:any=null;
    let engineAttempted=false;
    let databaseResult:any=null;
    let locallyCommitted=false;
    let localCommitAttempted=false;
    try{
      await progress?.("migrating",{releaseId:String(release.id),components});
      await markUpdateMutation();
      await heartbeatExecutionLease(currentExecutionLease()!);
      if(releaseHasDatabasePackageContract(release)){
        let baseDatabaseResult:any=null;
        let engineDatabaseResult:any=null;
        if(appliesBase)baseDatabaseResult=await applyUpdateBaseDatabaseMigrations(install,release);
        if(appliesEngine)engineDatabaseResult=await applyCustomerDatabaseMigrations(install,release,bundle,engineComponents);
        else engineDatabaseResult={required:0,applied:0,skipped:0,ids:[],skippedByEntitlement:[]};
        databaseResult={base:baseDatabaseResult,engine:engineDatabaseResult};
      }else{
        databaseResult=await applyCustomerDatabaseMigrations(install,release,bundle,components);
      }
      await event(install,"update.database.completed","ok","Update database migration check completed",{releaseId:release.id,releaseVersion:release.version,databaseMigrations:databaseResult});

      await progress?.("deploying",{releaseId:String(release.id),components,updateDatabaseCompleted:true,updateStagePlanVersion:1,...(appliesBase?{basePatchPhase:"not_started"}:{}),...(appliesEngine?{enginePhase:"not_started"}:{})});
      if(appliesBase&&panel){
        await event(install,"update.base.started","info","Updater is applying the authorized Base file patch to the existing Base project",{releaseId:release.id,releaseVersion:release.version});
        basePatchAttempted=true;
        stagedBase=await applyBaseUpdatePatch(install,release,bundle,panel,requestedChannel,progress,preparedBase);
      }

      if(appliesEngine&&engine){
        await event(install,"update.engine.started","info","System Updater is applying the authorized Engine/add-on snapshot directly in the registered customer project",{releaseId:release.id,releaseVersion:release.version,components:engineComponents,engineProjectId:verifiedEngineConnection?.engineProjectId||null,engineHostUrl:verifiedEngineConnection?.engineHostUrl||null});
        engineAttempted=true;
        stagedEngine=await applyEngineUpdatePayload(install,release,bundle,engine,requestedChannel,engineComponents,preparedEngine!,progress);
      }
      // Both candidates must pass staging before either can change production.
      if(stagedBase){
        basePatchResult=await stagedBase.promote();
        await event(install,"update.base.completed","ok","Base file patch deployment completed",{releaseId:release.id,releaseVersion:release.version,deploymentId:basePatchResult.deploymentId,patchFileCount:basePatchResult.patchFileCount,deleteCount:basePatchResult.deleteCount});
      }
      if(stagedEngine){
        engineResult=await stagedEngine.promote();
        await event(install,"update.engine.completed","ok","Shared Engine Host/addon update completed",{releaseId:release.id,releaseVersion:release.version,engineDeploymentId:engineResult?.deploymentId||null});
      }

      await progress?.("verifying",{releaseId:String(release.id),components});
      await event(install,"update.recording","info","Recording successful deployed-system Update and reporting to License Manager",{releaseId:release.id,releaseVersion:release.version});
      const appliedAt=new Date().toISOString();
      const declaredComponentVersions=bundle.componentVersions&&typeof bundle.componentVersions==="object"&&!Array.isArray(bundle.componentVersions)?bundle.componentVersions:{};
      const componentVersions=Object.fromEntries(components.map(component=>[component,String(declaredComponentVersions?.[component]||release.version||"")]));
      const componentState=Object.fromEntries(components.map((component:string)=>[component,{version:String(componentVersions?.[component]||""),status:"installed"}]));
      const updateState={
        version:String(release.version),releaseId:String(release.id),sha256:parsed.artifactSha256,receiptRecoveryVersion:1,operationId:currentExecutionLease()?.operationId||null,
        sourceCommit:String(bundle.sourceCommit||expectedSource(release)||""),channel:requestedChannel,
        components,releaseComponents:bundleComponents,skippedComponents,componentVersions,
        componentPlan:deploymentAuthorization?.componentPlan||null,appliedAt,
        basePatchDeploymentId:basePatchResult?.deploymentId||null,basePreviousDeploymentId:basePatchResult?.previousDeploymentId||null,
        engineDeploymentId:engineResult?.deploymentId||null,enginePreviousDeploymentId:engineResult?.previousDeploymentId||null,engineCheckpointId:engineResult?.checkpointId||null,databaseMigrations:databaseResult,
        executor:"orbitfs-updater-v2"
      };
      const patch:any={
        release_channel:requestedChannel,
        ...(basePatchResult?{vercel_deployment_id:basePatchResult.deploymentId,deployment_url:basePatchResult.deploymentUrl}:{}),
        last_deployment_at:appliedAt,
        last_error:null,
        state:"ready",
        metadata:{
          ...(install.metadata&&typeof install.metadata==="object"?install.metadata:{}),
          appliedUpdate:updateState,
          // Base Updater registration is independent of the optional Engine
          // connection, and survives ordinary Update releases.
          ...(basePatchResult?{baseUpdater:{
            ...((install.metadata?.baseUpdater&&typeof install.metadata.baseUpdater==="object")?install.metadata.baseUpdater:{}),
            installationId:String(install.installation_id),
            baseProjectId:String(install.vercel_project_id||""),
            status:"installed",
            lastUpdatedAt:appliedAt,
            lastUpdateReleaseId:String(release.id),
            lastUpdateVersion:String(release.version),
            patchChain:[
              ...((Array.isArray(install.metadata?.baseUpdater?.patchChain)?install.metadata.baseUpdater.patchChain:[])),
              {releaseId:String(release.id),version:String(release.version),sourceCommit:String(bundle.sourceCommit||"")}
            ]
          }}:{}),
          ...(engineResult?{updaterConnection:{
            ...((install.metadata?.updaterConnection&&typeof install.metadata.updaterConnection==="object")?install.metadata.updaterConnection:{}),
            linked:true,autoVerified:true,provenance:"inner-deployer-v1",verifiedAt:appliedAt,
            engineProjectId:verifiedEngineConnection.engineProjectId,engineProjectName:verifiedEngineConnection.engineProjectName,
            engineDeploymentId:engineResult.deploymentId||null,
            engineHostUrl:engineResult.hostUrl||install.metadata?.updaterConnection?.engineHostUrl||null,
            updatedAt:appliedAt
          }}:{})
        }
      };
      await heartbeatExecutionLease(currentExecutionLease()!);
      localCommitAttempted=true;
      const {data,error}=await licenseDb().from("orbitfs_installations").update(patch).eq("id",install.id).select().single();
      if(error)throw error;
      locallyCommitted=true;
      const historyDeploymentId=basePatchResult?.deploymentId||engineResult?.deploymentId||null;
      const historyDeploymentUrl=basePatchResult?.deploymentUrl||engineResult?.hostUrl||null;
      const history=await licenseDb().from("orbitfs_installation_releases").insert({id:currentExecutionLease()!.operationId,installation_id:install.id,auth_user_id:install.auth_user_id,release_version:String(release.version),release_id:String(release.id),release_sha256:parsed.artifactSha256,source_commit:bundle.sourceCommit||expectedSource(release)||null,vercel_deployment_id:historyDeploymentId,panel_deployment_id:basePatchResult?.deploymentId||null,engine_deployment_id:engineResult?.deploymentId||null,deployment_url:historyDeploymentUrl,action:"update",release_type:"update",components,status:"ready",ready_at:appliedAt});
      if(history.error)throw history.error;
      const customerResult=await licenseDb().from("customers").select("id,auth_user_id,user_id,customer_number,name,email").or(billingCustomerUserFilter(String(install.auth_user_id))).limit(1).maybeSingle();
      const customer=customerResult.data||null;
      await masterExecuteDeployment({action:"update",phase:"completed",releaseId:release.id,installationId:install.installation_id,userRef:install.auth_user_id,licenseId:authorityLicenseId,channel:requestedChannel,baseVersion:String(install.release_version||""),productVersion:String(install.release_version||""),previousVersion:install.release_version||null,deploymentId:historyDeploymentId,deploymentUrl:historyDeploymentUrl,projectId:basePatchResult?install.vercel_project_id:verifiedEngineConnection?.engineProjectId,projectName:basePatchResult?install.vercel_project_name:verifiedEngineConnection?.engineProjectName,componentState,components:componentState,providerTargets:{...(basePatchResult?{base:{projectId:String(install.vercel_project_id),deploymentId:basePatchResult.deploymentId}}:{}),...(engineResult?{engine:{projectId:String(verifiedEngineConnection?.engineProjectId),deploymentId:engineResult.deploymentId}}:{})},customerIdentity:{customerId:customer?.id||null,customerNumber:customer?.customer_number||null,customerName:customer?.name||null,customerEmail:customer?.email||null,installationId:install.installation_id}});
      await event(data,"update.completed","ok",`OrbitFS Update ${release.version} applied to the existing deployment`,updateState);
      return data;
    }catch(updateError){
      const recovery:any={databaseMigrations:"forward-only",base:null,engine:null};
      if(localCommitAttempted||locallyCommitted)throw Object.assign(updateError instanceof Error?updateError:new Error(errorMessage(updateError,"Update receipt failed")),{completionReconciliationRequired:true,updateRecovery:{reconciliationRequired:true,reason:"Provider and local commit outcome must be reconciled; retry the authoritative completion receipt rather than reverting"}});
      if(basePatchAttempted&&!basePatchResult)recovery.base={ok:false,reconciliationRequired:true,reason:"Base candidate submission, build or promotion may be unresolved; retain the recorded operation checkpoint"};
      if(stagedBase&&!basePatchResult){try{recovery.base=await stagedBase.recover();}catch(recoveryError){recovery.base={ok:false,error:errorMessage(recoveryError,"Base promotion recovery failed"),reconciliationRequired:true};}}
      if(basePatchAttempted&&basePatchResult?.previousDeploymentId&&install.vercel_project_id){
        try{
          await restoreBasePatchDeployment(install,String(basePatchResult.deploymentId),String(basePatchResult.previousDeploymentId));
          recovery.base={ok:true,restoredDeploymentId:basePatchResult.previousDeploymentId};
        }catch(recoveryError){recovery.base={ok:false,error:errorMessage(recoveryError,"Base patch recovery failed")}}
      }
      if(engineAttempted&&!engineResult)recovery.engine={ok:false,reconciliationRequired:true,reason:"Engine candidate may still be building or promotion may have completed; retain its checkpoint"};
      if(stagedEngine&&!engineResult){try{recovery.engine=await stagedEngine.recover();}catch(recoveryError){recovery.engine={ok:false,error:errorMessage(recoveryError,"Engine promotion recovery failed"),reconciliationRequired:true};}}
      if(engineAttempted&&engineResult){
        try{
          const previousEngineDeploymentId=String(engineResult?.previousDeploymentId||install.metadata?.updaterConnection?.engineDeploymentId||"").trim()||null;
          const rolledBack=await rollbackEngineUpdatePayload(install,previousEngineDeploymentId,String(release.id));
          recovery.engine={ok:true,restoredDeploymentId:rolledBack.deploymentId||null};
        }catch(recoveryError){recovery.engine={ok:false,error:errorMessage(recoveryError,"Engine recovery failed")}}
      }
      const recoveryFailed=recovery.base?.ok===false||recovery.engine?.ok===false;
      await event(install,"update.recovery",recoveryFailed?"warning":"ok","Update failed; recovery was attempted",{releaseId:release.id,components,recovery,error:errorMessage(updateError,"Update failed")});
      throw Object.assign(updateError instanceof Error?updateError:new Error(errorMessage(updateError,"Update failed")),{updateRecovery:recovery});
    }
  }
  const parsed=await readBasePackage(release);
  if(String(deploymentAuthorization?.release?.artifactSha256||"").toLowerCase()!==parsed.artifactSha256.toLowerCase())fail("The Base artifact differs from the exact authorized release checksum",409,"BASE_AUTHORITY_CHECKSUM_MISMATCH");
  const baseLease=currentExecutionLease();
  if(!baseLease?.acquired||!baseLease.authorized||!progress)fail("Base execution requires a tracked authoritative operation and checkpoint writer",409,"OPERATION_CONTEXT_REQUIRED");
  // Fence all Base provider mutations, including project protection and configuration.
  const projectSettings=resolveDeploymentSettings(parsed.files,parsed.pkg.projectSettings,"base");
  const expectedDatabaseSchema=String(parsed.pkg.databaseSchemaVersion||parsed.pkg.releaseInfo?.databaseSchemaVersion||release.manifest?.databaseSchemaVersion||"").trim();
  if(action!=="redeploy"&&(release?.manifest?.compatibility?.databaseSchema?.required===true||release?.manifest?.requireDatabaseSchemaMatch===true)&&expectedDatabaseSchema&&String(install.schema_version||"").trim()!==expectedDatabaseSchema)fail("The initialized database does not match the required Base schema.",409,"BASE_DATABASE_SCHEMA_MISMATCH");
  await markUpdateMutation();
  // Record the checkpoint before the sole, explicitly guarded project creation.
  if(action==="deploy"&&!install.vercel_project_id)await progress!("deploying",{baseExecutionPhase:"project_creating"});
  if(action==="deploy"&&!install.vercel_project_id)install=await ensureVercelProject(install);
  await progress!("deploying",{baseExecutionPhase:"project_recorded",projectId:install.vercel_project_id||null});
  if(!install.vercel_project_id)fail("Customer Vercel project is unavailable for this deployment action",409,"BASE_PROJECT_NOT_FOUND");
  await ensureStandardPanelProtection(install);
  const packageDatabaseSchema=String((parsed.pkg as any).databaseSchemaVersion||(parsed.pkg as any).releaseInfo?.databaseSchemaVersion||release.manifest?.databaseSchemaVersion||"").trim();
  let redeployMigrations:any=null;
  if(action==="redeploy"&&install.database_initialized_at){
    let installedRelease:any=null;
    const installedReleaseId=String(install.release_id||"").trim();
    if(installedReleaseId){
      try{installedRelease=await exactRelease(installedReleaseId)}catch{installedRelease=null}
    }
    await progress?.("migrating",{fromReleaseId:installedReleaseId||null,toReleaseId:String(release.id),fromVersion:String(install.release_version||""),toVersion:String(release.version||"")});
    redeployMigrations=await applyBaseDatabaseMigrations(install,installedRelease,release,parsed.pkg,parsed.files);
    await event(install,"base.redeploy.database.completed","ok","Existing Base database migration check completed before redeploy",{fromReleaseId:installedReleaseId||null,toReleaseId:String(release.id),databaseMigrations:redeployMigrations});
  }
  const deploymentInstall=action==="redeploy"&&packageDatabaseSchema?{...install,schema_version:packageDatabaseSchema}:install;
  await progress!("deploying",{baseExecutionPhase:"configuring"});
  await configureVercel(deploymentInstall,String(release.version),undefined,requestedChannel,String(release.id),String(release.sha256||release.checksum||""),String(release.source_sha||release.source_commit||release.manifest?.sourceCommit||""));
  await progress!("deploying",{baseExecutionPhase:"configured"});
  const installedDatabaseSchema=String(deploymentInstall.schema_version||"").trim();
  const requireExactDatabaseSchema=release?.manifest?.compatibility?.databaseSchema?.required===true||release?.manifest?.requireDatabaseSchemaMatch===true;
  if(requireExactDatabaseSchema&&packageDatabaseSchema&&installedDatabaseSchema&&packageDatabaseSchema!==installedDatabaseSchema)fail(`Base release ${release.version} explicitly requires database schema ${packageDatabaseSchema}, but this installation is initialized with schema ${installedDatabaseSchema}.`,409);
  const deploymentFiles=baseVercelDeploymentFiles(parsed.files);
  await progress?.("deploying",{action,releaseId:String(release.id),projectId:install.vercel_project_id,fileCount:deploymentFiles.length,artifactFileCount:parsed.files.length,baseExecutionPhase:"uploading",uploadedFileCount:0});
  await event(install,"deployment.uploading","info",`Uploading ${deploymentFiles.length} verified Base application files to Vercel`,{action,releaseId:release.id,fileCount:deploymentFiles.length,artifactFileCount:parsed.files.length,databaseAssetsExcluded:parsed.files.length-deploymentFiles.length});
  const uploadedFiles=await uploadVercelDeploymentFiles(String(install.auth_user_id),deploymentFiles,async(acknowledged,total)=>{
    await progress!("deploying",{baseExecutionPhase:"uploading",uploadedFileCount:acknowledged,fileCount:total});
  });
  await progress!("deploying",{baseExecutionPhase:"uploaded",uploadedFileCount:uploadedFiles.length,fileCount:deploymentFiles.length});
  await event(install,"deployment.upload.completed","ok","Verified application files uploaded",{fileCount:uploadedFiles.length});
  const baseSubmission={operationId:baseLease!.operationId,installationId:String(install.installation_id),releaseId:String(release.id),projectId:String(install.vercel_project_id),previousDeploymentId:install.vercel_deployment_id||null,artifactSha256:parsed.artifactSha256,startedAt:new Date().toISOString()};
  const body:any={name:install.vercel_project_name||`orbitfs-${install.installation_id.slice(-8)}`.toLowerCase(),project:install.vercel_project_id,target:"production",files:uploadedFiles,projectSettings,meta:{orbitfsReleaseId:String(release.id),orbitfsVersion:String(release.version),orbitfsAction:action,orbitfsChannel:requestedChannel,orbitfsSourceCommit:String(parsed.pkg.sourceCommit||release.sourceCommit||""),orbitfsInstallationRoute:"billing_store",orbitfsOperationId:baseSubmission.operationId,orbitfsInstallationId:baseSubmission.installationId}};
  await event(install,"deployment.started","info",`Deploying ${release.version}`,{action,releaseId:release.id,fileCount:parsed.files.length,checksum:parsed.artifactSha256});
  await progress!("deploying",{baseExecutionPhase:"submitting",baseSubmission});
  await heartbeatExecutionLease(baseLease!);
  const created=await vercelApi(install.auth_user_id,"/v13/deployments",{method:"POST",body:JSON.stringify(body)});if(!created?.id&&!created?.uid)fail("Vercel did not return a deployment id",502);
  const deploymentId=String(created.id||created.uid);
  // Persist the exact candidate before updating the installation mirror.
  await progress!("deploying",{baseExecutionPhase:"building",baseCandidateDeploymentId:deploymentId,projectId:baseSubmission.projectId,deploymentId});
  const mirror=await licenseDb().from("orbitfs_installations").update({vercel_deployment_id:deploymentId,state:"deploying",last_error:null,updated_at:new Date().toISOString()}).eq("id",install.id);
  if(mirror.error)throw mirror.error;
  await event(install,"deployment.created","info",`Vercel deployment ${deploymentId} created`,{action,releaseId:release.id,deploymentId,projectId:install.vercel_project_id});
  await progress?.("verifying",{action,releaseId:String(release.id),projectId:install.vercel_project_id,deploymentId});
  const ready=await waitForReady(install,deploymentId,String(install.vercel_project_id),"base"),state=String(ready?.readyState||ready?.state||"");if(state!=="READY")fail("Vercel deployment did not become ready within the deployment window",504);
  await progress!("verifying",{baseExecutionPhase:"build_ready"});
  const previousVersion=install.release_version||null,deploymentUrl=ready?.url?`https://${String(ready.url).replace(/^https?:\/\//,"")}`:install.deployment_url;
  const selectedBaseAlias=await ensureSelectedBaseVercelAliasOnDeployment(install,deploymentId);
  const productionUrl=selectedBaseAlias?`https://${selectedBaseAlias}`:await resolveProductionUrl(install,ready);
  // Register the deployed Base as Billing-managed before the customer opens its
  // first-time installer. Licence activation itself happens later inside Base.
  await progress!("verifying",{baseExecutionPhase:"registering"});
  await registerInstalledBaseRoute(productionUrl||deploymentUrl,install,deploymentId);
  await progress!("verifying",{baseExecutionPhase:"registered"});
  // Do not publish an individual protected deployment URL as the customer-facing address.
  await configureVercel(deploymentInstall,String(release.version),productionUrl||undefined,requestedChannel,String(release.id),parsed.artifactSha256,String(parsed.pkg.sourceCommit||release.sourceCommit||""));
  // Billing Store owns deployment coordination only. Base owns first-time bootstrap:
  // storage preparation, licence activation, Owner creation, workspace creation and
  // runtime installation registration all happen inside the installed Base setup flow.
  const completedAt=new Date().toISOString();
  const patch={release_channel:requestedChannel,vercel_deployment_id:deploymentId,deployment_url:deploymentUrl,production_url:productionUrl,health_status:"unknown",release_version:String(release.version),release_id:String(release.id),release_sha256:parsed.artifactSha256,release_source_commit:parsed.pkg.sourceCommit||release.sourceCommit||null,previous_release_version:previousVersion,last_deployment_at:completedAt,last_error:null,state:"ready",metadata:{...(install.metadata&&typeof install.metadata==="object"?install.metadata:{}),baseUpdater:{installationId:String(install.installation_id),baseProjectId:String(install.vercel_project_id||""),status:"installed",registeredAt:completedAt,releaseId:String(release.id),baseVersion:String(release.version),patchChain:[],receiptRecoveryVersion:1,operationId:baseLease!.operationId,deploymentId,action,previousVersion,artifactSha256:parsed.artifactSha256}},...(action==="redeploy"&&packageDatabaseSchema?{schema_version:packageDatabaseSchema}: {})};
  baseCommitAttempted=true;
  const {data,error}=await licenseDb().from("orbitfs_installations").update(patch).eq("id",install.id).select().single();if(error)throw error;
  const history=await licenseDb().from("orbitfs_installation_releases").insert({id:baseLease!.operationId,installation_id:install.id,auth_user_id:install.auth_user_id,release_version:String(release.version),release_id:String(release.id),release_sha256:parsed.artifactSha256,source_commit:parsed.pkg.sourceCommit||release.sourceCommit||null,vercel_deployment_id:deploymentId,deployment_url:deploymentUrl,action,status:"ready",ready_at:completedAt});
  if(history.error)throw history.error;
  const customerResult=await licenseDb().from("customers").select("id,auth_user_id,user_id,customer_number,name,email").or(billingCustomerUserFilter(String(install.auth_user_id))).limit(1).maybeSingle();
  const customer=customerResult.data||null;
  await progress!("verifying",{baseExecutionPhase:"recording_receipt"});
  await masterExecuteDeployment({action,phase:"completed",releaseId:release.id,installationId:install.installation_id,userRef:install.auth_user_id,licenseId:authorityLicenseId,channel:requestedChannel,productVersion:String(release.version),previousVersion:previousVersion,deploymentId,deploymentUrl,projectId:install.vercel_project_id,projectName:install.vercel_project_name,customerIdentity:{customerId:customer?.id||null,customerNumber:customer?.customer_number||null,customerName:customer?.name||null,customerEmail:customer?.email||null,installationId:install.installation_id}});
  await progress!("verifying",{baseExecutionPhase:"receipt_recorded"});
  await event(data,action==="rollback"?"deployment.rollback.completed":"deployment.completed","ok",action==="rollback"?`Base rollback restored ${release.version} as fresh deployment ${deploymentId}`:`Vercel deployment ${deploymentId} is ready`,{action,releaseId:release.id,version:release.version,deploymentId,reason:rollbackReason||undefined,databaseMigrations:redeployMigrations});return data;
  }catch(error:any){
    // Once the mirror commit may have succeeded, a failed receipt would
    // contradict a successfully installed Base. Reconcile the exact commit.
    if(baseCommitAttempted)throw Object.assign(error instanceof Error?error:new Error("Base completion receipt requires reconciliation"),{completionReconciliationRequired:true});
    if(error?.orbitfsFailureReported===true||error?.completionReconciliationRequired===true)throw error;
    await reportDeploymentFailure(install,{action,releaseId:String(release.id),licenseId:authorityLicenseId,channel:requestedChannel,productVersion:String(release.version)},error);
    throw error;
  }
}
