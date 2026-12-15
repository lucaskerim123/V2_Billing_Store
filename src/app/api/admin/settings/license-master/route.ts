import {authorityVersion} from "@/lib/authority-v2.server";
import {masterHealthState,masterProducts,masterPulseState} from "@/lib/master-api";
import {licenseDb} from "@/lib/license-api";
import {requireOrbitDeploymentAdmin} from "@/lib/orbitfs-deployment-auth";
import {clearMasterApiCache,getMasterApiUrl,getOfficialMasterApiConnections,requireOfficialMasterApiUrl} from "@/lib/license-master-config";
const cleanError=(e:any)=>String(e?.message||"License Master connection test failed").slice(0,1000);

async function localMappings(){const {data,error}=await licenseDb().from("products").select("id,name,slug,license_product_key,license_api_url,license_api_mode,license_api_enabled,active").eq("license_api_enabled",true).eq("license_api_mode","master").order("license_product_key");if(error)throw error;return data||[];}

export async function GET(req:Request){
 try{
  await requireOrbitDeploymentAdmin(req);
  const db=licenseDb();
  const [{data,error},local,officialConnections,health]=await Promise.all([
   db.from("license_master_connection").select("id,master_url,enabled,last_tested_at,last_success_at,last_error,updated_at").order("updated_at",{ascending:false}).limit(1).maybeSingle(),
   localMappings(),getOfficialMasterApiConnections(true).catch(()=>[]),masterHealthState()
  ]);
  if(error)throw error;
  let products:any={products:[]},pulse:any={};
  if(health?.reachable&&health?.external_authority_online!==false){
   const [productsResult,pulseResult]=await Promise.allSettled([masterProducts(),masterPulseState()]);
   if(productsResult.status==="fulfilled")products=productsResult.value;
   if(pulseResult.status==="fulfilled")pulse=pulseResult.value;
  }
  const rows=Array.isArray(products?.products)?products.products:[];
  const connections=rows.map((master:any)=>{const identifiers=[master.code,master.product_code,master.slug].map((value:any)=>String(value||"").trim().toLowerCase()).filter(Boolean);const code=String(master.code||master.product_code||master.slug||"").trim().toLowerCase();const localProduct=local.find((p:any)=>identifiers.includes(String(p.license_product_key||"").toLowerCase()))||null;return {code,master,local:localProduct,connected:Boolean(localProduct)};});
  const masterKeys=new Set(rows.flatMap((master:any)=>[master.code,master.product_code,master.slug].map((value:any)=>String(value||"").trim().toLowerCase()).filter(Boolean)));
  for(const localProduct of local){const code=String(localProduct.license_product_key||"").trim().toLowerCase();if(code&&!masterKeys.has(code))connections.push({code,master:null,local:localProduct,connected:false});}
  return Response.json({connection:data?{...data,master_url:await getMasterApiUrl()}:null,configuredUrl:await getMasterApiUrl(),masterPanelUrl:"https://lm.incendiarynetworks.cc",apiVersion:authorityVersion(),apiOptions:[{label:"OrbitFS License API V1",value:"https://incendiarynetworks.cc/api/v1"},{label:"OrbitFS License API V2",value:"https://incendiarynetworks.cc/api/v2"}],selectedMode:"main",connections,masterProducts:rows,pulse,health,officialConnections},{headers:{"cache-control":"no-store"}});
 }catch(e:any){return Response.json({error:cleanError(e)},{status:Number(e?.status)||502,headers:{"cache-control":"no-store"}})}
}

export async function POST(req:Request){
 try{
  await requireOrbitDeploymentAdmin(req);
  const db=licenseDb(),body=await req.json().catch(()=>({})),action=String(body.action||"test").toLowerCase();
  if(action==="save"){
   const requested=String(body.masterUrl||"").trim();
   if(requested!==await getMasterApiUrl())return Response.json({error:"Stage the MAIN API version in Dev Panel Vault, review sync and manually deploy Billing before confirming this endpoint."},{status:409});
   const masterUrl=await requireOfficialMasterApiUrl(requested);
   const now=new Date().toISOString(),{data:row}=await db.from("license_master_connection").select("id").order("updated_at",{ascending:false}).limit(1).maybeSingle();
   if(row)await db.from("license_master_connection").update({master_url:masterUrl,enabled:true,updated_at:now,last_error:null}).eq("id",row.id);else await db.from("license_master_connection").insert({master_url:masterUrl,enabled:true,last_error:null});
   clearMasterApiCache();
   return Response.json({ok:true,configuredUrl:masterUrl},{headers:{"cache-control":"no-store"}});
  }
  if(action==="pulse"||action==="configure"){
   return Response.json({error:"Technical runtime policy and pulse controls are authoritative in License Manager. Use the License Manager API Control UI.",code:"LICENSE_MANAGER_AUTHORITY"},{status:410,headers:{"cache-control":"no-store"}});
  }
  const started=Date.now();const configuredUrl=await getMasterApiUrl();
  if(body.masterUrl&&String(body.masterUrl)!==configuredUrl)return Response.json({error:"Test the other contract in Dev Panel API Connections before staging Billing in Vault."},{status:409});
  const [health,products,pulse]=await Promise.all([masterHealthState(),masterProducts(),masterPulseState()]);
  if(health?.ok!==true||health?.reachable!==true)throw new Error("License Manager health identity or connectivity could not be verified.");
  const rows=Array.isArray(products?.products)?products.products:[];if(!rows.length)throw new Error("License Manager returned no registered products.");
  const now=new Date().toISOString(),{data:row}=await db.from("license_master_connection").select("id").order("updated_at",{ascending:false}).limit(1).maybeSingle();
  if(row)await db.from("license_master_connection").update({master_url:configuredUrl,enabled:true,last_tested_at:now,last_success_at:now,last_error:null,updated_at:now}).eq("id",row.id);else await db.from("license_master_connection").insert({master_url:configuredUrl,enabled:true,last_tested_at:now,last_success_at:now,last_error:null});
  return Response.json({ok:true,latencyMs:Date.now()-started,health,pulse,productCount:rows.length,products:rows},{headers:{"cache-control":"no-store"}});
 }catch(e:any){const message=cleanError(e);return Response.json({ok:false,error:message},{status:Number(e?.status)||502,headers:{"cache-control":"no-store"}})}
}
