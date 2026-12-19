import {TIMEOUT,timeoutSignal,providerTimeout} from './timeout-policy.mjs';
import {currentExecutionLease} from "@/lib/orbitfs-execution-context";
import {runTrackedLifecycleMutation} from "@/lib/orbitfs-base-operations";
import {randomUUID} from "node:crypto";
import {licenseDb} from "@/lib/license-api";
import {customerInstallationDbSecret,customerSupabaseServerKey,event,supabaseApi} from "@/lib/orbitfs-deployment";
import {masterInstallationLifecycle} from "@/lib/master-api";
import {serviceRpc} from "@/lib/paymentServer";

const VERCEL_API="https://api.vercel.com";
const STORAGE_BUCKET="orbitfs-files";

export type OrbitfsLifecycleAction="undeploy"|"uninstall";
export type OrbitfsLifecycleOptions={
  removeDatabase:boolean;
  removeStorage:boolean;
  releaseLicense:boolean;
};

const now=()=>new Date().toISOString();
function objectValue(value:any){return value&&typeof value==="object"&&!Array.isArray(value)?value:{}}
function nextState(install:any){
  if(install.database_initialized_at&&install.supabase_project_ref)return "awaiting_vercel";
  if(install.supabase_project_ref)return "preparing_database";
  return "awaiting_supabase";
}
function lifecycleOptions(action:OrbitfsLifecycleAction,input:any={}):OrbitfsLifecycleOptions{
  if(action==="undeploy")return {removeDatabase:false,removeStorage:false,releaseLicense:false};
  return {
    removeDatabase:input.removeDatabase===true,
    removeStorage:input.removeStorage===true,
    releaseLicense:input.releaseLicense===true,
  };
}
async function runtimeLicenseRegistration(install:any){
  const registration=objectValue(objectValue(install?.metadata).licenseRegistration);
  if(registration?.valid===true&&String(registration.installationId||"")===String(install?.installation_id||""))return registration;
  if(!install?.supabase_project_ref||!install?.database_initialized_at)return null;
  try{
    const result=await customerDatabaseQuery(install,`select metadata from public.orbitfs_license where id='primary' limit 1;`);
    const row=managementRows(result)[0]||null;
    const metadata=objectValue(row?.metadata);
    const masterLicenseId=String(metadata.masterLicenseId||metadata.master_license_id||"").trim();
    const installationId=String(metadata.installationId||metadata.installation_id||"").trim();
    if(masterLicenseId&&installationId===String(install.installation_id||"")){
      return {valid:true,masterLicenseId,installationId,keyHint:metadata.keyHint||null,source:"customer_database"};
    }
  }catch{}
  return null;
}
function managementRows(value:any):any[]{
  if(Array.isArray(value))return value;
  for(const key of ["rows","data","result","results"]){
    const nested=value?.[key];
    if(Array.isArray(nested))return nested;
    if(nested&&typeof nested==="object"){
      const rows=managementRows(nested);
      if(rows.length)return rows;
    }
  }
  return [];
}

async function installationVercelApi(install:any,path:string,init:RequestInit={}){
  const token=String(await serviceRpc("service_orbitfs_provider_secret",{p_user_id:install.auth_user_id,p_provider:"vercel",p_key:"access_token"})||"").trim();
  if(!token)throw Object.assign(new Error("Vercel API access is not connected"),{status:409,code:"VERCEL_NOT_CONNECTED"});
  const url=new URL(path,VERCEL_API);if(install.vercel_team_id)url.searchParams.set("teamId",String(install.vercel_team_id));
  const r=await fetch(url,{...init,signal:timeoutSignal(providerTimeout(init.method),init.signal),headers:{authorization:`Bearer ${token}`,"content-type":"application/json",...(init.headers||{})},cache:"no-store"});
  if(!r.ok)throw Object.assign(new Error(`Vercel API ${r.status}: ${await r.text()}`),{status:r.status>=500?502:r.status,code:"VERCEL_LIFECYCLE_FAILED"});
  return r.status===204?null:r.json();
}

async function customerDatabaseQuery(install:any,query:string){
  if(!install?.supabase_project_ref)throw Object.assign(new Error("Customer Supabase project is not selected"),{status:409,code:"SUPABASE_PROJECT_REQUIRED"});
  return supabaseApi(install.auth_user_id,`/projects/${install.supabase_project_ref}/database/query`,{method:"POST",body:JSON.stringify({query})});
}

async function engineHostState(install:any,strict=false){
  if(!install?.supabase_project_ref||!install?.database_initialized_at)return null;
  try{
    const result=await customerDatabaseQuery(install,`select value from public.orbitfs_settings where scope_type='global' and scope_id='' and key='engine_host.shared' limit 1;`);
    const row=managementRows(result)[0]||null;
    const state=row?.value&&typeof row.value==="object"?row.value:null;
    if(state&&String(state.installationId||"")!==String(install.installation_id||""))throw Object.assign(new Error("Engine host belongs to another installation."),{status:409,code:"ENGINE_INSTALLATION_MISMATCH"});
    return state;
  }catch(error){if(strict)throw error;return null}
}

async function prepareRuntime(install:any,action:OrbitfsLifecycleAction){
  // Lifecycle orchestration belongs to Billing Store. Base/Engine are the products being
  // managed and do not need a deployer-control endpoint merely to be removed from Vercel.
  // Customer database/storage cleanup is handled explicitly below according to the plan.
  return {
    supported:true,
    prepared:true,
    owner:"billing_store",
    action,
    installationId:String(install?.installation_id||""),
    reason:"billing_store_owns_lifecycle_orchestration",
    error:null as string|null
  };
}

async function resetEngineHostState(install:any){
  if(!install?.supabase_project_ref||!install?.database_initialized_at)return;
  const stamp=now();
  await customerDatabaseQuery(install,`update public.orbitfs_settings
set value=jsonb_build_object(
  'version',1,'state','not_deployed','provider','vercel','installationId',to_jsonb('${String(install.installation_id||"").replaceAll("'","''")}'::text),
  'installationRoute','billing_store','panelUrl',null,'hostUrl',null,'projectId',null,'projectName',null,
  'deploymentId',null,'deploymentUrl',null,'distribution',null,'releaseVersion',null,'releaseId',null,
  'releaseChannel',null,'releaseSha256',null,'releaseSourceCommit',null,'releaseFileCount',null,
  'pendingDeploymentId',null,'pendingDeploymentUrl',null,'pendingReleaseVersion',null,'pendingReleaseId',null,
  'pendingReleaseChannel',null,'pendingReleaseSha256',null,'pendingReleaseSourceCommit',null,'pendingReleaseFileCount',null,
  'pendingReleaseInventory',null,'pendingReleaseComponents','[]'::jsonb,'pendingReleaseComponentVersions','{}'::jsonb,
  'updaterConnected',false,'updaterConnectedAt',null,'updaterProvider',null,'updaterProtocol',null,
  'updaterLastVerifiedAt',null,'updaterLastError',null,'linkedAt',null,'linkedByUserId',null,
  'lastSyncAt',null,'lastHealthAt',null,'lastError',null,'createdAt',coalesce(value->'createdAt',to_jsonb('${stamp.replaceAll("'","''")}'::text)),
  'updatedAt',to_jsonb('${stamp.replaceAll("'","''")}'::text)
),updated_at=now()
where scope_type='global' and scope_id='' and key='engine_host.shared';`);
}

async function rotatePreservedDatabaseIdentity(install:any,nextInstallationId:string){
  if(!install?.supabase_project_ref||!install?.database_initialized_at)return;
  const id=nextInstallationId.replaceAll("'","''");
  await customerDatabaseQuery(install,`update public.orbitfs_settings
set value=jsonb_set(coalesce(value,'{}'::jsonb),'{installationId}',to_jsonb('${id}'::text),true),updated_at=now()
where scope_type='global' and scope_id='' and key='installation.route';

update public.orbitfs_license
set license_key=null,
    status='unconfigured',
    plan=null,
    licensed_to=null,
    expires_at=null,
    metadata=jsonb_build_object('installationId','${id}','releasedAt',now()),
    updated_at=now()
where id='primary';`);
  await resetEngineHostState({...install,installation_id:nextInstallationId});
}

async function removeVercelProject(install:any,projectId:string|null|undefined,label:string){
  const id=String(projectId||"").trim();
  if(!id)return {removed:false,missing:true,label};
  try{
    const project=await installationVercelApi(install,`/v9/projects/${encodeURIComponent(id)}`);
    if(String(project?.id||"")!==id)throw Object.assign(new Error("Provider project identity could not be verified."),{status:409,code:"PROJECT_IDENTITY_MISMATCH"});
    await installationVercelApi(install,`/v9/projects/${encodeURIComponent(id)}`,{method:"DELETE"});
    try{await installationVercelApi(install,`/v9/projects/${encodeURIComponent(id)}`);}
    catch(error:any){if(Number(error?.status)===404)return {removed:true,missing:false,label,projectId:id};throw error;}
    throw Object.assign(new Error("Provider project deletion is not yet confirmed."),{status:409,code:"PROVIDER_RECONCILIATION_REQUIRED"});
  }catch(error:any){
    if(Number(error?.status)===404)return {removed:false,missing:true,label,projectId:id};
    throw error;
  }
}

async function removeOrbitfsStorage(install:any){
  if(!install?.supabase_project_ref)return {removed:false,missing:true};
  const secret=await customerSupabaseServerKey(install);
  const base=`https://${install.supabase_project_ref}.supabase.co/storage/v1`;
  const headers={authorization:`Bearer ${secret}`,apikey:secret,"content-type":"application/json"};
  const empty=await fetch(`${base}/bucket/${encodeURIComponent(STORAGE_BUCKET)}/empty`,{method:"POST",headers,signal:AbortSignal.timeout(TIMEOUT.providerWrite)});
  const emptyError=empty.ok?"":await empty.text();
  if(empty.status===404||/NoSuchBucket|Bucket not found/i.test(emptyError))return {removed:false,missing:true};
  if(!empty.ok)throw Object.assign(new Error(`Supabase Storage empty failed (${empty.status}): ${emptyError}`),{status:502,code:"STORAGE_EMPTY_FAILED"});
  let last="";
  for(let attempt=0;attempt<8;attempt++){
    const del=await fetch(`${base}/bucket/${encodeURIComponent(STORAGE_BUCKET)}`,{method:"DELETE",headers,signal:AbortSignal.timeout(TIMEOUT.providerWrite)});
    const deleteError=del.ok?"":await del.text();
    if(del.ok||del.status===404||/NoSuchBucket|Bucket not found/i.test(deleteError))return {removed:del.ok,missing:!del.ok};
    last=deleteError;
    if(!/not empty|contains|objects/i.test(last))throw Object.assign(new Error(`Supabase Storage delete failed (${del.status}): ${last}`),{status:502,code:"STORAGE_DELETE_FAILED"});
    await new Promise(resolve=>setTimeout(resolve,750));
  }
  throw Object.assign(new Error("Supabase Storage cleanup is still processing. Retry uninstall to finish deleting the OrbitFS storage bucket."),{status:409,code:"STORAGE_CLEANUP_PENDING",detail:last});
}

async function removeOrbitfsDatabase(install:any){
  const sql=`do $$
declare r record;
begin
  for r in
    select n.nspname,c.relname,c.relkind
    from pg_class c join pg_namespace n on n.oid=c.relnamespace
    where n.nspname='public'
      and (c.relname like 'orbitfs\\_%' escape '\\' or c.relname like 'mcp\\_%' escape '\\' or c.relname like 'studio\\_%' escape '\\' or c.relname like 'apex\\_%' escape '\\')
      and c.relkind in ('r','p','v','m')
  loop
    execute case r.relkind
      when 'v' then format('drop view if exists public.%I cascade',r.relname)
      when 'm' then format('drop materialized view if exists public.%I cascade',r.relname)
      else format('drop table if exists public.%I cascade',r.relname)
    end;
  end loop;

  for r in
    select p.oid::regprocedure::text as signature
    from pg_proc p join pg_namespace n on n.oid=p.pronamespace
    where n.nspname='public'
      and (p.proname like 'orbitfs\\_%' escape '\\' or p.proname like 'mcp\\_%' escape '\\' or p.proname like 'studio\\_%' escape '\\' or p.proname like 'apex\\_%' escape '\\')
  loop
    execute 'drop function if exists '||r.signature||' cascade';
  end loop;

  if to_regclass('private.orbitfs_runtime_secret') is not null then
    drop table private.orbitfs_runtime_secret cascade;
  end if;
end $$;
notify pgrst,'reload schema';`;
  await customerDatabaseQuery(install,sql);
  return {removed:true};
}

async function updateJob(id:string,patch:any){
  const {data,error}=await licenseDb().from("orbitfs_lifecycle_jobs").update({...patch,updated_at:now()}).eq("id",id).select().single();
  if(error)throw error;
  return data;
}

async function addJobStep(job:any,step:any){
  const steps=Array.isArray(job?.steps)?[...job.steps]:[];
  steps.push({at:now(),...step});
  return updateJob(job.id,{steps,current_step:step.step||job.current_step});
}

export async function planOrbitfsLifecycle(install:any,action:OrbitfsLifecycleAction,input:any={}){
  const options=lifecycleOptions(action,input);
  const engine=await engineHostState(install,true);
  const registration=await runtimeLicenseRegistration(install);
  const plan={
    version:1,
    action,
    installationId:String(install.installation_id||""),
    options,
    resources:{
      panel:{projectId:install.vercel_project_id||null,projectName:install.vercel_project_name||null,willDelete:Boolean(install.vercel_project_id)},
      engineHost:{projectId:engine?.projectId||null,projectName:engine?.projectName||null,hostUrl:engine?.hostUrl||null,willDelete:Boolean(engine?.projectId)},
      database:{projectRef:install.supabase_project_ref||null,initialized:Boolean(install.database_initialized_at),willDelete:action==="uninstall"&&options.removeDatabase},
      storage:{bucket:STORAGE_BUCKET,willDelete:action==="uninstall"&&options.removeStorage},
      license:{masterLicenseId:registration?.masterLicenseId||null,keyHint:registration?.keyHint||null,registered:Boolean(registration),willRelease:action==="uninstall"&&options.releaseLicense},
    },
    preserves:{
      supabaseProject:true,
      database:action==="undeploy"||!options.removeDatabase,
      storage:action==="undeploy"||!options.removeStorage,
      licenseBinding:action==="undeploy"||!options.releaseLicense,
      installationId:action==="undeploy",
    },
    steps:[
      ...(registration?[{id:"authority",label:"Authorize lifecycle with License Manager"}]:[]),
      {id:"runtime",label:"Prepare Base runtime for shutdown"},
      ...(engine?.projectId?[{id:"engine",label:"Remove Shared Engine Host Vercel project"}]:[]),
      ...(install.vercel_project_id?[{id:"panel",label:"Remove OrbitFS Panel Vercel project"}]:[]),
      ...(action==="uninstall"&&options.removeStorage?[{id:"storage",label:"Empty and remove OrbitFS Storage bucket"}]:[]),
      ...(action==="uninstall"&&options.removeDatabase?[{id:"database",label:"Remove OrbitFS-owned database objects"}]:[]),
      ...(action==="uninstall"&&options.releaseLicense&&registration?[{id:"license",label:"Release License Manager installation binding"}]:[]),
      {id:"finalize",label:action==="undeploy"?"Keep installation ready for redeploy":"Mark installation uninstalled and retain audit history"},
    ],
  };
  const {data,error}=await licenseDb().from("orbitfs_lifecycle_jobs").insert({
    installation_id:install.id,auth_user_id:install.auth_user_id,action,status:"planned",options,plan,steps:[],
  }).select().single();
  if(error)throw error;
  await event(install,`lifecycle.${action}.planned`,"info",`${action==="undeploy"?"Undeploy":"Uninstall"} plan created`,{jobId:data.id,options,plan:plan.resources});
  return {job:data,plan};
}

export async function clearPanelRegistration(install:any,reason="Panel project is not deployed"){
  const patch={state:nextState(install),vercel_project_id:null,vercel_project_name:null,vercel_deployment_id:null,deployment_url:null,production_url:null,release_version:null,release_id:null,release_sha256:null,release_source_commit:null,previous_release_version:null,latest_available_release:null,health_status:"unknown",last_health_at:null,last_error:null};
  const {data,error}=await licenseDb().from("orbitfs_installations").update(patch).eq("id",install.id).select().single();
  if(error)throw error;
  await event(data,"panel.registration_cleared","warning",reason,{previousProjectId:install.vercel_project_id||null,teamId:install.vercel_team_id||null});
  return data;
}

/** Read-only verification of a completed data-preserving lifecycle plan.
 * Never repeat a project deletion, database cleanup or licence release here.
 */
export async function verifyPreservedLifecycleRecovery(install:any,job:any,licenseId:string){
  const reject=()=>{throw Object.assign(new Error("The preserved lifecycle provider state cannot be verified."),{status:409,code:"PROVIDER_RECONCILIATION_REQUIRED"});};
  const plan=job?.plan,resources=plan?.resources;
  if(!resources||!["undeploy","uninstall"].includes(job.action)||job.status!=="completed"||!job.options||Object.values(job.options).some(value=>value!==false)||plan.installationId!==String(install.installation_id)||String(resources.database?.projectRef||"")!==String(install.supabase_project_ref||"")||Boolean(resources.database?.initialized)!==Boolean(install.database_initialized_at)||install.vercel_project_id||install.vercel_deployment_id||install.production_url||String(install.state)!==(job.action==="undeploy"?nextState(install):"uninstalled"))reject();
  if(resources.license?.registered&&String(resources.license.masterLicenseId||"")!==licenseId)reject();
  for(const [group,resource] of [["panel",resources.panel],["engineHost",resources.engineHost]] as const){
    const id=String(resource?.projectId||"");
    if(!id)continue;
    const removed=job.result?.removed?.[group];
    if(String(removed?.projectId||"")!==id||!(removed?.removed===true||removed?.missing===true))reject();
    // Use the same installation-pinned team as the original lifecycle.
    let missing=false;
    try{await installationVercelApi(install,"/v9/projects/"+encodeURIComponent(id));}
    catch(error:any){if(Number(error?.status)===404)missing=true;else throw error;}
    if(!missing)reject();
  }
  if(install.database_initialized_at){
    const engine=await engineHostState(install,true);
    if(engine&&(engine.projectId||engine.deploymentId||engine.pendingDeploymentId||engine.pendingReleaseId||engine.state!=="not_deployed"))reject();
    if(resources.license?.registered){
      const rows=managementRows(await customerDatabaseQuery(install,"select metadata from public.orbitfs_license where id='primary' limit 1;"));
      const metadata=rows[0]?.metadata;
      if(String(metadata?.installationId||metadata?.installation_id||"")!==String(install.installation_id)||String(metadata?.masterLicenseId||metadata?.master_license_id||"")!==licenseId)reject();
    }
  }
}
export async function reconcileOrbitfsInstallation(install:any){
  if(!install?.vercel_project_id)return install;
  try{await installationVercelApi(install,`/v9/projects/${encodeURIComponent(install.vercel_project_id)}`);return install}
  catch(e:any){if(Number(e?.status)!==404)throw e;return clearPanelRegistration(install,"The customer Vercel project no longer exists. OrbitFS kept the Supabase database and cleared the stale Panel registration.")}
}

export async function executeOrbitfsLifecycle(install:any,action:OrbitfsLifecycleAction,input:any={}){
  const options=lifecycleOptions(action,input);
  let job:any=null;
  if(input.jobId){
    const result=await licenseDb().from("orbitfs_lifecycle_jobs").select("*").eq("id",String(input.jobId)).eq("installation_id",install.id).eq("auth_user_id",install.auth_user_id).maybeSingle();
    if(result.error)throw result.error;
    if(!result.data)throw Object.assign(new Error("Confirmed lifecycle plan was not found."),{status:404,code:"LIFECYCLE_JOB_NOT_FOUND"});
    job=result.data;
  }else{
    if(options.removeDatabase||options.removeStorage||options.releaseLicense)throw Object.assign(new Error("Destructive or licence-release actions require an exact confirmed lifecycle plan."),{status:409,code:"LIFECYCLE_PLAN_REQUIRED"});
    job=(await planOrbitfsLifecycle(install,action,options)).job;
  }
  if(job.action!==action||Object.keys(options).some(key=>Boolean(job.options?.[key])!==options[key as keyof OrbitfsLifecycleOptions]))throw Object.assign(new Error("Lifecycle plan options differ from the confirmed request."),{status:409,code:"LIFECYCLE_JOB_MISMATCH"});
  if(job.status==="completed"){
    const receipt=await licenseDb().from("orbitfs_deployment_operations").select("id,state,result").eq("installation_id",install.id).eq("idempotency_key","lifecycle-"+String(job.id)).maybeSingle();
    if(receipt.error)throw receipt.error;
    if(receipt.data?.state!=="completed"||String(receipt.data.result?.jobId||"")!==String(job.id))throw Object.assign(new Error("The lifecycle job is locally complete but its authoritative operation must be reconciled."),{status:409,code:"OPERATION_RECONCILIATION_REQUIRED",operationId:receipt.data?.id||null});
    return {installation:install,job,result:job.result,replayed:true};
  }
  if(job.plan?.installationId!==String(install.installation_id||""))throw Object.assign(new Error("Lifecycle plan installation identity changed."),{status:409,code:"LIFECYCLE_JOB_MISMATCH"});
  if(job.status!=="planned")throw Object.assign(new Error("The previous lifecycle attempt requires reconciliation."),{status:409,code:"OPERATION_RECONCILIATION_REQUIRED"});
  return runTrackedLifecycleMutation({install,action,jobId:String(job.id),options,execute:fresh=>executeLifecycleLocked(fresh,action,options,job)});
}

async function executeLifecycleLocked(install:any,action:OrbitfsLifecycleAction,options:OrbitfsLifecycleOptions,job:any){
  const lease=currentExecutionLease();
  const licenseId=String(lease?.licenseId||"");
  if(!lease?.acquired||lease.kind!=="lifecycle"||!licenseId||lease.installationId!==String(install.installation_id))throw Object.assign(new Error("Lifecycle operation ownership is required."),{status:409,code:"OPERATION_CONTEXT_REQUIRED"});
  const registration=await runtimeLicenseRegistration(install);
  if(registration?.masterLicenseId&&String(registration.masterLicenseId)!==licenseId)throw Object.assign(new Error("Runtime licence differs from the authoritative Billing binding."),{status:409,code:"LICENSE_BINDING_MISMATCH"});
  const engine=await engineHostState(install,true);
  const plan=job.plan?.resources;
  if(!plan||String(plan.panel?.projectId||"")!==String(install.vercel_project_id||"")||String(plan.engineHost?.projectId||"")!==String(engine?.projectId||"")||String(plan.database?.projectRef||"")!==String(install.supabase_project_ref||""))throw Object.assign(new Error("Provider resources changed after planning. Create a new lifecycle plan."),{status:409,code:"LIFECYCLE_PLAN_STALE"});
  const databaseRef=String(install.supabase_project_ref||"");
  let storeRef="";
  try{storeRef=new URL(process.env.NEXT_PUBLIC_SUPABASE_URL||"").hostname.split(".")[0]||""}catch{}
  if(databaseRef&&databaseRef===storeRef)throw Object.assign(new Error("The Billing database cannot be modified as a customer installation."),{status:403,code:"CUSTOMER_DATABASE_TARGET_INVALID"});
  let current=install;
  const result:any={action,options,jobId:job.id,removed:{},warnings:[]};

  await masterInstallationLifecycle({action,phase:"authorize",licenseId,installationId:install.installation_id,releaseLicense:options.releaseLicense,projectId:install.vercel_project_id||null,deploymentId:install.vercel_deployment_id||null});
  job=await updateJob(job.id,{status:"running",started_at:job.started_at||now(),current_step:"authority",error_code:null,error_message:null});
  const starting=await licenseDb().from("orbitfs_installations").update({state:action==="undeploy"?"undeploying":"uninstalling",last_error:null,updated_at:now()}).eq("id",install.id);
  if(starting.error)throw starting.error;

  try{
    job=await addJobStep(job,{step:"authority",status:"ok",message:"License Manager authorized lifecycle action"});

    job=await updateJob(job.id,{current_step:"runtime"});
    const runtime=await prepareRuntime(install,action);
    result.runtime=runtime;
    job=await addJobStep(job,{step:"runtime",status:runtime?.prepared===true?"ok":"warning",message:runtime?.prepared===true?"Base runtime prepared for removal":String(runtime?.reason||runtime?.error||"Runtime preparation unavailable")});

    if(engine?.projectId&&String(engine.projectId)!==String(install.vercel_project_id||"")){
      job=await updateJob(job.id,{current_step:"engine"});
      result.removed.engineHost=await removeVercelProject(install,engine.projectId,"Shared Engine Host");
      job=await addJobStep(job,{step:"engine",status:"ok",message:result.removed.engineHost.removed?"Shared Engine Host removed":"Shared Engine Host already absent"});
    }
    if(!options.removeDatabase&&install.database_initialized_at){
      await resetEngineHostState(install);
    }

    if(install.vercel_project_id){
      job=await updateJob(job.id,{current_step:"panel"});
      result.removed.panel=await removeVercelProject(install,install.vercel_project_id,"OrbitFS Panel");
      job=await addJobStep(job,{step:"panel",status:"ok",message:result.removed.panel.removed?"OrbitFS Panel removed":"OrbitFS Panel already absent"});
    }

    if(action==="undeploy"){
      current=await clearPanelRegistration({...install,state:"undeploying"},"OrbitFS undeployed. Customer Supabase data, runtime licence and installation ID were preserved.");
      if(licenseId)await masterInstallationLifecycle({action,phase:"completed",licenseId,installationId:install.installation_id,releaseLicense:false,result});
      job=await addJobStep(job,{step:"finalize",status:"ok",message:"Installation preserved and ready for redeploy"});
      job=await updateJob(job.id,{status:"completed",completed_at:now(),current_step:"complete",result});
      await event(current,"lifecycle.undeploy.completed","ok","OrbitFS undeployed. Database, storage, licence binding and installation ID were preserved.",{jobId:job.id,result});
      return {installation:current,job,result};
    }

    if(options.removeStorage){
      job=await updateJob(job.id,{current_step:"storage"});
      result.removed.storage=await removeOrbitfsStorage(install);
      job=await addJobStep(job,{step:"storage",status:"ok",message:result.removed.storage.missing?"OrbitFS Storage bucket already absent":"OrbitFS Storage bucket removed"});
    }

    if(options.removeDatabase){
      job=await updateJob(job.id,{current_step:"database"});
      result.removed.database=await removeOrbitfsDatabase(install);
      job=await addJobStep(job,{step:"database",status:"ok",message:"OrbitFS-owned database objects removed"});
    }

    if(licenseId){
      job=await updateJob(job.id,{current_step:"license"});
      await masterInstallationLifecycle({action,phase:"completed",licenseId,installationId:install.installation_id,releaseLicense:options.releaseLicense,result});
      job=await addJobStep(job,{step:"license",status:options.releaseLicense?"ok":"skipped",message:options.releaseLicense?"License Manager installation binding released":"Licence binding preserved"});
    }

    const metadata=objectValue(install.metadata);
    const lifecycle=objectValue(metadata.lifecycle);
    const nextMetadata={...metadata,lifecycle:{...lifecycle,lastUninstall:{at:now(),installationId:install.installation_id,options,result}}};
    if(options.releaseLicense||options.removeDatabase)delete nextMetadata.licenseRegistration;
    const nextInstallationId=options.releaseLicense?`ofs_${randomUUID().replaceAll("-","")}`:String(install.installation_id||"");
    if(options.releaseLicense){
      result.nextInstallationId=nextInstallationId;
      if(!options.removeDatabase)await rotatePreservedDatabaseIdentity(install,nextInstallationId);
    }
    const patch:any={
      state:"uninstalled",installation_id:nextInstallationId,vercel_project_id:null,vercel_project_name:null,vercel_deployment_id:null,deployment_url:null,production_url:null,
      health_status:"unknown",last_health_at:null,last_error:null,metadata:nextMetadata,updated_at:now(),
    };
    if(options.removeDatabase){
      Object.assign(patch,{database_initialized_at:null,schema_version:null,release_version:null,release_id:null,release_sha256:null,release_source_commit:null,previous_release_version:null,latest_available_release:null,applied_update_version:null,applied_update_id:null,applied_update_sha256:null,applied_update_source_commit:null});
    }
    const updated=await licenseDb().from("orbitfs_installations").update(patch).eq("id",install.id).select().single();
    if(updated.error)throw updated.error;
    current=updated.data;
    job=await addJobStep(job,{step:"finalize",status:"ok",message:"Installation marked uninstalled; lifecycle history retained"});
    job=await updateJob(job.id,{status:"completed",completed_at:now(),current_step:"complete",result});
    await event(current,"lifecycle.uninstall.completed","ok","OrbitFS uninstalled according to the selected cleanup options.",{jobId:job.id,options,result});
    return {installation:current,job,result};
  }catch(error:any){
    const code=String(error?.code||"LIFECYCLE_FAILED");
    const message=String(error?.message||"OrbitFS lifecycle operation failed");
    if(licenseId&&!lease.reported)await masterInstallationLifecycle({action,phase:"failed",licenseId,installationId:install.installation_id,releaseLicense:options.releaseLicense,error:message,result}).catch(()=>{});
    const steps=Array.isArray(job?.steps)?job.steps:[];
    await updateJob(job.id,{status:steps.length?"partial":"failed",completed_at:now(),error_code:code,error_message:message,result}).catch(()=>{});
    try{await licenseDb().from("orbitfs_installations").update({state:"failed",last_error:message,updated_at:now()}).eq("id",install.id)}catch{}
    await event(install,`lifecycle.${action}.failed`,"error",message,{jobId:job.id,code,options,result}).catch(()=>{});
    throw error;
  }
}

// Backward-compatible wrappers used by older callers.
export async function undeployOrbitfsPanel(install:any){
  return (await executeOrbitfsLifecycle(install,"undeploy",{})).installation;
}
export async function deregisterOrbitfsInstallation(install:any,removePanel=true){
  const outcome=await executeOrbitfsLifecycle(install,"uninstall",{removeDatabase:false,removeStorage:false,releaseLicense:true,removePanel});
  return {ok:true,id:outcome.installation.id,installationId:outcome.installation.installation_id,supabaseProjectRef:outcome.installation.supabase_project_ref||null,job:outcome.job};
}
