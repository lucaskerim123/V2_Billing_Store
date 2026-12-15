import {authorityVersion,v2Connection,v2Health} from "@/lib/authority-v2.server";
import {MAIN_API_URLS,isMainApiUrl,readMiniCore} from "@/lib/mini-core";
import {saveCoreConnection} from "@/lib/mini-core.server";
import {userRpc} from "@/lib/paymentServer";
import {masterHealthState,masterProducts,masterPulseState} from "@/lib/master-api";
import {licenseDb} from "@/lib/license-api";
import {requireOrbitDeploymentAdmin} from "@/lib/orbitfs-deployment-auth";
import {getMasterApiUrl,getOfficialMasterApiConnections} from "@/lib/license-master-config";
const cleanError=(e:any)=>String(e?.message||"License Master connection test failed").slice(0,1000);

async function localMappings(){const {data,error}=await licenseDb().from("products").select("id,name,slug,license_product_key,license_api_url,license_api_mode,license_api_enabled,active").eq("license_api_enabled",true).eq("license_api_mode","master").order("license_product_key");if(error)throw error;return data||[];}

export async function GET(req:Request){
 try{
  const auth=await requireOrbitDeploymentAdmin(req);
  const canSave=await userRpc(auth.token,"current_role")==="superadmin";
  const core=await readMiniCore().catch(()=>null);
  const db=licenseDb();
  const [{data,error},local,officialConnections,health]=await Promise.all([
   db.from("license_master_connection").select("id,master_url,enabled,last_tested_at,last_success_at,last_error,updated_at").order("updated_at",{ascending:false}).limit(1).maybeSingle(),
   localMappings(),getOfficialMasterApiConnections(true).catch(()=>[]),masterHealthState()
  ]);
  if(error)throw error;
  let products:any={products:[]},pulse:any={};
  let registryStatus:"unavailable"|"empty"|"ready"="unavailable",registryError:string|null="License Manager product registry unavailable";
  if(health?.reachable&&health?.external_authority_online!==false){
   const [productsResult,pulseResult]=await Promise.allSettled([masterProducts(),masterPulseState()]);
   if(productsResult.status==="fulfilled"&&Array.isArray(productsResult.value?.products)){
    products=productsResult.value;
    registryStatus=products.products.length?"ready":"empty";
    registryError=products.products.length?null:"License Manager returned no registered products";
   }
   if(pulseResult.status==="fulfilled")pulse=pulseResult.value;
  }
  const rows=Array.isArray(products?.products)?products.products:[];
  const connections=rows.map((master:any)=>{const identifiers=[master.code,master.product_code,master.slug].map((value:any)=>String(value||"").trim().toLowerCase()).filter(Boolean);const code=String(master.code||master.product_code||master.slug||"").trim().toLowerCase();const localProduct=local.find((p:any)=>identifiers.includes(String(p.license_product_key||"").toLowerCase()))||null;return {code,master,local:localProduct,connected:Boolean(localProduct)};});
  const masterKeys=new Set(rows.flatMap((master:any)=>[master.code,master.product_code,master.slug].map((value:any)=>String(value||"").trim().toLowerCase()).filter(Boolean)));
  for(const localProduct of local){const code=String(localProduct.license_product_key||"").trim().toLowerCase();if(code&&!masterKeys.has(code))connections.push({code,master:null,local:localProduct,connected:false});}
  const configuredUrl=core?.selectedUrl??await getMasterApiUrl().catch(()=>MAIN_API_URLS[0]);
  return Response.json({connection:data,configuredUrl,masterPanelUrl:"https://lm.incendiarynetworks.cc",apiVersion:authorityVersion(),apiOptions:MAIN_API_URLS.map((value,index)=>({label:index===0?"Main API V2 — canonical":"Main API V2 — alternate",value})),selectedMode:core?.mode??null,connections,masterProducts:rows,registryStatus,registryError,pulse,health,officialConnections,canSave,coreAvailable:Boolean(core),coreRevision:core?.revision??null,coreSyncState:core?.syncState??"unavailable",receipts:core?.receipts??{}},{headers:{"cache-control":"no-store"}});

 }catch(e:any){return Response.json({error:cleanError(e)},{status:Number(e?.status)||502,headers:{"cache-control":"no-store"}})}
}

export async function POST(req:Request){
 try{
  const auth=await requireOrbitDeploymentAdmin(req);
  const body=await req.json().catch(()=>({})),action=String(body.action||"test").toLowerCase();
  if(action==="save"){
   if(await userRpc(auth.token,"current_role")!=="superadmin")return Response.json({error:"Superadmin access required."},{status:403});
   const requested=body.masterUrl;
   if(!isMainApiUrl(requested)||typeof body.revision!=="string"||body.confirm!==true)return Response.json({error:"Choose an approved MAIN V2 URL and confirm the change."},{status:400});
   const state=await saveCoreConnection(requested,body.revision,auth.user.id);
   return Response.json({ok:true,configuredUrl:state.selectedUrl,coreSyncState:state.syncState,receipts:state.receipts,message:state.syncState==="complete"?"URL saved and synchronized. No deployment started.":"URL saved. Some destinations are not synchronized; review receipts and retry."},{headers:{"cache-control":"no-store"}});
  }
  if(action==="pulse"||action==="configure"){
   return Response.json({error:"Technical runtime policy and pulse controls are authoritative in License Manager. Use the License Manager API Control UI.",code:"LICENSE_MANAGER_AUTHORITY"},{status:410,headers:{"cache-control":"no-store"}});
  }
  if(action!=="test")return Response.json({error:"Unsupported connection action"},{status:400});
  const requested=body.masterUrl??await getMasterApiUrl();
  if(!isMainApiUrl(requested))return Response.json({error:"Choose an approved MAIN V2 URL."},{status:400});
  const started=Date.now();
  const [connection,health]=await Promise.all([v2Connection("billing",requested),v2Health(requested)]);
  if(health?.ok!==true||health?.reachable!==true)throw new Error("License Manager health identity or connectivity could not be verified.");
  return Response.json({ok:true,latencyMs:Date.now()-started,health,connection,message:health.api_enabled===true?"V2 identity verified.":"V2 identity verified; master is OFF."},{headers:{"cache-control":"no-store"}});

 }catch(e:any){const message=cleanError(e);return Response.json({ok:false,error:message},{status:Number(e?.status)||502,headers:{"cache-control":"no-store"}})}
}
