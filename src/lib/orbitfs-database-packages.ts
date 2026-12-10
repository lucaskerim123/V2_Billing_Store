import {createHash} from "node:crypto";
import {masterDatabasePackage} from "@/lib/master-api";

export type ReleaseDatabasePackageReference={
  id:string;
  component:"base"|"engine-shared"|"mcp"|"apex"|"studio";
  databaseSchemaVersion:number;
  sha256:string;
  sourceRepo:"lucaskerim123/Master-Database-System";
  sourceCommit:string;
};

export type ResolvedReleaseDatabasePackage={
  reference:ReleaseDatabasePackageReference;
  record:any;
  payload:any;
};

function canonicalJson(value:any):string{
  if(value===null||typeof value!=="object")return JSON.stringify(value);
  if(Array.isArray(value))return "["+value.map(canonicalJson).join(",")+"]";
  return "{"+Object.keys(value).sort().map(key=>JSON.stringify(key)+":"+canonicalJson(value[key])).join(",")+"}";
}
const COMPONENTS=new Set(["base","engine-shared","mcp","apex","studio"]);

function packageError(message:string,code="DATABASE_PACKAGE_INVALID",status=422):never{
  throw Object.assign(new Error(message),{status,code});
}

export function releaseDatabasePackageReferences(release:any):ReleaseDatabasePackageReference[]{
  const contract=release?.manifest?.databasePackages;
  if(!contract)return [];
  if(contract.format!=="orbitfs-database-package-set-v1"||!Array.isArray(contract.packages)){
    packageError("Release database package contract is invalid","DATABASE_PACKAGE_CONTRACT_INVALID");
  }
  const seen=new Set<string>();
  const refs:ReleaseDatabasePackageReference[]=contract.packages.map((raw:any)=>{
    const id=String(raw?.id||"").trim();
    const component=String(raw?.component||"").trim().toLowerCase();
    const databaseSchemaVersion=Number(raw?.databaseSchemaVersion);
    const sha256=String(raw?.sha256||"").trim().toLowerCase();
    const sourceRepo=String(raw?.sourceRepo||raw?.source_repo||"").trim();
    const sourceCommit=String(raw?.sourceCommit||"").trim().toLowerCase();
    if(!/^[0-9a-f-]{36}$/i.test(id)||!COMPONENTS.has(component)||!Number.isInteger(databaseSchemaVersion)||databaseSchemaVersion<1||!/^[a-f0-9]{64}$/.test(sha256)||sourceRepo!=="lucaskerim123/Master-Database-System"||!/^[a-f0-9]{40}$/.test(sourceCommit)){
      packageError("Release contains an invalid database package reference","DATABASE_PACKAGE_REFERENCE_INVALID");
    }
    if(seen.has(component))packageError("Release contains duplicate database package component references","DATABASE_PACKAGE_REFERENCE_DUPLICATE");
    seen.add(component);
    return {id,component:component as ReleaseDatabasePackageReference["component"],databaseSchemaVersion,sha256,sourceRepo:"lucaskerim123/Master-Database-System",sourceCommit};
  });
  if(!refs.length||new Set(refs.map(ref=>ref.sourceCommit)).size!==1)packageError("Release must pin one coherent Master Database source commit","DATABASE_PACKAGE_SOURCE_SET_INVALID");
  return refs;
}

export function releaseHasDatabasePackageContract(release:any){
  return Boolean(release?.manifest?.databasePackages);
}

export async function resolveReleaseDatabasePackage(release:any,component:ReleaseDatabasePackageReference["component"],options:{allowCandidate?:boolean}={}):Promise<ResolvedReleaseDatabasePackage>{
  const refs=releaseDatabasePackageReferences(release);
  const reference=refs.find(ref=>ref.component===component);
  if(!reference)packageError(`Release is missing its ${component} database package reference`,"DATABASE_PACKAGE_REFERENCE_MISSING",409);
  const body=await masterDatabasePackage(reference.id,"deployer");
  const record=body?.package;
  const payload=record?.payload;
  if(body?.ok!==true||!record||!payload)packageError(`License Manager did not return database package ${reference.id}`,"DATABASE_PACKAGE_UNAVAILABLE",502);
  if(String(record.id)!==reference.id||String(record.component||"").toLowerCase()!==reference.component){
    packageError("License Manager database package identity does not match the approved release","DATABASE_PACKAGE_IDENTITY_MISMATCH");
  }
  if(String(record.sourceRepo||record.source_repo||"")!==reference.sourceRepo||Number(record.databaseSchemaVersion)!==reference.databaseSchemaVersion||String(record.sha256||"").toLowerCase()!==reference.sha256||String(record.sourceCommit||record.source_commit||"").toLowerCase()!==reference.sourceCommit){
    packageError("License Manager database package metadata does not match the approved release reference","DATABASE_PACKAGE_REFERENCE_MISMATCH");
  }
  if(!(options.allowCandidate?["candidate","current","superseded"]:["current","superseded"]).includes(String(record.status||"").toLowerCase())){
    packageError("Approved release database package is not an immutable published package in License Manager","DATABASE_PACKAGE_NOT_PUBLISHED",409);
  }
  if(payload.format!=="orbitfs-customer-database-package-v1"||String(payload.sourceRepo||"")!==reference.sourceRepo||String(payload.component||"").toLowerCase()!==reference.component||Number(payload.databaseSchemaVersion)!==reference.databaseSchemaVersion||String(payload.sourceCommit||"").toLowerCase()!==reference.sourceCommit){
    packageError("License Manager database package payload does not match its registry record","DATABASE_PACKAGE_PAYLOAD_MISMATCH");
  }
  if(payload.databaseTarget!=="customer"||Number(payload.packageVersion)!==1||createHash("sha256").update(canonicalJson(payload)).digest("hex")!==reference.sha256)packageError("Database package bytes do not match the approved checksum","DATABASE_PACKAGE_CHECKSUM_MISMATCH");
  return {reference,record,payload};
}
