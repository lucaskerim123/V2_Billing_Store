import {baseIdempotencyKey,runTrackedLifecycleMutation} from "@/lib/orbitfs-base-operations";
import {licenseDb} from "@/lib/license-api";
import {masterAuthorizeInstallationPanelDomain,masterInstallationPanelDomain,masterRecordInstallationPanelDomain} from "@/lib/master-api";
import {event,httpError,loadInstallation,requireOrbitUser,syncDeployment,vercelApi} from "@/lib/orbitfs-deployment";

function normalizeHost(value:unknown){
  return String(value||"").trim().toLowerCase().replace(/^https?:\/\//,"").replace(/\/$/,"");
}
function normalizeVercelAlias(value:unknown){
  const raw=normalizeHost(value);
  const domain=raw.endsWith(".vercel.app")?raw:`${raw}.vercel.app`;
  const slug=domain.slice(0,-".vercel.app".length);
  if(!slug||slug.includes(".")||slug.length>63||!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(slug)){
    throw Object.assign(new Error("Enter a valid Vercel address such as my-orbitfs.vercel.app."),{status:400,code:"BASE_VERCEL_ALIAS_INVALID"});
  }
  return domain;
}
function normalizeCustomDomain(value:unknown){
  const domain=normalizeHost(value);
  if(!domain||domain.endsWith(".vercel.app")||domain.length>253||!domain.includes(".")||!/^([a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(domain)){
    throw Object.assign(new Error("Enter a valid custom domain such as orbitfs.example.com."),{status:400,code:"BASE_CUSTOM_DOMAIN_INVALID"});
  }
  return domain;
}
function aliasUnavailable(error:any){
  const message=String(error?.message||"").toLowerCase();
  return /alias.*(already|in use)|already.*(used|assigned|exists)|domain.*(in use|assigned)|alias_in_use|forbidden.*alias/.test(message);
}
function dnsValues(value:any):string[]{
  if(value==null)return [];
  if(typeof value==="string"||typeof value==="number"){
    const out=String(value).trim();
    return out?[out]:[];
  }
  if(Array.isArray(value))return [...new Set(value.flatMap(dnsValues))];
  if(typeof value==="object"){
    for(const key of ["value","target","hostname","address"]){
      if(value[key]!=null)return dnsValues(value[key]);
    }
  }
  return [];
}
function dnsNameservers(value:any):string[]{
  if(!value)return [];
  if(Array.isArray(value))return [...new Set(value.flatMap((item:any)=>typeof item==="string"?[item]:dnsValues(item)))];
  return dnsValues(value);
}
function uniqueDnsRecords(records:any[]){
  const seen=new Set<string>();
  return records.filter(record=>{
    const key=[record.type,record.name,record.value].map(value=>String(value||"").trim().toLowerCase()).join("|");
    if(!record.type||!record.name||!record.value||seen.has(key))return false;
    seen.add(key);return true;
  });
}
async function customDomainDns(install:any,domainInput:unknown,entryInput?:any){
  const domain=normalizeCustomDomain(domainInput);
  let entry=entryInput||null;
  if(!entry){
    try{
      const domains=await projectDomains(install);
      entry=domains.find((item:any)=>normalizeHost(item?.name)===domain)||null;
    }catch{}
  }
  let config:any=null,configError:string|null=null;
  try{
    config=await vercelApi(String(install.auth_user_id),`/v6/domains/${encodeURIComponent(domain)}/config`,{method:"GET"});
  }catch(error:any){
    configError=String(error?.message||"Vercel did not return domain configuration details.");
  }
  const records:any[]=[];
  for(const verification of Array.isArray(entry?.verification)?entry.verification:[]){
    const type=String(verification?.type||"TXT").trim().toUpperCase();
    const name=normalizeHost(verification?.domain)||String(verification?.domain||domain).trim()||domain;
    const value=String(verification?.value||"").trim();
    if(value)records.push({type,name,value,purpose:"ownership",reason:verification?.reason||"Vercel domain ownership verification"});
  }
  for(const value of dnsValues(config?.recommendedCNAME))records.push({type:"CNAME",name:domain,value,purpose:"routing",reason:"Point this hostname to Vercel"});
  for(const value of dnsValues(config?.recommendedIPv4))records.push({type:"A",name:domain,value,purpose:"routing",reason:"Point this hostname to Vercel"});
  for(const value of dnsValues(config?.recommendedIPv6))records.push({type:"AAAA",name:domain,value,purpose:"routing",reason:"Point this hostname to Vercel"});
  const nameservers=dnsNameservers(config?.recommendedNameservers||config?.nameservers);
  const verified=entry?.verified===true;
  const misconfigured=entry?.misconfigured===true||config?.misconfigured===true;
  return {
    domain,
    verified,
    misconfigured,
    configured:Boolean(verified&&!misconfigured&&configError===null&&config?.misconfigured===false),
    configuredBy:config?.configuredBy||null,
    records:uniqueDnsRecords(records),
    nameservers,
    configError
  };
}
function generatedDomain(install:any){
  const name=String(install?.vercel_project_name||"").trim().toLowerCase();
  return name?`${name}.vercel.app`:"";
}
async function authorityLicenseId(install:any,userId:string){
  const bindingId=String(install?.license_binding_id||"").trim();
  if(!bindingId)throw Object.assign(new Error("This Base installation is not linked to an authoritative licence."),{status:409,code:"LICENSE_BINDING_REQUIRED"});
  const result=await licenseDb().from("license_bindings").select("license_id").eq("id",bindingId).eq("auth_user_id",String(userId)).is("archived_at",null).maybeSingle();
  if(result.error)throw result.error;
  if(!result.data?.license_id)throw Object.assign(new Error("This Base installation is not linked to an authoritative licence."),{status:409,code:"LICENSE_BINDING_REQUIRED"});
  return String(result.data.license_id);
}
async function projectDomains(install:any){
  if(!install?.vercel_project_id)return [];
  const result=await vercelApi(String(install.auth_user_id),`/v9/projects/${encodeURIComponent(String(install.vercel_project_id))}/domains`,{method:"GET"});
  return Array.isArray(result?.domains)?result.domains:[];
}
function panelDomain(authority:any){
  const value=authority?.panel_domain&&typeof authority.panel_domain==="object"?authority.panel_domain:{};
  return {
    mode:["generated","vercel","custom"].includes(String(value.mode||""))?String(value.mode):"generated",
    domainName:normalizeHost(value.domain_name)||null,
    generatedDomain:normalizeHost(value.generated_domain)||null,
    verified:value.verified===true,
    effectiveUrl:value.effective_url||null,
    updatedAt:value.updated_at||null,
    deploymentLocked:value.deployment_locked===true,
    deploymentLockReason:value.deployment_lock_reason||null
  };
}
async function cacheAuthorityState(install:any,state:any){
  const now=new Date().toISOString();
  const metadata={
    ...(install?.metadata&&typeof install.metadata==="object"?install.metadata:{}),
    baseDomain:{
      authority:"license-manager",
      mode:state.mode,
      domainName:state.domainName,
      verified:state.verified===true,
      effectiveUrl:state.effectiveUrl||null,
      updatedAt:state.updatedAt||now,
      cachedAt:now
    }
  };
  const result=await licenseDb().from("orbitfs_installations").update({metadata,updated_at:now}).eq("id",install.id).eq("auth_user_id",install.auth_user_id).select().single();
  if(result.error)throw result.error;
  return result.data;
}
async function domainState(install:any,authority:any,domains:any[]){
  const state=panelDomain(authority);
  const generated=state.generatedDomain||generatedDomain(install)||null;
  const domain=state.mode==="generated"?generated:state.domainName;
  const selected=domain?domains.find((item:any)=>normalizeHost(item?.name)===domain&&!item?.redirect&&!item?.gitBranch&&!item?.customEnvironmentId):null;
  const project=await vercelApi(String(install.auth_user_id),`/v9/projects/${encodeURIComponent(String(install.vercel_project_id))}`).catch(()=>null);
  const productionVerified=Boolean(String(project?.id||"")===String(install.vercel_project_id||"")&&String(project?.targets?.production?.id||project?.targets?.production?.uid||"")===String(install.vercel_deployment_id||"")&&install.vercel_deployment_id);
  let providerVerified=false;
  if(domain&&productionVerified){
    if(state.mode==="custom"){
      const dns=selected?await customDomainDns(install,domain,selected):null;
      providerVerified=Boolean(dns?.configured&&dns?.configError===null);
    }else{
      const alias=await vercelApi(String(install.auth_user_id),`/v4/aliases/${encodeURIComponent(domain)}`).catch(()=>null);
      const aliasProject=String(alias?.projectId||alias?.project?.id||alias?.deployment?.projectId||"");
      providerVerified=String(alias?.deploymentId||alias?.deployment?.id||"")===String(install.vercel_deployment_id)&&(!aliasProject||aliasProject===String(install.vercel_project_id));
    }
  }
  const providerDomains=domains.filter((item:any)=>normalizeHost(item?.name)&&!item?.redirect&&!item?.gitBranch&&!item?.customEnvironmentId).map((item:any)=>({name:normalizeHost(item.name),verified:item.verified===true&&item.misconfigured!==true,generated:normalizeHost(item.name)===generated}));
  return {...state,generatedDomain:generated,providerVerified,productionVerified,providerDomains,providerDrift:state.verified&&!providerVerified};
}
async function checkAlias(install:any,value:unknown){
  const domain=normalizeVercelAlias(value);
  const domains=await projectDomains(install);
  const attached=domains.some((item:any)=>normalizeHost(item?.name)===domain);
  if(attached){
    return {domain,available:true,attached:true,reserved:true,current:normalizeHost(install.production_url)===domain};
  }
  // The project has not claimed this address. This is not proof of global availability:
  // Vercel's project-domain POST is the decisive check when Save is pressed.
  return {domain,available:null,attached:false,reserved:false,current:false,reason:"assignment_required"};
}

export async function GET(req:Request,{params}:{params:Promise<{id:string}>}){
  try{
    const {user}=await requireOrbitUser(req),{id}=await params;
    const install=await loadInstallation(id,user.id);
    if(!install.vercel_project_id||!install.installation_id)return Response.json({error:"Deploy Base before configuring its domain."},{status:409});
    const licenseId=await authorityLicenseId(install,String(user.id));
    const authority=await masterInstallationPanelDomain(String(install.installation_id),licenseId);
    const domains=await projectDomains(install);
    const state=await domainState(install,authority,domains);
    const selected=state.mode==="custom"&&state.domainName?domains.find((item:any)=>normalizeHost(item?.name)===state.domainName):null;
    const dns=state.mode==="custom"&&state.domainName?await customDomainDns(install,state.domainName,selected).catch(()=>null):null;
    return Response.json({domain:state,dns,authority:"orbitfs-license-master-v2"},{headers:{"cache-control":"no-store"}});
  }catch(error){return httpError(error)}
}

export async function POST(req:Request,{params}:{params:Promise<{id:string}>}){
  try{
    const {user}=await requireOrbitUser(req),{id}=await params;
    let install=await loadInstallation(id,user.id);
    if(!install.vercel_project_id||!install.vercel_deployment_id||!install.installation_id)return Response.json({error:"Deploy Base before configuring its domain."},{status:409});
    const licenseId=await authorityLicenseId(install,String(user.id));
    const body=await req.json().catch(()=>({}));
    const action=String(body.action||"save").trim().toLowerCase();
    if(action==="check")return Response.json({availability:await checkAlias(install,body.domain)},{headers:{"cache-control":"no-store"}});
    if(action==="dns"){
      const domain=normalizeCustomDomain(body.domain);
      const domains=await projectDomains(install);
      return Response.json({dns:await customDomainDns(install,domain,domains.find((item:any)=>normalizeHost(item?.name)===domain)||null)},{headers:{"cache-control":"no-store"}});
    }
    if(!["adopt","verify","save"].includes(action))return Response.json({error:"Unsupported Base domain action."},{status:400});
    const mode=String(body.mode||"generated").trim().toLowerCase();
    if(action==="save"&&!["generated","vercel","custom"].includes(mode))return Response.json({error:"Unsupported Base domain mode."},{status:400});
    const requestedDomain=action==="verify"?normalizeCustomDomain(body.domain):action==="adopt"?normalizeHost(body.domain):mode==="vercel"?normalizeVercelAlias(body.domain):mode==="custom"?normalizeCustomDomain(body.domain):"";
    const result=await runTrackedLifecycleMutation({install,action:"domain",jobId:baseIdempotencyKey(req,body,true),options:{removeDatabase:false,removeStorage:false,releaseLicense:false,domainAction:action,domainMode:mode,domainName:requestedDomain},execute:async fresh=>{
    install=fresh;
    const currentProject=await vercelApi(String(install.auth_user_id),`/v9/projects/${encodeURIComponent(String(install.vercel_project_id))}`);
    if(String(currentProject?.id||"")!==String(install.vercel_project_id)||String(currentProject?.targets?.production?.id||currentProject?.targets?.production?.uid||"")!==String(install.vercel_deployment_id))throw Object.assign(new Error("Registered Base is not the current production deployment. Reconcile before changing domains."),{status:409,code:"BASE_PRODUCTION_CHANGED"});
    if(action==="adopt"){
      const domain=normalizeHost(body.domain);
      const domains=await projectDomains(install);
      const entry=domains.find((item:any)=>normalizeHost(item?.name)===domain&&!item?.redirect&&!item?.gitBranch&&!item?.customEnvironmentId);
      if(!entry)throw Object.assign(new Error("The selected address is not a production domain attached to this Vercel project."),{status:409,code:"BASE_DOMAIN_NOT_ATTACHED"});
      await masterAuthorizeInstallationPanelDomain({installation_id:install.installation_id,license_id:licenseId,projectId:install.vercel_project_id,deploymentId:install.vercel_deployment_id,domain:{mode:domain===generatedDomain(install)?"generated":domain.endsWith(".vercel.app")?"vercel":"custom",domain_name:domain===generatedDomain(install)?null:domain}});
      const generated=generatedDomain(install);
      const mode=domain===generated?"generated":domain.endsWith(".vercel.app")?"vercel":"custom";
      const dns=mode==="custom"?await customDomainDns(install,domain,entry):null;
      const verified=entry.verified===true&&entry.misconfigured!==true&&(mode!=="custom"||Boolean(dns?.configured&&!dns?.configError));
      if(!verified)throw Object.assign(new Error("The selected Vercel domain is not verified or its DNS routing is incomplete."),{status:409,code:"BASE_DOMAIN_NOT_VERIFIED"});
      const recorded=await masterRecordInstallationPanelDomain({installation_id:install.installation_id,license_id:licenseId,panel_domain:{mode,domain_name:mode==="generated"?null:domain,verified:true,effective_url:`https://${domain}`}});
      const state=await domainState(install,recorded,domains);
      if(state.mode!==mode||(mode!=="generated"&&state.domainName!==domain))throw Object.assign(new Error("License Manager did not retain the selected address."),{status:502,code:"BASE_DOMAIN_AUTHORITY_MISMATCH"});
      install=await cacheAuthorityState(install,state);
      const saved=await licenseDb().from("orbitfs_installations").update({production_url:state.effectiveUrl,updated_at:new Date().toISOString()}).eq("id",install.id).eq("auth_user_id",install.auth_user_id).select().single();
      if(saved.error)throw saved.error;install=saved.data;
      await event(install,"panel.domain_adopted","ok",`Imported existing Vercel project domain ${domain} into License Manager.`,{domain,mode});
      return {installation:install,response:{installation:install,domain:state,dns,authority:"orbitfs-license-master-v2"},status:200};
    }
    if(action==="verify"){
      const domain=normalizeCustomDomain(body.domain);
      const before=await projectDomains(install);
      const attached=before.find((item:any)=>normalizeHost(item?.name)===domain)||null;
      if(!attached)throw Object.assign(new Error("Save the custom domain to this Base project before verifying it."),{status:409,code:"BASE_CUSTOM_DOMAIN_NOT_ATTACHED"});
      await masterAuthorizeInstallationPanelDomain({installation_id:install.installation_id,license_id:licenseId,projectId:install.vercel_project_id,deploymentId:install.vercel_deployment_id,domain:{mode:"custom",domain_name:domain}});
      let verification:any=null;
      try{
        verification=await vercelApi(String(install.auth_user_id),`/v9/projects/${encodeURIComponent(String(install.vercel_project_id))}/domains/${encodeURIComponent(domain)}/verify`,{method:"POST"});
      }catch(error:any){
        if(![400,409,422].includes(Number(error?.status)))throw error;
        const dns=await customDomainDns(install,domain,attached).catch(()=>null);
        const message=dns?.records?.length
          ?"Vercel could not verify the custom domain yet. Apply the DNS records shown below, wait for DNS propagation, then verify again."
          :"Vercel could not verify the custom domain yet. Check the domain in Vercel and try again after the required DNS records propagate.";
        const generated=generatedDomain(install);
        const recorded=await masterRecordInstallationPanelDomain({installation_id:install.installation_id,license_id:licenseId,panel_domain:{mode:"custom",domain_name:domain,verified:false,effective_url:generated?`https://${generated}`:null}});
        const state=await domainState(install,recorded,await projectDomains(install));
        install=await cacheAuthorityState(install,state);
        return {installation:install,response:{error:message,code:"BASE_CUSTOM_DOMAIN_VERIFY_PENDING",dns,verificationPending:true},status:409};
      }
      const domains=await projectDomains(install);
      const refreshed=domains.find((item:any)=>normalizeHost(item?.name)===domain)||verification||attached;
      const dns=await customDomainDns(install,domain,refreshed).catch(()=>null);
      const verified=Boolean((verification?.verified===true||refreshed?.verified===true)&&refreshed?.misconfigured!==true&&dns?.configured===true&&dns?.configError===null);
      const generated=generatedDomain(install);
      const recorded=await masterRecordInstallationPanelDomain({
        installation_id:install.installation_id,
        license_id:licenseId,
        panel_domain:{mode:"custom",domain_name:domain,verified,effective_url:verified?`https://${domain}`:(generated?`https://${generated}`:null)}
      });
      const state=await domainState(install,recorded,domains);
      install=await cacheAuthorityState(install,state);
      install=await syncDeployment(install);
      await event(install,"panel.domain_verification",verified?"ok":"warning",verified?`Base Panel custom domain ${domain} verified with Vercel.`:`Vercel ownership verification completed for ${domain}, but DNS routing is not fully configured yet.`,{authority:"license-manager",mode:"custom",domainName:domain,verified,dnsConfigured:dns?.configured===true,dnsRecordCount:Number(dns?.records?.length||0)});
      return {installation:install,response:{installation:install,domain:{...state,effectiveUrl:install.production_url||state.effectiveUrl},dns,verification,authority:"orbitfs-license-master-v2"},status:200};
    }


    await masterAuthorizeInstallationPanelDomain({installation_id:install.installation_id,license_id:licenseId,projectId:install.vercel_project_id,deploymentId:install.vercel_deployment_id,domain:{mode:mode,domain_name:mode==="generated"?null:requestedDomain}});
    const generated=generatedDomain(install);

    if(mode==="generated"){
      const recorded=await masterRecordInstallationPanelDomain({
        installation_id:install.installation_id,
        license_id:licenseId,
        panel_domain:{mode:"generated",domain_name:null,verified:true,effective_url:generated?`https://${generated}`:null}
      });
      const state=await domainState(install,recorded,await projectDomains(install));
      install=await cacheAuthorityState(install,state);
      install=await syncDeployment(install);
      await event(install,"panel.domain_preference","ok","Base Panel address changed to the generated Vercel domain",{authority:"license-manager",mode:"generated",domainName:null});
      return {installation:install,response:{installation:install,domain:{...state,effectiveUrl:install.production_url||state.effectiveUrl},authority:"orbitfs-license-master-v2"},status:200};
    }

    if(mode==="vercel"){
      const domain=normalizeVercelAlias(body.domain);
      const userId=String(install.auth_user_id);
      const projectId=String(install.vercel_project_id);
      const deploymentId=String(install.vercel_deployment_id);
      // Match the working Inner Deployer workflow: assign the alias directly
      // to the existing deployment, not through an unrelated project-domain claim.
      let alias:any=null;
      try{
        alias=await vercelApi(userId,`/v4/aliases/${encodeURIComponent(domain)}`,{method:"GET"});
      }catch(error:any){if(Number(error?.status||0)!==404)throw error;}
      const existingProject=String(alias?.projectId||alias?.project?.id||alias?.deployment?.projectId||"").trim();
      const existingDeployment=String(alias?.deploymentId||alias?.deployment?.id||"").trim();
      if((existingProject&&existingProject!==projectId)||(existingDeployment&&existingDeployment!==deploymentId&&!existingProject)){
        throw Object.assign(new Error(`${domain} belongs to another Vercel project. The Base address was not changed.`),{status:409,code:"BASE_VERCEL_ALIAS_UNAVAILABLE"});
      }
      if(existingDeployment!==deploymentId){
        try{
          await vercelApi(userId,`/v2/deployments/${encodeURIComponent(deploymentId)}/aliases`,{method:"POST",body:JSON.stringify({alias:domain,redirect:null})});
        }catch(error:any){
          if(Number(error?.status||0)===403||Number(error?.status||0)===409||aliasUnavailable(error)){
            throw Object.assign(new Error(`Vercel rejected ${domain}: ${String(error?.message||"The address is not available.")}`),{status:409,code:"BASE_VERCEL_ALIAS_UNAVAILABLE"});
          }
          throw error;
        }
      }
      const verifiedAlias=await vercelApi(userId,`/v4/aliases/${encodeURIComponent(domain)}`,{method:"GET"});
      const actualDeployment=String(verifiedAlias?.deploymentId||verifiedAlias?.deployment?.id||"").trim();
      const actualProject=String(verifiedAlias?.projectId||verifiedAlias?.project?.id||verifiedAlias?.deployment?.projectId||"").trim();
      if(actualDeployment!==deploymentId||(actualProject&&actualProject!==projectId)){
        throw Object.assign(new Error(`Vercel has not assigned ${domain} to the current Base deployment.`),{status:503,code:"BASE_VERCEL_ALIAS_BIND_FAILED"});
      }
      const recorded=await masterRecordInstallationPanelDomain({
        installation_id:install.installation_id,
        license_id:licenseId,
        panel_domain:{mode:"vercel",domain_name:domain,verified:true,effective_url:`https://${domain}`}
      });
      const state=await domainState(install,recorded,await projectDomains(install));
      if(state.mode!=="vercel"||state.domainName!==domain){
        throw Object.assign(new Error("License Manager did not retain the Vercel address."),{status:502,code:"BASE_DOMAIN_AUTHORITY_MISMATCH"});
      }
      install=await cacheAuthorityState(install,state);
      install=await syncDeployment(install);
      if(normalizeHost(install.production_url)!==domain){
        throw Object.assign(new Error(`Vercel assigned ${domain}, but the Base URL synchronization has not selected it. The old address was not reported as a successful save.`),{status:503,code:"BASE_DOMAIN_URL_SYNC_MISMATCH"});
      }
      await event(install,"panel.domain_preference","ok",`Base Panel Vercel address changed to ${domain}`,{authority:"license-manager",mode:"vercel",domainName:domain});
      return {installation:install,response:{installation:install,availability:{domain,available:true,attached:true,reserved:true,current:true},domain:{...state,effectiveUrl:`https://${domain}`},authority:"orbitfs-license-master-v2"},status:200};
    }

    const domain=normalizeCustomDomain(body.domain);
    let domains=await projectDomains(install);
    let entry=domains.find((item:any)=>normalizeHost(item?.name)===domain);
    if(!entry){
      entry=await vercelApi(String(install.auth_user_id),`/v10/projects/${encodeURIComponent(String(install.vercel_project_id))}/domains`,{method:"POST",body:JSON.stringify({name:domain})});
    }
    domains=await projectDomains(install);
    const refreshed=domains.find((item:any)=>normalizeHost(item?.name)===domain)||entry;
    const dns=await customDomainDns(install,domain,refreshed);
    // A Vercel ownership flag alone does not prove DNS routing is configured.
    const verified=Boolean(refreshed?.verified===true&&refreshed?.misconfigured!==true&&dns.configured&&dns.configError===null);
    const effectiveUrl=verified?`https://${domain}`:(generated?`https://${generated}`:null);
    const recorded=await masterRecordInstallationPanelDomain({
      installation_id:install.installation_id,
      license_id:licenseId,
      panel_domain:{mode:"custom",domain_name:domain,verified,effective_url:effectiveUrl}
    });
    const state=await domainState(install,recorded,domains);
    install=await cacheAuthorityState(install,state);
    install=await syncDeployment(install);
    await event(install,"panel.domain_preference",verified?"ok":"warning",verified?`Base Panel custom domain changed to ${domain}`:`Base Panel custom domain ${domain} is waiting for Vercel DNS verification`,{authority:"license-manager",mode:"custom",domainName:domain,verified,dnsRecordCount:Number(dns?.records?.length||0)});
    return {installation:install,response:{installation:install,domain:{...state,effectiveUrl:install.production_url||state.effectiveUrl},dns,authority:"orbitfs-license-master-v2"},status:200};
    }});
    return Response.json(result.response,{status:result.status,headers:{"cache-control":"no-store"}});
  }catch(error){return httpError(error)}
}
