import {authorityVersion,v2ReleaseAction} from '@/lib/authority-v2.server';
import {masterRequest} from "@/lib/master-api";
import {assertCustomerPublicationReady} from "@/lib/orbitfs-publication";
import {httpError,requireOrbitAdminManage} from "@/lib/orbitfs-deployment";

export async function POST(req:Request){
  try{
    await requireOrbitAdminManage(req);
    const body=await req.json().catch(()=>({}));
    const id=String(body.releaseId||body.id||"").trim();
    if(!id)throw Object.assign(new Error("Release ID is required"),{status:400});

    const expectedType=String(body.releaseType||"").trim().toLowerCase();
    if(expectedType&&!["base","update"].includes(expectedType))throw Object.assign(new Error("Invalid release type"),{status:400});
    const release=await assertCustomerPublicationReady(id,expectedType||undefined);
    if(authorityVersion()==='v2'){
      if(release.release_type!=='update')throw Object.assign(Error('Base publication belongs to License Manager'),{status:403});
      const reason=String(body.reason||'Explicit Billing final Update review').trim();
      const fingerprint=String(body.fingerprint||'');
      if(!/^[a-f0-9]{64}$/.test(fingerprint)||fingerprint!==release.fingerprint)throw Object.assign(Error('Exact reviewed release fingerprint required'),{status:409});
      const reviewed=await v2ReleaseAction(id,'final_approve',reason,{},fingerprint);
      if(reviewed.final_review?.approved!==true)throw Object.assign(Error('Final review was not confirmed'),{status:409});
      const result=await v2ReleaseAction(id,'publish',reason,{},fingerprint);
      return Response.json(result,{headers:{'cache-control':'no-store'}});
    }

    const result=await masterRequest(`/api/v1/releases/${encodeURIComponent(id)}`,{method:"POST",body:JSON.stringify({action:"publish"})},"billing");
    return Response.json(result,{headers:{"cache-control":"no-store"}});
  }catch(e){return httpError(e)}
}
