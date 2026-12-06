// A published Engine package is a complete classified source snapshot.
// Retain unselected installed bytes; replace only the authorized partitions.
const groups=new Set(["shared","mcp","apex","studio"]);
const safePath=/^(?!\/)(?!.*(?:^|\/)(?:\.\.?|\.git|\.vercel|node_modules)(?:\/|$))[A-Za-z0-9._@+\-\/\[\]()=]+$/;
function inventory(rows,label){
 if(!Array.isArray(rows)||!rows.length||rows.length>5000)throw new Error(label+" inventory is unavailable or too large");
 const map=new Map();
 for(const row of rows){
  const path=String(row?.file||""),component=String(row?.component||"");
  if(!safePath.test(path)||path.includes("//")||path.endsWith("/")||/(^|\/)\.env(?:\.|$)/i.test(path))throw new Error("Unsafe Engine file path: "+path);
  if(!groups.has(component))throw new Error("Invalid Engine file classification: "+path);
  if(map.has(path))throw new Error("Duplicate Engine inventory path: "+path);
  if(!/^[a-f0-9]{64}$/.test(String(row.sha256||""))||!Number.isSafeInteger(row.size)||row.size<0||row.size>25*1024*1024)throw new Error("Invalid Engine inventory integrity: "+path);
  map.set(path,{...row,file:path,component});
 }
 return map;
}
export function composeEngineSnapshot(previous,incoming,components){
 const before=inventory(previous,"Installed Engine");
 const after=inventory(incoming,"Release Engine");
 if(!Array.isArray(components)||!components.length||new Set(components).size!==components.length||components.some(x=>!["engine-shared","mcp","apex","studio"].includes(x)))throw new Error("Invalid Engine execution scope");
 const selected=new Set(components.map(x=>x==="engine-shared"?"shared":x));
 for(const [path,row] of after){
  const prior=before.get(path);
  if(prior&&prior.component!==row.component)throw new Error("Engine file classification changed: "+path);
 }
 for(const component of selected){
  if(![...before.values()].some(row=>row.component===component))throw new Error("The installed Engine source partition is missing: "+component+"; use the Inner Deployer to provision it first");
  if(![...after.values()].some(row=>row.component===component))throw new Error("Authorized Engine component has no complete snapshot: "+component);
 }
 if(!selected.has("shared")){
  const oldShared=[...before.values()].filter(row=>row.component==="shared");
  const newShared=[...after.values()].filter(row=>row.component==="shared");
  if(oldShared.length!==newShared.length||newShared.some(row=>before.get(row.file)?.sha256!==row.sha256))throw new Error("The shared runtime changed without an authorized engine-shared target");
 }
 const result=[...before.values()].filter(row=>!selected.has(row.component)).map(row=>({...row,origin:"previous"}));
 result.push(...[...after.values()].filter(row=>selected.has(row.component)).map(row=>({...row,origin:"package"})));
 if(!result.some(row=>row.file==="package.json")||result.length>5000||result.reduce((sum,row)=>sum+row.size,0)>70*1024*1024)throw new Error("Composed Engine snapshot is incomplete or exceeds deployment limits");
 return result.sort((a,b)=>a.file.localeCompare(b.file));
}
