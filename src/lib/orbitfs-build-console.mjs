// Build output can include arbitrary credentials. Only expose strictly recognized lines.
const safeId=value=>typeof value==="string"&&/^[A-Za-z0-9_-]{1,200}$/.test(value);
export function matchesBuildTarget(provider,target){
 return safeId(target?.projectId)&&safeId(target?.deploymentId)&&(provider?.id||provider?.uid)===target.deploymentId&&provider?.projectId===target.projectId;
}
const patterns=[
 [/^Installing dependencies(?:\.\.\.)?$/i,"Installing dependencies"],
 [/^Running build(?:\.\.\.)?$/i,"Running application build"],
 [/^Running "vercel build"$/i,"Running Vercel build"],
 [/^Build Completed in \/vercel\/output \[\d{1,5}(?:\.\d{1,3})?(?:ms|s|m)\]$/i,"Provider reported build completion"],
 [/^Deploying outputs(?:\.\.\.)?$/i,"Deploying build outputs"],
 [/^Deployment completed(?:\.)?$/i,"Provider reported deployment completion"]
];
export function projectBuildLogs(rows){
 if(!Array.isArray(rows))throw new Error("Unexpected provider log response");
 return rows.slice(0,80).map(row=>{
  const raw=row?.payload?.text??row?.text;
  const line=typeof raw==="string"&&raw.length<=200?raw.trim():"";
  const match=patterns.find(([pattern])=>pattern.test(line));
  const stamp=row?.created??row?.date;
  const millis=typeof stamp==="number"?stamp:typeof stamp==="string"&&/^\d{4}-\d{2}-\d{2}T/.test(stamp)?Date.parse(stamp):NaN;
  const timestamp=Number.isFinite(millis)&&millis>=0&&millis<=8640000000000000?new Date(millis).toISOString():null;
  return {timestamp,label:match?match[1]:"Provider log entry (content withheld)",technical:match?line:null};
 });
}
