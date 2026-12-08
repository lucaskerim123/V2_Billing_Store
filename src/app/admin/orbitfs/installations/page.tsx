"use client";

import Link from "next/link";
import {useEffect,useMemo,useRef,useState} from "react";
import {createClient} from "@/lib/supabase";
import {usePermissions} from "@/lib/usePermissions";
import V6ConfirmDialog from "@/components/V6ConfirmDialog";
import InstallationDiagnostics from "@/components/InstallationDiagnostics";

type Installation=any;
type RegistryScope="current"|"released";
const registryKey=(item:Installation)=>String(item?.installation_id||"")+":"+String(item?.license_id||"");

function displayVersion(value:any){
  const raw=String(value||"").trim();
  if(!raw)return "—";
  return raw.startsWith("v")?raw:`v${raw}`;
}
function displayDate(value:any){
  if(!value)return "—";
  const date=new Date(value);
  return Number.isNaN(date.getTime())?"—":date.toLocaleString();
}
function safeUrl(value:any){
  const raw=String(value||"").trim();
  if(!raw)return "";
  return /^https?:\/\//i.test(raw)?raw:`https://${raw}`;
}
function domainOf(value:any){
  const raw=safeUrl(value);
  if(!raw)return "";
  try{return new URL(raw).hostname}catch{return String(value||"")}
}
function shortId(value:any){
  const text=String(value||"");
  return text.length>24?text.slice(0,10)+"…"+text.slice(-8):text||"—";
}

export default function InstallationsPage(){
  const sb=useMemo(()=>createClient(),[]);
  const {can}=usePermissions();
  const [items,setItems]=useState<Installation[]>([]);
  const [scope,setScope]=useState<RegistryScope>("current");
  const loadRequest=useRef(0);
  const [loading,setLoading]=useState(true);
  const [checking,setChecking]=useState(false);
  const [message,setMessage]=useState("");
  const [error,setError]=useState("");
  const [query,setQuery]=useState("");
  const [filter,setFilter]=useState<"all"|"locked"|"attention">("all");
  const [selectedId,setSelectedId]=useState("");
  const [lockTarget,setLockTarget]=useState<Installation|null>(null);
  const [unlockTarget,setUnlockTarget]=useState<Installation|null>(null);
  const [removeTarget,setRemoveTarget]=useState<Installation|null>(null);
  const [removeReason,setRemoveReason]=useState("");
  const [lockReason,setLockReason]=useState("");
  const [busyId,setBusyId]=useState<string|null>(null);
  const [fetchedAt,setFetchedAt]=useState<string|null>(null);

  async function load(kind:"initial"|"manual"="manual",requestedScope:RegistryScope=scope){
    const request=++loadRequest.current;
    if(kind==="manual"){setChecking(true);setMessage("");setError("")}
    else setLoading(true);
    try{
      const {data:{session}}=await sb.auth.getSession();
      if(!session?.access_token)throw new Error("Administrator session expired.");
      const response=await fetch("/api/admin/orbitfs/installations?scope="+encodeURIComponent(requestedScope),{headers:{authorization:`Bearer ${session.access_token}`},cache:"no-store"});
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data?.error||"Could not load installations.");
      if(request!==loadRequest.current)return;
      if(data.scope!==requestedScope)throw new Error("Registry scope response did not match the requested view.");
      const rows=Array.isArray(data.installations)?data.installations:[];
      setItems(rows);
      setFetchedAt(data.fetched_at||new Date().toISOString());
      setSelectedId(current=>rows.some((row:any)=>registryKey(row)===current)?current:rows[0]?registryKey(rows[0]):"");
      if(kind==="manual")setMessage(`Check complete. ${rows.length} ${requestedScope==="released"?"released record":"current installation"}${rows.length===1?"":"s"} found.`);
    }catch(error:any){
      if(request===loadRequest.current)setError(error?.message||"Could not load installations.");
    }finally{
      if(request===loadRequest.current){setLoading(false);setChecking(false);}
    }
  }

  useEffect(()=>{void load("initial",scope)},[scope]);

  function switchScope(next:RegistryScope){
    if(next===scope||busyId)return;
    ++loadRequest.current;setItems([]);setSelectedId("");setFilter("all");setError("");setMessage("");setLoading(true);setScope(next);
  }

  async function setLock(item:Installation,action:"lock"|"unlock",reason?:string){
    setBusyId(registryKey(item));setMessage("");setError("");
    try{
      const {data:{session}}=await sb.auth.getSession();
      if(!session?.access_token)throw new Error("Administrator session expired.");
      const response=await fetch("/api/admin/orbitfs/installations",{
        method:"POST",
        headers:{authorization:`Bearer ${session.access_token}`,"content-type":"application/json"},
        body:JSON.stringify({
          action,
          installation_id:item.installation_id,
          license_id:item.license_id||undefined,
          reason:action==="lock"?String(reason||"").trim():undefined
        })
      });
      const data=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(data?.error||`Could not ${action} deployment.`);
      const authority=data?.result?.installation||data?.result?.result?.installation||null;
      setItems(current=>current.map(row=>{
        if(registryKey(row)!==registryKey(item))return row;
        return {...row,deployment_lock:{
          ...row.deployment_lock,
          locked:action==="lock",
          reason:action==="lock"?(authority?.deployment_lock_reason||reason||null):null,
          changed_at:authority?.deployment_lock_changed_at||new Date().toISOString(),
          changed_by:authority?.deployment_lock_changed_by||"License Manager",
          authority:"orbitfs-license-master-v2"
        }};
      }));
      setLockTarget(null);setUnlockTarget(null);setLockReason("");
      setMessage(action==="lock"?"Deployment locked by License Manager.":"Deployment unlocked by License Manager.");
    }catch(error:any){
      setError(error?.message||`Could not ${action} deployment.`);
    }finally{setBusyId(null)}
  }

  const canRemove=(item:Installation)=>Boolean(can("licenses.manage")&&item?.authority_status==="released"&&item.license_id&&item.installation_id&&item.deployment_lock?.locked===false&&item.operation_active===false);
  async function removeRegistryRecord(item:Installation,reason:string){
    if(!canRemove(item)||!reason.trim()||busyId)return;
    setBusyId(registryKey(item));setMessage("");setError("");
    try{
      const {data:{session}}=await sb.auth.getSession();
      if(!session?.access_token)throw new Error("Administrator session expired.");
      const response=await fetch("/api/admin/orbitfs/installations",{method:"POST",headers:{authorization:`Bearer ${session.access_token}`,"content-type":"application/json"},body:JSON.stringify({action:"delete",installation_id:item.installation_id,license_id:item.license_id,reason:reason.trim(),confirmRemoval:true})});
      const data=await response.json().catch(()=>({}));
      if(!response.ok||data?.ok!==true)throw new Error(data?.error||"License Manager did not confirm registry removal.");
      setItems(current=>current.filter(row=>registryKey(row)!==registryKey(item)));
      setRemoveTarget(null);setRemoveReason("");
      await load("manual","released");
      setMessage("License Manager removed the released registry record. Infrastructure and audit history remain preserved.");
    }catch(error:any){setError(error?.message||"Registry removal was not confirmed. Refresh released records before retrying.");}
    finally{setBusyId(null);}
  }
  const filtered=items.filter(item=>{
    const hay=[
      item.customer?.name,item.customer?.customer_number,item.customer?.id,item.customer?.email,
      item.installation_id,item.license_id,item.network?.ip,item.network?.hostname,
      item.network?.panel_url,item.network?.engine_url,item.projects?.panel_project_name,
      item.projects?.engine_project_name
    ].map(value=>String(value||"").toLowerCase()).join(" ");
    const matches=!query.trim()||hay.includes(query.trim().toLowerCase());
    if(!matches)return false;
    if(filter==="locked")return item.deployment_lock?.locked===true;
    if(filter==="attention")return Boolean(item.authority_error||item.runtime?.last_error||String(item.runtime?.health||"").toLowerCase()==="unhealthy");
    return true;
  });

  const selected=filtered.find(item=>registryKey(item)===selectedId)||filtered[0]||null;
  const lockedCount=items.filter(item=>item.deployment_lock?.locked).length;
  const deployerCount=items.filter(item=>item.deployment_source==="deployer").length;
  const externalCount=items.filter(item=>item.deployment_source==="external").length;

  if(loading)return <main className="adminShell orbitPhaseOne orbitInstallationsPhase"><section className="orbitAdminLoading"><b>Loading installations</b><span>Reading current deployment authority from License Manager.</span></section></main>;

  return <main className="adminShell orbitPhaseOne orbitInstallationsPhase">
    <header className="orbitReferenceHero orbitPhaseHero">
      <div>
        <p className="eyebrow">ORBITFS CONTROL · INSTALLATIONS</p>
        <h1>Installations</h1>
        <p className="muted">Customer installation registry projected from License Manager. Released records can be removed from the registry without changing customer infrastructure or retained history.</p>
      </div>
      <div className="orbitReferenceHeroActions">
        <button className="secondary" type="button" onClick={()=>switchScope(scope==="released"?"current":"released")} disabled={checking||Boolean(busyId)}>{scope==="released"?"Current installations":"Released registry"}</button>
        <button className="secondary" type="button" onClick={()=>void load("manual")} disabled={checking||Boolean(busyId)}>{checking?"Checking…":"Check for changes"}</button>
      </div>
    </header>

    {error&&<div className="orbitReferenceNotice danger" role="alert"><b>Installation action failed</b><span>{error}</span></div>}
    {message&&<div className="orbitReferenceNotice" role="status"><b>Updated</b><span>{message}</span></div>}

    <section className="orbitInstallationStats">
      <article><span>{scope==="released"?"Released records":"Current installations"}</span><b>{items.length}</b><small>{scope==="released"?"Most recent released authority records":"Active/current authority records"}</small></article>
      <article><span>Deployer managed</span><b>{deployerCount}</b><small>Billing deployer execution path</small></article>
      <article><span>External / manual</span><b>{externalCount}</b><small>Authority bindings outside Billing deployer</small></article>
      <article><span>Deploy locked</span><b>{lockedCount}</b><small>License Manager enforced locks</small></article>
    </section>

    <section className="orbitInstallationToolbar">
      <label><span>Search installations</span><input value={query} onChange={event=>setQuery(event.target.value)} placeholder="Customer, installation ID, IP, domain, project…"/></label>
      <label><span>View</span><select value={filter} onChange={event=>setFilter(event.target.value as any)}><option value="all">{scope==="released"?"Released registry":"Current installations"}</option><option value="locked">Deploy locked</option><option value="attention">Needs attention</option></select></label>
      <div><span>LAST CHECK</span><b>{fetchedAt?displayDate(fetchedAt):"Not recorded"}</b><small>{filtered.length} shown</small></div>
    </section>

    {filtered.length?<div className="orbitReferenceSplit orbitInstallationWorkspace">
      <aside className="orbitReferenceRail orbitInstallationRail">
        <div className="orbitReferenceRailHead"><div><b>{scope==="released"?"Released registry":"Current installations"}</b><span>{filtered.length} matching this view</span></div><small>Select one installation to inspect runtime, projects and authority controls.</small></div>
        <div className="orbitReferenceRailList">
          {filtered.map(item=>{
            const customerName=item.customer?.name||item.customer?.email||item.customer?.customer_number||"Unmatched customer";
            const locked=item.deployment_lock?.locked===true;
            const attention=Boolean(item.authority_error||item.runtime?.last_error||String(item.runtime?.health||"").toLowerCase()==="unhealthy");
            const active=registryKey(item)===registryKey(selected);
            return <button type="button" key={registryKey(item)} className={"orbitReferenceRailCard orbitInstallationChoice "+(active?"active":"")} onClick={()=>setSelectedId(registryKey(item))}>
              <div className="orbitReferenceRailCardTop"><b>{customerName}</b><span className={"orbitMiniState "+(locked?"suspended":attention?"":"live")}>{locked?"Locked":scope==="released"?"Released":attention?"Attention":"Current"}</span></div>
              <small>{shortId(item.installation_id)}</small>
              <div className="orbitReferenceRailMeta"><span>{displayVersion(item.versions?.base)}</span><span>{item.versions?.channel||"No channel"}</span><span>{item.deployment_source==="external"?"External":"Deployer"}</span></div>
            </button>
          })}
        </div>
      </aside>

      <section className="orbitReferenceWorkspace orbitInstallationDetail">
        {selected&&(()=>{
          const item=selected;
          const customerName=item.customer?.name||item.customer?.email||item.customer?.customer_number||"Unmatched customer";
          const panelUrl=safeUrl(item.network?.panel_url);
          const engineUrl=safeUrl(item.network?.engine_url);
          const domain=domainOf(panelUrl)||item.network?.hostname||"—";
          const locked=item.deployment_lock?.locked===true;
          const attention=Boolean(item.authority_error||item.runtime?.last_error||String(item.runtime?.health||"").toLowerCase()==="unhealthy");
          return <>
            <div className="orbitReferenceWorkspaceHead orbitInstallationHead">
              <div>
                <p className="eyebrow">{scope==="released"?"RELEASED REGISTRY RECORD":item.deployment_source==="external"?"EXTERNAL / MANUAL":"DEPLOYER MANAGED"}</p>
                <div className="orbitReferenceTitleLine"><h2>{customerName}</h2><span className={"orbitMiniState "+(locked?"suspended":attention?"":"live")}>{locked?"Deploy locked":scope==="released"?"Released":attention?"Needs attention":String(item.runtime?.state||"ready").replaceAll("_"," ")}</span></div>
                <p>{item.customer?.customer_number||"No customer number"} · installation <code>{shortId(item.installation_id)}</code></p>
              </div>
              <div className="orbitReferenceActions">
                {item.customer?.auth_user_id&&<Link className="buttonlink secondary" href={`/admin/customers/${item.customer.auth_user_id}`}>Open customer</Link>}
                {panelUrl&&<a className="buttonlink secondary" href={panelUrl} target="_blank" rel="noreferrer">Open Panel ↗</a>}
              </div>
            </div>

            <div className="orbitReferenceFacts orbitInstallationFacts">
              <div><span>Running version</span><b>{displayVersion(item.versions?.running)}</b><small>Runtime report</small></div>
              <div><span>Base release</span><b>{displayVersion(item.versions?.base)}</b><small>Channel {item.versions?.channel||"—"}</small></div>
              <div><span>Applied Update</span><b>{displayVersion(item.versions?.update)}</b><small>{item.versions?.update_release_id?"Update release recorded":"No Update recorded"}</small></div>
              <div><span>Health</span><b>{item.runtime?.health||"unknown"}</b><small>{item.runtime?.last_seen_at?"Seen "+displayDate(item.runtime.last_seen_at):"No runtime check-in"}</small></div>
            </div>

            {locked&&<div className="orbitReferenceNotice danger"><b>Deployment locked</b><span>{item.deployment_lock?.reason||"No reason recorded."} {item.deployment_lock?.changed_at?"· "+displayDate(item.deployment_lock.changed_at):""}</span></div>}
            {item.authority_error&&<div className="orbitReferenceNotice danger"><b>Authority mismatch</b><span>{item.authority_error}</span></div>}
            {item.runtime?.last_error&&<div className="orbitReferenceNotice danger"><b>Latest runtime error</b><span>{item.runtime.last_error}</span></div>}

            <div className="orbitInstallationColumns">
              <section className="orbitReferenceSection">
                <div className="orbitReferenceSectionHead"><div><b>Customer & installation</b><small>Authoritative installation identity and network record.</small></div><span>{item.deployment_source==="external"?"External":"Deployer"}</span></div>
                <div className="orbitInstallationKeyList">
                  <div><span>Customer</span><b>{item.customer?.name||"—"}</b></div>
                  <div><span>Customer ID</span><b>{item.customer?.customer_number||item.customer?.id||"—"}</b></div>
                  <div><span>Installation ID</span><b className="orbitMono">{item.installation_id}</b></div>
                  <div><span>Licence ID</span><b className="orbitMono">{item.license_id||"—"}</b></div>
                  <div><span>IP / hostname</span><b>{item.network?.ip||item.network?.hostname||"—"}</b></div>
                  <div><span>Domain</span><b>{domain}</b></div>
                </div>
              </section>

              <section className="orbitReferenceSection">
                <div className="orbitReferenceSectionHead"><div><b>Provider projects</b><small>Customer infrastructure connected to this installation.</small></div><span>{panelUrl||engineUrl?"Live links":"No links"}</span></div>
                <div className="orbitInstallationKeyList">
                  <div><span>Panel</span><b>{panelUrl?<a href={panelUrl} target="_blank" rel="noreferrer">{domainOf(panelUrl)||"Open Panel ↗"}</a>:"Not deployed"}</b></div>
                  <div><span>Engine</span><b>{engineUrl?<a href={engineUrl} target="_blank" rel="noreferrer">{domainOf(engineUrl)||"Open Engine ↗"}</a>:"Not installed / not linked"}</b></div>
                  <div><span>Panel project</span><b>{item.projects?.panel_project_name||item.projects?.panel_project_id||"—"}</b></div>
                  <div><span>Engine project</span><b>{item.projects?.engine_project_name||item.projects?.engine_project_id||"—"}</b></div>
                  <div><span>Supabase</span><b>{item.projects?.supabase_project_name||item.projects?.supabase_project_ref||"—"}</b></div>
                  <div><span>Schema</span><b>{item.runtime?.schema_version||"—"}</b></div>
                </div>
              </section>
            </div>

            {scope==="current"&&item.local_id&&item.license_id&&<InstallationDiagnostics key={registryKey(item)} installationId={item.local_id} licenseId={item.license_id}/>}
            <section className="orbitReferenceSection orbitInstallationAuthority">
              <div className="orbitReferenceSectionHead"><div><b>Deployment authority</b><small>Lock state is written to and enforced by License Manager during deployment authorization.</small></div><span className={"orbitMiniState "+(locked?"suspended":"live")}>{locked?"Locked":"Unlocked"}</span></div>
              <div className="orbitInstallationAuthorityGrid">
                <div><span>Authority</span><b>License Manager</b></div>
                <div><span>Deployment source</span><b>{item.deployment_source==="external"?"External / manual":"Billing deployer"}</b></div>
                <div><span>Last operation</span><b>{item.runtime?.last_operation||"—"}</b></div>
                <div><span>Deployment count</span><b>{item.runtime?.deployment_count??"—"}</b></div>
              </div>
              {scope==="released"&&<div className="orbitReferenceNotice"><b>Registry-only removal</b><span>{item.operation_active!==false?"An active operation exists or its state cannot be verified. Removal is blocked.":locked?"Unlock this released record before removal.":"Removal retains customer infrastructure, licence history and audit events. The released installation identity cannot be reused."}</span></div>}
              <div className="orbitInstallationActions">
                {engineUrl&&<a className="buttonlink secondary" href={engineUrl} target="_blank" rel="noreferrer">Open Engine ↗</a>}
                {!can("licenses.manage")
                  ?<button className="secondary" disabled>View-only deployment control</button>
                  :!item.license_id
                    ?<button className="secondary" disabled title="License Manager has not returned an authoritative activation for this installation">Lock unavailable until authority links</button>
                    :locked
                      ?<button type="button" onClick={()=>setUnlockTarget(item)} disabled={busyId===registryKey(item)}>{busyId===registryKey(item)?"Unlocking…":"Unlock deployment"}</button>
                      :scope==="released"?<button type="button" className="danger" disabled={!canRemove(item)||Boolean(busyId)} onClick={()=>{setRemoveTarget(item);setRemoveReason("")}}>Remove registry record</button>:<button type="button" className="danger" onClick={()=>{setLockTarget(item);setLockReason("")}} disabled={Boolean(busyId)}>Lock deployment</button>}
              </div>
            </section>
          </>
        })()}
      </section>
    </div>:<section className="orbitReferenceEmpty"><b>No installations found</b><span>Change the search/filter or run “Check for changes” to request a fresh License Manager projection.</span></section>}

    <V6ConfirmDialog
      open={Boolean(lockTarget)}
      title="Lock deployment?"
      description="Base deploy, Base update, redeploy, rollback and Update deployment authorization will be blocked for this installation until an administrator unlocks it."
      confirmLabel="Lock deployment"
      danger
      busy={Boolean(busyId)}
      confirmDisabled={!lockReason.trim()}
      onCancel={()=>{setLockTarget(null);setLockReason("")}}
      onConfirm={()=>{if(lockTarget)void setLock(lockTarget,"lock",lockReason)}}
    >
      <label className="v6ConfirmReason"><span>Required reason</span><textarea rows={4} value={lockReason} onChange={event=>setLockReason(event.target.value)} placeholder="Reason for the deployment lock"/></label>
    </V6ConfirmDialog>

    <V6ConfirmDialog
      open={Boolean(removeTarget)}
      title="Remove released installation from registry?"
      description={"Installation "+String(removeTarget?.installation_id||"")+" · Licence "+String(removeTarget?.license_id||"")+". License Manager must confirm the record is released, unlocked and has no active operation. Customer infrastructure, data and history will remain. The released identity cannot be reused."}
      confirmLabel="Remove registry record"
      danger
      busy={Boolean(busyId)}
      confirmDisabled={!removeReason.trim()||!canRemove(removeTarget)}
      onCancel={()=>{setRemoveTarget(null);setRemoveReason("")}}
      onConfirm={()=>{if(removeTarget)void removeRegistryRecord(removeTarget,removeReason)}}
    >
      <label className="v6ConfirmReason"><span>Required removal reason</span><textarea rows={4} maxLength={500} value={removeReason} onChange={event=>setRemoveReason(event.target.value)} placeholder="Reason for removing this released registry record"/></label>
    </V6ConfirmDialog>

    <V6ConfirmDialog
      open={Boolean(unlockTarget)}
      title="Unlock deployment?"
      description="Deployment authorization will be available again if the licence and release policy otherwise allow it."
      confirmLabel="Unlock deployment"
      busy={Boolean(busyId)}
      onCancel={()=>setUnlockTarget(null)}
      onConfirm={()=>{if(unlockTarget)void setLock(unlockTarget,"unlock")}}
    />
  </main>;
}
