import {TIMEOUT,timeoutSignal,isReadMethod,authorityReadTimeout,authorityWriteTimeout} from './timeout-policy.mjs';
import {headers as requestHeaders} from 'next/headers';
import {configuredMainUrl,isMainApiUrl,fetchMainWithRecovery} from '@/lib/mini-core';
import {currentExecutionLease,type ExecutionLease} from '@/lib/orbitfs-execution-context';
import {licenseDb} from '@/lib/license-api';
import {createHash} from 'node:crypto';
const BASE='https://incendiarynetworks.cc/api/v2';
const UUID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export type Role='billing'|'deployer';
export function authorityVersion(): 'v1'|'v2' {
 const v=String(process.env.ORBITFS_AUTHORITY_API_VERSION||'v2').trim();
 if(v!=='v2')throw Error('MAIN Billing Store requires V2; set ORBITFS_AUTHORITY_API_VERSION=v2.');
 return v;
}
export function v2Error(code:string,status=409):never{throw Object.assign(new Error(code),{code,status});}
export function v2Base(){return configuredMainUrl(process.env.LICENSE_MASTER_URL);}
function credential(){
 // One individual MAIN Billing LM2 key; License Manager authorizes its signed delegated executor.
 const token=String(process.env.MASTER_API_TOKEN||'').trim();
 if(!/^lm2_[A-Za-z0-9_-]{43}$/.test(token))v2Error('V2_CREDENTIAL_REQUIRED',503);
 return token;
}
const verifiedTimeouts:Partial<Record<Role,number>>={};
const routes=/^\/(?:connections|health|products|licenses(?:\/[a-f0-9-]{36}(?:\/(?:commerce|account-enforcement|customer-rotate))?)?|release-channels(?:\/access)?|releases(?:\/[a-f0-9-]{36}(?:\/(?:artifact|history))?)?|installations(?:\/(?:operations|control|lifecycle|history))?|deployment|database-packages(?:\/[a-f0-9-]{36})?|diagnostics\/errors)$/;
async function request(path:string,init:RequestInit={},role:Role='billing',override?:string){
 if(authorityVersion()!=='v2')v2Error('V2_NOT_SELECTED');
 const u=new URL(BASE+path);
 if(u.origin!==new URL(BASE).origin||!u.pathname.startsWith('/api/v2/')||!routes.test(u.pathname.slice(7))||u.username||u.password||u.hash)v2Error('V2_ROUTE_NOT_SUPPORTED',400);
 const headers=new Headers({authorization:'Bearer '+credential(),accept:'application/json'});
 let identity='';try{identity=(await requestHeaders()).get('x-vercel-oidc-token')||'';}catch{/* Outside request context. */}
 // Always declare the expected role so the authority rejects a mismatched key.
 // A legacy shared key or a Billing-to-deployer delegation needs signed current-request identity.
 headers.set('x-orbitfs-system',role==='deployer'?'customer_deployer':'billing_store');
 if(identity)headers.set('x-orbitfs-workload-identity',identity);
 if(init.body)headers.set('content-type','application/json');
 const configured=verifiedTimeouts[role]??authorityReadTimeout(process.env.MASTER_API_TIMEOUT_MS);
 const transfer=isReadMethod(init.method)&&(/\/artifact$/.test(u.pathname)||/\/database-packages\/[a-f0-9-]{36}$/.test(u.pathname));
 const timeout=transfer?TIMEOUT.longOperation:isReadMethod(init.method)?authorityReadTimeout(configured):authorityWriteTimeout(configured);
 const send=(base:string,probe=false)=>{if(!isMainApiUrl(base))v2Error('V2_URL_NOT_APPROVED',400);return fetch(new URL(base+(probe?'/health':path)),{method:probe?'GET':init.method||'GET',body:probe?undefined:init.body,headers,cache:'no-store',redirect:'error',signal:timeoutSignal(probe?authorityReadTimeout(configured):timeout,init.signal)});};
 return fetchMainWithRecovery({configured:process.env.LICENSE_MASTER_URL,override,method:init.method||'GET',send:base=>send(base),probe:base=>send(base,true),signal:init.signal??undefined,verify:state=>state?.ok===true&&state.api_version==='v2'&&state.service==='license-manager'&&state.authority==='orbitfs-license-manager'&&state.source==='main'&&state.caller===(role==='billing'?'billing_store':'customer_deployer')&&state.database==='reachable'&&state.final_authorization===false});
}
async function failure(response:Response):Promise<never>{
 const body=await response.json().catch(()=>null),code=typeof body?.code==='string'&&/^(?:[A-Z][A-Z0-9_]{0,79}|OFS-[0-9]{4})$/.test(body.code)?body.code:'V2_AUTHORITY_UNAVAILABLE';
 const requestId=typeof body?.request_id==='string'&&UUID.test(body.request_id)?body.request_id:null;
 throw Object.assign(new Error(code+' (HTTP '+response.status+')'+(requestId?' request '+requestId:'')),{code,status:response.status,requestId});
}
export async function v2Json(path:string,init:RequestInit={},role:Role='billing',base?:string):Promise<any>{
 const response=await request(path,init,role,base);if(!response.ok)return failure(response);
 const body=await response.json().catch(()=>null);
 if(body?.ok!==true||body.api_version!=='v2')v2Error('V2_RESPONSE_UNVERIFIED',502);
 return body;
}
export async function v2Connection(role:Role='billing',base?:string){
 const body=await v2Json('/connections',{},role,base),connection=body.connection;
 if(body.authority!=='orbitfs-license-manager'||body.registry_version!==2||body.source!=='main'||!isMainApiUrl(connection?.authority_url)||connection?.api_version!=='v2'||connection?.credential_type!=='machine'||connection?.system_id!==(role==='billing'?'billing_store':'customer_deployer')||!Array.isArray(connection.scopes)||!connection.scopes.every((scope:unknown)=>typeof scope==='string')||!Number.isInteger(connection.timeout_ms)||connection.timeout_ms<1000||connection.timeout_ms>60000)v2Error('V2_CONNECTION_IDENTITY_MISMATCH',503);
 verifiedTimeouts[role]=connection.timeout_ms;
 return connection;
}
export async function v2Health(base?:string){
 const state=await v2Json('/health',{},'billing',base);
 if(state.service!=='license-manager'||state.authority!=='orbitfs-license-manager'||state.source!=='main'||state.caller!=='billing_store'||state.database!=='reachable'||state.final_authorization!==false)v2Error('V2_HEALTH_UNVERIFIED',503);
 const cap=(key:string)=>state.capabilities?.[key]?.available===true;
 const maintenance=state.maintenance?.active===true||state.legacy_handover_mode===true||state.handover_target!=null;
 const authority={system_enabled:state.api_enabled===true&&!maintenance&&(cap('licensing')||cap('issuance')||cap('releases')||cap('base_deployment')||cap('update_deployment')||cap('rollback')),licensing_enabled:cap('licensing')&&cap('issuance'),maintenance_mode:maintenance,release_system_enabled:cap('releases'),deployment_enabled:cap('base_deployment')||cap('update_deployment')||cap('rollback'),base_deployment_enabled:cap('base_deployment'),update_deployment_enabled:cap('update_deployment'),rollback_enabled:cap('rollback')};
 return {...state,reachable:true,authority,external_authority_online:authority.system_enabled,licensing_enabled:authority.licensing_enabled,maintenance_mode:maintenance,capabilities:{releases:authority.release_system_enabled,deployment:authority.deployment_enabled}};
}
export async function reportV2Health(status:'healthy'|'degraded'|'unavailable'){
 try{await v2Json('/health',{method:'POST',body:JSON.stringify({status})});}catch{/* Observations are not authorization. */}
}
async function paged(path:string,key:string,role:Role='billing'){
 const url=new URL(BASE+path);url.searchParams.set('limit','100');
 const out:any[]=[];let cursor:string|null=null;const seen=new Set<string>();
 for(let i=0;i<100;i++){
  if(cursor)url.searchParams.set('after',cursor);
  const r=await v2Json(url.pathname.slice(7)+url.search,{},role);
  if(!Array.isArray(r[key]))v2Error('V2_LIST_UNVERIFIED',502);
  out.push(...r[key]);cursor=r.next_cursor??null;
  if(!cursor)return out;
  if(seen.has(cursor))v2Error('V2_CURSOR_INVALID',502);seen.add(cursor);
 }
 v2Error('V2_PAGINATION_LIMIT',503);
}
export function legacyLicense(row:any){
 return {...row,product:row.storage_product,product_code:row.storage_product,canonical_status:row.status,metadata:{license_policy:{components:row.components,features:row.features,max_installations:row.max_installations}}};
}
export async function v2Licenses(customer:string,ids:string[]=[]){
 if(!customer.trim())v2Error('CUSTOMER_SCOPE_REQUIRED',400);
 const q=new URLSearchParams({customer_external_id:customer});
 const rows=await paged('/licenses?'+q,'licenses');
 const wanted=new Set(ids);
 return {ok:true,api_version:'v2',licenses:rows.filter(row=>!wanted.size||wanted.has(String(row.id))).map(legacyLicense)};
}
export async function allBillingV2Licenses(ids:string[]=[]){
 // Administrative reconciliation enumerates only Billing's own customers. No unrestricted technical listing.
 const db=licenseDb(),numbers=new Set<string>();
 for(let offset=0;offset<10000;offset+=100){
  const r=await db.from('customers').select('customer_number').order('id').range(offset,offset+99);
  if(r.error)throw r.error;
  for(const row of r.data||[])if(row.customer_number)numbers.add(String(row.customer_number));
  if((r.data||[]).length<100)break;
  if(offset===9900)v2Error('CUSTOMER_SCOPE_LIMIT',503);
 }
 const licenses:any[]=[];
 for(const number of numbers)licenses.push(...(await v2Licenses(number,ids)).licenses);
 return {ok:true,api_version:'v2',licenses};
}
export async function customerNumber(userId:string){
 if(!UUID.test(userId))v2Error('CUSTOMER_IDENTITY_REQUIRED',403);
 const result=await licenseDb().from('customers').select('customer_number').or('auth_user_id.eq.'+userId+',user_id.eq.'+userId).limit(2);
 if(result.error)throw result.error;
 if(result.data?.length!==1||!result.data[0]?.customer_number)v2Error('CUSTOMER_REFERENCE_REQUIRED',403);
 return String(result.data[0].customer_number);
}
export async function installationIdentity(installationId:string,licenseId?:string){
 const db=licenseDb(),q=await db.from('orbitfs_installations').select('installation_id,auth_user_id,license_binding_id').eq('installation_id',installationId).limit(2);
 if(q.error)throw q.error;
 if(q.data?.length!==1)v2Error('INSTALLATION_IDENTITY_REQUIRED',403);
 const i=q.data[0];
 const binding=await db.from('license_bindings').select('license_id,auth_user_id,admin_override').eq('id',i.license_binding_id).eq('auth_user_id',i.auth_user_id).is('archived_at',null).maybeSingle();
 if(binding.error)throw binding.error;
 if(!binding.data?.license_id||binding.data.admin_override===true||licenseId&&String(binding.data.license_id)!==licenseId)v2Error('INSTALLATION_IDENTITY_MISMATCH',403);
 return {installationId,licenseId:String(binding.data.license_id),customerExternalId:await customerNumber(String(i.auth_user_id))};
}
const boundIdentities=new WeakMap<ExecutionLease,{installationId:string;licenseId:string;customerExternalId:string;operationId:string}>();
const lifecyclePlans=new WeakMap<ExecutionLease,any>();
export async function v2LeaseIdentity(lease:ExecutionLease){
 if(!lease.licenseId||!lease.operationId)v2Error('OPERATION_CONTEXT_REQUIRED');
 const existing=boundIdentities.get(lease)??(lease.customerExternalId?{installationId:lease.installationId,licenseId:lease.licenseId,operationId:lease.operationId,customerExternalId:lease.customerExternalId}:null);
 if(existing){if(existing.installationId!==lease.installationId||existing.licenseId!==lease.licenseId||existing.operationId!==lease.operationId)v2Error('OPERATION_IDENTITY_MISMATCH');return existing;}
 const identity={...await installationIdentity(lease.installationId,lease.licenseId),operationId:lease.operationId};
 boundIdentities.set(lease,identity);lease.customerExternalId=identity.customerExternalId;return identity;
}
export async function v2Acquire(lease:ExecutionLease,input:any){
 const identity=await v2LeaseIdentity(lease);
 const action=String(input.action||'');
 if(!['deploy','redeploy','update','rollback','lifecycle'].includes(action))v2Error('V2_OPERATION_NOT_SUPPORTED');
 const scope=input.rollbackScope??(action==='update'?'update':'base');
 return v2Json('/installations/operations',{method:'POST',body:JSON.stringify({...identity,action,rollbackScope:scope,...(lease.releaseId?{releaseId:lease.releaseId}:{}),...(action==='lifecycle'?{lifecycleAction:lease.lifecycleAction,releaseLicense:input.releaseLicense===true}:{}),manualAction:true,manualRequestId:lease.operationId,reason:'Explicit authenticated Billing installation operation'})},'deployer');
}
export async function v2Settle(lease:ExecutionLease,action:string,extra:Record<string,unknown>){
 const identity=await v2LeaseIdentity(lease);
 const result=await v2Json('/installations/operations',{method:'PATCH',body:JSON.stringify({...extra,...identity,action,...(lease.recoveryToken?{recoveryToken:lease.recoveryToken}:{})})},'deployer');
 if(action==='restore_claim'&&(result.recovery_claimed!==true||result.authorized!==true||!lease.recoveryToken))v2Error('OPERATION_AUTHORITY_UNVERIFIED',503);
 return result;
}
export async function v2OwnedOperation(installationId:string,licenseId:string,operationId:string){
 if(!UUID.test(licenseId)||!UUID.test(operationId))v2Error('OPERATION_CONTEXT_REQUIRED',400);
 const stored=await licenseDb().from('orbitfs_deployment_operations').select('id,auth_user_id,detail').eq('id',operationId).maybeSingle();
 if(stored.error)throw stored.error;
 const claim=stored.data?.detail?.authorityClaim;
 if(!stored.data||claim?.operationId!==operationId||claim?.installationId!==installationId||claim?.licenseId!==licenseId)v2Error('OPERATION_CONTEXT_REQUIRED',403);
 const customer=await customerNumber(String(stored.data.auth_user_id));
 if(claim.customerExternalId&&claim.customerExternalId!==customer)v2Error('CUSTOMER_REFERENCE_MISMATCH',403);
 const identity={installationId,licenseId,customerExternalId:customer};
 const body=await v2Json('/installations/operations?'+new URLSearchParams({...identity,operationId}),{},'deployer');
 const op=body.operation;
 if(op?.operation_id!==operationId||op.license_id!==licenseId||op.installation_id!==installationId)v2Error('OPERATION_AUTHORITY_UNVERIFIED',503);
 if(body.receipt&&(body.receipt.release_id!==op.release_id||body.receipt.phase!==op.reported_phase))v2Error('OPERATION_RECEIPT_UNVERIFIED',503);
 return body;
}
async function exactRelease(id:string,role:Role='deployer',history?:{installationId:string;licenseId:string;customerExternalId:string}){
 const body=await (history?v2HistoricalRelease(id,history):v2Json('/releases/'+encodeURIComponent(id),{},role));
 if(body.release?.id!==id||!body.release.exactly_validated||!/^[a-f0-9]{64}$/.test(body.release.checksum))v2Error('RELEASE_AUTHORITY_UNVERIFIED',403);
 return body.release;
}
export async function v2Deployment(input:any,lease:ExecutionLease){
 const identity=await v2LeaseIdentity(lease);
 if(!lease.acquired||lease.releaseId!==String(input.releaseId)||lease.installationId!==String(input.installationId)||lease.licenseId!==String(input.licenseId))v2Error('OPERATION_IDENTITY_MISMATCH');
 const phase=String(input.phase||'authorize'),action=String(input.action||'');
 const owned=phase==='authorize'?null:await v2OwnedOperation(identity.installationId,identity.licenseId,identity.operationId);
 const snapshot=owned?.operation?.authorization;
 if(owned&&(!owned.operation.authorized_at||snapshot?.releaseId!==lease.releaseId||! /^[a-f0-9]{64}$/.test(String(snapshot.checksum))))v2Error('OPERATION_AUTHORITY_UNVERIFIED',403);
 const release=phase==='authorize'?await exactRelease(String(input.releaseId),'deployer',['rollback','redeploy'].includes(action)?{installationId:identity.installationId,licenseId:identity.licenseId,customerExternalId:identity.customerExternalId}:undefined):{id:lease.releaseId,checksum:snapshot.checksum,version:snapshot.targetComponentVersions?.base??input.productVersion};
 if(!['deploy','redeploy','update','rollback'].includes(action))v2Error('V2_OPERATION_NOT_SUPPORTED');
 const payload:any={...identity,action,phase,releaseId:release.id,checksum:release.checksum,rollbackScope:input.rollbackScope??(action==='update'?'update':'base')};
 for(const key of ['channel','projectId','projectName','installedInventory','providerTargetReceiptVersion','updaterProtocol','initializationOnly','databaseProjectRef'])if(input[key]!=null&&phase==='authorize')payload[key]=input[key];
 if(phase==='completed'){
  for(const key of ['channel','projectId','projectName','deploymentId','deploymentUrl','providerTargets'])if(input[key]!=null)payload[key]=input[key];
  // Initial Base completion has an exact authorized version, not caller-invented targets.
  const supplied=input.componentState??input.components;
  payload.componentState=supplied&&typeof supplied==='object'?Object.fromEntries(Object.entries(supplied).map(([key,value]:[string,any])=>[key,{version:String(value?.version||''),status:'installed'}])):payload.rollbackScope==='base'?{base:{version:release.version,status:'installed'}}:null;
  if(!payload.componentState)v2Error('COMPONENT_RECEIPT_REQUIRED');
 }else if(phase==='failed'){
  const code=String(input.errorCode||input.resultCode||'OFS-9001');
  payload.resultCode=/^(?:[A-Z][A-Z0-9_]{0,79}|OFS-[0-9]{4})$/.test(code)?code:'OFS-9001';
 }
 const result=await v2Json('/deployment',{method:'POST',body:JSON.stringify(payload)},'deployer');
 if(result.operation_id!==lease.operationId)v2Error('OPERATION_RECEIPT_UNVERIFIED',502);
 if(phase!=='authorize')return {...result,release:{id:release.id,version:release.version,artifactSha256:release.checksum}};
 return result;
}
export async function v2Artifact(id:string){
 const lease=currentExecutionLease();
 if(!lease?.acquired||!lease.authorized||lease.releaseId!==id)v2Error('OPERATION_AUTHORITY_REQUIRED',403);
 const identity=await v2LeaseIdentity(lease),owned=await v2OwnedOperation(identity.installationId,identity.licenseId,identity.operationId),release=owned.operation?.authorization;
 if(release?.releaseId!==id||! /^[a-f0-9]{64}$/.test(String(release.checksum)))v2Error('OPERATION_AUTHORITY_UNVERIFIED',403);
 const response=await request('/releases/'+encodeURIComponent(id)+'/artifact?'+new URLSearchParams(identity),{},'deployer');
 if(!response.ok)return failure(response);
 const bytes=Buffer.from(await response.arrayBuffer());
 if(response.headers.get('x-api-version')!=='v2'||response.headers.get('x-orbitfs-sha256')!==release.checksum||createHash('sha256').update(bytes).digest('hex')!==release.checksum)v2Error('ARTIFACT_CHECKSUM_MISMATCH',422);
 return {bytes,contentType:response.headers.get('content-type')||'application/octet-stream',contentDisposition:response.headers.get('content-disposition')};
}
export async function v2DatabasePackage(id:string,releaseId?:string){
 const lease=currentExecutionLease();
 if(!lease?.acquired||!lease.authorized||!lease.releaseId||releaseId&&lease.releaseId!==releaseId)v2Error('RELEASE_OPERATION_REQUIRED',403);
 const identity=await v2LeaseIdentity(lease);
 const r=await v2Json('/database-packages/'+encodeURIComponent(id)+'?'+new URLSearchParams({...identity,release_id:lease.releaseId}),{},'deployer');
 if(r.operation_id!==lease.operationId||r.release_id!==lease.releaseId||r.package?.id!==id)v2Error('DATABASE_PACKAGE_RELEASE_MISMATCH',403);
 return r;
}
export async function v2ReleaseAction(id:string,action:string,reason:string,extra:Record<string,unknown>={},expectedFingerprint?:string){
 const release=await exactRelease(id,'billing');
 if(expectedFingerprint!==undefined&&release.fingerprint!==expectedFingerprint)v2Error('RELEASE_REVISION_CONFLICT');
 if(release.release_type!=='update')v2Error('BASE_RELEASE_CONTROLLED_BY_LICENSE_MANAGER',403);
 if(!['final_approve','final_reject','publish','republish','presentation','revise'].includes(action))v2Error('TECHNICAL_RELEASE_ACTION_REQUIRED',403);
 if(!reason.trim()||reason.length>500||!/^[a-f0-9]{64}$/.test(release.fingerprint))v2Error('RELEASE_REVIEW_REQUIRED');
 return v2Json('/releases/'+id,{method:'POST',body:JSON.stringify({...extra,action,reason,fingerprint:release.fingerprint})});
}
export async function v2Products(){
 const body=await v2Json('/products');
 const entries=[...(body.products||[]),...(body.components||[])];
 return {...body,products:entries.map((r:any)=>({...r,slug:r.storage_slug,code:r.storage_slug,product_code:r.storage_slug,validation_policy:{license_strategy:r.license_strategy,...(r.base_product_key?{base_product_key:r.base_product_key}:{})}}))};
}
export async function v2LegacyRequest(path:string,init:RequestInit={},role:Role='billing'):Promise<any>{
 const url=new URL(BASE+(path.startsWith('/api/v1/')?path.slice(7):path)),route=url.pathname.slice(7),method=String(init.method||'GET').toUpperCase();
 const body=typeof init.body==='string'?JSON.parse(init.body):{};
 if(route==='/installations/operations'&&method==='GET'&&role==='deployer')return v2OwnedOperation(url.searchParams.get('installation_id')||'',url.searchParams.get('license_id')||'',url.searchParams.get('operation_id')||'');
 if(route==='/products'&&method==='GET')return v2Products();
 if(route==='/product-groups'&&method==='GET'){const data=await v2Products();return {ok:true,groups:data.groups||[]};}
 if(route==='/deployer'&&method==='GET')return v2InstallationDetails(url.searchParams.get('installation_id')||'',url.searchParams.get('license_id')||undefined);
 if(route==='/installations'&&method==='GET')return v2InstallationList(Number(url.searchParams.get('limit')||100),url.searchParams.get('status')|| (url.searchParams.get('current_only')==='true'?'active':undefined));
 if(route==='/installations/domain'&&method==='GET')return v2LifecycleState(url.searchParams.get('installation_id')||'',url.searchParams.get('license_id')||'');
 if(route==='/license'&&method==='GET'){
  const customer=url.searchParams.get('customer_external_id'),ids=(url.searchParams.get('license_ids')||'').split(',').filter(Boolean);
  return customer?v2Licenses(customer,ids):allBillingV2Licenses(ids);
 }
 if(route==='/license'&&method==='POST'){
  if(body.customer_override===true)v2Error('TECHNICAL_LICENSE_ACTION_REQUIRED',403);
  const fields:any={product:body.product,customer_external_id:body.customer_external_id,external_reference:body.external_reference,expires_at:body.expires_at??null};
  for(const key of ['components','features','max_installations'])if(body[key]!=null)fields[key]=body[key];
  const r=await v2Json('/licenses',{method:'POST',body:JSON.stringify(fields)});
  return {...r,license:legacyLicense(r.license)};
 }
 if(route==='/releases'&&method==='GET'){
  url.searchParams.delete('include_archived');return {ok:true,api_version:'v2',releases:(await paged(route+url.search,'releases',role)).sort((a,b)=>String(b.published_at||b.created_at||'').localeCompare(String(a.published_at||a.created_at||''))||Number(b.revision||0)-Number(a.revision||0))};
 }
 if(/^\/releases\/[a-f0-9-]{36}$/i.test(route)){
  if(method==='GET')return v2Json(route,{},role);
  const action=method==='PATCH'?'presentation':String(body.action||'');
  const id=route.split('/').at(-1)!;
  if(action==='publish'||action==='republish')return v2ReleaseAction(id,action,'Explicit Billing final publication');
  if(action==='presentation'||action==='revise'){
   const allowed=['title','description','customer_notes','severity','required','changelog'];
   const input=Object.fromEntries(Object.entries(body).filter(([k])=>allowed.includes(k)));
   if(Object.keys(body).some(k=>!allowed.includes(k)&&k!=='action'))v2Error('TECHNICAL_RELEASE_ACTION_REQUIRED',403);
   return v2ReleaseAction(id,action,'Explicit Billing release presentation',{presentation:input});
  }
  v2Error('TECHNICAL_RELEASE_ACTION_REQUIRED',403);
 }
 if(route==='/release-channels'&&method==='GET')return v2Json(route,{},role);
 if(route==='/deployer/incidents'&&method==='GET')return v2Json('/diagnostics/errors',{},role);
 if(route==='/license/pulse'&&method==='GET')return v2Health();
 if(route==='/license/health'&&method==='GET')return v2Health();
 if(/^\/database-packages\/[a-f0-9-]{36}$/i.test(route)&&method==='GET')return v2DatabasePackage(route.split('/').at(-1)!);
 // No V1 retry for a rejected or unsupported V2 operation.
 v2Error('V2_CONTRACT_REQUIRED',409);
}

export async function grantPaidComponents(licenseId:string,customer:string,reference:string,components:Record<string,true>){
 const result=await v2Json('/licenses/'+encodeURIComponent(licenseId)+'/commerce',{method:'POST',body:JSON.stringify({customer_external_id:customer,external_reference:reference,components})});
 if(result.license?.id!==licenseId||result.license.customer_external_id!==customer||Object.keys(components).some(key=>result.license.components?.[key]!==true))v2Error('COMMERCE_GRANT_UNVERIFIED',502);
 return result;
}
export async function customerV2ChannelAccess(userId:string,licenseId:string){
 const customer=await customerNumber(userId);
 return v2Json('/release-channels/access?'+new URLSearchParams({license_id:licenseId,customer_external_id:customer}));
}
export async function customerV2BaseLicenses(userId:string){
 const customer=await customerNumber(userId);
 const rows=(await v2Licenses(customer)).licenses.filter((row:any)=>row.storage_product==='orbitfs_base');
 return {customer,licenses:rows};
}
export async function customerV2ChannelChange(userId:string,action:'request'|'join'|'leave',channel:string,details?:{use_case:string;environment:string;notes:string},licenseId?:string){
 const {customer,licenses}=await customerV2BaseLicenses(userId);
 const eligible=licenses.filter((row:any)=>action==='leave'||row.storage_status==='active'&&(!row.expires_at||Date.parse(row.expires_at)>Date.now()));
 const selected=licenseId?eligible.find((row:any)=>row.id===licenseId):eligible.length===1?eligible[0]:null;
 if(!selected)v2Error(eligible.length>1?'EXACT_BASE_LICENSE_REQUIRED':'ACTIVE_BASE_LICENSE_REQUIRED',409);
 return v2Json('/release-channels/access',{method:'POST',body:JSON.stringify({license_id:selected.id,customer_external_id:customer,channel,action,reason:'Authenticated customer channel '+action,...(action==='request'?details:{})})});
}

export async function enforceV2AccountBinding(userId:string,licenseId:string,state:'active'|'suspended'|'terminated',reason:string){
 const db=licenseDb(),customer=await customerNumber(userId);
 const binding=await db.from('license_bindings').select('id,admin_override,api_source').eq('auth_user_id',userId).eq('license_id',licenseId).is('archived_at',null).limit(2);
 if(binding.error)throw binding.error;
 if(!binding.data?.length||binding.data.some(row=>row.admin_override===true||row.api_source==='website'))v2Error('LICENSE_SCOPE_MISMATCH',403);
 // Re-read account state immediately before calling central enforcement. Never use a stale desired-state retry to restore an account.
 const current=await db.rpc('account_enforcement_status',{target_user:userId});
 if(current.error)throw current.error;
 const actual=current.data?.state==='banned'?'terminated':current.data?.state;
 if(actual!==state)v2Error('ACCOUNT_ENFORCEMENT_STATE_CHANGED',409);
 const result=await v2Json('/licenses/'+encodeURIComponent(licenseId)+'/account-enforcement',{method:'POST',body:JSON.stringify({customer_external_id:customer,state,reason:(reason.trim()||'Authenticated Billing account enforcement').slice(0,500)})});
 const expected=state==='terminated'?'revoked':state;
 if(result.license?.id!==licenseId||result.license.customer_external_id!==customer||result.license.storage_status!==expected)v2Error('ACCOUNT_ENFORCEMENT_RECEIPT_UNVERIFIED',502);
 return result;
}

export async function v2LifecycleState(installationId:string,licenseId:string){
 const identity=await installationIdentity(installationId,licenseId);
 const r=await v2Json('/installations/lifecycle?'+new URLSearchParams(identity),{},'deployer');
 if(r.installation_id!==installationId||r.license_id!==licenseId)v2Error('LIFECYCLE_RECEIPT_UNVERIFIED',502);
 return r;
}
export async function v2Lifecycle(input:any,lease:ExecutionLease,domain?:{mode:string;domain_name:string|null}){
 const identity=await v2LeaseIdentity(lease);
 const action=String(input.action),legacyPhase=String(input.phase),phase=legacyPhase==='waiting_license'?'completed':legacyPhase;
 if(!lease.acquired||lease.kind!=='lifecycle'||lease.lifecycleAction!==action||identity.installationId!==String(input.installationId)||identity.licenseId!==String(input.licenseId)||!['authorize','completed','failed'].includes(phase))v2Error('OPERATION_IDENTITY_MISMATCH');
 const payload:any={...identity,action,phase};
 let plan=lifecyclePlans.get(lease);
 if(phase==='authorize'){
  if(domain)payload.domain=domain;
 }else{
  if(!plan){
   const owned=await v2Json('/installations/operations?'+new URLSearchParams(identity),{},'deployer');
   plan=owned.operation?.authorization?.v2LifecyclePlan;
  }
  if(!plan||plan.action!==action||!plan.projectId||!plan.deploymentId)v2Error('LIFECYCLE_AUTHORIZATION_MISMATCH');
  if(phase==='failed'){
   const code=String(input.result_code??input.errorCode??'LIFECYCLE_FAILED');
   payload.result_code=/^(?:[A-Z][A-Z0-9_]{0,79}|OFS-[0-9]{4})$/.test(code)?code:'LIFECYCLE_FAILED';
  }else if(action==='domain'){
   const r=input.panel_domain;
   if(!r||r.mode!==plan.domain?.mode||r.domain_name!==plan.domain?.domain_name||typeof r.verified!=='boolean'||typeof r.effective_url!=='string')v2Error('PANEL_DOMAIN_AUTHORIZATION_MISMATCH');
   payload.result={projectId:plan.projectId,deploymentId:plan.deploymentId,providerSettled:true,verified:r.verified,effective_url:r.effective_url};
  }else if(action==='base_reinstall'){
   const r=input.result;
   if(r?.previousProjectId!==plan.projectId||r?.baseProjectRemoved!==true||r?.runtimeLicenceCleared!==true||input.targetReleaseId!==plan.target?.id)v2Error('LIFECYCLE_PROVIDER_RECONCILIATION_REQUIRED');
   payload.result={projectId:plan.projectId,deploymentId:plan.deploymentId,providerSettled:true,baseProjectRemoved:true,runtimeLicenceCleared:true,providerState:'removed'};
  }else{
   const removal=input.result?.removed?.panel;
   if(removal?.projectId!==plan.projectId||!(removal.removed===true||removal.missing===true))v2Error('LIFECYCLE_PROVIDER_RECONCILIATION_REQUIRED');
   payload.result={projectId:plan.projectId,deploymentId:plan.deploymentId,providerSettled:true,baseProjectRemoved:true,providerState:'removed'};
  }
 }
 const r=await v2Json('/installations/lifecycle',{method:'POST',body:JSON.stringify(payload)},'deployer');
 if(r.operation_id!==lease.operationId)v2Error('LIFECYCLE_RECEIPT_UNVERIFIED',502);
 if(phase==='authorize'){
  plan=r.plan;
  if(r.authorized!==true||plan?.action!==action||!plan.projectId||!plan.deploymentId||plan.releaseLicense!==Boolean(input.releaseLicense)||input.projectId&&plan.projectId!==input.projectId||input.deploymentId&&plan.deploymentId!==input.deploymentId||action==='base_reinstall'&&(plan.target?.id!==input.targetReleaseId||plan.target?.version!==input.targetVersion||plan.target?.channel!==input.channel)||domain&&(plan.domain?.mode!==domain.mode||plan.domain?.domain_name!==domain.domain_name))v2Error('LIFECYCLE_AUTHORIZATION_MISMATCH',403);
  lifecyclePlans.set(lease,plan);
 }else if(r.recorded!==true||r.phase!==phase)v2Error('LIFECYCLE_RECEIPT_UNVERIFIED',502);
 const baseReinstall=action==='base_reinstall'&&plan?.target?{installationId:identity.installationId,licenseId:identity.licenseId,targetReleaseId:plan.target.id,targetVersion:plan.target.version,channel:plan.target.channel}:null;
 return {...r,operationId:identity.operationId,installation_id:identity.installationId,license_id:identity.licenseId,action,phase:legacyPhase,baseReinstall,...(action==='domain'&&phase==='completed'?{panel_domain:{...plan.domain,verified:payload.result.verified,effective_url:payload.result.effective_url,project_id:plan.projectId,deployment_id:plan.deploymentId}}:{})};
}

export async function v2HistoricalRelease(id:string,identity:{installationId:string;licenseId:string;customerExternalId:string}){
 if(!UUID.test(id))v2Error('INVALID_RELEASE_ID',400);
 return v2Json('/releases/'+id+'/history?'+new URLSearchParams(identity),{},'deployer');
}
export async function v2InstallationDetails(installationId:string,licenseId?:string){
 const identity=await installationIdentity(installationId,licenseId);
 const result=await v2Json('/installations/history?'+new URLSearchParams(identity),{},'deployer');
 if(result.installation?.installation_id!==installationId||result.installation?.license_id!==identity.licenseId)v2Error('INSTALLATION_IDENTITY_MISMATCH',502);
 return result;
}
export async function v2InstallationList(limit:number,status?:string){
 if(!Number.isInteger(limit)||limit<1||limit>500||status&&!['active','released'].includes(status))v2Error('INVALID_INSTALLATION_QUERY',400);
 const numbers=new Set<string>();
 for(let offset=0;offset<10000;offset+=100){
  const r=await licenseDb().from('customers').select('customer_number').order('id').range(offset,offset+99);
  if(r.error)throw r.error;
  for(const row of r.data||[])if(row.customer_number)numbers.add(String(row.customer_number));
  if((r.data||[]).length<100)break;
  if(offset===9900)v2Error('CUSTOMER_SCOPE_LIMIT',503);
 }
 const rows:any[]=[];
 for(const customer of numbers)rows.push(...await paged('/installations?'+new URLSearchParams({customer_external_id:customer,...(status?{status}:{})}),'installations','deployer'));
 return {ok:true,installations:rows.sort((a,b)=>String(b.last_seen_at||b.first_seen_at||'').localeCompare(String(a.last_seen_at||a.first_seen_at||''))).slice(0,limit)};
}
export async function v2CustomerLicenseControl(userId:string,licenseId:string,action:'rotate'|'unlock',installationId?:string){
 const customer=await customerNumber(userId);
 if(action==='rotate'){
  const result=await v2Json('/licenses/'+encodeURIComponent(licenseId)+'/customer-rotate',{method:'POST',body:JSON.stringify({customer_external_id:customer,reason:'Explicit authenticated customer rotation',manual_action:true})});
  if(result.license?.id!==licenseId||result.license?.customer_external_id!==customer||!/^LIC-[A-Z0-9]{10}-[A-Z0-9]{10}-[A-Z0-9]{10}$/.test(String(result.license_key)))v2Error('LICENSE_ROTATION_UNVERIFIED',502);
  return result;
 }
 const matches=await paged('/installations?'+new URLSearchParams({customer_external_id:customer,license_id:licenseId,installation_id:installationId||''}),'installations','billing');
 if(matches.length!==1||matches[0].installation_id!==installationId)v2Error('INSTALLATION_IDENTITY_MISMATCH',403);
 const result=await v2Json('/installations/control',{method:'POST',body:JSON.stringify({activation_id:matches[0].id,customer_external_id:customer,action:'customer_unlock',reason:'Explicit authenticated customer unlock after undeploy',manual_action:true})});
 if(result.activation_id!==matches[0].id||result.status!=='released'||result.provider_changed!==false)v2Error('INSTALLATION_RELEASE_UNVERIFIED',502);
 return result;
}

/** Customer runtime cutover is separate from Billing's machine API selection.
 * Pass only a public verification key, never machine keys or signing secrets.
 * Called inside the existing manual, authorized customer deployment flow. */
export function customerRuntimeAuthorityEnvironment(legacyLicenseUrl:string,legacyUpdaterUrl:string):Record<string,string>{
 const version=String(process.env.ORBITFS_CUSTOMER_RUNTIME_API_VERSION||'v1').trim();
 if(version!=='v1'&&version!=='v2')v2Error('CUSTOMER_RUNTIME_API_VERSION_INVALID',503);
 if(version==='v1')return {ORBITFS_AUTHORITY_API_VERSION:'v1',ORBITFS_LICENSE_API_URL:legacyLicenseUrl,ORBITFS_ENGINE_RELEASE_PROVIDER:legacyUpdaterUrl};
 if(authorityVersion()!=='v2')v2Error('CUSTOMER_RUNTIME_CUTOVER_REQUIRES_V2_AUTHORITY',503);
 const publicKey=String(process.env.ORBITFS_V2_MAINTENANCE_PUBLIC_KEY||'').trim();
 if(!publicKey||!publicKey.includes('-----BEGIN PUBLIC KEY-----')||publicKey.includes('PRIVATE KEY'))v2Error('MAINTENANCE_PUBLIC_KEY_REQUIRED',503);
 return {ORBITFS_AUTHORITY_API_VERSION:'v2',ORBITFS_LICENSE_API_URL:v2Base()+'/runtime',ORBITFS_ENGINE_RELEASE_PROVIDER:v2Base()+'/updater',ORBITFS_V2_MAINTENANCE_PUBLIC_KEY:publicKey};
}
