import {TIMEOUT} from '../../../../../../../../lib/timeout-policy.mjs';
import {loadInstallation,requireOrbitUser,vercelApi} from "@/lib/orbitfs-deployment";
import {licenseDb} from "@/lib/license-api";
import {matchesBuildTarget,projectBuildLogs} from "@/lib/orbitfs-build-console.mjs";

const reply=(body:unknown,status=200)=>Response.json(body,{status,headers:{"cache-control":"no-store"}});
const safeId=(value:string|null):value is string=>!!value&&/^[A-Za-z0-9_-]{1,200}$/.test(value);

// Observation only: never authorize, advance, retry or promote an operation here.
export async function GET(req:Request,{params}:{params:Promise<{id:string;operationId:string}>}){
 try{
  const {user}=await requireOrbitUser(req);
  const {id,operationId}=await params;
  const query=new URL(req.url).searchParams;
  const projectId=query.get("projectId"),deploymentId=query.get("deploymentId");
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(operationId)||!safeId(projectId)||!safeId(deploymentId))return reply({code:"BUILD_NOT_FOUND"},404);
  const install=await loadInstallation(id,user.id);
  const db=licenseDb();
  const operation=await db.from("orbitfs_deployment_operations").select("id").eq("id",operationId).eq("installation_id",install.id).eq("auth_user_id",user.id).maybeSingle();
  if(operation.error)throw operation.error;
  if(!operation.data)return reply({code:"BUILD_NOT_FOUND"},404);
  const candidate=await db.from("orbitfs_deployment_events").select("id").eq("installation_id",install.id).eq("auth_user_id",user.id)
   .eq("event_type","provider.build.observed").eq("detail->>operationId",operationId).eq("detail->>projectId",projectId).eq("detail->>deploymentId",deploymentId).limit(1).maybeSingle();
  if(candidate.error)throw candidate.error;
  if(!candidate.data)return reply({code:"BUILD_NOT_FOUND"},404);
  const target={projectId,deploymentId};
  const provider=await vercelApi(user.id,"/v13/deployments/"+encodeURIComponent(deploymentId),{method:"GET",cache:"no-store",signal:AbortSignal.timeout(TIMEOUT.providerRead)});
  if(!matchesBuildTarget(provider,target))return reply({code:"BUILD_IDENTITY_MISMATCH"},409);
  const raw=String(provider?.readyState||provider?.state||"").toUpperCase();
  const providerState=["QUEUED","INITIALIZING","BUILDING","READY","ERROR","CANCELED","CANCELLED","BLOCKED"].includes(raw)?raw:"UNKNOWN";
  const events=await vercelApi(user.id,"/v3/deployments/"+encodeURIComponent(deploymentId)+"/events?direction=backward&follow=0&limit=80&builds=1",{method:"GET",cache:"no-store",signal:AbortSignal.timeout(TIMEOUT.providerRead)});
  return reply({version:1,operationId,...target,providerState,observedAt:new Date().toISOString(),logs:projectBuildLogs(events).reverse(),limit:80});
 }catch(error){
  const status=Number((error as {status?:number})?.status)||500;
  return reply({code:"BUILD_LOGS_UNAVAILABLE"},[401,403,404,429].includes(status)?status:503);
 }
}
