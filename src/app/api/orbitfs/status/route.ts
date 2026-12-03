import {getLicenseMasterAvailability} from "@/lib/license-master-availability";
import {createClient} from "@supabase/supabase-js";
import {masterLicenses,masterReleases} from "@/lib/master-api";
import {customerReleaseChannels} from "@/lib/orbitfs-release-channels";
import {expireStaleBaseOperations} from "@/lib/orbitfs-base-operations";
import {compareOrbitReleaseVersions} from "@/lib/orbitfs-version";
import {canonicalLicenseStatus} from "@/lib/license-status";
import {billingCustomerUserFilter} from "@/lib/billing-customer-identity.mjs";

export const dynamic="force-dynamic";
export const maxDuration=60;
const url=()=>String(process.env.NEXT_PUBLIC_SUPABASE_URL||"");
const key=()=>String(process.env.SUPABASE_SERVICE_ROLE_KEY||process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY||"");

async function currentUser(req:Request){const token=(req.headers.get("authorization")||"").replace(/^Bearer\s+/i,"").trim();if(!token||!url()||!key())throw Object.assign(new Error("Authentication is unavailable"),{status:401});const sb=createClient(url(),key(),{auth:{persistSession:false,autoRefreshToken:false}});const result=await sb.auth.getUser(token);if(result.error||!result.data?.user)throw Object.assign(new Error("Unauthorized"),{status:401});return {user:result.data.user,token}}
export async function GET(req:Request){
 try{
  const auth=await currentUser(req),user=auth.user,db=createClient(url(),key(),{auth:{persistSession:false,autoRefreshToken:false}}),q=(p:any)=>Promise.resolve(p).catch((error:any)=>({data:[],error:{message:error?.message||String(error)}}));
  const view=new URL(req.url).searchParams.get("view");
  const bootstrap=view==="bootstrap",catalogOnly=view==="catalog";
  const availabilityPromise=getLicenseMasterAvailability({interactive:true});
  // The upstream API supports an all-channel lookup. Fetch each release type
  // concurrently with entitlement discovery, but never return rows from channels
  // that the customer is not allowed to see.
  const releaseTypes=["base","update"];
  const catalogPromise=bootstrap?Promise.resolve([]):Promise.all(releaseTypes.map(type=>masterReleases("orbitfs_base","all",type,"billing",true).then((value:any)=>({ok:true,value,type,error:null as string|null,code:null as string|null,status:null as number|null})).catch((error:any)=>({ok:false,value:{releases:[]},type,error:String(error?.message||error),code:String(error?.code||"MASTER_RELEASE_LOOKUP_FAILED"),status:Number(error?.status)||null}))));
  const [customerResult,bindings,connections,installations,settings]=await Promise.all([
   catalogOnly?Promise.resolve({data:null,error:null}):q(db.from("customers").select("id,auth_user_id,user_id,customer_number,name,email").or(billingCustomerUserFilter(user.id)).limit(1).maybeSingle()),
   catalogOnly?Promise.resolve({data:[],error:null}):q(db.from("license_bindings").select("*").eq("auth_user_id",user.id).is("archived_at",null).order("created_at",{ascending:false})),
   catalogOnly?Promise.resolve({data:[],error:null}):q(db.from("orbitfs_provider_connections").select("id,provider,status,provider_account_id,provider_account_name,team_id,scopes,token_expires_at,connected_at,refreshed_at,last_error,metadata").eq("auth_user_id",user.id).order("updated_at",{ascending:false})),
   q(db.from("orbitfs_installations").select("*").eq("auth_user_id",user.id).order("created_at",{ascending:false})),
   q(db.from("orbitfs_release_system_settings").select("*").eq("id","primary").maybeSingle())
  ]);
  for(const [label,result] of [["customer",customerResult],["license bindings",bindings],["provider connections",connections],["installations",installations],["release settings",settings]] as const){
    if((result as any)?.error)throw Object.assign(new Error(`Could not load ${label}: ${(result as any).error.message||"database error"}`),{status:500});
  }
  const customer=customerResult.data||null;
  const customerNumber=String(customer?.customer_number||"").trim();
  const bindingRows:any[]=Array.isArray(bindings.data)?bindings.data:[];
  const linkedLicenseIds:string[]=[...new Set<string>(
    bindingRows
      .map((row:any)=>String(row?.license_id||"").trim())
      .filter((licenseId:string)=>licenseId.length>0)
  )];
  const masterLicensePromise=(!catalogOnly&&(customerNumber||linkedLicenseIds.length))?masterLicenses("billing",customerNumber,linkedLicenseIds).catch((error:any)=>{throw Object.assign(new Error(`License Manager licence lookup failed: ${error?.message||String(error)}`),{status:502,code:"LICENSE_LOOKUP_FAILED"})}):Promise.resolve({licenses:[]});
  const channelAccess=["stable"];
  const installationRows=installations.data||[];
  const preferredInstall=installationRows.find((x:any)=>String(x.component_key||"")==="orbitfs_base")||installationRows[0]||null;
  let channelDiscoveryError:string|null=null;
  const channelPromise=bootstrap?Promise.resolve([String(preferredInstall?.release_channel||"stable")]):customerReleaseChannels(user.id,preferredInstall?.license_binding_id||null).catch((error:any)=>{
    channelDiscoveryError=String(error?.message||"License Manager channel lookup failed");
    return channelAccess;
  });
  const [masterLicenseResult,discoveredChannels,catalogResults,masterAvailability]=await Promise.all([masterLicensePromise,channelPromise,catalogPromise,availabilityPromise]);
  const masterLicensesRows=masterLicenseResult?.licenses||[];
  const allowedChannels=[...new Set<string>(discoveredChannels.map((x:any)=>String(x)))];
  if(!allowedChannels.length)allowedChannels.push("stable");
  const remoteReleaseResults=allowedChannels.flatMap(channel=>catalogResults.map(result=>({...result,channel,value:{releases:(result.value?.releases||[]).filter((row:any)=>String(row.channel||"stable")===channel&&String(row.release_type||"")===result.type)}})));
  const releaseDiscoveryAvailable=!bootstrap&&!channelDiscoveryError&&remoteReleaseResults.every((x:any)=>x.ok===true)&&masterAvailability.reachable===true&&masterAvailability.releaseAuthorityAvailable===true;
  // Keep per-channel discovery separate so another channel/type cannot
  // create a false "no newer Base release" result for this installation.
  const baseReleaseDiscoveryByChannel=Object.fromEntries(allowedChannels.map((channel:string)=>{
    const result=remoteReleaseResults.find((x:any)=>x.type==="base"&&x.channel===channel);
    return [channel,{
      available:!bootstrap&&!channelDiscoveryError&&result?.ok===true&&masterAvailability.reachable===true&&masterAvailability.releaseAuthorityAvailable===true,
      code:channelDiscoveryError?"CHANNEL_DISCOVERY_FAILED":result?.ok===false?result.code:null,
      status:result?.ok===false?result.status:null,
      error:channelDiscoveryError||((result?.ok===false?result.error:null)??null)
    }];
  }));
  // Update discovery is independent of Base catalog lookups. An unrelated
  // Base query failure cannot silently disable an already listed Update.
  const updateReleaseDiscoveryByChannel=Object.fromEntries(allowedChannels.map((channel:string)=>{
    const result=remoteReleaseResults.find((x:any)=>x.type==="update"&&x.channel===channel);
    return [channel,{available:!bootstrap&&!channelDiscoveryError&&result?.ok===true&&masterAvailability.reachable===true&&masterAvailability.releaseAuthorityAvailable===true,
      error:channelDiscoveryError||(result?.ok===false?String(result.error||"License Manager Update lookup failed"):null)}];
  }));
  const updateReleaseDiscoveryAvailable=Object.values(updateReleaseDiscoveryByChannel).every((x:any)=>x.available===true);
  const updateReleaseDiscoveryError=channelDiscoveryError||remoteReleaseResults.filter((x:any)=>x.type==="update"&&!x.ok).map((x:any)=>`${x.channel}: ${x.error}`).join("; ")||null;
  const masterReleaseRows=remoteReleaseResults.flatMap((x:any)=>x?.value?.releases||[]).filter((r:any)=>String(r.status||"")==="published"&&String(r.review_status||"")==="approved"&&!r.archived_at);
  const customerMasterLicenses=masterLicensesRows.filter((x:any)=>!["terminated","expired"].includes(canonicalLicenseStatus(x)));
  let connectionRows=(connections.data||[]).map((x:any)=>({...x,metadata:{...(x.metadata||{})}}));
  const enrichedBindings=bindingRows.flatMap((b:any)=>{
    const remote=customerMasterLicenses.find((x:any)=>String(x.id)===String(b.license_id));
    if(!remote)return [];
    const product=String(b.license_product_key||remote.product||remote.product_code||"").toLowerCase();
    return [{
      id:b.id,
      license_id:remote.id,
      license_product_key:product,
      label:b.label||remote.product_name||product,
      license_key_last4:remote.license_key_last4||b.license_key_last4||null,
      authoritative_status:canonicalLicenseStatus(remote),
      authoritative_storage_status:String(remote.storage_status||remote.status||"unknown"),
      authoritative_component_states:remote.component_states||{},
      authoritative_expires_at:remote.expires_at||null,
      status:canonicalLicenseStatus(remote),
      storage_status:String(remote.storage_status||remote.status||"unknown"),
      expires_at:remote.expires_at||null,
      components:remote.components||{},
      activations:Array.isArray(remote.activations)?remote.activations:[],
      api_source:"license_master",
      linked_order_id:b.order_id||null,
      linked_order_item_id:b.order_item_id||null
    }];
  });
  for(const remote of customerMasterLicenses){
    if(!enrichedBindings.some((b:any)=>String(b.license_id)===String(remote.id))){
      const product=String(remote.product||remote.product_code||"").toLowerCase();
      enrichedBindings.push({
        id:`master-${remote.id}`,
        license_id:remote.id,
        license_product_key:product,
        label:remote.product_name||product,
        license_key_last4:remote.license_key_last4||null,
        authoritative_status:canonicalLicenseStatus(remote),
      authoritative_storage_status:String(remote.storage_status||remote.status||"unknown"),
      authoritative_component_states:remote.component_states||{},
        authoritative_expires_at:remote.expires_at||null,
        status:canonicalLicenseStatus(remote),
      storage_status:String(remote.storage_status||remote.status||"unknown"),
        expires_at:remote.expires_at||null,
        components:remote.components||{},
        activations:Array.isArray(remote.activations)?remote.activations:[],
        api_source:"license_master",
        linked_order_id:null,
        linked_order_item_id:null
      });
    }
  }
  const baseCandidates=enrichedBindings.filter((b:any)=>b?.license_product_key==="orbitfs_base"||b?.components?.orbitfs_base||b?.components?.orbitfs_panel);
  const base=baseCandidates.find((b:any)=>installationRows.some((x:any)=>String(x.license_binding_id)===String(b.id)))||baseCandidates[0]||enrichedBindings[0]||null;
  const install=catalogOnly?preferredInstall:base?installationRows.find((x:any)=>String(x.license_binding_id)===String(base.id)):null;
  if(install?.vercel_project_id)connectionRows=connectionRows.map((x:any)=>x.provider==="vercel"?{...x,team_id:install.vercel_team_id||x.team_id,metadata:{...(x.metadata||{}),team_id:install.vercel_team_id||x.metadata?.team_id||null,team_locked:true}}:x);
  if(!catalogOnly&&install)await expireStaleBaseOperations(String(install.id));
  const [eventRows,installReleaseRows,lifecycleRows,operationRows]=!catalogOnly&&install?await Promise.all([
    q(db.from("orbitfs_deployment_events").select("*").eq("installation_id",install.id).order("created_at",{ascending:false}).limit(40)),
    q(db.from("orbitfs_installation_releases").select("*").eq("installation_id",install.id).order("created_at",{ascending:false}).limit(40)),
    q(db.from("orbitfs_lifecycle_jobs").select("*").eq("installation_id",install.id).order("created_at",{ascending:false}).limit(20)),
    q(db.from("orbitfs_deployment_operations").select("*").eq("installation_id",install.id).order("created_at",{ascending:false}).limit(10))
  ]):[{data:[],error:null},{data:[],error:null},{data:[],error:null},{data:[],error:null}];
  const installHistory=installReleaseRows.data||[];
  if(!catalogOnly&&install){
    const metadata=install.metadata&&typeof install.metadata==="object"?{...install.metadata}:{};
    if(!metadata.appliedUpdate){
      // Recover an applied Update from successful execution history only if
      // it wasn't subsequently rolled back. Base and Update have independent
      // version numbers, so neither implies the other's installation state.
      const rolledBackAt=metadata.rolledBackUpdate?.rolledBackAt?Date.parse(String(metadata.rolledBackUpdate.rolledBackAt)):0;
      const applied=installHistory.find((row:any)=>{
        if(String(row.action||"").toLowerCase()!=="update"||String(row.status||"").toLowerCase()!=="ready")return false;
        const completedAt=Date.parse(String(row.ready_at||row.created_at||""));
        return !rolledBackAt||(Number.isFinite(completedAt)&&completedAt>rolledBackAt);
      });
      if(applied){
        metadata.appliedUpdate={
          version:String(applied.release_version||""),
          releaseId:String(applied.release_id||""),
          sha256:String(applied.release_sha256||""),
          sourceCommit:String(applied.source_commit||""),
          channel:String(install.release_channel||"stable"),
          components:Array.isArray(applied.components)?applied.components:[],
          appliedAt:String(applied.ready_at||applied.created_at||""),
          panelDeploymentId:String(applied.panel_deployment_id||applied.vercel_deployment_id||""),
          engineDeploymentId:String(applied.engine_deployment_id||"")
        };
      }
    }
    install.metadata=metadata;
  }
  // Billing owns the final customer-facing presentation for both Base and Update.
  // Technical approval, publication and manifest contents remain with License Manager.
  const publishedIds=masterReleaseRows.filter((r:any)=>String(r.status||"")==="published"&&!r.archived_at).map((r:any)=>String(r.id));
  let presentationOverrides:any[]=[];
  if(publishedIds.length){const result=await q(db.from("orbitfs_release_presentation_overrides").select("*").in("release_id",publishedIds));presentationOverrides=result.data||[];}
  const presentationMap=new Map(presentationOverrides.map((o:any)=>[String(o.release_id),o]));
  const publishedMaster=[...masterReleaseRows].filter((r:any)=>String(r.status||"")==="published").map((r:any)=>{const m=r.manifest&&typeof r.manifest==="object"?r.manifest:{},o=presentationMap.get(String(r.id));return {...r,title:o?.title??m.title??`OrbitFS ${r.release_type==="base"?"Base":"Update"} ${r.version}`,description:o?.description??m.description??null,changelog:o?.changelog??m.customer_changelog??m.customerChangelog??r.notes??null,customer_notes:o?.customer_notes??m.customer_notes??m.customerNotes??"",severity:m.severity||"normal",required:m.required===true,rollout:m.rollout||"public",minimum_version:m.minimum_version||m.minimumVersion||null,rollback_version:m.rollback_version||m.rollbackVersion||null,components:Array.isArray(m.components)?m.components:[]}});
  const selectedChannel=String(install?.release_channel||allowedChannels[0]||"stable");
  const latestMaster=(type:string)=>publishedMaster.filter((r:any)=>String(r.release_type||"")===type&&String(r.channel||"stable")===selectedChannel).sort((a:any,b:any)=>String(b.published_at||b.publishedAt||"").localeCompare(String(a.published_at||a.publishedAt||""))||String(b.version).localeCompare(String(a.version),undefined,{numeric:true}))[0]||null;
  const latestBase=latestMaster("base"),latestUpdate=latestMaster("update");
  const baseComparison=install?.release_version&&latestBase?.version?compareOrbitReleaseVersions(latestBase.version,install.release_version):null;
  const baseUpdateAvailable=Boolean(baseReleaseDiscoveryByChannel[selectedChannel]?.available===true&&install?.vercel_project_id&&install?.release_id&&latestBase?.id&&String(latestBase.id)!==String(install.release_id)&&baseComparison!==null&&baseComparison>0);
  const baseUpdateStatus=baseReleaseDiscoveryByChannel[selectedChannel]?.available!==true?"authority_unavailable":!install?.release_version?"not_installed":!latestBase?"no_published_release":baseUpdateAvailable?"update_available":"current";
  const setupResetAtRaw=String(install?.metadata?.setupResetAt||"").trim();
  const setupResetAt=setupResetAtRaw?Date.parse(setupResetAtRaw):0;
  const operationBelongsToCurrentSetup=(row:any)=>{
    if(!setupResetAt||!Number.isFinite(setupResetAt))return true;
    const createdAt=Date.parse(String(row?.created_at||""));
    return Number.isFinite(createdAt)&&createdAt>=setupResetAt;
  };
  const activeOperation=(operationRows.data||[]).filter(operationBelongsToCurrentSetup).find((row:any)=>["requested","authorising","validated","deploying","migrating","verifying","promoting"].includes(String(row.state||"")))||null;
  const settingsChannels=allowedChannels;
  const s=settings.data||{},authority=masterAvailability.authority||{};
  const maintenanceMode=authority.maintenance_mode===true;
  const maintenanceMessage=String(masterAvailability.notice||"");
  const response={releaseCatalogLoading:bootstrap,lastCheckedAt:new Date().toISOString(),customer:{id:customer?.id||null,customer_id:customer?.customer_number||null,customer_number:customer?.customer_number||null,name:customer?.name||null,email:customer?.email||null},settings:{enabled:masterAvailability.reachable===true&&authority.system_enabled!==false,maintenance_mode:maintenanceMode,maintenance_message:maintenanceMessage,license_authority_available:masterAvailability.reachable===true&&masterAvailability.restricted!==true,release_authority_available:masterAvailability.releaseAuthorityAvailable===true,deployment_authority_available:masterAvailability.deploymentAuthorityAvailable===true,license_authority_reason:String(masterAvailability.reason||"unknown"),license_authority_notice:String(masterAvailability.notice||""),customer_deploy_enabled:masterAvailability.baseDeploymentAvailable===true,customer_base_updates_enabled:masterAvailability.baseDeploymentAvailable===true,customer_updates_enabled:masterAvailability.updateDeploymentAvailable===true,customer_rollbacks_enabled:masterAvailability.rollbackAvailable===true,customer_self_unlock_enabled:masterLicenseResult?.customer_self_unlock_enabled!==false,supabase_oauth_enabled:s.supabase_oauth_enabled!==false,vercel_oauth_enabled:s.vercel_oauth_enabled!==false,allow_existing_supabase_project:s.allow_existing_supabase_project!==false,allow_create_supabase_project:s.allow_create_supabase_project!==false,schema_version:s.schema_version||"1",release_channel:settingsChannels[0]||"stable",release_channels:settingsChannels,authority_source:"license_manager"},bindings:enrichedBindings,connections:connectionRows,installations:installationRows.map((row:any)=>install&&row.id===install.id?install:row),events:eventRows.data||[],lifecycleJobs:lifecycleRows.data||[],releases:installHistory,publishedReleases:publishedMaster,latestRelease:latestUpdate||latestBase,latestBase,latestUpdate,baseUpdateAvailable,baseUpdateStatus,base:{installed:install?{id:install.release_id||null,version:install.release_version||null,sourceSha:install.release_source_commit||null,projectId:install.vercel_project_id||null,deploymentId:install.vercel_deployment_id||null}:null,latest:latestBase,updateAvailable:baseUpdateAvailable,status:baseUpdateStatus},normalUpdate:{latest:latestUpdate,applied:install?.metadata?.appliedUpdate||null},activeOperation,operations:operationRows.data||[],releaseDiscoveryAvailable,baseReleaseDiscoveryByChannel,channelDiscoveryError,updateReleaseDiscoveryAvailable,updateReleaseDiscoveryError,updateReleaseDiscoveryByChannel,master:{licenses:masterLicensesRows,releases:masterReleaseRows}};
  if(catalogOnly){
    // Catalog refreshes must never replace the account, licence or execution snapshot.
    const {customer_self_unlock_enabled:_,...catalogSettings}=response.settings;
    return Response.json({releaseCatalogLoading:false,lastCheckedAt:response.lastCheckedAt,settings:catalogSettings,publishedReleases:response.publishedReleases,latestRelease:latestUpdate||latestBase,latestBase,latestUpdate,baseUpdateAvailable,baseUpdateStatus,base:response.base,releaseDiscoveryAvailable,baseReleaseDiscoveryByChannel,channelDiscoveryError,updateReleaseDiscoveryAvailable,updateReleaseDiscoveryError,updateReleaseDiscoveryByChannel},{headers:{"cache-control":"no-store"}});
  }
  return Response.json(response,{headers:{"cache-control":"no-store"}});
 }catch(e:any){const status=Number(e?.status)||500;const code=String(e?.code||"ORBITFS_STATUS_FAILED");console.error("OrbitFS status request failed",{status,code});return Response.json({error:e?.message||"Could not load OrbitFS status",code},{status,headers:{"cache-control":"no-store"}})}
}
