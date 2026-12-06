import {httpError,loadInstallation,requireOrbitUser} from "@/lib/orbitfs-deployment";
import {verifiedInstalledInventory} from "@/lib/orbitfs-customer-deployer";
import {masterRequest} from "@/lib/master-api";

export async function GET(req:Request,{params}:{params:Promise<{id:string}>}){
 try{
  const {user}=await requireOrbitUser(req),{id}=await params;
  const install=await loadInstallation(id,user.id);
  const inventory=await verifiedInstalledInventory(install);
  const releaseId=String(install.release_id||"");
  if(!releaseId)throw Object.assign(new Error("Installed Base release identity is missing."),{status:409,code:"BASE_INSTALLATION_REQUIRED"});
  const response=await masterRequest("/api/v1/releases/"+encodeURIComponent(releaseId),{method:"GET",cache:"no-store"},"deployer");
  const release=response?.release||response;
  if(String(release?.id||"")!==releaseId||release.release_type!=="base"||release.review_status!=="approved"||String(release.version||"")!==String(install.release_version||"")||!String(release.channel||"").trim())throw Object.assign(new Error("The installed Base baseline cannot be verified against License Manager."),{status:409,code:"BASE_UPDATE_PATCH_BASELINE_MISMATCH"});
  return Response.json({installationId:install.id,installationUpdatedAt:install.updated_at,baseBaselineChannel:String(release.channel),inventory,checkedAt:new Date().toISOString()},{headers:{"cache-control":"no-store"}});
 }catch(e){return httpError(e)}
}
