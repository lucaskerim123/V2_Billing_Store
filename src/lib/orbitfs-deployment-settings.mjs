// Version 1 of the supported provider build settings. The checked package
// is the source of the Node requirement. Do not forward arbitrary settings.
export function resolveDeploymentSettings(files,settings,kind){
 const fail=()=>{throw Object.assign(new Error("Release project settings do not match the supported application deployment contract"),{status:422,code:"DEPLOYMENT_SETTINGS_INVALID"});};
 if(!["base","engine"].includes(kind)||!Array.isArray(files))return fail();
 const matches=files.filter(file=>file?.file==="package.json");
 if(matches.length!==1)return fail();
 let pkg;
 try{pkg=JSON.parse(Buffer.from(matches[0].data,"base64").toString("utf8"));}catch{return fail();}
 // Historical packages without engines.node used the existing Node 22
 // executor. An explicit incompatible version must never be overwritten.
 const nodeVersion=pkg?.engines?.node??"22.x";
 const build=kind==="base"?"node tools/prepare-license-runtime.mjs && vite build":"vite build";
 if(nodeVersion!=="22.x"||pkg?.scripts?.build!==build||!(pkg?.dependencies?.["@sveltejs/adapter-vercel"]||pkg?.devDependencies?.["@sveltejs/adapter-vercel"]))return fail();
 const expected={framework:"sveltekit",installCommand:"npm ci",buildCommand:"npm run build",nodeVersion};
 if(settings!=null){
  if(typeof settings!=="object"||Array.isArray(settings)||Object.keys(settings).some(key=>!Object.hasOwn(expected,key)||settings[key]!==expected[key]))return fail();
 }
 return expected;
}
export function deploymentSettingsMatch(files,artifact,record,kind){
 try{
  if((artifact?.nodeVersion??null)!==(record?.nodeVersion??null))return false;
  return JSON.stringify(resolveDeploymentSettings(files,artifact,kind))===JSON.stringify(resolveDeploymentSettings(files,record,kind));
 }catch{return false;}
}
