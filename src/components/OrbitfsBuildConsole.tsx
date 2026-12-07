"use client";
import {useEffect,useMemo,useState} from "react";
import {createClient} from "@/lib/supabase";
import type {BuildLog} from "@/lib/orbitfs-build-console.mjs";

type Feed={version:1;operationId:string;projectId:string;deploymentId:string;providerState:string;observedAt:string;logs:BuildLog[];limit:number};
const time=(value:string|null)=>value?new Date(value).toLocaleString():"Not recorded";
export default function OrbitfsBuildConsole({installationId,operationId,projectId,deploymentId}:{installationId:string;operationId:string;projectId:string;deploymentId:string}){
 const sb=useMemo(()=>createClient(),[]);
 const [open,setOpen]=useState(false);
 const [feed,setFeed]=useState<Feed|null>(null);
 const [issue,setIssue]=useState("");
 const [technical,setTechnical]=useState(false);
 const [refresh,setRefresh]=useState(0);
 const [copy,setCopy]=useState("");
 useEffect(()=>{
  if(!open)return;
  let disposed=false,timer:ReturnType<typeof setTimeout>|undefined,controller:AbortController|undefined;
  async function read(){
   let delay=10000,done=false;
   const request=new AbortController();
   controller=request;
   const timeout=setTimeout(()=>request.abort(),20000);
   try{
    const {data:{session}}=await sb.auth.getSession();
    if(disposed)return;
    if(!session?.access_token){setIssue("Sign in again to view build logs.");done=true;return;}
    const query=new URLSearchParams({projectId,deploymentId});
    const response=await fetch("/api/orbitfs/installations/"+encodeURIComponent(installationId)+"/operations/"+encodeURIComponent(operationId)+"/build-logs?"+query,{headers:{Authorization:"Bearer "+session.access_token},cache:"no-store",signal:request.signal});
    if(!response.ok){delay=30000;if([401,403,404,409].includes(response.status))done=true;throw new Error("Logs unavailable");}
    const result:Feed=await response.json();
    if(result.version!==1||result.operationId!==operationId||result.projectId!==projectId||result.deploymentId!==deploymentId||!Array.isArray(result.logs))throw new Error("Log identity mismatch");
    if(!disposed){setFeed(result);setIssue("");done=["READY","ERROR","CANCELED","CANCELLED","BLOCKED"].includes(result.providerState);}
   }catch{if(!disposed)setIssue("Provider logs unavailable. Last verified snapshot retained.");}
   finally{clearTimeout(timeout);if(!disposed&&!done)timer=setTimeout(()=>void read(),delay);}
  }
  void read();
  return()=>{disposed=true;controller?.abort();if(timer)clearTimeout(timer);};
 },[open,installationId,operationId,projectId,deploymentId,sb,refresh]);
 const visible=feed?.operationId===operationId&&feed.projectId===projectId&&feed.deploymentId===deploymentId?feed:null;
 return <div className="orbitLiveActivity">
  <button type="button" className="secondary" aria-expanded={open} onClick={()=>setOpen(value=>!value)}>{open?"Close build console":"Open live build console"}</button>
  {open&&<div aria-label="Provider build console"><p className="muted">Latest provider log snapshot. Unknown output is withheld to prevent credential exposure. Build completion is not production verification.</p>
   {issue&&<p role="status">{issue}</p>}
   {visible&&<p>Provider: {visible.providerState} · Checked {time(visible.observedAt)}</p>}
   <label><input type="checkbox" checked={technical} onChange={event=>setTechnical(event.target.checked)}/> Show safe technical lines</label>
   <div className="orbitLiveActivity" style={{maxHeight:320,overflowY:"auto",overflowWrap:"anywhere"}}>
    {visible?.logs.length?visible.logs.map((entry,index)=><div className="orbitLiveActivityRow" key={index}><small>{time(entry.timestamp)}</small><span>{technical?(entry.technical??entry.label):entry.label}</span></div>):<p className="muted">{visible?"No provider log entries returned.":"No verified log snapshot yet."}</p>}
   </div>
   <div className="orbitBaseRecoveryActions"><button type="button" className="secondary" onClick={()=>setRefresh(value=>value+1)}>Refresh logs</button><button type="button" className="secondary" disabled={!visible} onClick={async()=>{try{await navigator.clipboard.writeText(JSON.stringify(visible,null,2));setCopy("Sanitized build report copied.");}catch{setCopy("Could not copy build report.");}}}>Copy build report</button><span role="status">{copy}</span></div>
  </div>}
 </div>;
}
