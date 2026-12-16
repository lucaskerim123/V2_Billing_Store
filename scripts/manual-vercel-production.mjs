// Manual production deployment only. Never copy runtime credentials into GitHub.
import {execFileSync} from 'node:child_process';
import {appendFileSync,copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

const REPO='lucaskerim123/V2_Billing_Store';
const PROJECT='prj_3ARdg4cRikU2OiMeZjZDvQ3JuEZd';
const TEAM='team_W3fS0X03YCjNkD2BoqRj6Uld';
const shaPattern=/^[a-f0-9]{40}$/;
const idPattern=/^dpl_[A-Za-z0-9]+$/;

export function manualContext(env){
  if(env.GITHUB_EVENT_NAME!=='workflow_dispatch'||env.GITHUB_REF!=='refs/heads/main'||env.GITHUB_REPOSITORY!==REPO||
     env.VERCEL_PROJECT_ID!==PROJECT||env.VERCEL_ORG_ID!==TEAM||!shaPattern.test(env.GITHUB_SHA||'')||
     !/^\d+$/.test(env.GITHUB_RUN_ID||'')||!/^\d+$/.test(env.GITHUB_RUN_ATTEMPT||'')||!env.VERCEL_TOKEN)
    throw new Error('Manual MAIN deployment context invalid');
  return {repo:REPO,project:PROJECT,team:TEAM,sha:env.GITHUB_SHA,run:env.GITHUB_RUN_ID+'-'+env.GITHUB_RUN_ATTEMPT,token:env.VERCEL_TOKEN};
}

export function candidateHostname(value){
  const url=new URL(value);
  if(url.protocol!=='https:'||url.username||url.password||url.port||url.pathname!=='/'||url.search||url.hash||
     !/^[a-z0-9-]+\.vercel\.app$/.test(url.hostname))
    throw new Error('Invalid Vercel candidate URL');
  return url.hostname;
}

export function assertCandidate(d,ctx,hostname){
  const m=d?.meta||{};
  if(!idPattern.test(d?.id||'')||d.projectId!==ctx.project||
     (d.ownerId&&d.ownerId!==ctx.team)||d.target!=='production'||d.readyState!=='READY'||d.url!==hostname||
     m.githubOrg+'/'+m.githubRepo!==ctx.repo||m.githubCommitRef!=='main'||m.githubCommitSha!==ctx.sha||
     m.orbitfsManualRun!==ctx.run)
    throw new Error('Candidate project, source, run or READY state does not match the authorized deployment');
  return d.id;
}

export function productionTarget(p,ctx){
  if(p?.id!==ctx.project||p.accountId!==ctx.team||!p.targets||typeof p.targets!=='object')
    throw new Error('Vercel project identity or production target could not be verified');
  const id=p.targets.production?.id;
  if(id==null)return null;
  if(!idPattern.test(id))throw new Error('Invalid production deployment identity');
  return id;
}

export function verifiedSourceConfig(cfg){
  if(cfg?.git?.deploymentEnabled!==false)
    throw new Error('Automatic deployment disabled are required');
}

function run(command,args,options={}){
  try{return execFileSync(command,args,{encoding:'utf8',...options});}
  catch{throw new Error(command+' failed; see preceding command output');}
}
export function assertPinnedMainSource(expected,checkedOut,currentMain,shallow){
  if(!shaPattern.test(expected||'')||!shaPattern.test(checkedOut||'')||!shaPattern.test(currentMain||''))
    throw new Error('Manual deployment source identity is invalid');
  if(shallow!=='false')throw new Error('Complete Git history is required for manual production deployment');
  if(checkedOut!==expected)throw new Error('Checked out commit '+checkedOut+' differs from the authorized commit '+expected);
  if(currentMain!==expected)throw new Error('MAIN advanced: authorized '+expected+', current '+currentMain+'. Start a new manual deployment from current MAIN after validation. Do not rerun this stale job.');
}
function verifyPinnedSource(ctx){
  // Fetch the explicit remote-tracking ref; FETCH_HEAD alone is not sufficient.
  run('git',['fetch','--prune','origin','+refs/heads/main:refs/remotes/origin/main'],{stdio:['ignore','ignore','inherit']});
  assertPinnedMainSource(ctx.sha,run('git',['rev-parse','HEAD']).trim(),run('git',['rev-parse','refs/remotes/origin/main']).trim(),run('git',['rev-parse','--is-shallow-repository']).trim());
  readFileSync('package-lock.json');
  verifiedSourceConfig(JSON.parse(run('git',['show',ctx.sha+':vercel.json'])));
  console.log('Verified exact authorized MAIN source '+ctx.sha);
}
function verifySource(ctx){
  verifyPinnedSource(ctx);
  const linked=JSON.parse(readFileSync('.vercel/project.json','utf8'));
  if(linked.orgId!==ctx.team||linked.projectId!==ctx.project)throw new Error('Linked Vercel project mismatch');
}
async function api(ctx,path){
  const sep=path.includes('?')?'&':'?';
  const response=await fetch('https://api.vercel.com'+path+sep+'teamId='+encodeURIComponent(ctx.team),{
    headers:{Authorization:'Bearer '+ctx.token},redirect:'error',cache:'no-store',signal:AbortSignal.timeout(30000)});
  if(!response.ok)throw new Error('Vercel API verification failed (HTTP '+response.status+')');
  return response.json();
}
const project=ctx=>api(ctx,'/v9/projects/'+ctx.project);
const deployment=(ctx,id)=>api(ctx,'/v13/deployments/'+encodeURIComponent(id));
const matchesRepo=(d,ctx)=>d?.meta?.githubOrg+'/'+d?.meta?.githubRepo===ctx.repo&&shaPattern.test(d?.meta?.githubCommitSha||'');
function output(key,value){
  if(!process.env.GITHUB_OUTPUT||/[\r\n]/.test(String(value)))throw new Error('Invalid workflow output');
  appendFileSync(process.env.GITHUB_OUTPUT,key+'='+value+'\n');
}

async function state(ctx){
  const id=productionTarget(await project(ctx),ctx);
  const current=id?await deployment(ctx,id):null;
  if(current&&(current.id!==id||current.projectId!==ctx.project||current.target!=='production'||current.readyState!=='READY'))
    throw new Error('Current production deployment identity or state could not be verified');
  if(current&&!matchesRepo(current,ctx))throw new Error('Current production baseline does not match MAIN repository');
  const prior=current;
  output('baseline_id',id||'none');
  output('deployed_sha',prior?.meta?.githubCommitSha||'');
  const already=matchesRepo(current,ctx)&&current.meta.githubCommitSha===ctx.sha;
  output('already_deployed',String(already));
  if(already)output('deployment_url','https://'+candidateHostname('https://'+current.url));
  console.log('Previous promoted production commit from this repository: '+(prior?.meta?.githubCommitSha||'none'));
  console.log('Target commit: '+ctx.sha);
}

async function stage(ctx){
  verifySource(ctx);
  const before=productionTarget(await project(ctx),ctx);
  if(before!==(process.env.BASELINE_ID==='none'?null:process.env.BASELINE_ID)) throw new Error('Production changed after baseline resolution');
  const url=run('vercel',['deploy','--prebuilt','--prod','--skip-domain','--archive=tgz','--yes',
    '--token',ctx.token,'--scope',ctx.team,'--meta','githubCommitSha='+ctx.sha,'--meta','githubCommitRef=main',
    '--meta','githubOrg=lucaskerim123','--meta','githubRepo=V2_Billing_Store','--meta','orbitfsManualRun='+ctx.run],
    {stdio:['ignore','pipe','inherit'],timeout:480000}).trim();
  const hostname=candidateHostname(url);
  const id=assertCandidate(await deployment(ctx,hostname),ctx,hostname);
  if(productionTarget(await project(ctx),ctx)!==before||id===before)throw new Error('Production changed while staging; refusing to promote');
  output('url','https://'+hostname);output('id',id);output('previous_id',before||'none');
}
async function promote(ctx,url,expectedId,previousId){
  verifySource(ctx);
  const hostname=candidateHostname(url);
  const id=assertCandidate(await deployment(ctx,hostname),ctx,hostname);
  if(id!==expectedId||id===previousId||productionTarget(await project(ctx),ctx)!==(previousId==='none'?null:previousId))
    throw new Error('Staged identity or live production changed; refusing to promote');
  run('vercel',['promote',id,'--yes','--token',ctx.token,'--scope',ctx.team],{stdio:'inherit'});
  if(productionTarget(await project(ctx),ctx)!==id)throw new Error('Promotion submitted but current production could not be confirmed');
  output('url','https://'+hostname);
  console.log('Verified manual production promotion for '+ctx.sha+' ('+id+').');
}
if(process.argv[1]&&import.meta.url===pathToFileURL(process.argv[1]).href){
  try{
    const ctx=manualContext(process.env);
    if(process.argv[2]==='verify-source')verifyPinnedSource(ctx);
    else if(process.argv[2]==='state')await state(ctx);
    else if(process.argv[2]==='stage')await stage(ctx);
    else if(process.argv[2]==='promote')await promote(ctx,process.env.CANDIDATE_URL,process.env.CANDIDATE_ID,process.env.PREVIOUS_PRODUCTION_ID);
    else throw new Error('Unknown manual deployment operation');
  }catch(error){
    // Never dump provider responses, command arguments or credentials.
    console.error('Manual production workflow blocked: '+String(error?.message||'verification failed'));
    process.exitCode=1;
  }
}
