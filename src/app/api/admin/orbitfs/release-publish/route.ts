import {masterRequest} from "@/lib/master-api";
import {assertCustomerPublicationReady} from "@/lib/orbitfs-publication";
import {httpError,requireOrbitAdminManage} from "@/lib/orbitfs-deployment";

export async function POST(req:Request){
  try{
    await requireOrbitAdminManage(req);
    const body=await req.json().catch(()=>({}));
    const id=String(body.releaseId||body.id||"").trim();
    if(!id)throw Object.assign(new Error("Release ID is required"),{status:400});

    await assertCustomerPublicationReady(id);

    const result=await masterRequest(`/api/v1/releases/${encodeURIComponent(id)}`,{method:"POST",body:JSON.stringify({action:"publish"})},"billing");
    return Response.json(result,{headers:{"cache-control":"no-store"}});
  }catch(e){return httpError(e)}
}
