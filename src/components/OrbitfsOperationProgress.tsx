"use client";
import {useEffect,useMemo,useState} from "react";
import OrbitfsBuildConsole from "@/components/OrbitfsBuildConsole";
import {createClient} from "@/lib/supabase";
import {operationProgressLabel,type deploymentProgress} from "@/lib/orbitfs-deployment-diagnostics.mjs";

type Progress=ReturnType<typeof deploymentProgress>&{historyTruncated?:boolean};
const time=(value:string|null|undefined)=>value?new Date(value).toLocaleString():"Not recorded";
const terminal=(state:string|null|undefined)=>state==="completed"||state==="failed";
export default function OrbitfsOperationProgress({installationId,operationId}:{installationId:string;operationId:string}){
 const sb=useMemo(()=>createClient(),[]);
 const [feed,setFeed]=useState<Progress|null>(null);
 const [issue,setIssue]=useState("");
 const [copyStatus,setCopyStatus]=useState("");
 const [refresh,setRefresh]=useState(0);
 useEffect(()=>{
  let disposed=false,timer:ReturnType<typeof setTimeout>|undefined;
  let inFlight:AbortController|undefined;
  async function read(){
   let finished=false;
   const controller=new AbortController();
   inFlight=controller;
   const timeout=setTimeout(()=>controller.abort(),12000);
   try{
    const {data:{session}}=await sb.auth.getSession();
    if(disposed)return;
    if(!session?.access_token){setIssue("Sign in again to view the operation.");finished=true;return;}
    const response=await fetch("/api/orbitfs/installations/"+encodeURIComponent(installationId)+"/operations/"+encodeURIComponent(operationId)+"/progress",{headers:{Authorization:"Bearer "+session.access_token},signal:controller.signal,cache:"no-store"});
    if(!response.ok)throw new Error("Progress feed unavailable. Last verified results are retained.");
    const result:Progress=await response.json();
    if(result.operationId!==operationId||result.version!==1||!Array.isArray(result.events))throw new Error("Progress response identity could not be verified.");
    if(!disposed){setFeed(result);setIssue("");finished=terminal(result.state);}
   }catch{if(!disposed)setIssue("Progress feed unavailable. Last verified results are retained.");}
   finally{clearTimeout(timeout);if(inFlight===controller)inFlight=undefined;if(!disposed&&!finished)timer=setTimeout(()=>void read(),3000);}
  }
  void read();
  return()=>{disposed=true;inFlight?.abort();if(timer)clearTimeout(timer);};
 },[installationId,operationId,sb,refresh]);
 const state=feed?.state;
 const incident=feed?.incident;
 const needsRecovery=feed?.checkpoint?.reconciliationRequired===true;
 const displayState=operationProgressLabel(state,needsRecovery);
 return <section className="orbitLiveConsole" aria-label="Recorded deployment progress">
  <div className="orbitLiveConsoleHeading"><div><p className="eyebrow">LIVE OPERATIONS</p><h3>{state?String(feed?.action||"Operation").replaceAll("_"," ")+" · "+displayState:"Reading recorded operation"}</h3><p>Operation {operationId}</p></div><span className={"state "+(state==="completed"?"ready":state==="failed"||needsRecovery||issue?"waiting":"current")}>{issue?"FEED UNAVAILABLE":displayState.toUpperCase()}</span></div>
  <div className="orbitLiveMeta"><span>Started: {time(feed?.startedAt)}</span><span>Last event: {time(feed?.lastActivityAt)}</span><span>Heartbeat: {time(feed?.heartbeatAt)}</span><span>Feed checked: {time(feed?.observedAt)}</span></div>
  {issue&&<p className="orbitLiveError" role="status">{issue}</p>}
  {feed?.checkpoint?.reconciliationRequired&&<p className="orbitLiveError" role="status">Execution stopped or lost its heartbeat; last recorded stage: {state}. Ownership remains retained until provider recovery is verified.</p>}
  {feed?.checkpoint?.label&&<div className="orbitLiveActivity"><b>Last recorded Base checkpoint</b><p>{feed.checkpoint.label}</p>{feed.checkpoint.uploadedFileCount!==null&&<p>{feed.checkpoint.uploadedFileCount} / {feed.checkpoint.fileCount} file uploads acknowledged</p>}{feed.checkpoint.submission&&<p className="muted">Candidate: {feed.checkpoint.submission.candidateDeploymentId||"Submission outcome not yet recorded"} · Submitted {time(feed.checkpoint.submission.startedAt)}</p>}</div>}
  {incident&&<div className="inlineStatus orbitBaseStatusError" role="alert"><b>{incident.errorId} · {incident.title}</b><p>{incident.guidance}</p><small>Incident: {incident.incidentId} · Original code: {incident.originalCode} · Recovery: {incident.recoveryState.replaceAll("_"," ")}</small></div>}
  {!!feed?.providerBuilds?.length&&<div className="orbitLiveActivity"><b>Provider build targets</b><p className="muted">Build readiness is separate from production routing and runtime verification.</p>{feed.providerBuilds.map(build=><details className="orbitLiveActivityRow" key={build.projectId+":"+build.deploymentId}><summary><b>{build.componentGroup==="base"?"Base":"Shared Engine"} · {build.providerState}</b><small>Observed {time(build.observedAt)}</small></summary><p className="muted">Project {build.projectId}</p><p className="muted">Deployment {build.deploymentId}</p><OrbitfsBuildConsole key={operationId+":"+build.projectId+":"+build.deploymentId} installationId={installationId} operationId={operationId} projectId={build.projectId} deploymentId={build.deploymentId}/></details>)}</div>}
  <div className="orbitLiveActivity"><b>Recorded execution timeline</b>{feed?.events.length?feed.events.map(event=><div className="orbitLiveActivityRow" key={event.id}><span>{event.componentGroup?(event.componentGroup==="base"?"Base · ":"Engine · ")+event.label:event.label} · {event.status.toUpperCase()}</span><small>{time(event.createdAt)}{event.fileCount!==null?" · "+event.fileCount+" files in request":""}{event.migrationCount!==null?" · "+event.migrationCount+" migrations in scope":""}</small></div>):<p className="muted">No correlated execution events recorded yet. Older events are not assigned to this operation.</p>}</div>
  {feed?.historyTruncated&&<p className="muted">Showing the latest recorded events in this operation.</p>}
  <div className="orbitBaseRecoveryActions"><button type="button" className="secondary" onClick={()=>setRefresh(value=>value+1)}>Refresh progress</button><button type="button" className="secondary" disabled={!feed} onClick={async()=>{try{await navigator.clipboard.writeText(JSON.stringify(feed,null,2));setCopyStatus("Diagnostic report copied.");}catch{setCopyStatus("Could not copy diagnostic report.");}}}>Copy diagnostic report</button><span role="status">{copyStatus}</span></div>
 </section>;
}
