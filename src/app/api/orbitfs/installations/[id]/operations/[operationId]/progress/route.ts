import {TIMEOUT} from '../../../../../../../../lib/timeout-policy.mjs';
import {httpError,loadInstallation,requireOrbitUser} from "@/lib/orbitfs-deployment";
import {licenseDb} from "@/lib/license-api";
import {deploymentProgress,verifiedAuthorityIncident} from "@/lib/orbitfs-deployment-diagnostics.mjs";
import {masterRequest} from "@/lib/master-api";

/** Read-only operation-specific telemetry. No provider mutations or authority decisions. */
export async function GET(req:Request,{params}:{params:Promise<{id:string;operationId:string}>}){
  try{
    const {user}=await requireOrbitUser(req);
    const {id,operationId}=await params;
    if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operationId))return Response.json({code:"OPERATION_NOT_FOUND",error:"Operation not found."},{status:404,headers:{"cache-control":"no-store"}});
    const install=await loadInstallation(id,user.id);
    const db=licenseDb();
    const {data:operation,error}=await db.from("orbitfs_deployment_operations")
      .select("id,action,state,created_at,updated_at,heartbeat_at,completed_at,vercel_project_id,vercel_deployment_id,error_code,error_detail,result,detail")
      .eq("id",operationId).eq("installation_id",install.id).eq("auth_user_id",user.id).maybeSingle();
    if(error)throw error;
    if(!operation)return Response.json({code:"OPERATION_NOT_FOUND",error:"Operation not found."},{status:404,headers:{"cache-control":"no-store"}});
    const events=await db.from("orbitfs_deployment_events")
      .select("id,event_type,status,detail,created_at")
      .eq("installation_id",install.id).eq("auth_user_id",user.id)
      .eq("detail->>operationId",operationId)
      .order("created_at",{ascending:false}).order("id",{ascending:false}).limit(201);
    if(events.error)throw events.error;
    const rows=events.data||[];
    const feed=deploymentProgress(operation,rows.slice(0,200));
    // Failure receipt is read via the authenticated server integration only.
    // An unavailable authority must not hide the last locally recorded incident.
    const claim=operation.detail?.authorityClaim;
    if(feed.incident&&claim?.operationId===operationId&&claim.installationId===install.installation_id&&claim.licenseId){
      try{
        const remote=await masterRequest("/api/v1/installations/operations?"+new URLSearchParams({installation_id:claim.installationId,license_id:claim.licenseId,operation_id:operationId}).toString(),{method:"GET",cache:"no-store",signal:AbortSignal.timeout(TIMEOUT.normalRead)},"deployer");
        const authoritative=verifiedAuthorityIncident(operation,remote);
        if(authoritative)feed.incident=authoritative;
      }catch{/* Local diagnostic remains a projection, not authority. */}
    }
    return Response.json({...feed,historyTruncated:rows.length>200},{headers:{"cache-control":"no-store"}});
  }catch(error){
    // Database/provider internals are not public diagnostic data.
    const status=Number((error as any)?.status)||500;
    if([401,403,404].includes(status))return httpError(Object.assign(new Error("Operation progress is unavailable for this account."),{status}));
    return Response.json({code:"PROGRESS_UNAVAILABLE",error:"Could not read operation progress. Existing execution state is unchanged."},{status:503,headers:{"cache-control":"no-store"}});
  }
}
