import {httpError,loadInstallation,requireOrbitUser} from "@/lib/orbitfs-deployment";
import {randomUUID} from "node:crypto";
import {baseIdempotencyKey,runBaseLifecycleOperation} from "@/lib/orbitfs-base-operations";

export async function POST(req:Request,{params}:{params:Promise<{id:string}>}){
  try{
    const {user}=await requireOrbitUser(req);
    const {id}=await params;
    const install=await loadInstallation(id,user.id);
    const body=await req.json().catch(()=>({}));
    const reason=String(body?.reason||"").trim();
    if(!reason)throw Object.assign(new Error("A rollback reason is required"),{status:400});
    const idempotencyKey=baseIdempotencyKey(req,body,false)||`legacy-${randomUUID()}`;
    const result=await runBaseLifecycleOperation({install,action:"update_rollback",reason,idempotencyKey});
    return Response.json({ok:true,...result},{headers:{"cache-control":"no-store"}});
  }catch(error){return httpError(error)}
}
