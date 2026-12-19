import {TIMEOUT} from '../../../../../../lib/timeout-policy.mjs';
import {requireOrbitAdmin} from "@/lib/orbitfs-deployment";
import {licenseDb} from "@/lib/license-api";
import {masterRequest} from "@/lib/master-api";
import {deploymentProgress,verifiedAuthorityIncident} from "@/lib/orbitfs-deployment-diagnostics.mjs";

const uuid=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const reply=(body:unknown,status=200)=>Response.json(body,{status,headers:{"cache-control":"no-store"}});
/** Read-only diagnostics for the selected current installation and licence. */
export async function GET(req:Request){
 try{
  await requireOrbitAdmin(req);
  const params=new URL(req.url).searchParams;
  const id=params.get("installationId")||"",licenseId=params.get("licenseId")||"",operationId=params.get("operationId")||"";
  if(!uuid.test(id)||!uuid.test(licenseId)||(operationId&&!uuid.test(operationId)))return reply({error:"Invalid diagnostic identity"},400);
  const db=licenseDb();
  const {data:install,error:installError}=await db.from("orbitfs_installations").select("id,auth_user_id,installation_id,license_binding_id,state").eq("id",id).maybeSingle();
  if(installError)throw installError;
  if(!install||install.state==="uninstalled"||!install.license_binding_id)return reply({error:"Current installation not found"},404);
  const {data:binding,error:bindingError}=await db.from("license_bindings").select("id,license_id").eq("id",install.license_binding_id).eq("auth_user_id",install.auth_user_id).eq("license_id",licenseId).is("archived_at",null).maybeSingle();
  if(bindingError)throw bindingError;
  if(!binding)return reply({error:"Installation licence binding changed. Refresh the registry."},409);
  let query=db.from("orbitfs_deployment_operations").select("id,action,state,created_at,updated_at,heartbeat_at,completed_at,vercel_project_id,vercel_deployment_id,error_code,error_detail,result,detail,requested_release_id")
   .eq("installation_id",install.id).eq("auth_user_id",install.auth_user_id)
   .eq("detail->authorityClaim->>installationId",install.installation_id).eq("detail->authorityClaim->>licenseId",licenseId);
  if(operationId)query=query.eq("id",operationId);
  const {data,error}=await query.order("created_at",{ascending:false}).limit(operationId?1:51);
  if(error)throw error;
  const rows=(data||[]).filter(row=>row.detail?.authorityClaim?.operationId===row.id);
  if(operationId&&!rows.length)return reply({error:"Operation does not match this installation and licence"},404);
  const operations=[];
  for(const row of rows.slice(0,50)){
   let events:any[]=[];
   if(operationId){
    const result=await db.from("orbitfs_deployment_events").select("id,event_type,status,detail,created_at").eq("installation_id",install.id).eq("auth_user_id",install.auth_user_id).eq("detail->>operationId",row.id).order("created_at",{ascending:false}).limit(201);
    if(result.error)throw result.error;
    events=result.data||[];
   }
   const feed=deploymentProgress(row,events.slice(0,200));
   let authorityStatus="not_checked";
   if(operationId&&feed.incident){
    authorityStatus="unconfirmed";
    try{
     const remote=await masterRequest("/api/v1/installations/operations?"+new URLSearchParams({installation_id:install.installation_id,license_id:licenseId,operation_id:row.id}).toString(),{method:"GET",cache:"no-store",signal:AbortSignal.timeout(TIMEOUT.normalRead)},"deployer");
     const incident=verifiedAuthorityIncident(row,remote);
     if(incident){feed.incident=incident;authorityStatus="confirmed";}
    }catch{/* Local projection must not be promoted to authority. */}
   }
   const releaseId=String(row.detail?.authorityClaim?.releaseId||"");
   operations.push({...feed,releaseId:/^[A-Za-z0-9_-]{1,200}$/.test(releaseId)?releaseId:null,authorityStatus,historyTruncated:events.length>200});
  }
  return reply({ok:true,installationId:id,licenseId,operations,truncated:(data||[]).length>50});
 }catch(error:any){
  const status=[401,403].includes(Number(error?.status))?Number(error.status):503;
  return reply({error:status===503?"Diagnostics unavailable. No execution state changed.":"Permission denied"},status);
 }
}
