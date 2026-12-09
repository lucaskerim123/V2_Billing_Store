"use client";

import {useCallback,useEffect,useMemo,useRef,useState} from "react";
import Link from "next/link";
import {usePathname,useRouter} from "next/navigation";
import {createClient} from "@/lib/supabase";
import {compareOrbitReleaseVersions} from "@/lib/orbitfs-version";
import {installedUpdateComponents,matchesUpdateInventory,previewUpdateReview,updateComponentLabel} from "@/lib/orbitfs-update-review";
import V6ConfirmDialog from "@/components/V6ConfirmDialog";
import OrbitfsOperationProgress from "@/components/OrbitfsOperationProgress";

type Release={
  id?:string;releaseId?:string;version?:string;title?:string;description?:string;
  release_type?:string;releaseType?:string;channel?:string;status?:string;
  published_at?:string;publishedAt?:string;changelog?:string;customer_notes?:string;
  components?:string[];minimum_version?:string;minimumVersion?:string;severity?:string;
  required?:boolean;sha256?:string;checksum?:string;source_sha?:string;sourceSha?:string;
  manifest?:{components?:string[];minimumBaseVersion?:string;baseCompatibilityChannel?:string;minimumBaseChannel?:string;componentVersions?:Record<string,string>};
};
type UpdateEvent={id:string;type:string;status:string;message:string;createdAt:string;releaseId:string;releaseVersion:string};
type UpdateProgress={
  lastCheckedAt:string;
  installationId:string;installationState:string|null;lastError:string|null;
  installedBaseVersion:string|null;
  appliedUpdate:{releaseId:string;version:string;channel:string;components:string[];appliedAt:string|null;sha256?:string;sourceCommit?:string}|null;
  events:UpdateEvent[];
};
type Stage=1|2|3|4|5;
type UpdateMode="update"|"rollback";
type ConfirmState={kind:"install"|"repair"|"rollback"|"reconcile"|"restore";title:string;description:string;confirmLabel:string;danger?:boolean;operationId?:string;installationId?:string;releaseId?:string;restorationPlan?:Record<string,unknown>}|null;
const idOf=(release:Release|null|undefined)=>String(release?.id||release?.releaseId||"");
const versionOf=(release:Release|null|undefined)=>String(release?.version||"");
const dateLabel=(raw:unknown)=>{if(!raw)return "";const date=new Date(String(raw));return Number.isNaN(date.getTime())?"":date.toLocaleString()};
const isUpdateEvent=(event:UpdateEvent,mode:UpdateMode)=>mode==="rollback"?event.type.startsWith("update.rollback."):event.type.startsWith("update.")&&!event.type.startsWith("update.rollback.");
function phaseStatus(events:UpdateEvent[],started:string,completed:string){
  if(events.some(event=>event.type===completed))return "complete";
  if(events.some(event=>event.type===started))return "running";
  return "waiting";
}

export default function OrbitFSUpdateReleaseSystem({embedded=false}:{embedded?:boolean}={}){
  const pathname=usePathname(),router=useRouter();
  const allowedSections=["overview","catalog","review","progress","installed","recovery","history"] as const;
  const lastSegment=String(pathname||"").split("/").filter(Boolean).at(-1)||"";
  const routeSection=allowedSections.find(value=>value===lastSegment)||"overview";
  const [embeddedSection,setEmbeddedSection]=useState<(typeof allowedSections)[number]>("overview");
  const section=embedded?embeddedSection:routeSection;
  const pageUrl=(target:string)=>target==="overview"?"/portal/orbitfs/releases":"/portal/orbitfs/releases/"+target;
  const navigate=(target:string)=>{
    if(embedded){setEmbeddedSection((allowedSections.find(value=>value===target)||"overview"));return;}
    router.push(pageUrl(target));
  };
  const navigation=[{id:"overview",text:"Overview"},{id:"catalog",text:"Published updates"},{id:"review",text:"Review"},{id:"progress",text:"Live progress"},{id:"installed",text:"Installed"},{id:"recovery",text:"Recovery"},{id:"history",text:"History"}];
  const sb=useMemo(()=>createClient(),[]);
  const [data,setData]=useState<any>(null);
  const [loading,setLoading]=useState(true);
  const [message,setMessage]=useState("");
  const [catalogWarning,setCatalogWarning]=useState("");
  const [catalogBusy,setCatalogBusy]=useState(false);
  const [busy,setBusy]=useState("");
  const [channel,setChannel]=useState("");
  const [selectedId,setSelectedId]=useState("");
  const [stage,setStage]=useState<Stage>(1);
  const [confirmed,setConfirmed]=useState(false);
  const [progress,setProgress]=useState<UpdateProgress|null>(null);
  const [progressTarget,setProgressTarget]=useState("");
  const [attemptStartedAt,setAttemptStartedAt]=useState(0);
  const [progressMode,setProgressMode]=useState<UpdateMode>("update");
  const [progressIssue,setProgressIssue]=useState("");
  const [rollbackReason,setRollbackReason]=useState("");
  const [,setRecoveryOpen]=useState(false);
  const [confirmState,setConfirmState]=useState<ConfirmState>(null);
  const requestInFlight=useRef(false);
  const completionReported=useRef("");
  const statusInitialised=useRef(false);
  const dataRef=useRef<any>(null);
  const lastVerifiedReleases=useRef<Release[]|null>(null);
  useEffect(()=>{dataRef.current=data},[data]);

  const headers=useCallback(async():Promise<Record<string,string>>=>{
    const {data:{session}}=await sb.auth.getSession();
    if(!session?.access_token)throw Error("Your session has expired. Sign in again.");
    return {Authorization:"Bearer "+session.access_token};
  },[sb]);

  const load=useCallback(async(background=false,bootstrap=false)=>{
    if(!background)setLoading(true);
    try{
      const abort=new AbortController();
      const timer=setTimeout(()=>abort.abort(),25000);
      try{
        const res=await fetch("/api/orbitfs/status"+(bootstrap?"?view=bootstrap":""),{headers:await headers(),cache:"no-store",signal:abort.signal});
        const body=await res.json().catch(()=>({}));
        if(!res.ok)throw Error(body.error||"Could not load your Update status.");
        if(body?.updateReleaseDiscoveryAvailable===true){
          lastVerifiedReleases.current=Array.isArray(body.publishedReleases)?body.publishedReleases:[];
          setCatalogWarning("");
        }else if(background&&body?.releaseCatalogLoading!==true&&lastVerifiedReleases.current){
          setCatalogWarning("Update release discovery is temporarily unavailable. Previously verified releases remain visible for reference; execution is blocked until successful verification.");
          setData({...body,publishedReleases:lastVerifiedReleases.current,updateReleaseDiscoveryAvailable:false});
          return;
        }
        setData(body);
      }finally{clearTimeout(timer)}
    }catch(error:any){
      setMessage(error?.name==="AbortError"?"The update status request timed out. Refresh to retry.":error?.message||"Could not load Update information.");
      if(!background)setData(null);
    }finally{if(!background)setLoading(false)}
  },[headers]);

  const refreshCatalog=useCallback(async()=>{
    if(catalogBusy||busy)return;
    setCatalogBusy(true);
    let verified=false,reason="Update release verification did not complete.",failedSnapshot:any=null;
    try{
      const auth=await headers();
      for(let attempt=0;attempt<2;attempt++){
        const abort=new AbortController(),timer=setTimeout(()=>abort.abort(),35000);
        try{
          const res=await fetch("/api/orbitfs/status?view=catalog",{headers:auth,cache:"no-store",signal:abort.signal});
          const j=await res.json().catch(()=>({}));
          if(!res.ok){reason=String(j.error||"License Manager Update lookup failed.");continue}
          if(j?.updateReleaseDiscoveryAvailable===true&&j.releaseCatalogLoading!==true){
            lastVerifiedReleases.current=Array.isArray(j.publishedReleases)?j.publishedReleases:[];
            setData((current:any)=>{const merged={...current,...j,settings:{...current?.settings,...j.settings}};dataRef.current=merged;return merged});setCatalogWarning("");
            setMessage("Published Updates verified and refreshed.");verified=true;break;
          }
          reason=String(j.updateReleaseDiscoveryError||"Update release discovery is not verified.");
          failedSnapshot=j;
        }catch(error:any){reason=error?.name==="AbortError"?"Update release lookup timed out.":String(error?.message||"Update lookup failed.");}
        finally{clearTimeout(timer)}
      }
      if(!verified){
        setData((current:any)=>{if(!current)return current;const merged={...current,...(failedSnapshot||{}),settings:{...current.settings,...failedSnapshot?.settings},publishedReleases:lastVerifiedReleases.current||current.publishedReleases||[],updateReleaseDiscoveryAvailable:false};dataRef.current=merged;return merged});
        setCatalogWarning("Refresh unsuccessful: "+reason+" Previous results are reference-only. Updates and repairs are blocked until a verified refresh.");
      }
    }catch(error:any){setCatalogWarning("Refresh unsuccessful: "+String(error?.message||error));}
    finally{setCatalogBusy(false)}
  },[headers,catalogBusy,busy]);
  useEffect(()=>{void load(false,false)},[load]);

  const baseBindings=(data?.bindings||[]).filter((value:any)=>value.license_product_key==="orbitfs_base"||value.components?.orbitfs_base||value.components?.orbitfs_panel);
  const binding=baseBindings.find((value:any)=>(data?.installations||[]).some((row:any)=>String(row.license_binding_id)===String(value.id)))||baseBindings[0]||null;
  const install=(data?.installations||[]).find((value:any)=>String(value.license_binding_id)===String(binding?.id))||null;
  const [inventory,setInventory]=useState<any>(null);
  const [inventoryIssue,setInventoryIssue]=useState("");
  const [inventoryBusy,setInventoryBusy]=useState(false);
  const inventoryRequest=useRef(0);
  const refreshInventory=useCallback(async()=>{
    const request=++inventoryRequest.current;
    setInventory(null);setInventoryIssue("");
    if(!install?.id||!install?.vercel_deployment_id){setInventoryBusy(false);return;}
    setInventoryBusy(true);
    try{
      const res=await fetch("/api/orbitfs/installations/"+encodeURIComponent(String(install.id))+"/inventory",{headers:await headers(),cache:"no-store"});
      const result=await res.json().catch(()=>({}));
      if(!res.ok)throw Error(result.error||result.message||"Provider inventory could not be verified.");
      if(request===inventoryRequest.current){if(!matchesUpdateInventory(result,install))throw Error("The installation changed during inventory verification. Refresh the installation and retry.");setInventory(result);}
    }catch(e:any){if(request===inventoryRequest.current)setInventoryIssue(e?.message||"Provider inventory unavailable.");}finally{if(request===inventoryRequest.current)setInventoryBusy(false);}
  },[install?.id,install?.vercel_project_id,install?.vercel_deployment_id,install?.updated_at,headers]);
  useEffect(()=>{void refreshInventory()},[refreshInventory,install?.applied_update_id]);
  const settings=data?.settings||{};
  const allowedChannels:string[]=Array.isArray(settings.release_channels)&&settings.release_channels.length
    ?[...new Set<string>(settings.release_channels.map((value:unknown)=>String(value)))]:["stable"];
  const channelsKey=allowedChannels.join("|");
  const installedChannel=String(install?.release_channel||"");

  useEffect(()=>{
    if(!data)return;
    setChannel(current=>current&&allowedChannels.includes(current)?current:
      installedChannel&&allowedChannels.includes(installedChannel)?installedChannel:allowedChannels[0]);
  },[data,channelsKey,installedChannel]);

  const authorityUnavailable=settings.enabled===false||settings.maintenance_mode===true||
    settings.license_authority_available===false||settings.release_authority_available===false||
    settings.deployment_authority_available===false;
  const updateUnavailable=authorityUnavailable||settings.customer_updates_enabled===false;
  const rollbackUnavailable=authorityUnavailable||settings.customer_rollbacks_enabled===false;
  const publishedUpdates:Release[]=(data?.publishedReleases||[])
    .filter((value:Release)=>String(value.release_type||value.releaseType||"").trim().toLowerCase()==="update"&&
      allowedChannels.includes(String(value.channel||"stable"))&&
      (!value.status||String(value.status)==="published"))
    .sort((a:Release,b:Release)=>{
      const published=String(b.published_at||b.publishedAt||"").localeCompare(String(a.published_at||a.publishedAt||""));
      return published||compareOrbitReleaseVersions(versionOf(b),versionOf(a))||0;
    });
  const releases=publishedUpdates.filter(release=>String(release.channel||"stable")===channel);
  const selected=releases.find(release=>idOf(release)===selectedId)||null;
  const applied=progress?.installationId===install?.id?progress?.appliedUpdate||null:install?.metadata?.appliedUpdate||null;
  const appliedVersion=String(applied?.version||"");
  const appliedId=String(applied?.releaseId||"");
  const appliedChannel=String(applied?.channel||channel||installedChannel||"stable");
  const appliedPublishedRelease=publishedUpdates.find(release=>idOf(release)===appliedId&&String(release.channel||"stable")===appliedChannel)||null;
  const baseVersion=String(install?.release_version||"");
  const baseReady=Boolean(install?.vercel_project_id&&baseVersion&&
    ["ready","deployed","active"].includes(String(install?.state||"").toLowerCase()));
  const hasBase=Boolean(install?.vercel_project_id&&baseVersion);
  const activeOperation=install?.id&&data?.activeOperation?.installation_id===install.id?data.activeOperation:null;
  const blockingBaseOperation=Boolean(activeOperation);
  const interruptedOperation=Boolean(activeOperation&&(activeOperation.error_code==="OPERATION_RECONCILIATION_REQUIRED"||Date.now()-Date.parse(String(activeOperation.heartbeat_at||""))>30*60*1000));
  const canInspectRestoration=interruptedOperation&&activeOperation?.action==="update";
  const observedComponents=installedUpdateComponents(inventory,install);
  const inventoryReady=matchesUpdateInventory(inventory,install)&&!inventoryBusy;
  const reviewFor=(release:Release|null)=>previewUpdateReview(release,inventory,install,binding,inventory?.baseBaselineChannel);
  const selectedReview=reviewFor(selected);
  const updateChannelDiscovery=data?.updateReleaseDiscoveryByChannel?.[channel];
  const updateDiscoveryReadyFromAuthority=updateChannelDiscovery
    ?updateChannelDiscovery.available===true
    :(data?.updateReleaseDiscoveryAvailable??data?.releaseDiscoveryAvailable!==false);
  const updateDiscoveryReady=updateDiscoveryReadyFromAuthority&&!catalogWarning;
  const updateDiscoveryError=String(updateChannelDiscovery?.error||data?.updateReleaseDiscoveryError||catalogWarning||"License Manager Update release lookup unavailable");
  const selectedComparison=selected&&appliedVersion?compareOrbitReleaseVersions(versionOf(selected),appliedVersion):null;
  const selectedChecksum=String(selected?.checksum||selected?.sha256||"").trim().toLowerCase();
  const appliedChecksum=String(applied?.sha256||"").trim().toLowerCase();
  const selectedSourceCommit=String(selected?.source_sha||selected?.sourceSha||"").trim().toLowerCase();
  const appliedSourceCommit=String(applied?.sourceCommit||"").trim().toLowerCase();
  const alreadyInstalled=Boolean(selected&&(
    (selectedChecksum&&appliedChecksum
      ?selectedChecksum===appliedChecksum
      :selectedSourceCommit&&appliedSourceCommit
        ?selectedSourceCommit===appliedSourceCommit
        :!selectedChecksum&&!selectedSourceCommit&&appliedId&&appliedId===idOf(selected))
  ));
  const isPrevious=Boolean(selected&&appliedVersion&&selectedComparison!==null&&selectedComparison<0);
  const requiredBase=selectedReview.minimumBase;
  const compatible=Boolean(!selected||selectedReview.ready);
  const canInstall=Boolean(selected&&baseReady&&inventoryReady&&compatible&&!isPrevious&&!alreadyInstalled&&
    !updateUnavailable&&!blockingBaseOperation&&!busy&&updateDiscoveryReady);
  const canRepairAppliedUpdate=Boolean(appliedPublishedRelease&&appliedId&&appliedVersion&&baseReady&&inventoryReady&&reviewFor(appliedPublishedRelease).ready&&
    !updateUnavailable&&!blockingBaseOperation&&!busy&&updateDiscoveryReady);

  useEffect(()=>{
    if(!data||statusInitialised.current)return;
    statusInitialised.current=true;
    const bindings=(data.bindings||[]).find((value:any)=>value.license_product_key==="orbitfs_base"||value.components?.orbitfs_base||value.components?.orbitfs_panel);
    const current=(data.installations||[]).find((value:any)=>String(value.license_binding_id)===String(bindings?.id));
    setStage(current?.release_version&&current?.vercel_project_id?2:1);
  },[data]);

  useEffect(()=>{
    if(!data||!install?.id||selectedId)return;
    try{
      const stored=JSON.parse(sessionStorage.getItem("orbitfs-update-selection:"+install.id)||"{}");
      if(stored?.channel&&allowedChannels.includes(String(stored.channel)))setChannel(String(stored.channel));
      if(stored?.releaseId&&publishedUpdates.some(row=>idOf(row)===stored.releaseId))setSelectedId(String(stored.releaseId));
    }catch{}
  },[data?.lastCheckedAt,install?.id,selectedId]);
  useEffect(()=>{
    if(!data||!updateDiscoveryReady||!selectedId)return;
    if(!releases.some(release=>idOf(release)===selectedId)){
      setSelectedId("");setConfirmed(false);
      if(install?.id)try{sessionStorage.removeItem("orbitfs-update-selection:"+install.id)}catch{}
      setStage(current=>current===3?2:current);
    }
  },[selectedId,channel,Array.from(releases,release=>idOf(release)).join("|")]);

  const refreshProgress=useCallback(async(installationId:string)=>{
    try{
      const result=await fetch("/api/orbitfs/installations/"+encodeURIComponent(installationId)+"/update-status",{
        headers:await headers(),cache:"no-store"
      });
      const payload=await result.json().catch(()=>({}));
      if(!result.ok)throw Error(payload.error||"Could not read Update progress.");
      setProgress(payload as UpdateProgress);
      setProgressIssue("");
      return payload as UpdateProgress;
    }catch(error:any){
      setProgressIssue(error?.message||"Update progress is temporarily unavailable.");
      return null;
    }
  },[headers]);

  useEffect(()=>{
    if(!install?.id)return;
    void refreshProgress(String(install.id));
  },[install?.id,refreshProgress]);

  useEffect(()=>{
    if(stage!==4||!install?.id||(!progressTarget&&!requestInFlight.current))return;
    let active=true;
    const tick=async()=>{
      if(!active)return;
      const next=await refreshProgress(String(install.id));
      if(!active||!next)return;
      const stillRequesting=requestInFlight.current;
      const target=progressTarget;
      const events=(next.events||[]).filter(event=>isUpdateEvent(event,progressMode)&&
        (target?event.releaseId===target:false)&&(!attemptStartedAt||
          Date.parse(event.createdAt)>=attemptStartedAt-5000));
      const completed=progressMode==="update"?"update.completed":"update.rollback.completed";
      const failed=progressMode==="update"?"update.failed":"update.rollback.failed";
      const success=events.find(event=>event.type===completed);
      const error=events.find(event=>event.type===failed||(progressMode==="update"&&event.type==="update.authorization.failed"));
      if(success&&completionReported.current!==success.id){
        completionReported.current=success.id;
        setMessage(success.message||"Update operation completed.");
        if(!stillRequesting)setBusy("");
        setRecoveryOpen(false);setStage(5);
        navigate("installed");
        await load(true);
      }else if(error){
        setMessage(error.message||"Update operation failed. Review the recorded error.");
        if(!stillRequesting)setBusy("");
      }
    };
    void tick();
    const timer=setInterval(()=>{if(document.visibilityState==="visible")void tick()},60000);
    return()=>{active=false;clearInterval(timer)};
  },[stage,install?.id,progressTarget,progressMode,attemptStartedAt,refreshProgress,load]);

  // Recover a running update after a page reload using only recorded event history.
  useEffect(()=>{
    if(!progress||!install||progress.installationId!==install.id||requestInFlight.current||stage!==2||progressTarget)return;
    const chronological=progress.events.filter(event=>isUpdateEvent(event,"update")&&event.releaseId);
    const latestStart=chronological.find(event=>event.type==="update.started");
    if(!latestStart)return;
    const newerTerminal=chronological.some(event=>(event.type==="update.completed"||event.type==="update.failed")&&
      event.releaseId===latestStart.releaseId&&Date.parse(event.createdAt)>=Date.parse(latestStart.createdAt));
    const recent=Date.now()-Date.parse(latestStart.createdAt)<45*60*1000;
    if(!newerTerminal&&recent){
      setProgressMode("update");
      setProgressTarget(latestStart.releaseId);
      setAttemptStartedAt(Date.parse(latestStart.createdAt)||0);
      setStage(4);
    }
  },[progress?.installationId,progress?.events?.[0]?.id,install?.id,stage,progressTarget]);

  async function reconcileInterruptedOperation(confirmed=false,confirmation?:ConfirmState){
    const operationId=String(confirmed?confirmation?.operationId||"":activeOperation?.id||"");
    if(!install?.id||!operationId||busy)return;
    if(confirmed&&(confirmation?.installationId!==install.id||activeOperation?.id!==operationId)){setMessage("The active operation changed. Review recovery again.");return;}
    if(!confirmed){setConfirmState({kind:"reconcile",title:"Reconcile interrupted operation?",description:"Verify the exact authority receipt and provider state without redeploying. Uncertain operations retain ownership.",confirmLabel:"Reconcile",operationId,installationId:String(install.id)});return}
    setBusy("reconcile");setMessage("");
    try{
      const res=await fetch("/api/orbitfs/installations/"+encodeURIComponent(String(install.id))+"/operations/reconcile",{method:"POST",headers:{...(await headers()),"content-type":"application/json"},body:JSON.stringify({operationId,confirm:true})});
      const body=await res.json().catch(()=>({}));if(!res.ok)throw Error(body.error||"Operation remains locked.");
      await load(true,false);setMessage("Recorded operation reconciled: "+String(body.operation?.state||"completed")+".");
    }catch(e:any){setMessage(e?.message||"Operation remains locked.")}
    finally{setBusy("")}
  }
  async function restoreInterruptedPromotion(confirmed=false,confirmation?:ConfirmState){
    const operationId=String(confirmed?confirmation?.operationId||"":activeOperation?.id||"");
    if(!install?.id||!operationId||busy)return;
    if(confirmed&&(confirmation?.installationId!==install.id||activeOperation?.id!==operationId)){setMessage("The active operation changed. Review restoration again.");return;}
    setBusy("restore");setMessage("");
    try{
      const endpoint="/api/orbitfs/installations/"+encodeURIComponent(String(install.id))+"/operations/reconcile";
      if(!confirmed){
        const response=await fetch(endpoint+"?operationId="+encodeURIComponent(operationId),{headers:await headers(),cache:"no-store"});
        const info=await response.json().catch(()=>({}));
        if(!response.ok||!info.restorationAvailable)throw Error(info.error||"No exact stale promotion is eligible for restoration.");
        const targets=Object.entries(info.restorationPlan||{}).map(([group,target]:[string,any])=>group+": "+String(target.previousDeploymentId)).join("; ");
        setConfirmState({kind:"restore",title:"Restore previous production deployments?",description:"License Manager will fence the interrupted Update and authorize restoration only to the recorded predecessor deployments ("+targets+"). Existing customer data and completed migrations are preserved. No new deployment is built. Unverified or changed targets will remain locked.",confirmLabel:"Restore previous production",danger:true,operationId,installationId:String(install.id),restorationPlan:info.restorationPlan});
        return;
      }
      const response=await fetch(endpoint,{method:"POST",headers:{...(await headers()),"content-type":"application/json"},body:JSON.stringify({operationId,action:"restore",confirm:true,confirmRestoration:true,restorationPlan:confirmation?.restorationPlan})});
      const result=await response.json().catch(()=>({}));if(!response.ok)throw Error(result.error||"Restoration remains unresolved.");
      await load(true,false);setMessage("Previous production deployments restored and verified. The interrupted Update is recorded as failed.");
    }catch(error:any){setMessage(error?.message||"Restoration remains unresolved.");}
    finally{setBusy("");}
  }
  async function verifyBaseDeployment(){
    if(!install?.id||busy)return;
    setBusy("verify-base");setMessage("");
    try{
      // Explicit verification uses the existing deployment sync endpoint. It checks
      // Vercel and successful Base deployment history before restoring ready state.
      const res=await fetch("/api/orbitfs/installations/"+encodeURIComponent(String(install.id))+"/status",{
        headers:await headers(),cache:"no-store"
      });
      const body=await res.json().catch(()=>({}));
      if(!res.ok)throw Error(body.error||"Could not verify the installed Base.");
      const verified=body.installation;
      await load(true,false);
      if(["ready","active","deployed"].includes(String(verified?.state||"").toLowerCase())){
        setMessage(verified?.health_status==="healthy"
          ?"Base deployment and public health verified."
          :"Base deployment verified in Vercel; public runtime health still needs attention.");
      }else{
        setMessage("Base is not verified as ready. "+String(verified?.last_error||"Check the Base control panel and deployment history."));
      }
    }catch(error:any){setMessage(error?.message||"Base verification failed.");}
    finally{setBusy("")}
  }

  async function beginInstall(actionConfirmed=false){
    if(!canInstall||!selected||!install)return;
    const version=versionOf(selected),releaseId=idOf(selected);
    if(!confirmed){setMessage("Review and confirm the Update before installing.");setStage(3);navigate("review");return}
    if(!actionConfirmed){
      setConfirmState({
        kind:"install",
        title:"Install Update v"+version+"?",
        description:"Install the published Update from "+channel+" through the existing verified Update workflow. Actual execution progress will be recorded and shown on this page.",
        confirmLabel:"Install Update"
      });
      return;
    }
    setProgressTarget(releaseId);setProgressMode("update");setProgress(null);setAttemptStartedAt(Date.now());
    completionReported.current="";setStage(4);setBusy("update");setMessage("");
    navigate("progress");
    requestInFlight.current=true;
    try{
      const res=await fetch("/api/orbitfs/installations/"+install.id+"/deploy",{
        method:"POST",
        headers:{...(await headers()),"content-type":"application/json","Idempotency-Key":crypto.randomUUID()},
        body:JSON.stringify({action:"update",version:"update:"+version,releaseId,channel})
      });
      const response=await res.json().catch(()=>({}));
      if(!res.ok)throw Error(response.error||"The Update request was not completed.");
      await refreshProgress(String(install.id));
      if(response.operation?.result?.notApplicable===true){setMessage("No installed and licensed components were applicable. No Update was installed.");setProgressTarget("");setStage(2);navigate("catalog");await load(true);return;}
      setMessage("Update v"+version+" completed. Confirmed installation details are shown below.");
      setRecoveryOpen(false);setStage(5);
      navigate("installed");
      await load(true);
    }catch(error:any){
      setMessage((error?.message||"The update request did not return a result.")+
        " Check recorded progress before attempting another installation.");
      await refreshProgress(String(install.id));
    }finally{requestInFlight.current=false;setBusy("")}
  }

  async function repairAppliedUpdate(actionConfirmed=false){
    if(!install||!appliedPublishedRelease||!canRepairAppliedUpdate)return;
    if(!actionConfirmed){
      setConfirmState({
        kind:"repair",
        title:"Repair Update v"+appliedVersion+"?",
        description:"Re-apply the same published and verified Update through the existing Update workflow. This does not create a second release or bypass License Manager authorization.",
        confirmLabel:"Repair Update"
      });
      return;
    }
    const releaseId=idOf(appliedPublishedRelease);
    setProgressTarget(releaseId);setProgressMode("update");setProgress(null);setAttemptStartedAt(Date.now());
    completionReported.current="";setStage(4);setBusy("repair-update");setMessage("");
    navigate("progress");
    requestInFlight.current=true;
    try{
      const res=await fetch("/api/orbitfs/installations/"+install.id+"/deploy",{
        method:"POST",
        headers:{...(await headers()),"content-type":"application/json","Idempotency-Key":crypto.randomUUID()},
        body:JSON.stringify({action:"update",version:"update:"+appliedVersion,releaseId,channel:appliedChannel,reason:"repair_reapply"})
      });
      const response=await res.json().catch(()=>({}));
      if(!res.ok)throw Error(response.error||"The Update repair request was not completed.");
      await refreshProgress(String(install.id));
      if(response.operation?.result?.notApplicable===true){setMessage("No installed and licensed components were applicable. No repair was performed.");setProgressTarget("");setStage(5);navigate("recovery");await load(true);return;}
      setMessage("Update v"+appliedVersion+" was re-applied through the verified update workflow.");
      setStage(5);
      navigate("installed");
      await load(true);
    }catch(error:any){
      setMessage((error?.message||"The Update repair did not return a result.")+
        " Review the recorded update events before retrying.");
      await refreshProgress(String(install.id));
    }finally{requestInFlight.current=false;setBusy("")}
  }

  async function rollback(actionConfirmed=false){
    if(!install||!appliedVersion||rollbackUnavailable||blockingBaseOperation||busy)return;
    const reason=rollbackReason.trim();
    if(!reason){setMessage("Enter a rollback reason before proceeding.");return}
    if(!actionConfirmed){
      setConfirmState({
        kind:"rollback",
        title:"Roll back Update v"+appliedVersion+"?",
        description:"The installed Update will be rolled back through the authorised recovery workflow. Forward-compatible database migrations remain applied.",
        confirmLabel:"Roll back Update",
        danger:true
      });
      return;
    }
    const releaseId=String(applied?.releaseId||"");
    setProgressTarget(releaseId);setProgressMode("rollback");setProgress(null);setAttemptStartedAt(Date.now());setStage(4);
    navigate("progress");
    setBusy("rollback");setMessage("");completionReported.current="";
    requestInFlight.current=true;
    try{
      const res=await fetch("/api/orbitfs/installations/"+install.id+"/rollback-update",{
        method:"POST",headers:{...(await headers()),"content-type":"application/json","Idempotency-Key":crypto.randomUUID()},
        body:JSON.stringify({reason})
      });
      const response=await res.json().catch(()=>({}));
      if(!res.ok)throw Error(response.error||"The Update rollback request failed.");
      await refreshProgress(String(install.id));setRollbackReason("");
      setMessage("Update rollback completed. Forward-compatible database migrations remain applied.");
      setStage(5);navigate("installed");await load(true);
    }catch(error:any){
      setMessage((error?.message||"Rollback did not return a result.")+
        " Review the recorded events before retrying.");
      await refreshProgress(String(install.id));
    }finally{requestInFlight.current=false;setBusy("")}
  }

  // Filter historical attempts for the same release so a previous failure
  // or completion cannot be mistaken for the currently running operation.
  const allTargetEvents=(progress?.events||[]).filter(event=>isUpdateEvent(event,progressMode)&&
    (!progressTarget||event.releaseId===progressTarget));
  const firstEventType=progressMode==="rollback"?"update.rollback.started":"update.started";
  const latestStart=allTargetEvents.find(event=>event.type===firstEventType);
  const startBoundary=attemptStartedAt||Date.parse(latestStart?.createdAt||"")||0;
  const trackedEvents=allTargetEvents.filter(event=>!startBoundary||
    Date.parse(event.createdAt)>=startBoundary-5000);
  const failedEvent=trackedEvents.find(event=>event.type===(progressMode==="rollback"?"update.rollback.failed":"update.failed")||(progressMode==="update"&&event.type==="update.authorization.failed"));
  const completedEvent=trackedEvents.find(event=>event.type===(progressMode==="rollback"?"update.rollback.completed":"update.completed"));
  const updateComponents=Array.isArray(selected?.components)?selected.components:[];
  const progressComponents=progressMode==="rollback"?Array.isArray(applied?.components)?applied.components:[]:
    Array.isArray(publishedUpdates.find(release=>idOf(release)===progressTarget)?.components)?
      publishedUpdates.find(release=>idOf(release)===progressTarget)?.components||[]:updateComponents;
  const phases=progressMode==="rollback"?[
    {label:"Authorized rollback and recovery",start:"update.rollback.started",end:"update.rollback.completed"}
  ]:[
    {label:"Validate artifact & authorize",start:"update.started",end:"update.database.started"},
    {label:"Database migrations",start:"update.database.started",end:"update.database.completed"},
    ...(progressComponents.includes("base")?[{label:"Apply Base file patch",start:"update.base.started",end:"update.base.completed"}]:[]),
    ...(progressComponents.some((value:string)=>value!=="base")?[{label:"Apply Engine payload",start:"update.engine.started",end:"update.engine.completed"}]:[]),
    {label:"Record and report completion",start:"update.recording",end:"update.completed"}
  ];
  const matchingProgress=progress?.installationId===install?.id?progress:null;
  const allActivity=(matchingProgress?.events||[]).filter(event=>isUpdateEvent(event,"update")||isUpdateEvent(event,"rollback"));
  const recentActivity=allActivity.slice(0,8);
  const operationHistory=(Array.isArray(data?.operations)?data.operations:[]).filter((row:any)=>row.installation_id===install?.id&&["update","update_rollback"].includes(row.action));
  const inventoryPanel=hasBase?<div className="orbitV5UpdateFacts">
    <div><small>PROVIDER INVENTORY</small><b>{inventoryReady?"Verified":inventoryBusy?"Checking provider…":"Not verified"}</b><span>{inventoryReady?dateLabel(inventory.checkedAt):inventoryIssue||"Verify the registered production targets before reviewing an Update."}</span><button type="button" className="secondary" disabled={inventoryBusy||!!busy} onClick={()=>void refreshInventory()}>{inventoryBusy?"Checking…":"Verify installed components"}</button></div>
    {inventoryReady&&observedComponents.map(row=><div key={row.component}><small>{updateComponentLabel(row.component)}</small><b>{row.installed?(row.version?"v"+row.version:"Version unverified"):"Not installed"}</b><span>{row.installed?"Installed provider component":"Provision through Inner Deployer"}</span></div>)}
  </div>:null;
  const recoveryActions=interruptedOperation?<div className="orbitV5UpdateActions"><button type="button" className="secondary" disabled={Boolean(busy)} onClick={()=>void reconcileInterruptedOperation()}>{busy==="reconcile"?"Reconciling…":"Reconcile operation"}</button>{canInspectRestoration&&<button type="button" className="secondary" disabled={Boolean(busy)} onClick={()=>void restoreInterruptedPromotion()}>{busy==="restore"?"Checking recovery…":"Restore previous production"}</button>}</div>:null;
  const operationIsRunning=stage===4&&Boolean(progressTarget)&&!failedEvent&&!completedEvent;
  const summaryHeader=<details className="orbitUp2026Summary">
    <summary><b>System summary</b><small>Installed Base, applied Update, release channel and provider status</small><span aria-hidden="true">▾</span></summary>
    <div className="orbitV5UpdateFacts orbitUp2026SummaryFacts">
      <div><small>BASE VERSION</small><b>{baseVersion?"v"+baseVersion:"Not installed"}</b></div>
      <div><small>APPLIED UPDATE</small><b>{appliedVersion?"v"+appliedVersion:"None"}</b></div>
      <div><small>CHANNEL</small><b>{channel||installedChannel||"stable"}</b></div>
      <div><small>VERCEL PROJECT</small><b>{install?.vercel_project_name||"Not linked"}</b></div>
    </div>
  </details>;

  if(loading)return <main className="portalOverviewV2 orbitV5Updater"><section className="panel orbitV5UpdatePanel"><h2>Loading Update Release System…</h2><p className="muted">Checking your installation and authorized published releases.</p></section></main>;
  if(!data)return <main className="portalOverviewV2 orbitV5Updater"><section className="panel orbitV5UpdatePanel"><h2>Update Release System unavailable</h2><p>{message||"Could not load update status."}</p><button type="button" onClick={()=>void load()}>Retry</button></section></main>;

  return <main className="portalOverviewV2 orbitV5Updater orbitUp2026">
    <header className="orbitV5UpdateHero">
      <div><p className="eyebrow">MY ORBITFS · UPDATE CENTER</p><h1>Orbit Updater</h1>
        <p>Choose an authorized Update, review exactly what changes and follow deployment in one place.</p></div>
      <div className="orbitV5UpdateHeroActions">
        <button type="button" className="secondary" disabled={!!busy||catalogBusy} onClick={()=>void refreshCatalog()}>{catalogBusy?"Verifying releases…":"Refresh releases"}</button>
        <Link className="buttonlink secondary" href={pageUrl("recovery")}>Recovery</Link>
        <Link className="buttonlink secondary" href="/portal/orbitfs/base">Base control panel ↗</Link>
      </div>
    </header>

    {data?.releaseCatalogLoading&&<p className="orbitV5UpdateHint" role="status">Installation loaded. Checking authorized published Updates in the background…</p>}
    {message&&<section className={"orbitV5UpdateMessage "+(failedEvent?"error":"")} role="status">{message}</section>}
    {(authorityUnavailable||settings.customer_updates_enabled===false)&&<section className="orbitV5UpdateWarning" role="status">
      <b>{settings.maintenance_mode?"Deployment maintenance":authorityUnavailable?"Deployment authority unavailable":"Customer Updates paused"}</b>
      <p>{settings.maintenance_mode?(settings.maintenance_message||"Update installation is temporarily unavailable."):
        authorityUnavailable?(settings.license_authority_notice||"License Manager has not authorized Update installation."):
        "Published releases remain visible, but customer Update execution is disabled."}</p>
    </section>}

    <nav className="orbitUp2026Nav" aria-label="Update management pages">
      {navigation.filter(item=>item.id!=="progress"||operationIsRunning||stage===4).map(item=><Link
        key={item.id} href={pageUrl(item.id)} aria-current={section===item.id?"page":undefined}
        className={section===item.id?"active":""}
      >{item.text}</Link>)}
    </nav>
    {summaryHeader}
    {catalogWarning&&<p className="orbitUp2026CatalogWarning" role="alert">{catalogWarning}</p>}
    {operationIsRunning&&section!=="progress"&&<Link className="orbitUp2026Running" href={pageUrl("progress")}>Update operation in progress · View live progress →</Link>}
        {section==="overview"&&<section className="panel orbitV5UpdatePanel">
      <div className="orbitV5UpdatePanelHeading"><div><p className="eyebrow">STEP 1 · INSTALLATION</p><h2>Check your OrbitFS Base</h2>
        <p>Your Base System must already be installed before an Update can run.</p></div>
        <span className={"state "+(hasBase?"ready":"waiting")}>{hasBase?"BASE FOUND":"BASE REQUIRED"}</span></div>
      <div className="orbitV5UpdateFacts">
        <div><small>BASE VERSION</small><b>{baseVersion?"v"+baseVersion:"Not installed"}</b></div>
        <div><small>VERCEL PROJECT</small><b>{install?.vercel_project_name||"Not connected"}</b></div>
        <div><small>CURRENT UPDATE</small><b>{appliedVersion?"v"+appliedVersion:"None installed"}</b></div>
      </div>
      {inventoryPanel}
      {hasBase&&!baseReady&&<p className="orbitV5UpdateHint">Your Base is not currently in a ready state. Review its control panel before updating.</p>}
      {!hasBase&&<Link className="buttonlink" href="/portal/orbitfs/base">Set up Base deployment →</Link>}
      <div className="orbitV5UpdateActions">
        <button type="button" disabled={!baseReady||updateUnavailable||blockingBaseOperation} onClick={()=>{setStage(2);navigate("catalog")}}>Browse published Updates →</button>
      </div>
    </section>}

    {section==="catalog"&&<section className="panel orbitV5UpdatePanel">
      <div className="orbitV5UpdatePanelHeading">
        <div><p className="eyebrow">STEP 2 · CHANNEL & RELEASE</p><h2>Choose your Update</h2>
          <p>Only published Update releases available to this licence are shown.</p></div>
        <button type="button" className="secondary" disabled={!!busy||catalogBusy} onClick={()=>void refreshCatalog()}>{catalogBusy?"Verifying…":"Refresh releases"}</button>
      </div>
      <div className="orbitV5UpdateFilter">
        <label htmlFor="orbit-update-channel">Update channel
          <select id="orbit-update-channel" value={channel} onChange={event=>{setChannel(event.target.value);setSelectedId("");setConfirmed(false);if(install?.id)try{sessionStorage.removeItem("orbitfs-update-selection:"+install.id)}catch{}}}>
            {allowedChannels.map(name=><option value={name} key={name}>{name}</option>)}
          </select>
        </label>
        <div><small>INSTALLED UPDATE</small><b>{appliedVersion?"v"+appliedVersion:"No Update installed"}</b></div>
        <Link className="buttonlink secondary" href="/portal/orbitfs/channels">Manage channel access ↗</Link>
      </div>
      {!inventoryReady&&<p className="orbitV5UpdateHint">Verify installed provider inventory before selecting an Update. <button type="button" className="secondary" disabled={inventoryBusy||!!busy} onClick={()=>void refreshInventory()}>Verify inventory</button></p>}
      {!updateDiscoveryReady&&<p className="orbitV5UpdateHint">Update release discovery is unavailable. {updateDiscoveryError||"Refresh or wait for License Manager to respond."} Installation remains disabled until Update authority returns.</p>}
      <div className="orbitV5UpdateReleaseList">
        {releases.map(release=>{
          const rid=idOf(release);
          const compare=appliedVersion?compareOrbitReleaseVersions(versionOf(release),appliedVersion):null;
          const releaseChecksum=String(release.checksum||release.sha256||"").trim().toLowerCase();
          const releaseSourceCommit=String(release.source_sha||release.sourceSha||"").trim().toLowerCase();
          const installed=Boolean(
            releaseChecksum&&appliedChecksum
              ?releaseChecksum===appliedChecksum
              :releaseSourceCommit&&appliedSourceCommit
                ?releaseSourceCommit===appliedSourceCommit
                :!releaseChecksum&&!releaseSourceCommit&&appliedId&&appliedId===rid
          );
          const older=Boolean(appliedVersion&&compare!==null&&compare<0);
          const review=reviewFor(release);
          const minBase=review.minimumBase;
          const compatibleRelease=review.ready;
          const selectable=!installed&&!older;
          return <article key={rid} className={"orbitV5UpdateRelease "+(rid===selectedId?"selected":"")}>
            <div className="orbitV5UpdateReleaseMain">
              <div><p className="eyebrow">UPDATE · {release.channel||channel}</p><h3>{release.title||"OrbitFS Update"}</h3>
                <p>v{release.version} · {dateLabel(release.published_at||release.publishedAt)||"Published Update"}</p>
                {release.description&&<p className="orbitV5UpdateSummary">{release.description}</p>}
                {Array.isArray(release.components)&&release.components.length>0&&<div className="orbitV5UpdateChips">{release.components.map(name=><span key={name}>{name}</span>)}</div>}
              </div>
              <span className={"state "+(installed?"ready":selectable&&compatibleRelease&&inventoryReady?"current":"waiting")}>{installed?"INSTALLED":older?"OLDER":!inventoryReady?"VERIFY INVENTORY":!compatibleRelease?"CHECK REQUIREMENTS":"PUBLISHED"}</span>
            </div>
            {minBase&&<small className="orbitV5UpdateMinBase">Minimum Base baseline: v{minBase}</small>}
            {!compatibleRelease&&<p className="orbitV5UpdateHint">{review.issues.join(" ")}</p>}
            <div className="orbitV5UpdateReleaseActions">
              <div className="orbitV5UpdateReleaseDetails">
                {release.description&&<details><summary>Full description</summary><p className="orbitV5UpdateNotes">{release.description}</p></details>}
                {(release.changelog||release.customer_notes)&&<details><summary>Release notes</summary>
                  {release.changelog&&<p className="orbitV5UpdateNotes">{release.changelog}</p>}
                  {release.customer_notes&&<p className="orbitV5UpdateNotes">{release.customer_notes}</p>}
                </details>}
              </div>
              {selectable&&<button type="button" className={rid===selectedId?"secondary":""} disabled={!!busy} onClick={()=>{setSelectedId(rid);setConfirmed(false);setMessage("");setStage(3);if(install?.id)try{sessionStorage.setItem("orbitfs-update-selection:"+install.id,JSON.stringify({channel,releaseId:rid}))}catch{};navigate("review")}}>{rid===selectedId?"Review selected Update":"Select & review →"}</button>}
            </div>
          </article>;
        })}
        {!releases.length&&<div className="orbitV5UpdateEmpty">
          <h3>No published Updates in {channel||"this channel"}</h3>
          <p>Approved Updates will appear after customer publication. You can refresh or choose another authorized channel.</p>
        </div>}
      </div>
      {appliedVersion&&<div className="orbitV5UpdateActions"><button type="button" className="secondary" onClick={()=>{setStage(5);navigate("installed")}}>View installed Update →</button></div>}
    </section>}

    {section==="review"&&<section className="panel orbitV5UpdatePanel">
      <div className="orbitV5UpdatePanelHeading"><div><p className="eyebrow">STEP 3 · REVIEW</p><h2>Review the selected Update</h2>
        <p>Check the release, targeted components and prerequisites before starting.</p></div>
        <span className={"state "+(canInstall?"ready":"waiting")}>{canInstall?"READY TO REVIEW":"CHECK REQUIREMENTS"}</span></div>
      {selected?<><div className="orbitV5UpdateFacts">
        <div><small>SELECTED UPDATE</small><b>v{selected.version}</b><span>{selected.title||"OrbitFS Update"}</span></div>
        <div><small>CHANNEL</small><b>{channel}</b><span>Authorized channel</span></div>
        <div><small>INSTALLED BASE</small><b>{baseVersion?"v"+baseVersion:"Not installed"}</b></div>
        <div><small>COMPONENTS</small><b>{updateComponents.length?updateComponents.join(", "):"See release manifest"}</b></div>
      </div>
      <div className="orbitV5UpdateReview">
        <div><p className="eyebrow">RELEASE NOTES</p><h3>{selected.title||"Update v"+selected.version}</h3>
          <p className="orbitV5UpdateNotes">{selected.changelog||selected.description||"No customer release notes supplied."}</p>
          {selected.customer_notes&&<><p className="eyebrow">CUSTOMER NOTES</p><p className="orbitV5UpdateNotes">{selected.customer_notes}</p></>}
        </div>
        <div className="orbitV5UpdateChecks"><p className="eyebrow">PRE-DEPLOYMENT CHECK</p>
          <div><span className={baseReady?"ok":"blocked"}>{baseReady?"✓":"!"}</span><p>{!hasBase?"Installed Base required":baseReady?"Installed Base ready":`Installed Base status is ${String(install?.state||"unknown")}; verify Base deployment is ready before updating`}{!baseReady&&install?.last_error?<small className="muted orbitV5UpdateCheckDetail">{String(install.last_error)}</small>:null}{hasBase&&!baseReady?<button type="button" className="secondary orbitV5UpdateCheckAction" disabled={!!busy} onClick={()=>void verifyBaseDeployment()}>{busy==="verify-base"?"Verifying…":"Verify Base deployment"}</button>:null}</p></div>
          {requiredBase&&<div><span className={compareOrbitReleaseVersions(install?.release_version,requiredBase)!==null&&compareOrbitReleaseVersions(install?.release_version,requiredBase)!>=0?"ok":"blocked"}>•</span><p>Requires Base v{requiredBase}</p></div>}{selectedReview.requiredChannel&&<div><span>•</span><p>Base channel: {selectedReview.requiredChannel}</p></div>}
          {!inventoryReady&&<button type="button" className="secondary" disabled={inventoryBusy||!!busy} onClick={()=>void refreshInventory()}>Verify installed inventory</button>}
          {selectedReview.rows.map(row=><div key={row.component}><span className={["eligible","not_installed","not_licensed","deferred_engine"].includes(row.state)?"ok":"blocked"}>{row.state==="eligible"?"✓":["not_installed","not_licensed","deferred_engine"].includes(row.state)?"–":"!"}</span><p>{updateComponentLabel(row.component)} · {row.installedVersion?"v"+row.installedVersion:"Not verified"} → {row.targetVersion?"v"+row.targetVersion:"Not specified"}<small className="muted orbitV5UpdateCheckDetail">{({eligible:"Eligible installed target",not_installed:"Skipped — not installed",not_licensed:"Skipped — not licensed",version_unverified:"Version evidence missing",deferred_engine:"Skipped this Update — Engine version evidence needs reconciliation",downgrade:"Forward downgrade blocked",unknown:"Unknown component",unverified:"Verify provider inventory"} as Record<string,string>)[row.state]}</small></p></div>)}
          {selectedReview.issues.map(issue=><p key={issue} className="orbitV5UpdateHint">{issue}</p>)}
          <p className="muted">This is a read-only compatibility preview. License Manager determines the final authorized execution scope.</p>
          <div><span className={!updateUnavailable?"ok":"blocked"}>{!updateUnavailable?"✓":"!"}</span><p>{updateUnavailable?"Update execution currently disabled":"Update authority available"}</p></div>
          <div><span className={updateDiscoveryReady?"ok":"blocked"}>{updateDiscoveryReady?"✓":"!"}</span><p>{updateDiscoveryReady?"Published Update discovery available":`Update discovery failed: ${updateDiscoveryError}`}</p></div>
          
          {blockingBaseOperation&&<div className="orbitV5UpdateHint">Finish the active installation operation before installing an Update.{recoveryActions}</div>}
          {busy&&<p className="orbitV5UpdateHint">Please wait for the current request to finish.</p>}
          {(alreadyInstalled||isPrevious)&&<p className="orbitV5UpdateHint">{alreadyInstalled?"This Update is already installed.":"This version is not newer than your recorded installed Update."}</p>}
        </div>
      </div>
      <label className="orbitV5UpdateConfirm">
        <input type="checkbox" checked={confirmed} onChange={event=>setConfirmed(event.target.checked)}/>
        <span>I have reviewed the published Update and want to apply it to this installation.</span>
      </label>
      <div className="orbitV5UpdateActions">
        <button type="button" className="secondary" onClick={()=>{setConfirmed(false);setStage(2);navigate("catalog")}}>← Change Update</button>
        <button type="button" disabled={!canInstall||!confirmed} onClick={()=>void beginInstall()}>Install Update v{selected.version} →</button>
      </div></>:<div className="orbitV5UpdateEmpty"><p>Select a published Update first.</p><button onClick={()=>{setStage(2);navigate("catalog")}}>Browse Updates</button></div>}
    </section>}

    {section==="progress"&&operationIsRunning&&<section className="panel orbitV5UpdatePanel orbitV5UpdateLive">
      <div className="orbitV5UpdatePanelHeading"><div><p className="eyebrow">STEP 4 · LIVE PROGRESS</p>
        <h2>{progressMode==="rollback"?"Rolling back installed Update":"Installing OrbitFS Update"}</h2>
        <p>{progressMode==="rollback"?"Using the existing authorized rollback workflow. Database migrations remain applied.":"The steps below reflect actual execution events, not estimated percentages."}</p>
        <small className="muted">LIVE · refreshes every 60 seconds{progress?.lastCheckedAt?" · last checked "+dateLabel(progress.lastCheckedAt):""}</small>
        </div><span className="state current">IN PROGRESS</span></div>
      <div className="orbitV5UpdateTimeline">
        {phases.map((phase,index)=>{
          const status=phaseStatus(trackedEvents,phase.start,phase.end);
          return <div key={phase.label} className={"orbitV5UpdatePhase "+status}>
            <span className="orbitV5UpdatePhaseNumber">{status==="complete"?"✓":index+1}</span>
            <div><b>{phase.label}</b><small>{status==="complete"?"Recorded complete":status==="running"?"Running":"Waiting for execution event"}</small></div>
          </div>;
        })}
      </div>
      {progressIssue&&<p className="orbitV5UpdateHint">{progressIssue} Progress can be refreshed without restarting the operation.</p>}
      {!trackedEvents.length&&<p className="orbitV5UpdateHint">Waiting for the server to validate the selected release and report its first event.</p>}
      <details className="orbitV5UpdateActivity">
        <summary>Execution events ({trackedEvents.length})</summary>
        {trackedEvents.length?<ol>{trackedEvents.slice(0,15).map(event=><li key={event.id}>
          <span>{dateLabel(event.createdAt)||"Recorded"}</span><p>{event.message}</p>
        </li>)}</ol>:<p>No execution events have been received yet.</p>}
      </details>
      <div className="orbitV5UpdateActions">
        <button type="button" className="secondary" disabled={!install?.id} onClick={()=>void refreshProgress(String(install.id))}>Refresh progress</button>
      </div>
    </section>}

    {section==="installed"&&<section className="panel orbitV5UpdatePanel">
      <div className="orbitV5UpdatePanelHeading"><div><p className="eyebrow">STEP 5 · INSTALLED UPDATE</p>
        <h2>{appliedVersion?"Update v"+appliedVersion+" installed":"Update operation complete"}</h2>
        <p>Review the installed Update. Use Recovery only when you need to repair or roll it back.</p></div>
        <span className={"state "+(appliedVersion?"ready":"waiting")}>{appliedVersion?"UPDATE INSTALLED":"NO UPDATE ACTIVE"}</span></div>
      <div className="orbitV5UpdateFacts">
        <div><small>INSTALLED BASE</small><b>{baseVersion?"v"+baseVersion:"Not installed"}</b></div>
        <div><small>APPLIED UPDATE</small><b>{appliedVersion?"v"+appliedVersion:"None"}</b></div>
        <div><small>CHANNEL</small><b>{applied?.channel||channel||"—"}</b></div>
        <div><small>APPLIED</small><b>{dateLabel(applied?.appliedAt)||"Not recorded"}</b></div>
      </div>
      {inventoryPanel}
      <details className="orbitV5UpdateActivity"><summary>Recent Update activity</summary>
        {recentActivity.length?<ol>{recentActivity.map(event=><li key={event.id}><span>{dateLabel(event.createdAt)||"Recorded"}</span><p>{event.message}</p></li>)}</ol>:<p>No Update activity recorded.</p>}
      </details>
      <div className="orbitV5UpdateActions">
        {(appliedVersion||blockingBaseOperation)&&<Link className="buttonlink secondary" href={pageUrl("recovery")}>Recovery controls →</Link>}
        <Link className="buttonlink secondary" href="/portal/orbitfs/base">Base control panel ↗</Link>
        <button type="button" onClick={()=>{setRecoveryOpen(false);setSelectedId("");setConfirmed(false);setStage(2);void refreshCatalog();navigate("catalog")}}>Browse further Updates →</button>
      </div>
    </section>}

    {section==="recovery"&&<section className="panel orbitV5UpdatePanel orbitUp2026Recovery">
      <div className="orbitV5UpdatePanelHeading"><div><p className="eyebrow">RECOVERY</p><h2>Repair & rollback</h2>
      <p>Recovery actions are manual, require explicit confirmation and remain subject to License Manager authority.</p></div>
      <span className={"state "+(appliedVersion?"ready":"waiting")}>{blockingBaseOperation?"OPERATION ACTIVE":appliedVersion?"UPDATE INSTALLED":"NO UPDATE INSTALLED"}</span></div>
      {blockingBaseOperation&&<div className="orbitV5UpdateHint" role="status"><b>Unfinished operation</b><p>{String(activeOperation.action)} · {interruptedOperation?"Reconciliation required":String(activeOperation.state)}</p><p>{interruptedOperation?"Verify or restore the recorded provider targets before starting another operation.":"The current operation is still reporting progress."}</p>{recoveryActions}</div>}
      {appliedVersion?<div className="orbitUp2026RecoveryControls">
        <p className="orbitV5UpdateHint">Installed Update v{appliedVersion} · Base v{baseVersion||"unknown"}</p>
      {appliedVersion&&<details className="orbitV5UpdateRecovery" open><summary>Repair / reapply installed Update</summary>
        <p>Use this when an updated deployed component is unhealthy. It re-applies the same published, verified Update through the existing update workflow.</p>
        <button type="button" disabled={!canRepairAppliedUpdate} onClick={()=>void repairAppliedUpdate()}>{busy==="repair-update"?"Repairing Update…":"Repair / reapply Update v"+appliedVersion}</button>
        {!appliedPublishedRelease&&<p className="orbitV5UpdateHint">The installed Update release is no longer published in this authorized channel, so it cannot be re-applied. Publish/restore an authorized Update release first.</p>}
        {appliedPublishedRelease&&!canRepairAppliedUpdate&&<p className="orbitV5UpdateHint">Repair is blocked until Base, Update authority and release discovery are ready.</p>}
      </details>}
      {appliedVersion&&<details className="orbitV5UpdateRecovery" open><summary>Rollback installed Update</summary>
        <p>Rollback requires License Manager authorization and may restore deployment checkpoints where available. Forward-compatible database migrations remain applied.</p>
        <label htmlFor="orbit-update-rollback-reason">Reason for rollback
          <textarea id="orbit-update-rollback-reason" value={rollbackReason} onChange={event=>setRollbackReason(event.target.value)} rows={3} placeholder="Reason for this rollback"/>
        </label>
        <button className="secondary" type="button" disabled={rollbackUnavailable||blockingBaseOperation||!!busy||!rollbackReason.trim()} onClick={()=>void rollback()}>Rollback Update v{appliedVersion}</button>
        {rollbackUnavailable&&<p className="orbitV5UpdateHint">Rollback is unavailable under current deployment authority or Billing controls.</p>}
      </details>}

      </div>:<p className="orbitV5UpdateHint">No installed Update is recorded for this Base. If an execution is interrupted, its reconciliation and restoration controls remain available above.</p>}
    </section>}
    {section==="history"&&<section className="panel orbitV5UpdatePanel orbitUp2026History">
      <div className="orbitV5UpdatePanelHeading"><div><p className="eyebrow">UPDATE AUDIT</p><h2>Update & rollback history</h2>
      <p>Recorded events remain available without showing live progress across the rest of the Update system.</p></div>
      <span className="state">{allActivity.length} EVENTS</span></div>
      <details className="orbitV5UpdateActivity" open><summary>Recent tracked Update operations ({operationHistory.length})</summary>{operationHistory.length?<div className="orbitUp2026HistoryRows">{operationHistory.map((row:any)=><div className="orbitUp2026HistoryRow" key={row.id}><div><b>{row.action==="update_rollback"?"Update rollback":"System Update"}</b><p>{String(row.state||"unknown")} · {String(row.requested_release_id||row.current_release_id||"Release not recorded")}</p><small>{dateLabel(row.created_at)||"No timestamp"}{row.completed_at?" · Finished "+dateLabel(row.completed_at):""}</small>{row.error_code&&<p className="muted">{String(row.error_code)}</p>}</div><span className="state">{String(row.state||"RECORDED")}</span></div>)}</div>:<p>No tracked Update operations recorded.</p>}</details>
      {allActivity.length?<div className="orbitUp2026HistoryRows">{allActivity.map(event=><div className="orbitUp2026HistoryRow" key={event.id}><div><b>{event.type.replaceAll("."," · ")}</b><p>{event.message||event.status||"Event recorded"}</p><small>{event.releaseVersion?"Release v"+event.releaseVersion+" · ":""}{dateLabel(event.createdAt)||"No timestamp"}</small></div><span className={"state "+(event.status==="failed"?"waiting":event.status==="completed"?"ready":"current")}>{event.status||"RECORDED"}</span></div>)}</div>:<div className="orbitV5UpdateEmpty"><p>No Update or rollback events are recorded for this installation.</p></div>}
    </section>}
    {section==="progress"&&!operationIsRunning&&<section className="panel orbitV5UpdatePanel orbitUp2026ProgressIdle">
      <div className="orbitV5UpdatePanelHeading"><div><p className="eyebrow">LIVE PROGRESS</p><h2>{failedEvent?"Previous update attempt failed":completedEvent?"Update operation completed":"No Update is running"}</h2>
      <p>{failedEvent?failedEvent.message:completedEvent?completedEvent.message:"Live progress appears only while an Update or rollback is running."}</p></div><span className={"state "+(failedEvent?"waiting":completedEvent?"ready":"current")}>{failedEvent?"FAILED":completedEvent?"COMPLETE":"IDLE"}</span></div>
      <div className="orbitV5UpdateActions"><Link className="buttonlink secondary" href={pageUrl("history")}>View event history</Link><Link className="buttonlink" href={pageUrl("catalog")}>Published Updates</Link></div>
    </section>}

    {install?.id&&(section==="progress"||section==="recovery")&&(()=>{const operation=activeOperation||operationHistory[0];return operation?.id&&operation.installation_id===install.id?<OrbitfsOperationProgress key={operation.id} installationId={String(install.id)} operationId={String(operation.id)}/>:null;})()}
    <section className="orbitV5UpdateSupport">
      <div><p className="eyebrow">NEED HELP?</p><h2>Update support</h2><p>Need help with a release, update failure or recovery?</p></div>
      <Link className="buttonlink secondary" href="/portal/support">Contact support ↗</Link>
    </section>
  <V6ConfirmDialog
    open={Boolean(confirmState)}
    title={confirmState?.title||""}
    description={confirmState?.description||""}
    confirmLabel={confirmState?.confirmLabel||"Confirm"}
    danger={confirmState?.danger===true}
    busy={Boolean(busy)}
    onCancel={()=>setConfirmState(null)}
    onConfirm={()=>{
      const kind=confirmState?.kind;
      setConfirmState(null);
      if(kind==="install")void beginInstall(true);
      if(kind==="repair")void repairAppliedUpdate(true);
      if(kind==="rollback")void rollback(true);
      if(kind==="reconcile")void reconcileInterruptedOperation(true,confirmState);
      if(kind==="restore")void restoreInterruptedPromotion(true,confirmState);
    }}
  />
  </main>;
}
