import {httpError,loadInstallation,requireOrbitUser} from "@/lib/orbitfs-deployment";
import {baseIdempotencyKey,runBaseLifecycleOperation} from "@/lib/orbitfs-base-operations";
export async function POST(req:Request,{params}:{params:Promise<{id:string}>}){
 try{
  const {user}=await requireOrbitUser(req),{id}=await params;
  const install=await loadInstallation(id,user.id),body=await req.json().catch(()=>({}));
  const releaseId=String(body.releaseId||"").trim();
  if(!releaseId)throw Object.assign(new Error("Select the exact published Base release before initializing."),{status:400,code:"RELEASE_ID_REQUIRED"});
  return Response.json(await runBaseLifecycleOperation({install,action:"initialize",releaseId,idempotencyKey:baseIdempotencyKey(req,body,true)}));
 }catch(e){return httpError(e)}
}
