import {compareOrbitReleaseVersions} from "./orbitfs-version";

const components=["base","engine-shared","mcp","apex","studio"] as const;
type Component=(typeof components)[number];
export const updateComponentLabel=(component:string)=>({base:"Base", "engine-shared":"Shared Engine",mcp:"MCP",apex:"APEX",studio:"Studio"} as Record<string,string>)[component]||component;
const normalize=(value:unknown)=>{
 const key=String(value||"").trim().toLowerCase();
 return ({orbitfs_base:"base",core:"base",orbitfs_mcp:"mcp",orbitfs_apex:"apex",orbitfs_studio:"studio"} as Record<string,string>)[key]||key;
};
export function matchesUpdateInventory(snapshot:any,install:any){
 const inventory=snapshot?.inventory;
 return Boolean(install?.id&&snapshot?.installationId===install.id&&inventory?.base===true&&install.vercel_project_id&&install.vercel_deployment_id&&inventory.baseProjectId===install.vercel_project_id&&inventory.baseDeploymentId===install.vercel_deployment_id&&(!snapshot.installationUpdatedAt||snapshot.installationUpdatedAt===install.updated_at)&&typeof inventory.engineHost==="boolean"&&Array.isArray(inventory.addons)&&inventory.addons.every((key:unknown)=>["mcp","apex","studio"].includes(String(key)))&&(inventory.engineHost?inventory.engineProjectId&&inventory.engineDeploymentId:inventory.addons.length===0));
}
export function installedUpdateComponents(snapshot:any,install:any){
 if(!matchesUpdateInventory(snapshot,install))return [];
 const inventory=snapshot.inventory;
 return components.map(component=>({component,installed:component==="base"||(inventory.engineHost&&(component==="engine-shared"||inventory.addons.includes(component))),version:typeof inventory.componentVersions?.[component]==="string"?inventory.componentVersions[component]:""}));
}
/** Read-only customer preview. The execution API must independently authorize
 * the exact package, scope, inventory, baseline and provider state. */
export function previewUpdateReview(release:any,snapshot:any,install:any,binding:any,baseChannel:unknown){
 const inventoryReady=matchesUpdateInventory(snapshot,install);
 const manifest=release?.manifest;
 const raw=Array.isArray(manifest?.components)?manifest.components:Array.isArray(release?.components)?release.components:[];
 const targets=[...new Set<string>(raw.map(normalize))];
 const issues:string[]=[];
 if(!inventoryReady)issues.push("Verify current installed provider inventory.");
 if(!targets.length||targets.some(key=>!components.includes(key as Component)))issues.push("The release has an unknown or missing component scope.");
 const minimumBase=String(manifest?.operatorMinimumBaseVersion||"").trim();
 const minimum=compareOrbitReleaseVersions(install?.release_version,minimumBase);
 if(minimumBase&&(minimum===null||minimum<0))issues.push("The installed Base baseline does not meet the approved minimum Base version.");
 const requiredChannel=String(manifest?.baseCompatibilityChannel||manifest?.minimumBaseChannel||"").trim().toLowerCase();
 if(requiredChannel&&String(baseChannel||"").trim().toLowerCase()!==requiredChannel)issues.push("The installed Base baseline channel must be verified as "+requiredChannel+".");
 const observed=installedUpdateComponents(snapshot,install);
 const baseEntitled=binding?.license_product_key==="orbitfs_base"||binding?.components?.orbitfs_base===true;
 const rows=targets.map(component=>{
  const installed=observed.find(item=>item.component===component);
  const installedVersion=installed?.version||"";
  const targetVersion=typeof manifest?.componentVersions?.[component]==="string"?manifest.componentVersions[component]:"";
  const entitled=component==="base"||component==="engine-shared"?baseEntitled:binding?.components?.["orbitfs_"+component]===true;
  const comparison=compareOrbitReleaseVersions(targetVersion,installedVersion);
  const state=!components.includes(component as Component)?"unknown":!inventoryReady?"unverified":!installed?.installed?"not_installed":!entitled?"not_licensed":comparison===null?"version_unverified":comparison<0?"downgrade":"eligible";
  return {component,installedVersion,targetVersion,state};
 });
 // Shared Engine and installed add-ons share a provider deployment. If one
 // applicable Engine version is missing, defer that whole group, not Base.
 const engineRows=rows.filter(row=>row.component!=="base"&&["eligible","version_unverified","downgrade"].includes(row.state));
 if(rows.some(row=>row.component==="base"&&row.state==="eligible")&&engineRows.some(row=>row.state==="version_unverified"&&compareOrbitReleaseVersions(row.installedVersion,row.installedVersion)===null)&&engineRows.every(row=>row.state!=="downgrade"&&compareOrbitReleaseVersions(row.targetVersion,row.targetVersion)!==null)){
  for(const row of engineRows)row.state="deferred_engine";
 }
 for(const row of rows.filter(row=>["unknown","unverified","version_unverified","downgrade"].includes(row.state)))issues.push(updateComponentLabel(row.component)+": "+(row.state==="version_unverified"?"installed or target version evidence missing ("+(row.installedVersion||"unknown")+" → "+(row.targetVersion||"unknown")+").":row.state==="downgrade"?"forward downgrade blocked.":"provider identity not verified."));
 if(!rows.some(row=>row.state==="eligible"))issues.push("No verified installed and licensed component is eligible.");
 return {ready:issues.length===0,inventoryReady,minimumBase,requiredChannel,rows,issues};
}
