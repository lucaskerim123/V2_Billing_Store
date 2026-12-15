"use client";
import {useEffect,useMemo,useState} from "react";
import {createClient} from "@/lib/supabase";
import Link from "next/link";

export default function ApiConnectionsSettings(){
 const [data,setData]=useState<any>(null),[busy,setBusy]=useState(false),[msg,setMsg]=useState(""),[error,setError]=useState("");
 const [masterUrl,setMasterUrl]=useState("https://incendiarynetworks.cc/api/v2");
 async function headers():Promise<Record<string,string>>{const {data:{session}}=await createClient().auth.getSession();return session?.access_token?{Authorization:`Bearer ${session.access_token}`}:{};}
 async function request(body?:any){const h=await headers();const r=await fetch("/api/admin/settings/license-master",{method:body?"POST":"GET",headers:{...h,...(body?{"Content-Type":"application/json"}:{})},body:body?JSON.stringify(body):undefined,cache:"no-store"});const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j.error||"API connection request failed");return j}
 async function load(){setBusy(true);setError("");try{const j=await request();setData(j);setMasterUrl(j.configuredUrl||"")}catch(e:any){setError(e?.message||"Unable to load API connections")}finally{setBusy(false)}}
 async function save(){if(!window.confirm("Save this MAIN API URL and synchronize configuration? No deployment is started."))return;setBusy(true);setMsg("");setError("");try{const j=await request({action:"save",masterUrl,revision:String(data?.coreRevision||""),confirm:true});await load();if(j.coreSyncState==="complete")setMsg(j.message);else setError(j.message)}catch(e:any){setError(e?.message||"Could not save API connection")}finally{setBusy(false)}}
 async function test(){setBusy(true);setMsg("");setError("");try{const j=await request({action:"test",masterUrl});setMsg(`${j.message} · ${j.latencyMs}ms`)}catch(e:any){setError(e?.message||"Connection test failed")}finally{setBusy(false)}}
 useEffect(()=>{void load()},[]);
 const official=useMemo(()=>Array.isArray(data?.officialConnections)?data.officialConnections:[],[data]);
 const selected=official.find((x:any)=>x.base_url===masterUrl);
 const connection=data?.connection;
 return <main className="adminShell settingsCompact">
  <header className="adminTop"><div><p className="eyebrow">MY ORBITFS · API CONNECTIONS</p><h1>API Connections</h1><p className="muted">Select and test an approved MAIN V2 connection independently of the technical API. Mini Core synchronizes configuration.</p></div><div style={{display:"flex",gap:8,flexWrap:"wrap"}}><Link className="buttonlink secondary" href="/admin/settings">System settings</Link><Link className="buttonlink secondary" href="/admin/settings/obs-keys">OBS API Keys</Link><button className="buttonlink secondary" onClick={()=>void test()} disabled={busy}>{busy?"Working…":"Test selected API"}</button></div></header>

  <section className="panel"><div className="panelTitle"><div><p className="eyebrow">ACTIVE TECHNICAL AUTHORITY</p><h2>License Manager API</h2><p className="muted">This endpoint supplies licensing, release and deployment authority. Billing remains commerce/frontend only.</p></div><span className={data?.health?.reachable?"state ready":"state waiting"}>{data?.health?.reachable?(data?.health?.external_authority_online?"ONLINE":"RESTRICTED"):"OFFLINE"}</span></div>
   <div className="form">
    <label>License Manager API<select value={masterUrl} onChange={e=>setMasterUrl(e.target.value)}>{(data?.apiOptions||[{label:"Main API V2 — canonical",value:"https://incendiarynetworks.cc/api/v2"},{label:"Main API V2 — alternate",value:"https://panel.incendiarynetworks.cc/api/v2"}]).map((x:any)=><option key={x.value} value={x.value} >{x.label} — {x.value}</option>)}</select></label>
    <label>Selected endpoint<input readOnly value={selected?.label||(masterUrl===data?.configuredUrl?"Configured":"Approved alternate")}/></label><label>Deployed API contract<input readOnly value={data?.apiVersion?.toUpperCase()||"Unverified"}/></label>
    <label>Allowed use<input readOnly value="Billing → License Manager technical APIs"/></label>
    <label>Last successful test<input readOnly value={connection?.last_success_at?new Date(connection.last_success_at).toLocaleString():"Not tested"}/></label>
   </div>
   <div style={{display:"flex",gap:8,flexWrap:"wrap",marginTop:12}}><button className="buttonlink" onClick={save} disabled={busy||!masterUrl||!data?.canSave||!data?.coreAvailable||data?.selectedMode!=="main"||data?.coreSyncState==="syncing"}>{busy?"Saving…":"Save & sync API URL"}</button><button className="buttonlink secondary" onClick={()=>{if(official[0]?.base_url)setMasterUrl(official[0].base_url)}} disabled={!official.length}>Use recommended</button></div>
   <p className="muted" style={{marginTop:10}}>Connection selection does not authorize licensing or deployment. Mini Core must be available for shared synchronization. Production deployment remains manual.</p>
  </section>

  <section className="panel"><div className="panelTitle"><div><p className="eyebrow">LICENSE MANAGER REGISTRY</p><h2>Approved endpoints</h2><p className="muted">Read live from <code>/api/v2/connections</code>. This list is controlled in License Manager.</p></div><span className="state ready">{official.length} AVAILABLE</span></div>
   <div className="lmRuntimeList">{official.map((x:any)=><div key={x.base_url}><div><b>{x.label}</b><span>{x.base_url}</span></div><strong>{x.base_url===data?.configuredUrl?"Selected":"Available"}</strong></div>)}{!official.length&&<div><div><b>No registry entries returned</b><span>The selected authority registry is unavailable. No automatic downgrade from V2 to V1.</span></div><strong>Unavailable</strong></div>}</div>
  </section>

  <section className="panel"><div className="panelTitle"><div><h2>Mini Core API</h2><p className="muted">Connection settings and provider synchronization only.</p></div><span className={data?.coreAvailable?"state ready":"state waiting"}>{data?.coreAvailable?String(data.coreSyncState).toUpperCase():"OFFLINE"}</span></div><div className="lmRuntimeList">{Object.entries(data?.receipts||{}).map(([key,value])=><div key={key}><div><b>{key}</b></div><strong>{String(value)}</strong></div>)}</div>{!data?.coreAvailable&&<p className="muted">Local settings and connection testing are available. Shared sync requires Mini Core.</p>}{data?.registryError&&<p className="muted">{data.registryError}</p>}</section>
  <section className="panel"><h2>What belongs here</h2><div className="lmRuntimeList"><div><div><b>License Manager control API</b><span>Licensing, releases, entitlements, deployment authorization and runtime policy.</span></div><strong>Required</strong></div><div><div><b>Customer Vercel / Supabase</b><span>Customer deployment credentials and installation-specific URLs stay in the deployment execution workflow.</span></div><strong>Not here</strong></div><div><div><b>Dev Panel</b><span>Operational UI only. Billing does not route technical authority through Dev Panel.</span></div><strong>Not authority</strong></div></div></section>

  {msg&&<p className="inlineStatus">{msg}</p>}{error&&<p className="inlineStatus" style={{borderColor:"crimson"}}>{error}</p>}
 </main>;
}
