"use client";
import {useEffect,useState} from "react";
import type {deploymentProgress} from "@/lib/orbitfs-deployment-diagnostics.mjs";
import {createClient} from "@/lib/supabase";

type Feed=ReturnType<typeof deploymentProgress>&{releaseId:string|null;authorityStatus:string;historyTruncated:boolean};
export default function InstallationDiagnostics({installationId,licenseId}:{installationId:string;licenseId:string}){
 const [rows,setRows]=useState<Feed[]>([]),[selected,setSelected]=useState(""),[detail,setDetail]=useState<Feed|null>(null),[query,setQuery]=useState(""),[refresh,setRefresh]=useState(0),[loading,setLoading]=useState(true),[error,setError]=useState(""),[copy,setCopy]=useState("");
 useEffect(()=>{
  const controller=new AbortController();
  async function load(){
   setLoading(true);setError("");setCopy("");
   try{
    const {data:{session}}=await createClient().auth.getSession();
    if(!session?.access_token)throw Error("Administrator session expired.");
    const params=new URLSearchParams({installationId,licenseId,...(selected?{operationId:selected}:{})});
    const response=await fetch("/api/admin/orbitfs/installations/diagnostics?"+params,{headers:{authorization:"Bearer "+session.access_token},cache:"no-store",signal:controller.signal});
    const body=await response.json();
    if(!response.ok||body.installationId!==installationId||body.licenseId!==licenseId||!Array.isArray(body.operations))throw Error(body.error||"Diagnostic identity unavailable.");
    if(controller.signal.aborted)return;
    if(selected){const exact=body.operations.find((x:Feed)=>x.operationId===selected);if(!exact)throw Error("Operation not found.");setDetail(exact);}
    else {setRows(body.operations);setDetail(null);}
   }catch(e){if(!controller.signal.aborted)setError(e instanceof Error?e.message:"Diagnostics unavailable.");}
   finally{if(!controller.signal.aborted)setLoading(false);}
  }
  void load();return ()=>controller.abort();
 },[installationId,licenseId,selected,refresh]);
 const visible=rows.filter(row=>!query.trim()||[row.operationId,row.releaseId,row.incident?.errorId,row.incident?.originalCode,row.action,row.state].some(x=>String(x||"").toLowerCase().includes(query.trim().toLowerCase())));
 const date=(value:string|null)=>value?new Date(value).toLocaleString():"—";
 return <section className="orbitReferenceSection">
  <div className="orbitReferenceSectionHead"><div><b>Deployment diagnostics</b><small>Latest 50 licence-bound operations. Read-only evidence; recovery authority remains with License Manager.</small></div><button type="button" className="secondary" onClick={()=>setRefresh(x=>x+1)} disabled={loading}>Refresh</button></div>
  {error&&<p role="alert">{error}</p>}{loading&&<p role="status">Loading operation evidence…</p>}
  {selected?<><button type="button" className="secondary" onClick={()=>{setSelected("");setDetail(null);}}>Back to operations</button>{detail&&<>
   <div className="orbitInstallationKeyList"><div><span>Operation</span><b className="orbitMono">{detail.operationId}</b></div><div><span>Release ID</span><b>{detail.releaseId||"—"}</b></div><div><span>State</span><b>{detail.state||"unknown"}</b></div><div><span>Project / deployment</span><b>{detail.projectId||"—"} / {detail.deploymentId||"—"}</b></div><div><span>Heartbeat</span><b>{date(detail.heartbeatAt)}</b></div><div><span>Authority receipt</span><b>{detail.authorityStatus}</b></div></div>
   {detail.incident&&<div className="orbitReferenceNotice danger"><b>{detail.incident.errorId} · {detail.incident.title}</b><span>{detail.incident.guidance} · {detail.incident.originalCode} · {detail.incident.recoveryState}</span></div>}
   {detail.checkpoint.label&&<p>Last checkpoint: {detail.checkpoint.label}</p>}
   {detail.checkpoint.reconciliationRequired&&<p role="status">Execution requires reconciliation; no lock was released.</p>}
   {detail.events.map((event,i)=><div key={event.id||i} className="orbitInstallationKeyList"><div><span>{date(event.createdAt)}</span><b>{event.label} · {event.status}</b></div></div>)}
   {detail.historyTruncated&&<p>Older events omitted.</p>}
   <button type="button" className="secondary" onClick={async()=>{try{await navigator.clipboard.writeText(JSON.stringify(detail,null,2));setCopy("Sanitized report copied.");}catch{setCopy("Clipboard unavailable.");}}}>Copy diagnostic report</button>{copy&&<p role="status">{copy}</p>}
  </>}</>:<>
   <label>Search operation, release or OFS code<input value={query} onChange={e=>setQuery(e.target.value)} placeholder="OFS-4101"/></label>
   {!loading&&!visible.length&&<p>No matching licence-bound operations. Older uncorrelated records are not assigned to this licence.</p>}
   {visible.map(row=><button key={row.operationId} type="button" className="orbitReferenceRailCard" onClick={()=>{setDetail(null);setSelected(row.operationId||"");}}><b>{row.incident?.errorId||row.action||"Operation"} · {row.state||"unknown"}</b><small>{row.operationId} · {date(row.startedAt)}</small></button>)}
   { /^[0-9a-f-]{36}$/i.test(query.trim())&&!visible.some(row=>row.operationId===query.trim())&&<button type="button" className="secondary" onClick={()=>setSelected(query.trim())}>Find exact operation</button>}
  </>}
 </section>;
}
