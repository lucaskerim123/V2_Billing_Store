import {httpError,loadInstallation,requireOrbitUser} from "@/lib/orbitfs-deployment";
import {inspectOperationRecovery,reconcileOperation} from "@/lib/orbitfs-operation-recovery";
const headers={"cache-control":"no-store"};
export async function GET(req:Request,{params}:{params:Promise<{id:string}>}){
 try{
  const {user}=await requireOrbitUser(req),{id}=await params;
  const install=await loadInstallation(id,user.id);
  const state=await inspectOperationRecovery(install,String(new URL(req.url).searchParams.get("operationId")||""));
  return Response.json({operationId:state.local.id,localState:state.local.state,authorityState:state.authority.finished_at?state.authority.outcome:state.authority.reported_phase||"active",stale:state.stale,authorityStale:state.leaseStale,recoverable:state.recoverable},{headers});
 }catch(e){return httpError(e)}
}
export async function POST(req:Request,{params}:{params:Promise<{id:string}>}){
 try{
  const {user}=await requireOrbitUser(req),{id}=await params;
  const install=await loadInstallation(id,user.id),body=await req.json().catch(()=>({}));
  if(body.confirm!==true)return Response.json({error:"Explicit reconciliation confirmation required.",code:"RECONCILIATION_CONFIRMATION_REQUIRED"},{status:400,headers});
  const result=await reconcileOperation(install,String(body.operationId||""));
  return Response.json({ok:true,operation:{id:result.operation.id,state:result.operation.state,error_code:result.operation.error_code},replayed:result.replayed},{headers});
 }catch(e){return httpError(e)}
}
