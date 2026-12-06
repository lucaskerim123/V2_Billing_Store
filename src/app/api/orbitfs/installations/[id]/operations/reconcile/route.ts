import {httpError,loadInstallation,requireOrbitUser} from "@/lib/orbitfs-deployment";
import {inspectOperationRecovery,reconcileOperation,restoreInterruptedUpdate} from "@/lib/orbitfs-operation-recovery";
const headers={"cache-control":"no-store"};
export async function GET(req:Request,{params}:{params:Promise<{id:string}>}){
 try{
  const {user}=await requireOrbitUser(req),{id}=await params;
  const install=await loadInstallation(id,user.id);
  const state=await inspectOperationRecovery(install,String(new URL(req.url).searchParams.get("operationId")||""));
  return Response.json({operationId:state.local.id,localState:state.local.state,authorityState:state.authority.finished_at?state.authority.outcome:state.authority.reported_phase||"active",stale:state.stale,authorityStale:state.leaseStale,recoverable:state.recoverable,restorationAvailable:state.restorationAvailable,restorationPlan:state.restorationAvailable?state.restorationPlan:null},{headers});
 }catch(e){return httpError(e)}
}
export async function POST(req:Request,{params}:{params:Promise<{id:string}>}){
 try{
  const {user}=await requireOrbitUser(req),{id}=await params;
  const install=await loadInstallation(id,user.id),body=await req.json().catch(()=>({}));
  if(body.confirm!==true)return Response.json({error:"Explicit reconciliation confirmation required.",code:"RECONCILIATION_CONFIRMATION_REQUIRED"},{status:400,headers});
  if(body.action!==undefined&&!["reconcile","restore"].includes(body.action))return Response.json({error:"Unsupported recovery action.",code:"INVALID_RECOVERY_ACTION"},{status:400,headers});
  if(body.action==="restore"&&(body.confirmRestoration!==true||!body.restorationPlan||typeof body.restorationPlan!=="object"||Array.isArray(body.restorationPlan)))return Response.json({error:"Confirm restoration of the recorded previous production deployments.",code:"RESTORATION_CONFIRMATION_REQUIRED"},{status:400,headers});
  const result=body.action==="restore"?await restoreInterruptedUpdate(install,String(body.operationId||""),body.restorationPlan):await reconcileOperation(install,String(body.operationId||""));
  return Response.json({ok:true,operation:{id:result.operation.id,state:result.operation.state,error_code:result.operation.error_code},replayed:result.replayed},{headers});
 }catch(e){return httpError(e)}
}
