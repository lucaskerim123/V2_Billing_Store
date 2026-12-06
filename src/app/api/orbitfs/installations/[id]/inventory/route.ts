import {httpError,loadInstallation,requireOrbitUser} from "@/lib/orbitfs-deployment";
import {verifiedInstalledInventory} from "@/lib/orbitfs-customer-deployer";

export async function GET(req:Request,{params}:{params:Promise<{id:string}>}){
 try{
  const {user}=await requireOrbitUser(req),{id}=await params;
  const install=await loadInstallation(id,user.id);
  const inventory=await verifiedInstalledInventory(install);
  return Response.json({installationId:install.id,inventory,checkedAt:new Date().toISOString()},{headers:{"cache-control":"no-store"}});
 }catch(e){return httpError(e)}
}
