"use client";
import {compareOrbitReleaseVersions} from "@/lib/orbitfs-version";

import {useEffect,useMemo,useRef,useState} from "react";
import Link from "next/link";
import {createClient} from "@/lib/supabase";
import {trackCustomerActivity} from "@/lib/customer-activity";
import {errorMessage} from "@/lib/error-message";
import {isCanonicalLicenseUsable} from "@/lib/license-status";
import V6ConfirmDialog from "@/components/V6ConfirmDialog";

const hasBase=(b:any)=>b?.license_product_key==="orbitfs_base"||!!b?.components?.orbitfs_base||!!b?.components?.orbitfs_panel;
const usableLicence=(b:any)=>isCanonicalLicenseUsable(b);
const label=(state:any)=>String(state||"waiting").replaceAll("_"," ");
const workingStates=new Set(["configuring","deploying","updating"]);
type BaseConfirmState={title:string;description:string;confirmLabel:string;danger?:boolean;reasonRequired?:boolean}|null;

export type BaseManagementSection="overview"|"updates"|"connections"|"domain"|"technical"|"history"|"recovery";
export default function MyOrbitFS({section="overview",embedded=false}:{section?:BaseManagementSection;embedded?:boolean}){
  const [embeddedSection,setEmbeddedSection]=useState<BaseManagementSection>("overview");
  const selectedSection=embedded?embeddedSection:section;
  const baseNav:{key:BaseManagementSection;label:string}[]=[
    {key:"overview",label:"Overview"},
    {key:"updates",label:"Base updates"},
    {key:"connections",label:"Connections"},
    {key:"domain",label:"Domain"},
    {key:"technical",label:"Technical"},
    {key:"history",label:"History"},
    {key:"recovery",label:"Recovery"}
  ];
  const apiError=(payload:any,fallback:string)=>errorMessage(payload?.error??payload?.message??payload,fallback);
  const sb=useMemo(()=>createClient(),[]),pollCount=useRef(0);
  const [d,setD]=useState<any>();
  const [msg,setMsg]=useState("");
  const [loading,setLoading]=useState(true);
  const [busy,setBusy]=useState("");
  const [resources,setResources]=useState<any>();
  const [selectedProject,setSelectedProject]=useState("");
  const [newProject,setNewProject]=useState({organizationSlug:"",name:"",region:"ap-southeast-2"});
  const [vercelToken,setVercelToken]=useState("");
  const [vercelTeamId,setVercelTeamId]=useState("");
  const [providerChecks,setProviderChecks]=useState<Record<string,{ok:boolean;message:string;checkedAt:string}|undefined>>({});
  const [releaseRefreshWarning,setReleaseRefreshWarning]=useState("");
  const [currentStep,setCurrentStep]=useState<number>(1);
  const [siteStep,setSiteStep]=useState<number|null>(null);
  const [viewedPrimaryStage,setViewedPrimaryStage]=useState<number|null>(null);
  const [selectedReleaseId,setSelectedReleaseId]=useState("");
  const [releaseConfirmed,setReleaseConfirmed]=useState(false);
  const [preferredBaseChannel,setPreferredBaseChannel]=useState("");
  const [uninstallOptions,setUninstallOptions]=useState({removeDatabase:false,removeStorage:false,releaseLicense:false});
  const [lifecyclePlan,setLifecyclePlan]=useState<any>(null);
  const [liveCheckedAt,setLiveCheckedAt]=useState("");
  const [showBaseDomain,setShowBaseDomain]=useState(false);
  const [baseDomainMode,setBaseDomainMode]=useState<"generated"|"vercel"|"custom">("generated");
  const [baseDomain,setBaseDomain]=useState("");
  const [baseDomainState,setBaseDomainState]=useState<any>(null);
  const [baseDomainAvailability,setBaseDomainAvailability]=useState<any>(null);
  const [baseDomainDns,setBaseDomainDns]=useState<any>(null);
  const baseDomainEditRevision=useRef(0);
  const [confirmState,setConfirmState]=useState<BaseConfirmState>(null);
  const [confirmReason,setConfirmReason]=useState("");
  const confirmAction=useRef<null|((reason:string)=>void)>(null);

  function askConfirm(state:NonNullable<BaseConfirmState>,action:(reason:string)=>void){
    confirmAction.current=action;
    setConfirmReason("");
    setConfirmState(state);
  }
  function cancelConfirm(){
    confirmAction.current=null;
    setConfirmReason("");
    setConfirmState(null);
  }
  function acceptConfirm(){
    const reason=confirmReason.trim();
    if(confirmState?.reasonRequired&&!reason){
      setMsg("Enter a rollback reason before proceeding.");
      return;
    }
    const action=confirmAction.current;
    confirmAction.current=null;
    setConfirmState(null);
    setConfirmReason("");
    action?.(reason);
  }

  async function authHeaders():Promise<Record<string,string>>{const {data:{session}}=await sb.auth.getSession();return session?.access_token?{Authorization:`Bearer ${session.access_token}`}:{} }
  async function load(background=false,bootstrap=false){
    if(!background)setLoading(true);
    try{
      const headers=await authHeaders();
      if(!headers.Authorization){setMsg("Your session has expired. Please sign in again.");return null}
      const controller=new AbortController(),timer=setTimeout(()=>controller.abort(),15000);
      try{
        const r=await fetch("/api/orbitfs/status"+(bootstrap?"?view=bootstrap":""),{headers,cache:"no-store",signal:controller.signal}),j=await r.json().catch(()=>({}));
        if(r.ok){
          if(!background){
            const savedVercel=(Array.isArray(j?.connections)?j.connections:[]).find((entry:any)=>entry?.provider==="vercel");
            setVercelTeamId(String(savedVercel?.team_id||savedVercel?.metadata?.team_id||""));
          }
          if(background&&j.releaseCatalogLoading!==true){
            const channel=String(j?.installations?.find((row:any)=>row.component_key==="orbitfs_base")?.release_channel||"stable");
            if(j?.baseReleaseDiscoveryByChannel?.[channel]?.available!==true){
              setD((current:any)=>{
                if(current?.baseReleaseDiscoveryByChannel?.[channel]?.available!==true){
                  return current?{...j,bindings:current.bindings,installations:current.installations,connections:current.connections,customer:current.customer,releaseDiscoveryAvailable:false}:j;
                }
                return {...j,
                  // Release discovery failure must not erase a previously verified
                  // account/binding snapshot and send the customer to access pending.
                  bindings:current.bindings,
                  installations:current.installations,
                  connections:current.connections,
                  customer:current.customer,
                  publishedReleases:current.publishedReleases,
                  baseReleaseDiscoveryByChannel:current.baseReleaseDiscoveryByChannel,
                  releaseDiscoveryAvailable:false
                };
              });
              setReleaseRefreshWarning("Base release discovery could not be verified. Displaying the last successful catalog; updates are disabled until a successful refresh.");
              return j;
            }
            setReleaseRefreshWarning("");
          }
          // A successful HTTP status can still contain an unavailable authority
          // snapshot. Keep previously verified customer/release data visible, but
          // use the CURRENT restrictive flags: never enable deployment from cache.
          if(j?.settings?.license_authority_reason==="unreachable"||j?.settings?.license_authority_reason==="billing_database_unavailable"){
            setD((previous:any)=>previous?{
              ...previous,
              settings:{...previous.settings,...j.settings,enabled:false,license_authority_available:false,release_authority_available:false,deployment_authority_available:false,customer_deploy_enabled:false,customer_base_updates_enabled:false},
              releaseDiscoveryAvailable:false,
              baseReleaseDiscoveryByChannel:j.baseReleaseDiscoveryByChannel||{},
              channelDiscoveryError:j.channelDiscoveryError||"License Manager status temporarily unavailable."
            }:j);
            setReleaseRefreshWarning("License Manager could not be verified. Last loaded account and release details are retained for display; deployment and release actions remain disabled.");
            return j;
          }
          setD(j);if(!background&&!bootstrap)setMsg("");return j
        }
        setMsg(apiError(j,"Could not load My OrbitFS."));
        return null;
      }catch(e:any){setMsg(e?.name==="AbortError"?"My OrbitFS status request timed out. Please retry.":e?.message||"Could not load My OrbitFS.");return null}
      finally{clearTimeout(timer)}
    }finally{if(!background)setLoading(false)}
  }
  useEffect(()=>{
    const params=new URLSearchParams(window.location.search);
    const connected=params.get("connected"),callbackError=params.get("error");
    if(callbackError)setMsg(callbackError);
    else if(connected==="supabase")setMsg("Supabase account connected. Loading your projects…");
    else if(connected==="vercel")setMsg("Vercel account connected. Checking deployment setup…");
    void (async()=>{
      const snapshot=await load(false,true); if(snapshot)void load(true,false);
      if(callbackError){
        setMsg(callbackError);
        setSiteStep(1);
        setViewedPrimaryStage(1);
      }else if(connected==="supabase"){
        // Connecting Supabase does not complete the two-provider Connections
        // stage. Never advance past Vercel before its API access is verified.
        const connections=Array.isArray(snapshot?.connections)?snapshot.connections:[];
        const vercelReady=connections.some((row:any)=>row?.provider==="vercel"&&row?.status==="connected"&&row?.metadata?.api_ready===true);
        setViewedPrimaryStage(1);
        setCurrentStep(2);
        setSiteStep(vercelReady?2:1);
        const loaded=await loadSupabase();
        if(loaded)setMsg(vercelReady?"Supabase connected. Choose an existing project or create a new one.":"Supabase connected. Complete the Vercel connection before advancing past Connections; you can also choose your Supabase project.");
      }else if(connected==="vercel"){
        const installations=Array.isArray(snapshot?.installations)?snapshot.installations:[];
        const connectedSupabase=(Array.isArray(snapshot?.connections)?snapshot.connections:[]).some((row:any)=>row?.provider==="supabase"&&row?.status==="connected");
        const hasDatabaseProject=installations.some((row:any)=>Boolean(row?.supabase_project_ref));
        setViewedPrimaryStage(2);
        setCurrentStep(4);
        setSiteStep(connectedSupabase&&hasDatabaseProject?3:connectedSupabase?2:1);
        setMsg(connectedSupabase&&hasDatabaseProject?"Vercel connected. Continue with the Base release.":connectedSupabase?"Vercel connected. Choose your Supabase project next.":"Vercel connected. Connect Supabase to continue.");
      }
      if(connected||callbackError)window.history.replaceState({},document.title,window.location.pathname);
    })();
  },[]);

  const eligibleBindings=(d?.bindings||[]).filter(usableLicence),bases=eligibleBindings.filter(hasBase),existingInstallation=(d?.installations||[]).find((x:any)=>bases.some((candidate:any)=>String(candidate.id)===String(x.license_binding_id)))||((d?.installations||[]).find((x:any)=>String(x?.component_key||"")==="orbitfs_base")),binding=(existingInstallation?bases.find((candidate:any)=>String(candidate.id)===String(existingInstallation.license_binding_id)):null)||bases[0]||null,install=(d?.installations||[]).find((x:any)=>String(x.license_binding_id)===String(binding?.id))||(binding?null:existingInstallation)||null,supabaseSavedConnection=(d?.connections||[]).find((x:any)=>x.provider==="supabase"),supabase=supabaseSavedConnection?.status==="connected"?supabaseSavedConnection:null,vercelSavedConnection=(d?.connections||[]).find((x:any)=>x.provider==="vercel"),vercelConnection=vercelSavedConnection?.status==="connected"?vercelSavedConnection:null,vercelApiReady=vercelConnection?.metadata?.api_ready===true,vercelTeams=Array.isArray(vercelSavedConnection?.metadata?.teams)?vercelSavedConnection.metadata.teams:[],settings=d?.settings||{},history=(d?.releases||[]).filter((x:any)=>x.installation_id===install?.id),events=(d?.events||[]).filter((x:any)=>x.installation_id===install?.id);
  const baseHistory=history.filter((x:any)=>x.action!=="update"&&x.status==="ready").sort((a:any,b:any)=>new Date(b.ready_at||b.created_at||0).getTime()-new Date(a.ready_at||a.created_at||0).getTime());
  const distinctBaseHistory=baseHistory.filter((row:any,index:number,rows:any[])=>rows.findIndex((candidate:any)=>String(candidate.release_id||"")===String(row.release_id||""))===index);
  const visibleBaseHistory=distinctBaseHistory.slice(0,2),olderBaseHistory=distinctBaseHistory.slice(2),previousBaseDeployment=visibleBaseHistory.find((x:any)=>String(x.release_id||"")!==String(install?.release_id||""))||null;
  const operations=(Array.isArray(d?.operations)?d.operations:[]).filter((operation:any)=>String(operation?.action||"").toLowerCase()!=="update");
  const setupResetAtRaw=String(install?.metadata?.setupResetAt||"").trim();
  const setupResetAt=setupResetAtRaw?Date.parse(setupResetAtRaw):0;
  const operationBelongsToCurrentSetup=(operation:any)=>{
    if(!operation)return false;
    if(!setupResetAt||!Number.isFinite(setupResetAt))return true;
    const createdAt=Date.parse(String(operation.created_at||""));
    return Number.isFinite(createdAt)&&createdAt>=setupResetAt;
  };
  const currentSetupOperations=operations.filter(operationBelongsToCurrentSetup);
  const activeOperation=operationBelongsToCurrentSetup(d?.activeOperation)&&String(d?.activeOperation?.action||"").toLowerCase()!=="update"?d.activeOperation:null;
  const latestOperation=currentSetupOperations[0]||null;
    const baseInstalled=!!(install?.release_version&&install?.release_id&&install?.vercel_project_id&&(install?.vercel_deployment_id||install?.production_url));
    const operationWorking=!!activeOperation;
    const supabaseConnectionReady=!!supabase,supabaseReady=supabaseConnectionReady&&!!install?.supabase_project_ref,databaseReady=supabaseReady&&!!install?.database_initialized_at,infrastructureReady=supabaseConnectionReady&&databaseReady&&vercelApiReady,deploymentReady=!!(install?.release_version&&install?.vercel_project_id&&install?.state==="ready"),validationReady=deploymentReady&&String(install?.health_status||"")==="healthy",panelReady=baseInstalled&&(distinctBaseHistory.length>0||(!operationWorking&&String(install?.state||"").toLowerCase()==="ready")),working=!!install&&(workingStates.has(String(install.state))||operationWorking),reviewReady=infrastructureReady;
  const pendingBaseForceReinstall=install?.metadata?.pendingBaseForceReinstall&&typeof install.metadata.pendingBaseForceReinstall==="object"?install.metadata.pendingBaseForceReinstall:null,baseReinstallDeploymentFailed=String(pendingBaseForceReinstall?.status||"")==="deployment_failed";
  const authorityLocked=!settings.enabled||settings.maintenance_mode===true||settings.license_authority_available===false;
  const providerSetupUnavailable=authorityLocked;
  const deploymentUnavailable=authorityLocked||settings.release_authority_available===false||settings.deployment_authority_available===false||settings.customer_deploy_enabled===false;
  const authorityNotice=settings.maintenance_mode
    ?(settings.maintenance_message||"License Manager maintenance mode is active.")
    :!settings.enabled
      ?"License Manager external authority is offline."
      :settings.license_authority_available===false
        ?(settings.license_authority_notice||"License Manager licensing authority is unavailable.")
        :settings.release_authority_available===false
          ?"License Manager release authority is disabled. Provider connections can still be prepared, but Base deployment is blocked."
          :settings.deployment_authority_available===false
            ?"License Manager deployment authorization is disabled. Provider connections can still be prepared, but deployment is blocked."
            :settings.customer_deploy_enabled===false
              ?"License Manager Base deployment authorization is disabled. Provider connections can still be prepared, but Base install/redeploy is blocked."
              :"";
  const availableBaseChannels=Array.isArray(d?.settings?.release_channels)&&d.settings.release_channels.length?d.settings.release_channels:["stable"];
  const selectedChannel=String(install?.release_channel||preferredBaseChannel||availableBaseChannels[0]||"stable");
  const publishedBaseReleases=(d?.publishedReleases||[]).filter((r:any)=>String(r.release_type||r.releaseType)==="base"&&String(r.channel||"stable")===selectedChannel&&String(r.status||"").toLowerCase()==="published").sort((a:any,b:any)=>String(b.published_at||b.publishedAt||"").localeCompare(String(a.published_at||a.publishedAt||""))||String(b.version).localeCompare(String(a.version),undefined,{numeric:true}));
  const selectedRelease=publishedBaseReleases.find((r:any)=>String(r.id)===selectedReleaseId)||publishedBaseReleases[0]||null;
  const selectedReleaseMatchesInstalled=!!(selectedRelease&&install?.release_id&&String(selectedRelease.id)===String(install.release_id));
  // The customer Base surface derives its target from the exact published releases
  // returned by License Manager for this channel. Do not use a second/stale "latest" signal.
  const latestBaseRelease=publishedBaseReleases[0]||null,latestBase=latestBaseRelease?.version;
  const currentPublishedBaseMatchesInstalled=!!(latestBaseRelease?.id&&install?.release_id&&String(latestBaseRelease.id)===String(install.release_id));
  const currentPublishedBaseVersionComparison=latestBaseRelease?.version&&install?.release_version?compareOrbitReleaseVersions(latestBaseRelease.version,install.release_version):null;
  const sameVersionBaseRevisionAvailable=Boolean(baseInstalled&&latestBaseRelease?.id&&install?.release_id&&!currentPublishedBaseMatchesInstalled&&currentPublishedBaseVersionComparison===0);
  const baseUpdateCandidates=publishedBaseReleases.filter((r:any)=>{const comparison=compareOrbitReleaseVersions(r.version,install?.release_version);return comparison!==null&&comparison>0});
  const selectedBaseUpdateRelease=baseUpdateCandidates.find((r:any)=>String(r.id)===selectedReleaseId)||baseUpdateCandidates[0]||null;
  const selectedBaseUpdateAvailable=Boolean(selectedBaseUpdateRelease?.id);
  const baseUpdateAvailable=selectedBaseUpdateAvailable;
  const components=binding?Object.entries(binding.components||{}).filter(([,v])=>v).map(([k])=>k):[];
  const deploymentRequestActive=["deploy","base_update","rollback","redeploy"].includes(busy);
  const selectedVercelScopeId=String(install?.vercel_team_id||vercelConnection?.team_id||"").trim();
  const selectedVercelTeam=vercelTeams.find((team:any)=>String(team?.id||"")===selectedVercelScopeId)||null;
  const personalVercelScopeCandidate=String(vercelConnection?.provider_account_name||"").trim();
  const personalVercelScope=!selectedVercelScopeId&&/^[A-Za-z0-9._-]+$/.test(personalVercelScopeCandidate)?personalVercelScopeCandidate:"";
  const vercelConsoleScope=String(selectedVercelTeam?.slug||personalVercelScope||"").trim();
  const vercelProjectConsoleUrl=install?.vercel_project_name&&vercelConsoleScope
    ?`https://vercel.com/${encodeURIComponent(vercelConsoleScope)}/${encodeURIComponent(String(install.vercel_project_name))}`
    :"https://vercel.com/dashboard";

  useEffect(()=>{if(!preferredBaseChannel&&availableBaseChannels.length)setPreferredBaseChannel(String(availableBaseChannels[0]))},[availableBaseChannels.join(","),preferredBaseChannel]);
  useEffect(()=>{if(selectedRelease?.id&&!selectedReleaseId)setSelectedReleaseId(String(selectedRelease.id))},[selectedRelease?.id,selectedReleaseId]);
  useEffect(()=>{if(vercelConnection?.team_id!==undefined&&vercelConnection?.team_id!==null&&!vercelTeamId)setVercelTeamId(String(vercelConnection.team_id))},[vercelConnection?.team_id]);
  useEffect(()=>{
    const live=working||deploymentRequestActive;
    if(!install?.id||!live)return;
    let requestRunning=false;
    let cancelled=false;
    async function refreshVisible(){
      if(cancelled||document.visibilityState!=="visible"||requestRunning)return;
      requestRunning=true;
      pollCount.current+=1;
      try{await refreshLiveBase()}
      catch{if(!cancelled&&live)setMsg("Could not refresh live deployment progress. Retrying automatically.")}
      finally{requestRunning=false}
    }
    const timer=setInterval(()=>void refreshVisible(),15000);
    const onFocus=()=>void refreshVisible();
    const onVisibility=()=>{if(document.visibilityState==="visible")void refreshVisible()};
    window.addEventListener("focus",onFocus);
    document.addEventListener("visibilitychange",onVisibility);
    return()=>{cancelled=true;clearInterval(timer);window.removeEventListener("focus",onFocus);document.removeEventListener("visibilitychange",onVisibility)};
  },[install?.id,install?.state,install?.vercel_deployment_id,activeOperation?.id,activeOperation?.state,deploymentRequestActive,panelReady]);
  useEffect(()=>{
    if(!install){setCurrentStep(1);setViewedPrimaryStage(null);return}
    if(panelReady)return;
    if(!supabaseConnectionReady)return setCurrentStep(1);
    if(!databaseReady)return setCurrentStep(2);
    if(!vercelApiReady)return setCurrentStep(3);
    if(!deploymentReady)return setCurrentStep(4);
    setCurrentStep(6);
  },[install?.id,supabaseConnectionReady,supabaseReady,databaseReady,vercelApiReady,deploymentReady,panelReady,reviewReady]);

  async function start(){if(!binding)return;if(providerSetupUnavailable)return setMsg(settings.maintenance_mode?(settings.maintenance_message||"OrbitFS deployment maintenance is active."):(settings.license_authority_notice||"OrbitFS authority is unavailable."));setBusy("start");try{const r=await fetch("/api/orbitfs/installations/start",{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({bindingId:binding.id})}),j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(apiError(j,"Could not start OrbitFS setup."));const data=j.installation;setMsg("OrbitFS setup started.");setSiteStep(1);await trackCustomerActivity("orbitfs.installation.create",{entityType:"license",entityId:binding.id,detail:{installation_id:data?.installation_id}});await load()}catch(e:any){setMsg(e?.message||"Could not start OrbitFS setup.")}finally{setBusy("")}}
  async function connectSupabase(){if(!install)return;setBusy("supabase");const r=await fetch("/api/orbitfs/oauth/supabase/start",{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({installationId:install.id,returnPath:selectedSection==="connections"?"/portal/orbitfs/base/connections":"/portal/orbitfs/base"})}),j=await r.json().catch(()=>({}));setBusy("");if(!r.ok)return setMsg(apiError(j,"Could not connect Supabase."));location.href=j.url}
  async function resetSupabase(confirmed=false){if(!confirmed){askConfirm({title:"Disconnect Supabase connector?",description:"This removes the saved Supabase OAuth tokens from OrbitFS. Your Supabase project and customer data are not deleted.",confirmLabel:"Disconnect Supabase",danger:true},()=>void resetSupabase(true));return}setBusy("supabase-reset");const r=await fetch("/api/orbitfs/providers/supabase",{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({action:"disconnect"})}),j=await r.json().catch(()=>({}));setBusy("");setResources(undefined);if(!r.ok)return setMsg(apiError(j,"Could not reset Supabase connection."));setMsg("Supabase connector reset. Connect your Supabase account again.");await load()}
  async function saveReleaseChannel(channel:string){
    setPreferredBaseChannel(channel);setSelectedReleaseId("");setReleaseConfirmed(false);
    if(!install)return;
    setBusy("channel");
    try{
      const r=await fetch(`/api/orbitfs/installations/${install.id}/deploy`,{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({action:"set_channel",channel})}),j=await r.json().catch(()=>({}));
      if(!r.ok)throw new Error(apiError(j,"Could not save release channel."));
      setD((current:any)=>current?({...current,installations:(current.installations||[]).map((x:any)=>x.id===install.id?{...x,release_channel:channel}:x)}):current);
      await load(true);
      setMsg(`Release channel set to ${channel}. Published releases refreshed.`);
    }catch(e:any){setMsg(e?.message||"Could not save release channel.")}
    finally{setBusy("")}
  }
  async function refreshReleases(){
    if(!install||busy)return;
    setBusy("refresh-releases");
    try{
      const headers=await authHeaders();
      if(!headers.Authorization)throw new Error("Session expired. Sign in before refreshing releases.");
      let failure="Base release lookup did not complete.";
      let verified:any=null;
      for(let attempt=0;attempt<2;attempt++){
        const controller=new AbortController();
        const timer=setTimeout(()=>controller.abort(),35000);
        try{
          const response=await fetch("/api/orbitfs/status?view=catalog",{headers,cache:"no-store",signal:controller.signal});
          const result=await response.json().catch(()=>({}));
          if(!response.ok){failure=apiError(result,"Could not verify published Base releases.");continue}
          const channel=String(install.release_channel||selectedChannel);
          if(result?.releaseCatalogLoading!==true&&result?.baseReleaseDiscoveryByChannel?.[channel]?.available===true){
            verified=result;break;
          }
          failure=String(result?.baseReleaseDiscoveryByChannel?.[channel]?.error||result?.channelDiscoveryError||"Release authority did not return a verified catalog.");
        }catch(error:any){failure=error?.name==="AbortError"?"Release lookup timed out.":String(error?.message||"Release lookup failed.");}
        finally{clearTimeout(timer)}
      }
      if(!verified){
        setReleaseRefreshWarning("Refresh unsuccessful: "+failure+" Previous verified releases remain displayed, but updates are disabled until verification succeeds.");
        return;
      }
      setReleaseRefreshWarning("");
      setSelectedReleaseId("");
      setReleaseConfirmed(false);
      // Refresh Releases is catalog-only. It must not replace the complete
      // account/authority snapshot (which is separately checked by mutations).
      setD((current:any)=>current?{
        ...current,
        settings:{...current.settings,...verified.settings},
        lastCheckedAt:verified.lastCheckedAt,
        releaseCatalogLoading:false,
        publishedReleases:verified.publishedReleases,
        latestRelease:verified.latestRelease,
        latestBase:verified.latestBase,
        latestUpdate:verified.latestUpdate,
        baseUpdateAvailable:verified.baseUpdateAvailable,
        baseUpdateStatus:verified.baseUpdateStatus,
        base:verified.base,
        releaseDiscoveryAvailable:verified.releaseDiscoveryAvailable,
        baseReleaseDiscoveryByChannel:verified.baseReleaseDiscoveryByChannel,
        channelDiscoveryError:verified.channelDiscoveryError,
        updateReleaseDiscoveryAvailable:verified.updateReleaseDiscoveryAvailable,
        updateReleaseDiscoveryByChannel:verified.updateReleaseDiscoveryByChannel,
        updateReleaseDiscoveryError:verified.updateReleaseDiscoveryError
      }:verified);
      setMsg(`Published Base releases verified for ${String(install.release_channel||selectedChannel)}.`);
    }finally{setBusy("")}
  }
  async function loadSupabase(){setBusy("resources");const r=await fetch("/api/orbitfs/providers/supabase",{headers:await authHeaders(),cache:"no-store"}),j=await r.json().catch(()=>({}));setBusy("");if(!r.ok){setMsg(apiError(j,"Could not load your Supabase projects."));return false}setResources(j);const first=j.organizations?.[0];if(!newProject.organizationSlug&&first)setNewProject(current=>({...current,organizationSlug:first.slug||first.id||""}));return true}
  async function supabaseAction(action:"select"|"create"){if(!install)return;setBusy(action);const body=action==="select"?{action,installationId:install.id,projectRef:selectedProject}:{action,installationId:install.id,...newProject},r=await fetch("/api/orbitfs/providers/supabase",{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify(body)}),j=await r.json().catch(()=>({}));setBusy("");setMsg(r.ok?`Your Supabase project was ${action==="select"?"selected":"created"}.`:apiError(j,"Supabase project action failed."));if(r.ok){setResources(undefined);await load(true);setSiteStep(3)}}
  async function initialize(){if(!install||!selectedRelease)return;if(install.database_initialized_at&&!selectedReleaseMatchesInstalled){setMsg("The database is pinned to its initialized Base release. Use the update flow for a different release.");return}setBusy("init");const r=await fetch(`/api/orbitfs/installations/${install.id}/initialize`,{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({releaseId:String(selectedRelease.id)})}),j=await r.json().catch(()=>({}));setBusy("");setMsg(r.ok?"OrbitFS database initialized. Licence activation happens after deployment in the Base first-time installer.":apiError(j,"Database initialization failed."));if(r.ok){await load(true);setSiteStep(5)}}
  async function connectVercelToken(){const token=vercelToken.trim();if(!token)return setMsg("Enter your Vercel Full Account Access token.");setBusy("vercel");const r=await fetch("/api/orbitfs/providers/vercel",{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({action:"connect",token,teamId:vercelTeamId||null})}),j=await r.json().catch(()=>({}));setBusy("");if(!r.ok)return setMsg(apiError(j,"Could not validate Vercel access."));setVercelToken("");setVercelTeamId(String(j.account?.teamId||""));setMsg("Vercel API access connected.");await load()}
  async function resetVercel(confirmed=false){if(!confirmed){askConfirm({title:"Reset Vercel connector?",description:"This removes the saved Vercel token from OrbitFS but does not delete your Vercel project. If OrbitFS is deployed, undeploy it first.",confirmLabel:"Reset Vercel",danger:true},()=>void resetVercel(true));return}setBusy("vercel-reset");const r=await fetch("/api/orbitfs/providers/vercel",{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({action:"disconnect"})}),j=await r.json().catch(()=>({}));setBusy("");if(!r.ok)return setMsg(apiError(j,"Could not reset Vercel connection."));setVercelTeamId("");setVercelToken("");setMsg("Vercel connector reset. Connect it again when ready.");await load()}
  async function verifyProvider(provider:"supabase"|"vercel"){
    if(!install?.id)return;
    setBusy("verify-"+provider);
    setProviderChecks(current=>({...current,[provider]:undefined}));
    try{
      const response=await fetch("/api/orbitfs/providers/verify",{
        method:"POST",
        headers:{...(await authHeaders()),"content-type":"application/json"},
        body:JSON.stringify({provider,installationId:install.id}),
        cache:"no-store"
      });
      const result=await response.json().catch(()=>({}));
      if(!response.ok)throw new Error(apiError(result,provider+" connection verification failed."));
      setProviderChecks(current=>({...current,[provider]:{ok:true,message:String(result.message||"Provider access verified."),checkedAt:String(result.checkedAt||new Date().toISOString())}}));
      await load(true);
    }catch(error:any){
      const message=String(error?.message||provider+" connection verification failed.");
      setProviderChecks(current=>({...current,[provider]:{ok:false,message,checkedAt:new Date().toISOString()}}));
    }finally{setBusy("")}
  }
  async function resetSetupToStage1(confirmed=false){
    if(!install)return;
    if(install.vercel_deployment_id||install.production_url){
      setMsg("Undeploy OrbitFS first. Reset to Stage 1 never removes a live Vercel deployment automatically.");
      setViewedPrimaryStage(4);
      setCurrentStep(6);
      return;
    }
    if(!confirmed){askConfirm({title:"Reset setup to Stage 1?",description:"This disconnects the saved Supabase and Vercel connections and clears installer selections. It does not delete provider projects, customer data, the installation ID or the licence binding.",confirmLabel:"Reset setup",danger:true},()=>void resetSetupToStage1(true));return}
    setBusy("reset-setup");
    try{
      const r=await fetch(`/api/orbitfs/installations/${install.id}/reset`,{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:"{}"});
      const j=await r.json().catch(()=>({}));
      if(!r.ok)throw new Error(apiError(j,"Could not reset OrbitFS setup."));
      setResources(undefined);
      setSelectedProject("");
      setNewProject({organizationSlug:"",name:"",region:"ap-southeast-2"});
      setVercelToken("");
      setVercelTeamId("");
      setSelectedReleaseId("");
      setPreferredBaseChannel("");
      setLifecyclePlan(null);
      setCurrentStep(1);
      setSiteStep(1);
      setViewedPrimaryStage(1);
      setMsg("OrbitFS setup reset to Stage 1. Supabase and Vercel connections were disconnected; customer projects, data, installation ID and licence binding were preserved.");
      await load();
    }catch(e:any){
      setMsg(e?.message||"Could not reset OrbitFS setup.");
    }finally{
      setBusy("");
    }
  }
  async function selectVercelTeam(){setBusy("vercel-team");const r=await fetch("/api/orbitfs/providers/vercel",{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({action:"select_team",teamId:vercelTeamId||null})}),j=await r.json().catch(()=>({}));setBusy("");setMsg(r.ok?"Vercel deployment account updated.":apiError(j,"Could not select that Vercel team."));if(r.ok)await load()}
  async function deploy(action:"deploy"|"base_update"|"rollback"|"redeploy",version?:string,releaseId?:string,confirmed=false,confirmedReason=""){
    if(!install)return;
    if(activeOperation){setMsg(label(activeOperation.action)+" is already "+label(activeOperation.state)+". Deployment status below will update automatically.");return}
    if(action==="deploy"&&!releaseId&&!pendingBaseForceReinstall){releaseId=String(install.release_id||"");version=String(install.release_version||"");}
    const actionLabel=action==="base_update"?"Update Base":action==="redeploy"?"Redeploy published Base":action==="rollback"?"Rollback Base":"Install Base";
    if(!confirmed){
      const target=version?" to "+version:"";
      const description=action==="rollback"
        ?"Roll back the current Base deployment through the authorised Base recovery flow. Enter a reason so the rollback is recorded in deployment history."
        :action==="base_update"
          ?"Apply the selected published Base release in the existing customer Vercel project."
          :action==="redeploy"
            ?"Redeploy the current published Base release in the existing customer Vercel project."
            :"Install the selected published Base release into the configured customer environment.";
      askConfirm({title:actionLabel+target+"?",description,confirmLabel:actionLabel,danger:action==="rollback",reasonRequired:action==="rollback"},reason=>void deploy(action,action==="rollback"?undefined:version,releaseId,true,reason));
      return;
    }
    const reason=action==="rollback"?confirmedReason.trim():"";
    if(action==="rollback"&&!reason){setMsg("Enter a rollback reason before proceeding.");return}
    if(action==="rollback")version=undefined;
    if(action==="deploy")setSiteStep(5);
    const isBase=true;
    const baseAction=action==="deploy"?(deploymentNeedsAttention&&!pendingBaseForceReinstall?"retry":"install"):action==="base_update"?"update":action;
    const endpoint=isBase
      ?`/api/orbitfs/installations/${install.id}/base/${baseAction}`
      :`/api/orbitfs/installations/${install.id}/deploy`;
    const channel=String(install.release_channel||d?.settings?.release_channels?.[0]||"stable");
    const headers:Record<string,string>={...(await authHeaders()),"content-type":"application/json"};
    if(isBase)headers["Idempotency-Key"]=crypto.randomUUID();
    const payload=isBase
      ?{version,releaseId,reason:reason||undefined,channel}
      :{action,version,releaseId,reason:reason||undefined,channel};
    setBusy(action);
    try{
      const r=await fetch(endpoint,{method:"POST",headers,body:JSON.stringify(payload)});
      const j=await r.json().catch(()=>({}));
      if(r.ok){
        setMsg(action==="base_update"?"Base update to "+(version||"the latest release")+" completed in the existing Vercel project.":action==="redeploy"?"Published Base "+(latestBase||"release")+" redeployed in the existing Vercel project.":"OrbitFS "+actionLabel.toLowerCase()+" completed.");
        pollCount.current=0;
        await load();
        return;
      }
      setMsg(apiError(j,actionLabel+" failed."));
      if(j.operationId||j.code==="OPERATION_IN_PROGRESS"){pollCount.current=0;await load(true)}
    }catch(error:any){
      setMsg(error?.message||"Deployment request interrupted. Refresh status before retrying.");
      await load(true);
    }finally{
      setBusy("");
    }
  }
  async function forceReinstallBase(confirmed=false){
    if(!install)return;
    if(activeOperation){setMsg(label(activeOperation.action)+" is already "+label(activeOperation.state)+". Wait for the active Base operation to finish before forcing a reinstall.");return}
    const channel=String(install.release_channel||selectedChannel||"stable");
    if(!confirmed){askConfirm({title:"Force reinstall OrbitFS Base?",description:"This deletes only the current Base Vercel project and releases its licence activation. Supabase, database, storage, installation ID and linked runtime services are preserved. The flow then pauses so you can rotate the licence key before continuing.",confirmLabel:"Force reinstall",danger:true},()=>void forceReinstallBase(true));return}
    setBusy("force-base-reinstall");
    try{
      const r=await fetch(`/api/orbitfs/installations/${install.id}/force-reinstall-base`,{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:"{}"});
      const j=await r.json().catch(()=>({}));
      if(!r.ok)throw new Error(apiError(j,"Force Base reinstall failed."));
      const version=String(j?.targetRelease?.version||"published");
      setViewedPrimaryStage(2);
      setCurrentStep(4);
      setMsg(j.message||("Base "+version+" was removed and the licence was released. Rotate your licence key, then continue the reinstall here. Enter the new key inside the deployed Base after it is live."));
      pollCount.current=0;
      await load();
    }catch(e:any){setMsg(e?.message||"Force Base reinstall failed.")}
    finally{setBusy("")}
  }

  async function sync(auto=false){if(!install)return;const r=await fetch(`/api/orbitfs/installations/${install.id}/status`,{headers:await authHeaders(),cache:"no-store"}),j=await r.json().catch(()=>({}));if(!r.ok){if(!auto)setMsg(apiError(j,"Could not refresh Panel status."));return}const updated=j.installation;if(updated){setD((current:any)=>current?({...current,installations:(current.installations||[]).map((x:any)=>x.id===updated.id?updated:x)}):current);setLiveCheckedAt(new Date().toISOString())}if(updated&&!workingStates.has(String(updated.state))&&!auto)await load()}
  async function refreshLiveBase(){
    if(!install?.id)return;
    try{
      const r=await fetch(`/api/orbitfs/installations/${install.id}/status`,{headers:await authHeaders(),cache:"no-store"});
      const j=await r.json().catch(()=>({}));
      if(r.ok&&j.installation){
        const updated=j.installation;
        setD((current:any)=>current?({...current,installations:(current.installations||[]).map((x:any)=>x.id===updated.id?updated:x)}):current);
        const terminal=!workingStates.has(String(updated.state||""));
        if(terminal||pollCount.current%6===0)await load(true);
      }
    }finally{
      setLiveCheckedAt(new Date().toISOString());
    }
  }
  async function repairPublicUrl(){if(!install)return;setBusy("public-url-repair");try{const r=await fetch(`/api/orbitfs/installations/${install.id}/status`,{method:"POST",headers:await authHeaders(),cache:"no-store"}),j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(apiError(j,"Could not repair public Panel access."));await load();setMsg(j.installation?.health_status==="healthy"?"Public Panel URL repaired and verified.":"Production domain refreshed, but public health is unverified. Check the Vercel project protection settings and Panel health.")}catch(e:any){setMsg(e?.message||"Public URL repair failed.")}finally{setBusy("")}}
  async function loadBaseDomain(){
    if(!install?.id)return null;
    const requestedRevision=baseDomainEditRevision.current;
    setBusy("base-domain-refresh");
    try{
      const r=await fetch(`/api/orbitfs/installations/${install.id}/domain`,{headers:await authHeaders(),cache:"no-store"}),j=await r.json().catch(()=>({}));
      if(!r.ok)throw new Error(apiError(j,"Could not load Base domain settings."));
      const state=j.domain||null;
      setBaseDomainState(state);
      if(baseDomainEditRevision.current===requestedRevision){
        setBaseDomainMode(state?.mode==="custom"?"custom":state?.mode==="vercel"?"vercel":"generated");
        setBaseDomain(String(state?.domainName||""));
        setBaseDomainAvailability(null);
        setBaseDomainDns(j.dns||null);
      }
      return state;
    }catch(e:any){setMsg(e?.message||"Could not load Base domain settings.");return null}
    finally{setBusy("")}
  }
  function toggleBaseDomain(){
    if(showBaseDomain){setShowBaseDomain(false);return}
    setShowBaseDomain(true);
    const saved=install?.metadata?.baseDomain;
    const live=String(install?.production_url||"").replace(/^https?:\/\//,"").replace(/\/$/,"");
    const generated=`${String(install?.vercel_project_name||"").trim().toLowerCase()}.vercel.app`;
    const initialMode=saved?.mode==="custom"?"custom":saved?.mode==="vercel"?"vercel":saved?.mode==="generated"?"generated":live&&live!==generated?(live.endsWith(".vercel.app")?"vercel":"custom"):"generated";
    setBaseDomainMode(initialMode);
    setBaseDomain(String(saved?.domainName||(initialMode==="generated"?"":live)||""));
    setBaseDomainAvailability(null);
    setBaseDomainDns(null);
    void loadBaseDomain();
  }
  async function checkBaseDomainAvailability(){
    if(!install?.id||!baseDomain.trim())return null;
    setBusy("base-domain-check");
    try{
      const r=await fetch(`/api/orbitfs/installations/${install.id}/domain`,{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({action:"check",domain:baseDomain})}),j=await r.json().catch(()=>({}));
      if(!r.ok)throw new Error(apiError(j,"Could not check that Vercel address."));
      setBaseDomainAvailability(j.availability||null);
      // Preserve exactly what the customer typed; normalization belongs to the API.
      return j.availability||null;
    }catch(e:any){setBaseDomainAvailability(null);setMsg(e?.message||"Could not check that Vercel address.");return null}
    finally{setBusy("")}
  }
  async function inspectBaseDomainDns(){
    if(!install?.id||!baseDomain.trim())return null;
    setBusy("base-domain-dns");
    try{
      const r=await fetch(`/api/orbitfs/installations/${install.id}/domain`,{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({action:"dns",domain:baseDomain})}),j=await r.json().catch(()=>({}));
      if(!r.ok)throw new Error(apiError(j,"Could not load DNS requirements for this custom domain."));
      setBaseDomainDns(j.dns||null);
      return j.dns||null;
    }catch(e:any){
      setBaseDomainDns(null);
      setMsg(e?.message||"Could not load DNS requirements for this custom domain.");
      return null;
    }finally{setBusy("")}
  }
  async function verifyBaseDomain(){
    if(!install?.id||!baseDomain.trim())return null;
    setBusy("base-domain-verify");
    try{
      const r=await fetch(`/api/orbitfs/installations/${install.id}/domain`,{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({action:"verify",domain:baseDomain})}),j=await r.json().catch(()=>({}));
      if(!r.ok){
        if(j.dns)setBaseDomainDns(j.dns);
        throw new Error(apiError(j,"Vercel could not verify this custom domain yet."));
      }
      if(j.installation)setD((current:any)=>current?({...current,installations:(current.installations||[]).map((x:any)=>x.id===j.installation.id?j.installation:x)}):current);
      const state=j.domain||null;
      setBaseDomainState(state);
      setBaseDomain(String(state?.domainName||baseDomain));
      setBaseDomainDns(j.dns||null);
      if(state?.verified===true&&j.dns?.configured===true)setMsg(`Custom domain ${state.domainName} is verified by Vercel and is now the active Base Panel address.`);
      else if(j.verification?.verified===true)setMsg(`Vercel verified ownership of ${state?.domainName||baseDomain}, but DNS routing is still incomplete. Apply the required DNS records, then verify again.`);
      else setMsg(`Vercel verification for ${state?.domainName||baseDomain} is still pending.`);
      return state;
    }catch(e:any){
      setMsg(e?.message||"Vercel could not verify this custom domain yet.");
      return null;
    }finally{setBusy("")}
  }
  async function saveBaseDomain(){
    if(!install?.id)return;
    if(baseDomainMode!=="generated"&&!baseDomain.trim()){setMsg("Enter the Base domain you want to use.");return}
    if(baseDomainMode==="vercel"){
      const normalized=baseDomain.trim().toLowerCase().replace(/^https?:\/\//,"").replace(/\/$/,"");
      const checked=String(baseDomainAvailability?.domain||"").toLowerCase();
      const matches=checked===normalized||checked===`${normalized}.vercel.app`||normalized===`${checked}.vercel.app`;
      const availability=matches&&baseDomainAvailability?baseDomainAvailability:await checkBaseDomainAvailability();
      if(!availability)return;
      if(availability.available===false){setMsg(`${availability.domain||baseDomain} is already in use on Vercel or cannot be assigned by this account.`);return}
      // An unknown availability result is not a rejection: the save endpoint attempts
      // real Vercel assignment, verifies the deployment binding, then records authority.
    }
    setBusy("base-domain-save");
    try{
      const r=await fetch(`/api/orbitfs/installations/${install.id}/domain`,{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({action:"save",mode:baseDomainMode,domain:baseDomainMode==="generated"?null:baseDomain})}),j=await r.json().catch(()=>({}));
      if(!r.ok)throw new Error(apiError(j,"Could not update the Base domain."));
      if(j.installation)setD((current:any)=>current?({...current,installations:(current.installations||[]).map((x:any)=>x.id===j.installation.id?j.installation:x)}):current);
      const state=j.domain||null;
      setBaseDomainState(state);
      if(state?.mode!==baseDomainMode||(baseDomainMode!=="generated"&&String(state?.domainName||"").toLowerCase()!==String(baseDomain.trim()).toLowerCase().replace(/^https?:\/\//,"").replace(/\/$/,"").replace(/^(?!.*\.vercel\.app$)(.+)$/,(value)=>baseDomainMode==="vercel"?`${value}.vercel.app`:value))){
        throw new Error("The domain authority did not retain the requested address. The entered value has been preserved; retry after checking the domain assignment.");
      }
      setBaseDomainAvailability(j.availability||null);
      setBaseDomainDns(j.dns||null);
      setMsg(state?.mode==="custom"&&state?.verified===false?`Custom domain ${state.domainName} is attached. Complete Vercel DNS verification; OrbitFS keeps the generated address active until verification succeeds.`:`Base Panel address updated to ${state?.effectiveUrl||state?.domainName||state?.generatedDomain||"the generated Vercel domain"}.`);
    }catch(e:any){setMsg(e?.message||"Could not update the Base domain.")}
    finally{setBusy("")}
  }

  async function lifecyclePlanFor(action:"undeploy"|"uninstall"){if(!install)return;setBusy("lifecycle-plan");try{const options=action==="uninstall"?uninstallOptions:{removeDatabase:false,removeStorage:false,releaseLicense:false};const r=await fetch(`/api/orbitfs/installations/${install.id}/lifecycle`,{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({action:"plan",mode:action,...options})}),j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(apiError(j,"Could not create lifecycle plan."));setLifecyclePlan(j);return j}catch(e:any){setMsg(e?.message||"Could not create lifecycle plan.");return null}finally{setBusy("")}}
  async function executeLifecycle(action:"undeploy"|"uninstall",plannedOverride:any=null,confirmed=false){if(!install)return;const planned=plannedOverride||await lifecyclePlanFor(action);if(!planned)return;const destructive=action==="uninstall"&&[uninstallOptions.removeDatabase&&"OrbitFS database objects",uninstallOptions.removeStorage&&"OrbitFS storage bucket",uninstallOptions.releaseLicense&&"licence installation binding"].filter(Boolean);const summary=action==="undeploy"?"The deployed OrbitFS runtime will be removed. Database, storage, licence binding and installation ID are preserved.":`This removes the running OrbitFS resources.${destructive&&destructive.length?` It will also permanently remove: ${destructive.join(", ")}.`:" Database, storage and licence binding will be preserved."} The Supabase project itself is never deleted.`;if(!confirmed){askConfirm({title:action==="undeploy"?"Undeploy OrbitFS?":"Uninstall OrbitFS?",description:summary,confirmLabel:action==="undeploy"?"Undeploy":"Uninstall",danger:true},()=>void executeLifecycle(action,planned,true));return}setBusy(action);try{const r=await fetch(`/api/orbitfs/installations/${install.id}/lifecycle`,{method:"POST",headers:{...(await authHeaders()),"content-type":"application/json"},body:JSON.stringify({action,jobId:planned?.job?.id,...(action==="uninstall"?uninstallOptions:{})})}),j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(apiError(j,`${action} failed.`));setLifecyclePlan(j);await trackCustomerActivity(action==="undeploy"?"orbitfs.installation.undeploy":"orbitfs.installation.uninstall",{entityType:"license",entityId:binding?.id,detail:{installation_id:install.installation_id,job_id:j?.job?.id,options:action==="uninstall"?uninstallOptions:{}}});setMsg(action==="undeploy"?"OrbitFS undeployed. Database, storage, licence and installation ID were preserved.":"OrbitFS uninstall completed with the selected cleanup options.");await load()}catch(e:any){setMsg(e?.message||`${action} failed.`)}finally{setBusy("")}}

  if(loading)return <main className="portalOverviewV2 orbitfsBaseV3"><section className="panel"><b>{msg||"Loading My OrbitFS…"}</b>{msg&&<p className="muted">Loading the rest of your deployment state…</p>}</section></main>;
  if(!d)return <main className="portalOverviewV2 orbitfsBaseV3 orbitZipDeployer"><section className="panel"><h2>My OrbitFS could not load</h2><p className="muted">{msg||"The OrbitFS status service did not return data."}</p><button onClick={()=>void load()}>Retry</button></section></main>;

  const primaryFlow=[
    {
      n:1,title:"Supabase",ready:databaseReady,
      detail:!supabaseConnectionReady?"Connect Supabase":databaseReady?`Database ready · schema ${install?.schema_version||"ready"}`:supabaseReady?"Initialize database":"Configure database",
      substeps:[
        {id:"1a",title:"Connect Supabase",ready:supabaseConnectionReady},
        {id:"1b",title:"Configure / initialize database",ready:databaseReady}
      ]
    },
    {
      n:2,title:"Vercel & Base",ready:deploymentReady,
      detail:deploymentReady?`Base ${install?.release_version||"deployed"}`:!vercelApiReady?"Connect Vercel":reviewReady?"Configure / install Base":"Complete Base configuration",
      substeps:[
        {id:"2a",title:"Connect Vercel",ready:vercelApiReady},
        {id:"2d",title:"Configure / install Base",ready:deploymentReady}
      ]
    },
    {
      n:3,title:"Validation",ready:validationReady,
      detail:validationReady?"Deployment validated":deploymentReady?(install?.health_status==="degraded"?"Health check degraded":"Validate deployment"):"Waiting for Base install",
      substeps:[
        {id:"3a",title:"Validate runtime health",ready:String(install?.health_status||"")==="healthy"},
        {id:"3b",title:"Validate database & storage",ready:databaseReady},
        {id:"3d",title:"Validate release identity",ready:!!(install?.release_id&&install?.release_sha256&&install?.release_source_commit)},
        {id:"3e",title:"Hand off to control panel",ready:panelReady}
      ]
    }
  ];
  const progressPrimaryNumber=primaryFlow.find(stage=>!stage.ready)?.n||3;
  const activePrimaryNumber=viewedPrimaryStage||progressPrimaryNumber;
  const activePrimary=primaryFlow.find(stage=>stage.n===activePrimaryNumber)||primaryFlow[2];
  const activePrimarySubstep=activePrimary.substeps.find(step=>!step.ready)?.id||activePrimary.substeps[activePrimary.substeps.length-1]?.id;

  function navigatePrimaryStage(stage:number){
    setSiteStep(stage===1?(!supabaseConnectionReady?1:!databaseReady?2:3):stage===2?!vercelApiReady?1:!releaseReady?3:!configurationReady?4:5:5);
    setViewedPrimaryStage(stage);
    if(stage===1){setCurrentStep(!supabaseConnectionReady?1:2);return}
    if(stage===2){setCurrentStep(!vercelApiReady?3:4);return}
    setCurrentStep(6);
  }

  function navigateSubstep(id:string){
    setSiteStep(id==="1a"||id==="2a"?1:id==="1b"?(!supabaseReady?2:4):id==="2d"?(!releaseReady?3:!configurationReady?4:5):5);
    const stage=Number(id.split("")[0]||1);
    setViewedPrimaryStage(stage);
    if(id==="1a"){setCurrentStep(1);return}
    if(id==="1b"){setCurrentStep(2);return}
    if(id==="2a"){setCurrentStep(3);return}
    if(stage===2){setCurrentStep(4);return}
    setCurrentStep(6);
  }


  // Real operation state only: never infer a fake completion percentage.
  const progressOperation=activeOperation||latestOperation;
  const progressPending=Boolean(activeOperation||deploymentRequestActive||working);
  const progressState=String(progressOperation?.state||install?.state||"waiting").toLowerCase();
  const progressFailed=progressState==="failed";
  const progressComplete=!progressPending&&["completed","ready","success","succeeded"].includes(progressState);
  const progressActivity=events.slice(0,8);
  const liveProgress=<section className="orbitLiveConsole" aria-label="Live deployment progression" aria-live="polite">
    <div className="orbitLiveConsoleHeading">
      <div><p className="eyebrow">LIVE OPERATIONS</p><h3>{progressOperation?label(progressOperation.action)+" · "+label(progressState):deploymentRequestActive?"Sending Base request":"Deployment monitoring"}</h3>
        <p>{progressFailed?"The last operation failed. The recorded error is shown below.":progressPending?"Checking the actual deployment record and activity; this view updates while the operation runs.":progressComplete?"The latest recorded operation completed.":"No active Base operation."}</p></div>
      <span className={"state "+(progressFailed?"waiting":progressPending?"current":progressComplete?"ready":"waiting")}>{progressFailed?"FAILED":progressPending?"LIVE":progressComplete?"COMPLETE":"IDLE"}</span>
    </div>
    <div className={"orbitLiveTrack "+(progressPending?"running":progressFailed?"failed":progressComplete?"complete":"idle")} role="progressbar" aria-label="Deployment operation" aria-valuetext={progressPending?"In progress, percentage not reported":progressFailed?"Failed":progressComplete?"Complete":"Waiting"}><span/></div>
    <div className="orbitLiveMeta"><span>Stage: <b>{label(progressState)}</b></span><span>{progressOperation?.heartbeat_at?"Updated "+new Date(progressOperation.heartbeat_at).toLocaleTimeString():liveCheckedAt?"Checked "+new Date(liveCheckedAt).toLocaleTimeString():"Awaiting first check"}</span></div>
    {progressOperation?.error_detail&&<p className="orbitLiveError" role="alert">{progressOperation.error_code?progressOperation.error_code+": ":""}{progressOperation.error_detail}</p>}
    <div className="orbitLiveActivity"><b>Recorded activity</b>{progressActivity.length?progressActivity.map((event:any)=><div className="orbitLiveActivityRow" key={event.id}><span>{label(event.event_type||event.status)}</span><small>{event.message||event.status||"Event recorded"} · {event.created_at?new Date(event.created_at).toLocaleTimeString():"Time unavailable"}</small></div>):<p>No events recorded yet. The status above is sourced from the installation operation.</p>}</div>
    {install?.id&&<button className="secondary" type="button" disabled={busy!==""} onClick={()=>void refreshLiveBase()}>Refresh progress</button>}
  </section>;
  const deploymentNeedsAttention=!activeOperation&&(String(install?.state||"").toLowerCase()==="failed"||latestOperation?.state==="failed");
  const canRetryInitialDeployment=Boolean(install?.database_initialized_at&&install?.release_id&&install?.release_version&&infrastructureReady&&!pendingBaseForceReinstall&&!activeOperation&&!working&&!deploymentUnavailable&&busy===""&&deploymentNeedsAttention);
  const vercelCreateDenied=/VERCEL_PROJECT_CREATE_FORBIDDEN|You don't have permission to create the project|Vercel API 403:.*\"action\":\"create\"/.test([msg,latestOperation?.error_detail,latestOperation?.error_code,vercelSavedConnection?.last_error].filter(Boolean).join(" "));

  // Presentation-only step changes; existing deployment APIs stay authoritative.
  const connectionsReady=supabaseConnectionReady&&vercelApiReady;
  const configDatabaseReady=databaseReady&&selectedReleaseMatchesInstalled;
  const releaseReady=Boolean(selectedRelease?.id&&(releaseConfirmed||configDatabaseReady));
  const configurationReady=configDatabaseReady&&vercelApiReady;
  const journey=[
    {id:1,title:"Connections",text:"Connect Supabase and Vercel.",done:connectionsReady},
    {id:2,title:"Database",text:"Choose the Supabase project.",done:supabaseReady},
    {id:3,title:"Base release",text:"Choose the approved Base release for this installation.",done:releaseReady},
    {id:4,title:"Database setup",text:"Initialize the selected Base schema in the customer database.",done:configurationReady},
    {id:5,title:"Live Progress",text:"Deploy OrbitFS Base and follow the actual installation progress.",done:panelReady}
  ];
  const journeyCurrent=pendingBaseForceReinstall?4:journey.find(x=>!x.done)?.id||5;
  const activeSiteStep=siteStep??journeyCurrent;
  const websiteState=deploymentNeedsAttention?"orbitSiteAttention":activeOperation?"orbitSiteProgress":panelReady?"orbitSiteControl":activeSiteStep===5?"orbitSiteReview":"orbitSiteDeployer";
  function openSiteStep(n:number){
    if(n>=1&&n<=5){setSiteStep(n);setMsg("");window.requestAnimationFrame(()=>document.querySelector(".orbitV5FlowCards")?.scrollIntoView({behavior:"smooth",block:"start"}));}
  }

  return <main className={"portalOverviewV2 orbitfsBaseV3 orbitZipDeployer orbitBase2026 orbitBasePages "+websiteState+" "+(panelReady?"orbitZipDeployed":"orbitZipInstalling")} aria-label="OrbitFS Base Deployment">

    {panelReady&&install&&<header className="ob26Header" id="orbit-control-overview">
      <div className="ob26HeaderMain">
        <div>
          <span className="ob26Kicker">MY ORBITFS · BASE MANAGEMENT</span>
          <h1>Base deployment</h1>
          <p>Manage your installed Base release, live runtime, provider connections and recovery. Updates require explicit confirmation and License Manager authorization.</p>
        </div>
        <div className="ob26HeaderActions">
          <span className={"state "+(validationReady?"ready":activeOperation?"current":"waiting")}>{validationReady?"RUNTIME HEALTHY":activeOperation?"OPERATION RUNNING":String(install.health_status||"NOT VERIFIED").toUpperCase()}</span>
          <button type="button" disabled={busy!==""} onClick={()=>void sync(false)}>{busy==="sync"?"Checking…":"Refresh status"}</button>
          {install.production_url&&<a className="buttonlink ob26Primary" href={install.production_url} rel="noreferrer" target="_blank">Open Base ↗</a>}
        </div>
      </div>
      <details className="ob26Summary">
        <summary><span>System summary</span><small>Installed version, latest published Base, Supabase and Vercel</small><span aria-hidden="true">▾</span></summary>
        <div className="ob26Snapshot">
        <div className="ob26Metric"><small>Installed Base</small><strong>v{install.release_version||"Unknown"}</strong><span>{install.release_channel||selectedChannel} channel</span></div>
        <div className="ob26Metric"><small>Latest published</small><strong>{latestBase?"v"+latestBase:"Not verified"}</strong><span>{baseUpdateAvailable?"Update available":sameVersionBaseRevisionAvailable?"Repackaged release available":"Check release catalog"}</span></div>
        <div className="ob26Metric"><small>Supabase</small><strong>{install.supabase_project_name||install.supabase_project_ref||"Not selected"}</strong><span>{supabaseConnectionReady?"Linked account · verification available":"Connection needs attention"}</span></div>
        <div className="ob26Metric"><small>Vercel</small><strong>{install.vercel_project_name||"Not selected"}</strong><span>{vercelApiReady?"API connection saved":"Connection needs attention"}</span></div>
        </div>
      </details>
    </header>}
    {panelReady&&<nav className="ob26Nav ob26TopNav" aria-label="Base management pages">
      {baseNav.map(({key,label})=>embedded?<button type="button" key={key} onClick={()=>setEmbeddedSection(key)} aria-current={selectedSection===key?"page":undefined} className={selectedSection===key?"active":""}>{label}</button>:<Link key={key} href={key==="overview"?"/portal/orbitfs/base":`/portal/orbitfs/base/${key}`} aria-current={selectedSection===key?"page":undefined} className={selectedSection===key?"active":""}>{label}</Link>)}
    </nav>}
    {deploymentRequestActive&&<div className="orbitUpdateBusy" role="status" aria-live="polite">
      <span className="orbitUpdateBusySpinner" aria-hidden="true"/>
      <div><strong>{busy==="base_update"?"Applying authorised Base update":busy==="redeploy"?"Redeploying current Base":busy==="rollback"?"Rolling back Base":"Starting Base deployment"}</strong>
      <p>Request sent to the customer deployer. Keep this page open; current operation status and recorded activity will appear below.</p></div>
    </div>}
    {!panelReady&&<header className="orbitV5Hero">
      <div><p className="eyebrow">DEPLOYMENT CENTER</p>
        <h1>{deploymentNeedsAttention?"Deployment needs attention":activeOperation?"Deployment progress":activeSiteStep===5?"Review deployment":"Base Deployment"}</h1>
        <p className="orbitV5Lead">{deploymentNeedsAttention?"A deployment step needs attention. Review the recorded error and continue from the relevant stage.":activeOperation?"Your Base deployment is running. Progress and recent activity below use your actual deployment records.":activeSiteStep===5?"Confirm the selected Base release and customer infrastructure before deploying.":"Connect your customer-owned infrastructure, select an approved Base release and deploy OrbitFS Base."}</p>
        <p className="orbitV5Note">Required order: connect providers → choose the customer database → select the approved Base release → deploy Base.</p>
      </div>
      <div className="orbitV5HeroState"><span className={"state "+(deploymentNeedsAttention?"waiting":activeOperation?"current":binding?"ready":"waiting")}>{deploymentNeedsAttention?"ATTENTION":activeOperation?"IN PROGRESS":binding?"ENTITLEMENT ATTACHED":"LICENCE REQUIRED"}</span>{install?.installation_id&&<small>Installation {String(install.installation_id).slice(0,13)}…</small>}</div>
    </header>}
    {!panelReady&&!install&&binding&&<section className="orbitV5Start">
      <span className="orbitV5StartGlyph" aria-hidden="true">↗</span>
      <div><p className="eyebrow">READY TO DEPLOY</p><h2>Start Base deployment</h2><p>Prepare the customer-owned Supabase and Vercel infrastructure, then deploy an approved OrbitFS Base release.</p></div>
      <div className="orbitV5StartControls"><button className="orbitHeroAction" disabled={providerSetupUnavailable||busy!==""} onClick={()=>void start()}>{busy==="start"?"Starting…":"Begin Deployment →"}</button><small>Customer-owned infrastructure · Manual deployment</small></div>
    </section>}
    {deploymentUnavailable&&<section className="panel orbitAuthorityNotice orbitBaseAuthorityNotice"><div className="panelTitle"><div><p className="eyebrow">{settings.maintenance_mode?"MAINTENANCE":"LICENSE MANAGER CONTROL"}</p><h2>{settings.maintenance_mode?"OrbitFS deployment maintenance is active":"Base deployment is restricted"}</h2><p className="muted">{authorityNotice} Published Base release checks remain read-only and available when License Manager release authority is online; this restriction applies to deployment execution, not checking for updates.</p></div><span className="state waiting">{settings.maintenance_mode?"MAINTENANCE":"BLOCKED"}</span></div></section>}
    {msg&&<p className="inlineStatus orbitInstallerMessage" role="status">{msg}</p>}
    {vercelCreateDenied&&!panelReady&&<section className="panel orbitV5Failure" role="alert">
      <div><p className="eyebrow">VERCEL ACCOUNT PERMISSIONS</p><h2>Vercel cannot create the Base project</h2>
        <p>The selected Vercel account/team can be connected for project listing without having permission to create new projects. Choose the account/team with project creation rights and supply a Full Account Access token scoped to that account. The Base database is already initialized and should not be reset.</p>
      </div><div className="orbitV5FailureActions"><button type="button" onClick={()=>openSiteStep(1)}>Fix Vercel connection →</button><a className="buttonlink secondary" href="https://vercel.com/account/tokens" target="_blank" rel="noreferrer">Vercel access tokens ↗</a></div>
    </section>}
    {deploymentNeedsAttention&&!activeOperation&&!panelReady&&<section className="panel orbitV5Failure">
      <div><p className="eyebrow">DEPLOYMENT NEEDS ATTENTION</p><h2>{latestOperation?.error_code?"Deployment error · "+latestOperation.error_code:"Your Base deployment needs attention"}</h2>
        <p>{latestOperation?.error_detail||"The recorded deployment or installation state shows a failed step. Review the affected configuration and retry only when prerequisites are ready."}</p>
        <small>Last recorded action: {latestOperation?label(latestOperation.action):label(install?.state)}{latestOperation?.created_at?" · "+new Date(latestOperation.created_at).toLocaleString():""}</small>
      </div>
      <div className="orbitV5FailureActions">
        {canRetryInitialDeployment&&<button type="button" onClick={()=>void deploy("deploy",String(install.release_version),String(install.release_id))}>Retry Base deployment</button>}
        <button className="secondary" type="button" onClick={()=>openSiteStep(!connectionsReady?1:!databaseReady?2:!releaseReady?3:!configurationReady?4:5)}>Review required step</button>
        <button className="secondary" type="button" disabled={busy!==""} onClick={()=>void load()}>Refresh status</button>
        <Link className="buttonlink secondary" href="/portal/support">Contact support ↗</Link>
      </div>
    </section>}
    {pendingBaseForceReinstall&&<section className="panel orbitAuthorityNotice orbitBaseAuthorityNotice orbitBaseReinstallNotice">
      <div className="panelTitle"><div><p className="eyebrow">BASE FORCE REINSTALL</p><h2>{baseReinstallDeploymentFailed?"Base reinstall needs another deployment attempt":"Rotate the licence key, then continue"}</h2><p className="muted">Target: published Base {pendingBaseForceReinstall.targetVersion||"current"} · {pendingBaseForceReinstall.channel||selectedChannel}. The previous Base project has been removed; Supabase, customer data, storage, installation ID and linked runtime services are preserved.</p></div><span className="state waiting">{baseReinstallDeploymentFailed?"RETRY REQUIRED":"ROTATION REQUIRED"}</span></div>
      <div className="orbitBaseRecoveryActions"><Link className="buttonlink" href="/portal/orbitfs/license">Rotate licence key →</Link><button className="secondary" disabled={busy!==""} onClick={()=>void deploy("deploy")}>{busy==="deploy"?"Checking rotation…":"I rotated the key · Continue reinstall"}</button><span className="muted">{baseReinstallDeploymentFailed?(pendingBaseForceReinstall.lastError||"Retry the Base deployment."):"Billing checks rotation state with License Manager. The raw key is entered only inside the deployed Base."}</span></div>
    </section>}
    {panelReady&&install&&progressPending&&<details className="ob26Monitor" open={Boolean(activeOperation)}>
      <summary><b>{progressFailed?"Last Base operation failed":progressPending?"Base operation in progress":"Last Base operation"}</b><small>{progressFailed?String(progressOperation?.error_code||progressOperation?.error_detail||"Review the failed operation."):progressPending?"Live progress · automatically refreshed":"Expand for recorded activity"}</small><span className={"state "+(progressFailed?"waiting":progressPending?"current":"ready")}>{progressFailed?"FAILED":progressPending?"LIVE":"READY"}</span></summary>
      {liveProgress}
    </details>}

    {binding?<>
      {panelReady&&<section className="ob26MainPanel">

        {selectedSection==="connections"&&<section className="ob26Providers" id="orbit-control-connections" aria-label="Customer infrastructure connections">
          <header className="ob26SectionHead">
            <div><span className="ob26Kicker">CUSTOMER INFRASTRUCTURE</span><h2>Connections & verification</h2><p>Check the credentials currently stored for this installation or replace access without removing your running Base or database.</p></div>
            <span className={"state "+(infrastructureReady?"ready":"waiting")}>{infrastructureReady?"CONNECTIONS SAVED":"ACTION REQUIRED"}</span>
          </header>
          <div className="ob26ProviderGrid">
            <article className="ob26Card">
              <div className="ob26CardHead"><h3>Supabase</h3><span className={"state "+(supabaseConnectionReady?"ready":"waiting")}>{supabaseConnectionReady?"SAVED":"RECONNECT"}</span></div>
              <dl>
                <dt>Account</dt><dd>{supabaseSavedConnection?.provider_account_name||supabaseSavedConnection?.metadata?.provider_account_name||"Not recorded"}</dd>
                <dt>Linked project</dt><dd>{install.supabase_project_name||install.supabase_project_ref||"No project selected"}</dd>
                <dt>API access</dt><dd>{providerChecks.supabase?(providerChecks.supabase.ok?"Verified "+new Date(providerChecks.supabase.checkedAt).toLocaleString():"Failed verification"):"Not tested this session"}</dd>
              </dl>
              {providerChecks.supabase&&<p role="status" className={"ob26Verified "+(providerChecks.supabase.ok?"":"error")}>{providerChecks.supabase.message}</p>}
              {supabaseSavedConnection?.last_error&&!providerChecks.supabase?.ok&&<p className="ob26Verified error">{supabaseSavedConnection.last_error}</p>}
              <div className="ob26Actions">
                <button type="button" disabled={busy!==""||!supabaseConnectionReady} onClick={()=>void verifyProvider("supabase")}>{busy==="verify-supabase"?"Verifying…":"Verify Supabase"}</button>
                <button type="button" disabled={busy!==""||providerSetupUnavailable||!settings.supabase_oauth_enabled} onClick={()=>void connectSupabase()}>{busy==="supabase"?"Connecting…":"Reconnect / edit access"}</button>
              </div>
              <small className="muted">Reconnecting renews OAuth credentials. It does not reset the installation or delete Supabase data. Changing the linked project of an already deployed Base requires a separate migration workflow.</small>
            </article>
            <article className="ob26Card">
              <div className="ob26CardHead"><h3>Vercel</h3><span className={"state "+(vercelApiReady?"ready":"waiting")}>{vercelApiReady?"SAVED":"RECONNECT"}</span></div>
              <dl>
                <dt>Account</dt><dd>{vercelSavedConnection?.provider_account_name||vercelSavedConnection?.metadata?.provider_account_name||"Not recorded"}</dd>
                <dt>Scope</dt><dd>{install.vercel_team_id||vercelConnection?.team_id||"Personal/default"}</dd>
                <dt>Linked project</dt><dd>{install.vercel_project_name||install.vercel_project_id||"No project created"}</dd>
                <dt>API access</dt><dd>{providerChecks.vercel?(providerChecks.vercel.ok?"Verified "+new Date(providerChecks.vercel.checkedAt).toLocaleString():"Failed verification"):"Not tested this session"}</dd>
              </dl>
              {providerChecks.vercel&&<p role="status" className={"ob26Verified "+(providerChecks.vercel.ok?"":"error")}>{providerChecks.vercel.message}</p>}
              {vercelSavedConnection?.last_error&&!providerChecks.vercel?.ok&&<p className="ob26Verified error">{vercelSavedConnection.last_error}</p>}
              <div className="ob26Actions">
                <button type="button" disabled={busy!==""||!vercelApiReady} onClick={()=>void verifyProvider("vercel")}>{busy==="verify-vercel"?"Verifying…":"Verify Vercel"}</button>
                <a className="buttonlink" href={vercelProjectConsoleUrl} rel="noreferrer" target="_blank">Vercel dashboard ↗</a>
              </div>
              <details className="ob26CredentialEdit">
                <summary>Replace token / edit connection</summary>
                <div className="ob26CredentialFields">
                  <p>Replacement access is validated against the Vercel API before storage. Existing installations retain their original Vercel project and team to prevent deploying into the wrong account.</p>
                  <a href="https://vercel.com/account/tokens" target="_blank" rel="noreferrer">Create Vercel access token ↗</a>
                  <label>New Full Account Access token<input type="password" value={vercelToken} onChange={event=>setVercelToken(event.target.value)} autoComplete="off" placeholder="Paste new token"/></label>
                  {!install.vercel_project_id&&<label>Deployment account/team<select value={vercelTeamId} onChange={event=>setVercelTeamId(event.target.value)}><option value="">Personal/default</option>{vercelTeams.map((team:any)=><option key={team.id} value={team.id}>{team.name||team.slug||team.id}</option>)}</select></label>}
                  <button type="button" disabled={busy!==""||!vercelToken.trim()} onClick={()=>void connectVercelToken()}>{busy==="vercel"?"Validating…":"Verify and save replacement token"}</button>
                </div>
              </details>
            </article>
          </div>
        </section>}
        {selectedSection==="overview"&&<div id="orbit-control-instance" className="ob26Instance">
          <div className="ob26InstanceIdentity"><p className="eyebrow">BASE INSTANCE</p><h2>{install.vercel_project_name||"Your OrbitFS Panel"}</h2><div className="orbitZipControlDomain">{install.production_url?<a href={install.production_url} target="_blank" rel="noreferrer">{install.production_url}</a>:<span>Production domain not detected</span>}<small>{liveCheckedAt?`Vercel/domain checked ${new Date(liveCheckedAt).toLocaleTimeString()}`:"Status refreshes every 60 seconds and when you return to this tab."}</small></div></div>
          <div className="ob26InstanceActions"><span className={"state "+(validationReady?"ready":working?"current":"waiting")}>{validationReady?"HEALTHY":working?"IN PROGRESS":String(install.health_status||"UNVERIFIED").toUpperCase()}</span>{install.production_url&&<a className="buttonlink secondary" href={install.production_url} target="_blank" rel="noreferrer">Open Panel ↗</a>}<a className="buttonlink secondary" href={vercelProjectConsoleUrl} target="_blank" rel="noreferrer">Vercel ↗</a><button className="secondary" disabled={busy!==""} onClick={()=>void sync(false)}>{busy?"Please wait…":"Refresh status"}</button></div>
        </div>}
        {selectedSection==="domain"&&<div id="orbit-control-domain" className="panel orbitBaseDomainPanel">
          <div className={"panelTitle orbitBaseDomainHead "+(showBaseDomain?"open":"closed")}>
            <div>
              <p className="eyebrow">DOMAIN & ADDRESS</p>
              <h2 className="orbitBaseDomainTitle">{install.production_url||(`https://${install.vercel_project_name}.vercel.app`)}</h2>
              <p className="muted">Choose the Base Panel address on the existing Vercel project. Configuration checks run when requested; installation status refreshes separately.</p>
            </div>
            <div className="orbitBaseDomainActions">
              <button className="secondary" type="button" disabled={busy!==""} onClick={()=>void loadBaseDomain()}>{busy==="base-domain-refresh"?"Checking…":"Refresh domain"}</button>
              <button className="secondary" type="button" disabled={busy!==""} onClick={toggleBaseDomain}>{showBaseDomain?"Close":"Configure"}</button>
            </div>
          </div>
          {showBaseDomain&&<div className="form orbitBaseDomainForm">
            <label>Address type
              <select value={baseDomainMode} disabled={busy!==""} onChange={e=>{setBaseDomainMode(e.target.value as "generated"|"vercel"|"custom");setBaseDomainAvailability(null);setBaseDomainDns(null);baseDomainEditRevision.current++;if(e.target.value==="generated")setBaseDomain("");}}>
                <option value="generated">Default generated Vercel domain</option>
                <option value="vercel">Custom Vercel address</option>
                <option value="custom">Custom domain</option>
              </select>
            </label>
            {baseDomainMode==="generated"?<div className="listrow"><div><b>https://{install.vercel_project_name}.vercel.app</b><span>Stable generated address for this Base project.</span></div><span className="state ready">AVAILABLE</span></div>:<label>{baseDomainMode==="vercel"?"Custom Vercel address":"Custom domain"}
              <input value={baseDomain} autoComplete="off" placeholder={baseDomainMode==="vercel"?"my-orbitfs.vercel.app":"orbitfs.example.com"} onChange={e=>{baseDomainEditRevision.current++;setBaseDomain(e.target.value);setBaseDomainAvailability(null);setBaseDomainDns(null)}}/>
              <small className="muted">{baseDomainMode==="vercel"?"Enter any valid .vercel.app name, check whether it is free, then save it.":"OrbitFS attaches this domain to the existing Base project. Vercel may require DNS verification before it becomes the active Panel URL."}</small>
            </label>}
            {baseDomainMode==="vercel"&&baseDomainAvailability&&<p className="inlineStatus"><b>{baseDomainAvailability.available===true?"Attached":baseDomainAvailability.available===false?"Unavailable":"Not yet assigned"}:</b> {baseDomainAvailability.domain}{baseDomainAvailability.available===true?" is already attached to this Base deployment.":baseDomainAvailability.available===false?" is already in use on Vercel or cannot be assigned by this account.":" will be checked by Vercel when you select Save address."}</p>}
            {baseDomainState?.mode==="custom"&&baseDomainState?.verified===false&&<p className="inlineStatus">Custom domain <b>{baseDomainState.domainName}</b> is attached but still needs Vercel verification. Add the DNS records below, then choose <b>Verify with Vercel</b>. The generated Vercel address remains active until verification succeeds.</p>}
            {baseDomainState?.mode==="custom"&&baseDomainState?.verified===true&&<p className="inlineStatus"><b>Verified:</b> Vercel has accepted {baseDomainState.domainName} and OrbitFS is using it as the active Base Panel address.</p>}
            {baseDomainMode==="custom"&&<div className="panel orbitBaseDnsPanel">
              <div className="panelTitle orbitBaseDnsHead">
                <div><p className="eyebrow">DNS REQUIREMENTS</p><h3 className="orbitBaseDnsTitle">Custom domain DNS</h3><p className="muted">Exact DNS values are requested from Vercel for this hostname. Add them at the DNS provider that currently hosts the domain, then use Verify with Vercel. OrbitFS keeps the generated address active until Vercel confirms both ownership and routing.</p></div>
                {baseDomainDns&&<span className={"state "+(baseDomainDns.configured?"ready":"waiting")}>{baseDomainDns.configured?"CONFIGURED":"ACTION REQUIRED"}</span>}
              </div>
              {baseDomainDns?.configError&&<p className="inlineStatus">Vercel DNS configuration check: {baseDomainDns.configError}</p>}
              {baseDomainDns?.records?.length?<div className="orbitBaseDnsRecords">
                {baseDomainDns.records.map((record:any,index:number)=><div className="listrow" key={String(record.type)+"-"+String(record.name)+"-"+index}><div><b>{String(record.type||"DNS").toUpperCase()} · {record.name}</b><span className="orbitBaseBreakAll">{record.value}</span>{record.reason&&<small className="muted">{record.reason}</small>}</div><span>{record.purpose==="ownership"?"VERIFY":"ROUTE"}</span></div>)}
                {baseDomainDns.nameservers?.length>0&&<div className="listrow"><div><b>Nameservers</b><span className="orbitBaseBreakAll">{baseDomainDns.nameservers.join(" · ")}</span></div><span>OPTION</span></div>}
              </div>:<p className="inlineStatus">{baseDomainDns?.configError?"Vercel did not return exact DNS records yet. "+baseDomainDns.configError:"Enter the custom hostname, then choose Check DNS. Once the domain is attached, Vercel ownership-verification TXT records will also appear here when required."}</p>}
            </div>}
            <div className="controllerActions">
              {baseDomainMode==="vercel"&&<button className="secondary" type="button" disabled={busy!==""||!baseDomain.trim()} onClick={()=>void checkBaseDomainAvailability()}>{busy==="base-domain-check"?"Checking…":"Check availability"}</button>}
              {baseDomainMode==="custom"&&<button className="secondary" type="button" disabled={busy!==""||!baseDomain.trim()} onClick={()=>void inspectBaseDomainDns()}>{busy==="base-domain-dns"?"Checking DNS…":"Check DNS"}</button>}
              {baseDomainMode==="custom"&&<button type="button" disabled={busy!==""||!baseDomain.trim()||baseDomainState?.mode!=="custom"||String(baseDomainState?.domainName||"").toLowerCase()!==baseDomain.trim().toLowerCase().replace(/^https?:\/\//,"").replace(/\/$/,"")} onClick={()=>void verifyBaseDomain()}>{busy==="base-domain-verify"?"Verifying with Vercel…":baseDomainState?.verified===true?"Verified with Vercel":"Verify with Vercel"}</button>}
              <button type="button" disabled={busy!==""||(baseDomainMode!=="generated"&&!baseDomain.trim())} onClick={()=>void saveBaseDomain()}>{busy==="base-domain-save"?"Saving…":"Save address"}</button>
              <a className="buttonlink secondary" href={vercelProjectConsoleUrl} target="_blank" rel="noreferrer">Open Vercel ↗</a>
            </div>
          </div>}
        </div>}
        {selectedSection==="updates"&&<>
        <div className="ob26SectionHead"><div><p className="ob26Kicker">BASE RELEASES</p><h2>Base updates</h2><p>Choose an approved published release, verify availability and manually request an update.</p></div></div>
        {releaseRefreshWarning&&<p className="inlineStatus ob26RefreshWarning" role="alert">{releaseRefreshWarning}</p>}
        <div className="orbitZipReleaseWorkspace">
          <div id="orbit-control-release" className="orbitZipReleaseControls">
            <label><span>Release channel</span><select value={selectedChannel} disabled={busy!==""||deploymentUnavailable||!infrastructureReady||Boolean(releaseRefreshWarning)} onChange={e=>void saveReleaseChannel(e.target.value)}>{availableBaseChannels.map((channel:string)=><option key={channel} value={channel}>{channel}</option>)}</select></label>
            <label><span>Available Base release</span><select value={selectedBaseUpdateRelease?.id||""} disabled={busy!==""||!baseUpdateCandidates.length} onChange={e=>setSelectedReleaseId(e.target.value)}><option value="">{d?.releaseCatalogLoading?"Checking published releases…":baseUpdateCandidates.length?"Choose a newer release":sameVersionBaseRevisionAvailable?"Current package revision available":d?.baseReleaseDiscoveryByChannel?.[selectedChannel]?.available!==true?"Release authority unavailable":"No newer Base release"}</option>{baseUpdateCandidates.map((r:any)=><option key={r.id} value={r.id}>v{r.version} · {r.title||"OrbitFS Base"}</option>)}</select></label>
            <button className="secondary orbitZipRefreshButton" disabled={busy!==""} onClick={()=>void refreshReleases()}>{busy==="refresh-releases"?"Refreshing…":"Refresh releases"}</button>
          </div>
          <div className="orbitZipReleaseMeta"><span>{baseUpdateCandidates.length?baseUpdateCandidates.length+" newer Base release"+(baseUpdateCandidates.length===1?"":"s")+" in "+selectedChannel:sameVersionBaseRevisionAvailable?"Current published Base "+latestBase+" has a newer package identity — redeploy required":d?.releaseCatalogLoading?"Checking published Base releases…":d?.baseReleaseDiscoveryByChannel?.[selectedChannel]?.available!==true?"Base release lookup unavailable":"No newer Base release in "+selectedChannel}</span><span>{d?.lastCheckedAt?"Checked "+new Date(d.lastCheckedAt).toLocaleString():"Release status not checked yet"}</span></div>
        </div>

        <div className="ob26LegacyStats">
          <div className="portalStatCard"><span className="portalStatIcon">B</span><div><small>BASE</small><strong>{install.release_version}</strong><span>{selectedChannel} channel</span></div></div>
          <div className="portalStatCard"><span className="portalStatIcon">D</span><div><small>DATABASE</small><strong>{install.schema_version||"ready"}</strong><span>{install.supabase_project_name||install.supabase_project_ref||"Supabase connected"}</span></div></div>
          <div className="portalStatCard"><span className="portalStatIcon">V</span><div><small>VERCEL</small><strong>{install.vercel_project_name||"Connected"}</strong><span>{install.vercel_team_id||"Personal/default"}</span></div></div>
          <div className="portalStatCard"><span className="portalStatIcon">B</span><div><small>BASE RELEASE STATUS</small><strong>{selectedBaseUpdateAvailable?"Base "+selectedBaseUpdateRelease.version:sameVersionBaseRevisionAvailable?"Base "+latestBase+" repackage":"Base "+String(install.release_version||"current")}</strong><span>{selectedBaseUpdateAvailable?"Published in "+selectedChannel:sameVersionBaseRevisionAvailable?"Current published Base package differs from the installed package":"No newer published Base release"}</span></div></div>
        </div>

        <div className="ob26ActionBar">
          <div className="ob26ActionCopy"><small>NEXT ACTION</small><b>{selectedBaseUpdateAvailable&&settings.customer_base_updates_enabled?"Update Base "+install.release_version+" → "+selectedBaseUpdateRelease.version:sameVersionBaseRevisionAvailable&&settings.customer_deploy_enabled?"Redeploy current Base "+latestBase:d?.releaseCatalogLoading?"Checking published Base releases…":d?.baseReleaseDiscoveryByChannel?.[selectedChannel]?.available!==true?"Base release availability unverified":"OrbitFS Base is current"}</b><span>{selectedBaseUpdateAvailable&&settings.customer_base_updates_enabled?"The selected published Base release will update this existing Vercel project after its database migration chain is verified.":sameVersionBaseRevisionAvailable&&settings.customer_deploy_enabled?"License Manager has a newly published package for the same Base version. Redeploy installs the current authoritative package without inventing a second active release.":d?.releaseCatalogLoading?"Your installed Base is available while License Manager loads the Base release catalog.":d?.baseReleaseDiscoveryByChannel?.[selectedChannel]?.available!==true?"License Manager Base release discovery is unavailable. Existing installation status is shown, but new Base releases cannot be confirmed.":"Refresh Base releases at any time to check License Manager for newly published Base versions."}</span></div>
          <div className="ob26ActionControls">
            {selectedBaseUpdateAvailable&&settings.customer_base_updates_enabled?<button className="orbitHeroAction" disabled={busy!==""||deploymentUnavailable||!infrastructureReady||Boolean(releaseRefreshWarning)} onClick={()=>void deploy("base_update",String(selectedBaseUpdateRelease.version),String(selectedBaseUpdateRelease.id))}>{busy==="base_update"?"Updating Base…":"Update Base to "+selectedBaseUpdateRelease.version}</button>:sameVersionBaseRevisionAvailable&&settings.customer_deploy_enabled?<button className="orbitHeroAction" disabled={busy!==""||deploymentUnavailable||!infrastructureReady||Boolean(releaseRefreshWarning)} onClick={()=>void deploy("redeploy")}>{busy==="redeploy"?"Redeploying…":"Redeploy current Base "+latestBase}</button>:<button className="orbitHeroAction" disabled={busy!==""} onClick={()=>void refreshReleases()}>{busy==="refresh-releases"?"Refreshing…":"Check Base releases"}</button>}
            <details className="orbitActionMenu"><summary>More</summary><div>{install.production_url&&<a className="buttonlink secondary" href={install.production_url} target="_blank" rel="noreferrer">Open Panel</a>}<button className="secondary" disabled={busy!==""||deploymentUnavailable||!infrastructureReady||!settings.customer_deploy_enabled} onClick={()=>void deploy("redeploy")}>Redeploy current Base {latestBase||install.release_version}</button><button className="secondary" disabled={busy!==""} onClick={()=>void sync(false)}>Refresh runtime status</button><button className="secondary" disabled={busy!==""} onClick={()=>void repairPublicUrl()}>{busy==="public-url-repair"?"Repairing…":"Repair / rescan public domain"}</button></div></details>
          </div>
        </div>
        {!progressPending&&latestOperation?.state==="failed"&&<section className="panel ob26LastFailure"><div className="panelTitle"><div><p className="eyebrow">LAST BASE ATTEMPT</p><h2>Previous operation failed</h2><p className="muted">{latestOperation?.error_detail||"Check the deployment history for details."}</p></div><Link className="buttonlink secondary" href="/portal/orbitfs/base/history">View history</Link></div></section>}
        </>}
        {selectedSection==="technical"&&<details id="orbit-control-technical" className="orbitZipTechnicalDetails" open>
          <summary><div><p className="eyebrow">TECHNICAL DETAILS</p><b>Infrastructure & installation identity</b></div><span>View details</span></summary>
          <div className="orbitZipControlGrid">
            <div className="panel orbitZipControlSection">
              <div className="panelTitle"><div><p className="eyebrow">INFRASTRUCTURE</p><h2>Customer-owned services</h2></div><span className={"state "+(infrastructureReady?"ready":"waiting")}>{infrastructureReady?"CONNECTED":"CHECK CONNECTIONS"}</span></div>
              <div className="orbitZipControlRows">
                <div><span>Supabase project</span><b>{install.supabase_project_name||install.supabase_project_ref}</b></div>
                <div><span>Database schema</span><b>{install.schema_version||"ready"}</b></div>
                <div><span>Vercel project</span><b>{install.vercel_project_name||install.vercel_project_id||"Connected"}</b></div>
                <div><span>Vercel owner</span><b>{install.vercel_team_id||vercelConnection?.team_id||"Personal/default"}</b></div>
              </div>
            </div>
            <div className="panel orbitZipControlSection">
              <div className="panelTitle"><div><p className="eyebrow">INSTALLATION</p><h2>Authority & identity</h2></div><span className={"state "+(validationReady?"ready":"waiting")}>{validationReady?"HEALTHY":"UNVERIFIED"}</span></div>
              <div className="orbitZipControlRows">
                <div><span>Installation ID</span><b>{install.installation_id}</b></div>
                <div><span>Licence activation</span><b>Managed in Base first-time setup</b></div>
                <div><span>Release ID</span><b>{install.release_id||"Recorded"}</b></div>
                <div><span>Runtime health</span><b>{install.health_status||"unverified"}</b></div>
              </div>
            </div>
          </div>
          <div className="orbitZipReleaseIdentity"><span>Installed release identity</span><b>{install.release_id||"not recorded"}</b><small>Source {install.release_source_commit||"not recorded"} · SHA-256 {install.release_sha256||"not recorded"}</small></div>
        </details>}
        {selectedSection==="recovery"&&<details id="orbit-control-recovery" className="panel orbitZipLifecyclePanel" open>
          <summary><div><p className="eyebrow">LIFECYCLE & RECOVERY</p><b>Deployment controls</b><span>Force reinstall Base, undeploy, reset or uninstall when you need recovery or removal.</span></div><span>Open controls</span></summary>
          <div className="orbitZipLifecycleBody">
            <p className="muted">Force reinstall is Base-only: it removes the current Base Vercel project and releases/unlocks its licence activation. Supabase, database, storage, installation ID and linked runtime services stay in place. Key rotation is required only for this destructive force-reinstall flow; use Retry failed deployment for an ordinary build failure. Enter the replacement key inside Base after deployment.</p>
            <div className="orbitZipLifecycleRows">
              {deploymentNeedsAttention&&!pendingBaseForceReinstall&&<div><div><b>Retry failed deployment</b><span>Retry the initialized Base release using the existing project and database. Activate the licence inside Base after deployment. No key rotation or resource deletion.</span></div><button type="button" className="secondary" disabled={!canRetryInitialDeployment} onClick={()=>void deploy("deploy",String(install.release_version),String(install.release_id))}>Retry deployment</button></div>}
              <div><div><b>Force reinstall published Base</b><span>Delete only the current Base project, release the licence activation, then require a rotated key before the published Base is deployed again.</span></div><button className="orbitZipDangerButton" disabled={busy!==""||deploymentUnavailable||!infrastructureReady||!!pendingBaseForceReinstall} onClick={()=>void forceReinstallBase()}>{busy==="force-base-reinstall"?"Removing Base…":"Force reinstall Base"}</button></div>
              <div><div><b>Undeploy OrbitFS</b><span>Remove the deployed OrbitFS runtime from Vercel while preserving the customer installation.</span></div><button className="secondary" disabled={busy!==""||!install.vercel_project_id} onClick={()=>void executeLifecycle("undeploy")}>{busy==="undeploy"?"Undeploying…":"Undeploy"}</button></div>
              <details>
                <summary><div><b>Uninstall OrbitFS</b><span>Remove the runtime and optionally clean OrbitFS-owned database, storage and licence binding.</span></div><span>Configure →</span></summary>
                <div className="orbitZipUninstallOptions">
                  <label><input type="checkbox" checked={uninstallOptions.removeDatabase} onChange={e=>setUninstallOptions(v=>({...v,removeDatabase:e.target.checked}))}/><span><b>Remove OrbitFS database objects</b><small>Deletes OrbitFS-owned tables and functions. The Supabase project itself is never deleted.</small></span></label>
                  <label><input type="checkbox" checked={uninstallOptions.removeStorage} onChange={e=>setUninstallOptions(v=>({...v,removeStorage:e.target.checked}))}/><span><b>Remove OrbitFS storage</b><small>Empties and removes the OrbitFS storage bucket.</small></span></label>
                  <label><input type="checkbox" checked={uninstallOptions.releaseLicense} onChange={e=>setUninstallOptions(v=>({...v,releaseLicense:e.target.checked}))}/><span><b>Release licence binding</b><small>Terminates this installation activation through License Manager.</small></span></label>
                  <button className="orbitZipDangerButton" disabled={busy!==""} onClick={()=>void executeLifecycle("uninstall")}>{busy==="uninstall"?"Uninstalling…":"Review plan & uninstall"}</button>
                  {lifecyclePlan?.plan&&<p className="muted">Plan: {(lifecyclePlan.plan.steps||[]).map((step:any)=>step.label).join(" → ")}</p>}
                </div>
              </details>
            </div>
          </div>
        </details>}
      </section>}

      {!panelReady&&<section className="orbitV5Flow">
        <div className="orbitV5SectionTitle"><div><p className="eyebrow">DEPLOYMENT FLOW</p><h2>Your installation, step by step.</h2><p>Select a step to review or adjust its settings.</p></div><span>{journey.filter(x=>x.done).length} / 5 complete</span></div>
        <nav className="orbitV5FlowCards" aria-label="Base installation stages">{journey.map(x=><button type="button" key={x.id} disabled={!install} onClick={()=>openSiteStep(x.id)} className={"orbitV5FlowCard "+(x.done?"done":activeSiteStep===x.id?"active":"")} aria-current={activeSiteStep===x.id?"step":undefined}>
          <span className="orbitV5FlowIndex">{x.done?"✓":x.id}</span><span><b>{x.title}</b><small>{x.text}</small></span>
        </button>)}</nav>

      </section>}

      {install&&!panelReady&&<div className="portalOverviewGrid orbitZipWorkspace orbitV5SingleWorkspace">
        <div className="orbitZipCanvasColumn">
<section hidden={activeSiteStep!==1} className="orbitV5Connections">          <details hidden={activeSiteStep!==1} className="panel orbitInstallerWorkspace" open><summary className="panelTitle orbitBaseSummary"><div><p className="eyebrow">SUPABASE CONNECTION</p><h2>Connect Supabase</h2><p className="muted">Connect your Supabase account, then select or create the project for this installation.</p></div><span className={`state ${supabaseConnectionReady?"ready":"waiting"}`}>{supabaseConnectionReady?"CONNECTED":"CONNECT"}</span></summary>{!supabaseConnectionReady?<button disabled={providerSetupUnavailable||!settings.supabase_oauth_enabled||busy==="supabase"} onClick={()=>void connectSupabase()}>{busy==="supabase"?"Connecting…":"Connect my Supabase"}</button>:<><div className="listrow"><div><b>{supabase.provider_account_name||"Customer Supabase account"}</b><span>OAuth connection is saved and verified by the Billing Store.</span></div><span className="state ready">CONNECTED</span></div>{install.supabase_project_ref&&<p className="muted orbitBaseConnectedNote">A project selection is already recorded: <b>{install.supabase_project_name||install.supabase_project_ref}</b>. Review or change it in Step 2 (Database).</p>}<div className="controllerActions"><button className="secondary" disabled={busy!==""} onClick={()=>void resetSupabase()}>Reset / reconnect Supabase</button></div></>}</details>          <details hidden={activeSiteStep!==1} className="panel orbitInstallerWorkspace" open><summary className="panelTitle orbitBaseSummary"><div><p className="eyebrow">VERCEL CONNECTION</p><h2>Connect Vercel</h2><p className="muted">Connect the customer Vercel account. OrbitFS will automate the project and runtime variables it can manage through the Vercel API.</p></div><span className={`state ${vercelApiReady?"ready":"waiting"}`}>{vercelApiReady?"CONNECTED":"CONNECT"}</span></summary>{vercelApiReady?<><div className="listrow"><div><b>{vercelConnection.provider_account_name||"Your Vercel account"}</b><span>Vercel project listing is verified. New project creation requires additional account/team permissions and is checked when deployment starts. Your token stays encrypted.</span></div><span className="state ready">CONNECTED</span></div><div className="form orbitBaseVercelForm"><label>Deployment account/team<select value={vercelTeamId} onChange={e=>setVercelTeamId(e.target.value)}><option value="">Personal/default account</option>{vercelTeams.map((t:any)=><option key={t.id} value={t.id}>{t.name||t.slug||t.id}</option>)}</select></label><button className="secondary" disabled={busy!==""} onClick={()=>void selectVercelTeam()}>{busy==="vercel-team"?"Saving…":"Use selected account"}</button><details><summary>Replace Vercel token without resetting Base</summary><p className="muted">If Vercel rejects project creation, use a Full Account Access token scoped to the selected personal account or team. This updates only the Vercel connection.</p><a className="buttonlink secondary" href="https://vercel.com/account/tokens" target="_blank" rel="noreferrer">Open Vercel Tokens ↗</a><label>New Vercel token<input type="password" autoComplete="off" value={vercelToken} onChange={e=>setVercelToken(e.target.value)} placeholder="Paste token once"/></label><button className="secondary" disabled={busy!==""||!vercelToken.trim()} onClick={()=>void connectVercelToken()}>{busy==="vercel"?"Validating…":"Replace Vercel token"}</button></details><div className="controllerActions"><button className="secondary" disabled={busy!==""} onClick={()=>void resetVercel()}>Reset / reconnect Vercel</button></div></div></>:<div className="form">{vercelSavedConnection?.last_error&&<p className="muted">The previous Vercel connection needs attention: {vercelSavedConnection.last_error}</p>}<p className="muted">For automatic Base project creation, use a Vercel Full Account Access token scoped to the personal account or team where the project will be created. A project-only token or read-only OAuth access will not work.</p><a className="buttonlink secondary" href="https://vercel.com/account/tokens" target="_blank" rel="noreferrer">Open Vercel Tokens ↗</a><label>Deployment account/team{vercelTeams.length>0?<select value={vercelTeamId} onChange={e=>setVercelTeamId(e.target.value)}><option value="">Personal/default account</option>{vercelTeams.map((t:any)=><option key={t.id} value={t.id}>{t.name||t.slug||t.id}</option>)}</select>:<input type="text" value={vercelTeamId} onChange={e=>setVercelTeamId(e.target.value)} placeholder="Optional Vercel Team ID (leave empty for personal)"/>}</label><label>Vercel token<input type="password" autoComplete="off" value={vercelToken} onChange={e=>setVercelToken(e.target.value)} placeholder="Paste token once"/></label><button className="secondary" disabled={providerSetupUnavailable||busy!==""||!vercelToken.trim()} onClick={()=>void connectVercelToken()}>{busy==="vercel"?"Validating…":"Connect Vercel Full Account token"}</button></div>}</details><div className="orbitV5StepActions"><button disabled={!connectionsReady} onClick={()=>openSiteStep(2)}>Continue to database →</button></div></section>

<section hidden={activeSiteStep!==2} className="panel orbitInstallerWorkspace orbitV5DatabaseStep"><div className="panelTitle"><div><p className="eyebrow">STEP 2 · DATABASE</p><h2>Choose your Supabase project</h2><p className="muted">Select or create your database project here. Its Base schema is initialized in Step 4 after release selection.</p></div><span className={"state "+(supabaseReady?"ready":"waiting")}>{supabaseReady?"SELECTED":"REQUIRED"}</span></div>{!supabaseConnectionReady?<button onClick={()=>openSiteStep(1)}>Connect providers in Step 1</button>:<><div className="listrow"><div><b>{supabaseReady?(install.supabase_project_name||install.supabase_project_ref):"No project selected"}</b><span>{supabaseReady?(install.supabase_region||"Supabase")+" · "+install.supabase_project_ref:"Choose your customer-owned project"}</span></div><span className={"state "+(supabaseReady?"ready":"waiting")}>{supabaseReady?"SELECTED":"REQUIRED"}</span></div>{!databaseReady&&<><button className="secondary orbitBaseProjectAction" onClick={()=>void loadSupabase()} disabled={busy==="resources"}>{busy==="resources"?"Loading…":resources?"Refresh projects":supabaseReady?"Review / change project":"Choose project"}</button>{resources&&<div className="form orbitBaseProjectForm">{settings.allow_create_supabase_project&&<><h3>Create a dedicated OrbitFS project</h3><label>Organization<select value={newProject.organizationSlug} onChange={e=>setNewProject({...newProject,organizationSlug:e.target.value})}><option value="">Choose organization</option>{(resources.organizations||[]).map((o:any)=><option key={o.slug||o.id} value={o.slug||o.id}>{o.name}</option>)}</select></label><label>Project name<input value={newProject.name} onChange={e=>setNewProject({...newProject,name:e.target.value})} placeholder="OrbitFS"/></label><label>Region<input value={newProject.region} onChange={e=>setNewProject({...newProject,region:e.target.value})}/></label><button disabled={!newProject.organizationSlug||busy==="create"} onClick={()=>void supabaseAction("create")}>{busy==="create"?"Creating…":"Create in my Supabase"}</button></>}{settings.allow_existing_supabase_project&&<><h3>Use an existing project</h3><label>Project<select value={selectedProject} onChange={e=>setSelectedProject(e.target.value)}><option value="">Choose project</option>{(resources.projects||[]).map((p:any)=><option key={p.id||p.ref} value={p.id||p.ref}>{p.name} · {p.region||"region"}</option>)}</select></label><button disabled={!selectedProject||busy==="select"} onClick={()=>void supabaseAction("select")}>Use selected project</button></>}</div>}</>}{databaseReady&&<p className="inlineStatus">Already initialized: schema {install?.schema_version||"recorded"}.</p>}<div className="orbitV5StepActions"><button disabled={!supabaseReady} onClick={()=>openSiteStep(3)}>Continue to channel & release →</button></div></>}</section>

          <section hidden={activeSiteStep!==3} className="panel orbitInstallerWorkspace orbitV5ReleaseStep">
            <div className="panelTitle"><div><p className="eyebrow">STEP 3 · CHANNEL & RELEASE</p><h2>Select your Base release</h2><p className="muted">Choose the channel and published Base version authorized by License Manager. The database is initialized for that exact release.</p></div><span className={"state "+(releaseReady?"ready":selectedRelease?"current":"waiting")}>{releaseReady?"CONFIRMED":selectedRelease?"REVIEW SELECTION":"WAITING"}</span></div>
            <div className="form">
              <label>Release channel<select value={selectedChannel} disabled={busy!==""||deploymentUnavailable} onChange={e=>{setSelectedReleaseId("");setReleaseConfirmed(false);void saveReleaseChannel(e.target.value);}}>{availableBaseChannels.map((c:string)=><option key={c} value={c}>{c}</option>)}</select></label>
              <label>Published Base version<select value={selectedRelease?.id||""} disabled={busy!==""||!publishedBaseReleases.length} onChange={e=>{setSelectedReleaseId(e.target.value);setReleaseConfirmed(false);}}><option value="">Choose a published Base release</option>{publishedBaseReleases.map((r:any)=><option key={r.id} value={r.id}>v{r.version} · {r.title||"OrbitFS Base"}</option>)}</select></label>
              <button className="secondary" type="button" disabled={busy!==""} onClick={()=>void refreshReleases()}>{busy==="refresh-releases"?"Refreshing…":"Refresh published releases"}</button>
            </div>
            {selectedRelease?<div className="orbitV5ReleaseSelected"><div className="listrow"><div><b>Base v{selectedRelease.version}</b><span>{selectedRelease.channel||selectedChannel} · {selectedRelease.title||"OrbitFS Base"}</span></div><span className="state ready">PUBLISHED</span></div><details><summary>View release changelog</summary><p className="muted orbitBaseReleaseNotes">{selectedRelease.changelog||selectedRelease.notes||"No customer changelog supplied."}</p></details></div>:<p className="inlineStatus">No published Base release is currently available in this channel. You can prepare your connections while waiting.</p>}
            <div className="orbitV5StepActions"><button type="button" disabled={!selectedRelease} onClick={()=>{setReleaseConfirmed(true);openSiteStep(4);}}>Confirm release & continue →</button></div>
          </section>

<div hidden={activeSiteStep!==4} className="orbitV5ConfigWorkspace"><p className="orbitV5StepNote">Initialize the selected Base release here. The licence key is not entered in Billing; activation happens after deployment in the Base first-time installer.</p>          <details hidden={activeSiteStep!==4} className="panel orbitInstallerWorkspace" open><summary className="panelTitle orbitBaseSummary"><div><p className="eyebrow">STEP 4 · DATABASE INITIALIZATION</p><h2>Initialize selected Base schema</h2><p className="muted">Initialize the Base release selected in Step 3 using the project you chose in Step 2.</p></div><span className={`state ${configDatabaseReady?"ready":supabaseConnectionReady?"current":"waiting"}`}>{configDatabaseReady?`SCHEMA ${install.schema_version}`:supabaseReady?(releaseReady?"INITIALIZE":"RELEASE REQUIRED"):"CHOOSE PROJECT"}</span></summary>{!supabaseConnectionReady?<div className="form"><p className="muted">Reconnect Supabase before configuring the customer database.</p><button onClick={()=>openSiteStep(1)}>Open Supabase connection</button></div>:<>{!supabaseReady&&<p className="inlineStatus">Select a database in Step 2 first.</p>}{supabaseReady&&(configDatabaseReady?<><div className="listrow orbitBaseInitializedRow"><div><b>Database initialized for OrbitFS {install.release_version}</b><span>Channel {install.release_channel||selectedChannel} · License Manager release {install.release_id} · schema {install.schema_version}</span></div><span className="state ready">READY</span></div></>:<><div className="orbitV5ReleaseLocked"><small>SELECTED BASE RELEASE</small><b>{selectedRelease?"v"+selectedRelease.version+" · "+selectedChannel:"No published Base release selected"}</b><button className="secondary" type="button" onClick={()=>openSiteStep(3)}>Change release</button></div>{selectedRelease&&!releaseReady&&<p className="inlineStatus">Confirm the chosen release in Step 3 before initializing.</p>}{selectedRelease?<><button disabled={!supabaseReady||!releaseReady||deploymentUnavailable||!settings.customer_deploy_enabled||busy==="init"} onClick={()=>void initialize()}>{busy==="init"?"Initializing…":`Initialize Base v${selectedRelease.version}`}</button></>:<p className="muted">Select an approved Base release in Step 3 to initialize this database.</p>}</>)}</>}</details>
            {vercelApiReady&&<section className="panel orbitReviewPanel"><div className="panelTitle"><div><p className="eyebrow">VERCEL CONNECTION</p><h2>{install?.vercel_project_name||"Customer Vercel account connected"}</h2><p className="muted">{install?.vercel_project_id?"The Base project is available in Vercel. During deployment this link opens the customer project so build logs and deployment state can be checked directly.":"The Vercel account is connected. The Base project will appear here as soon as deployment creates it."}</p></div><span className="state ready">CONNECTED</span></div><a className="buttonlink secondary" href={vercelProjectConsoleUrl} target="_blank" rel="noreferrer">{install?.vercel_project_id?"Open Vercel project ↗":"Open Vercel dashboard ↗"}</a></section>}
            {pendingBaseForceReinstall&&<section className="panel orbitReviewPanel"><div className="panelTitle"><div><p className="eyebrow">RECOVERY · LICENCE ROTATION</p><h2>Continue after licence rotation</h2><p className="muted">Rotate the key in the licence page, then continue the reinstall. Billing never accepts the raw licence key.</p></div><span className="state current">RECOVERY</span></div><div className="form"><button disabled={busy!==""||authorityLocked} onClick={()=>void deploy("deploy")}>{busy==="deploy"?"Checking rotation & reinstalling…":"I rotated the key · Continue reinstall"}</button></div></section>}
            {configurationReady&&<div className="orbitV5StepActions"><button type="button" onClick={()=>openSiteStep(5)}>Continue to live deployment →</button></div>}
            {!pendingBaseForceReinstall&&!install?.vercel_deployment_id&&!install?.production_url&&<details className="orbitV5SetupRecovery"><summary>Advanced setup & recovery</summary><p className="muted">Reset the installer and disconnect its provider sessions without deleting customer projects or data. This is not an uninstall.</p><button className="secondary" type="button" disabled={busy!==""} onClick={()=>void resetSetupToStage1()}>{busy==="reset-setup"?"Resetting…":"Reset setup and start again"}</button></details>}
          </div>

          <div hidden={activeSiteStep!==5} className="orbitV5LiveWorkspace">
          <section hidden={activeSiteStep!==5} className="panel orbitV5Requirements">
            <p className="eyebrow">FINAL REVIEW</p><h2>Deployment summary</h2>
            <div className="orbitV5ReviewGrid">
              <div><small>BASE RELEASE</small><b>{selectedRelease?"v"+selectedRelease.version:install?.release_version?"v"+install.release_version:"Not available"}</b><span>{selectedChannel} channel</span></div>
              <div><small>DATABASE</small><b>{install?.supabase_project_name||install?.supabase_project_ref||"Not selected"}</b><span>{databaseReady?"Schema initialized":"Initialization required"}</span></div>
              <div><small>HOSTING</small><b>{vercelConnection?.provider_account_name||"Not connected"}</b><span>{vercelApiReady?"Vercel connected":"Connection required"}</span></div>
              <div><small>LICENCE ACTIVATION</small><b>After deployment</b><span>Enter the licence key in the Base first-time installer</span></div>
            </div>
            {(!releaseReady||!supabaseReady||!databaseReady||!selectedReleaseMatchesInstalled||!vercelApiReady||deploymentUnavailable)&&<div className="orbitV5Blockers">
              <h3>Complete before deploying</h3>
              <ul>
                {!releaseReady&&<li>Confirm a published Base release in Step 3.</li>}
                {!supabaseReady&&<li>Connect both providers in Step 1 and select your database in Step 2.</li>}
                {(!databaseReady||!selectedReleaseMatchesInstalled)&&<li>Initialize the selected Base release in Step 4.</li>}
                {!vercelApiReady&&<li>Connect Vercel in Step 1.</li>}
                {deploymentUnavailable&&<li>License Manager has restricted deployment. Review the authority notice above.</li>}
                
              </ul>
            </div>}
          </section>
          <details hidden={activeSiteStep!==5} className="panel orbitInstallerWorkspace" open={reviewReady&&!panelReady}><summary className="panelTitle orbitBaseSummary"><div><p className="eyebrow">{"STEP 5 · LIVE DEPLOYMENT PROGRESS"}</p><h2>{"Deploy and monitor Base"}</h2><p className="muted">{"Review the exact Base release and connected providers before starting deployment. OrbitFS configures the customer Vercel project and runtime variables automatically."}</p></div><span className={`state ${panelReady?"ready":working||deploymentRequestActive?"current":"waiting"}`}>{panelReady?"READY":working?label(install.state).toUpperCase():deploymentRequestActive?"STARTING":"DEPLOY"}</span></summary>{vercelApiReady&&(
            <div className="listrow orbitBaseConsoleRow">
              <div>
                <b>Vercel deployment console</b>
                <span>
                  {install?.vercel_project_name||vercelConnection?.provider_account_name||"Connected Vercel account"}
                  {install?.vercel_deployment_id
                    ?` · deployment ${install.vercel_deployment_id}`
                    :install?.vercel_project_id
                      ?" · waiting for deployment id"
                      :" · project will be created when deployment starts"}
                </span>
              </div>
              <a className="buttonlink secondary" href={vercelProjectConsoleUrl} target="_blank" rel="noreferrer">
                {install?.vercel_project_id?"Open project ↗":"Open Vercel ↗"}
              </a>
            </div>
          )}{!install.vercel_deployment_id?<><div className="listrow"><div><b>Published Base release</b><span>{selectedRelease?`${selectedRelease.version} · ${selectedRelease.channel||selectedChannel}`:"No published Base release available"}</span></div><span className={`state ${selectedRelease?"ready":"waiting"}`}>{selectedRelease?"READY":"WAITING"}</span></div><div className="form orbitBaseLockedReleaseForm"><div className="listrow"><div><b>Base release channel</b><span>{install.release_channel||selectedChannel}</span></div><span className="state ready">LOCKED TO DB</span></div><div className="listrow"><div><b>Base version</b><span>{selectedRelease?`v${selectedRelease.version} · ${selectedRelease.title||"OrbitFS Base"}`:"No published Base release available"}</span></div><span className={`state ${selectedRelease?"ready":"waiting"}`}>{selectedRelease?"SELECTED":"WAITING"}</span></div><p className="muted">The release is chosen in Step 3 and initialized in the database during Step 4.</p></div>{selectedRelease&&<div className="panel orbitBaseSelectedReleasePanel"><div className="listrow"><div><b>OrbitFS Base {selectedRelease.version}</b><span>{selectedRelease.changelog||selectedRelease.notes||"No customer changelog supplied."}</span></div><span className="state ready">PUBLISHED</span></div><div className="listrow"><div><b>Release identity</b><span>ID {selectedRelease.id} · source {selectedRelease.source_sha||selectedRelease.source_commit||selectedRelease.manifest?.sourceCommit||"recorded in release"}</span></div><span>{selectedRelease.artifact_sha256||selectedRelease.sha256?"CHECKSUM":"MASTER"}</span></div>{(selectedRelease.manifest?.minimumBaseVersion||selectedRelease.minimum_base_version||selectedRelease.minimum_version)&&<div className="listrow"><div><b>Compatibility</b><span>Minimum Base {selectedRelease.manifest?.minimumBaseVersion||selectedRelease.minimum_base_version||selectedRelease.minimum_version}</span></div><span>CHECKED</span></div>}<p className="muted">This is the exact published License Master release that will be handed to the deployer. The installation stores its release ID, version, checksum and source commit; the package itself remains in the release system.</p></div>}<button disabled={!!activeOperation||!infrastructureReady||!selectedRelease||!releaseReady||String(install.release_id||"")!==String(selectedRelease.id)||deploymentUnavailable||!settings.customer_deploy_enabled||busy==="deploy"} onClick={()=>void deploy("deploy",String(selectedRelease?.version||""),String(selectedRelease?.id||""))}>{busy==="deploy"?"Deploying…":"Deploy selected Base release"}</button></>:<div className="orbitV5DeployRunning"><p>{deploymentNeedsAttention?"The previous deployment failed. Your initialized database and project are retained.": "Deployment has started. Follow the live operation and validation results below."}</p>{canRetryInitialDeployment&&<button type="button" onClick={()=>void deploy("deploy",String(install.release_version),String(install.release_id))}>Retry Base deployment</button>}<button type="button" className="secondary" disabled={busy!==""} onClick={()=>void sync(false)}>Refresh deployment status</button></div>}{(working||deploymentRequestActive)&&<p className="muted">Live status refreshes automatically every 60 seconds while this operation is active. Vercel project and deployment IDs appear here as soon as they are created.</p>}</details>
    {progressPending&&liveProgress}
    {activeOperation&&<section className="panel orbitV5OperationPanel orbitV5LiveProgress orbitBaseStatusPanel">
      <div className="panelTitle"><div><p className="eyebrow">DEPLOYMENT STATUS</p><h2>{activeOperation?label(activeOperation.action)+" · "+label(activeOperation.state):latestOperation?.state==="failed"?"Last deployment attempt failed":"Recent deployment activity"}</h2><p className="muted">{activeOperation?`Live Base operation. Status, events and Vercel readiness refresh automatically every 15 seconds${liveCheckedAt?" · last checked "+new Date(liveCheckedAt).toLocaleTimeString():""}.`:"Latest Base deployment operation recorded by Billing Store."}</p></div><span className={"state "+(activeOperation?"current":latestOperation?.state==="completed"?"ready":"waiting")}>{String(activeOperation?.state||latestOperation?.state||"status").replaceAll("_"," ").toUpperCase()}</span></div>
      {activeOperation&&<div className="portalOverviewStats orbitBaseStatusStats">
        <div className="portalStatCard"><div><small>ACTION</small><strong>{label(activeOperation.action)}</strong><span>{activeOperation.detail?.version||activeOperation.requested_release_id||"Current release"}</span></div></div>
        <div className="portalStatCard"><div><small>STAGE</small><strong>{label(activeOperation.state)}</strong><span>{activeOperation.heartbeat_at?"Updated "+new Date(activeOperation.heartbeat_at).toLocaleTimeString():"Waiting for progress"}</span></div></div>
        <div className="portalStatCard"><div><small>VERCEL</small><strong>{activeOperation.vercel_deployment_id||"Waiting"}</strong><span>{activeOperation.vercel_project_id||install.vercel_project_name||"Existing project"}</span></div></div>
        <div className="portalStatCard"><div><small>STARTED</small><strong>{activeOperation.created_at?new Date(activeOperation.created_at).toLocaleTimeString():"Now"}</strong><span>{activeOperation.created_at?new Date(activeOperation.created_at).toLocaleDateString():""}</span></div></div>
      </div>}
      {!activeOperation&&latestOperation?.error_detail&&<p className="inlineStatus orbitBaseStatusError"><b>{latestOperation.error_code||"Error"}:</b> {latestOperation.error_detail}</p>}
      <details className="orbitBaseOperations"><summary className="orbitBaseSummary"><b>Recent operations</b> · {operations.length}</summary><div className="orbitBaseOperationsList">{operations.slice(0,6).map((op:any)=><div className="listrow" key={op.id}><div><b>{label(op.action)} · {label(op.state)}</b><span>{op.error_detail||op.detail?.version||op.requested_release_id||"Deployment operation"}</span></div><span>{op.created_at?new Date(op.created_at).toLocaleString():""}</span></div>)}</div></details>
    </section>}
          </div>

        </div>


      </div>}


      {install&&panelReady&&selectedSection==="history"&&<>
        <section className="panel ob26HistoryOperations" aria-label="Recorded Base operations">
          <div className="panelTitle"><div><p className="eyebrow">DEPLOYMENT AUDIT</p><h2>Recent Base operations</h2><p className="muted">Completed and failed operations remain available without showing deployment progress on every page.</p></div><span className="state">{currentSetupOperations.length} RECORDS</span></div>
          {currentSetupOperations.length?currentSetupOperations.slice(0,12).map((op:any)=><div className="listrow" key={op.id}><div><b>{label(op.action)} · {label(op.state)}</b><span>{op.error_detail||op.detail?.version||op.requested_release_id||"Deployment operation"}</span></div><small className="muted">{op.created_at?new Date(op.created_at).toLocaleString():""}</small></div>):<p className="muted">No operations recorded yet.</p>}
        </section>
        <div id="orbit-control-history" className="portalOverviewBottom"><details className="panel" open><summary className="panelTitle orbitBaseSummary"><div><p className="eyebrow">BASE DEPLOYMENT HISTORY</p><h2>Installed & rollback history</h2></div><span>{visibleBaseHistory.length}</span></summary>{visibleBaseHistory.length?visibleBaseHistory.map((r:any,index:number)=><div className="listrow" key={r.id}><div><b>{r.release_version} · {index===0?"Installed current":"Previous deployment"}</b><span>{r.deployment_url||"deployment record"} · release {String(r.release_id||"").slice(0,8)}…</span></div><span className={"state "+(index===0?"ready":"waiting")}>{index===0?"INSTALLED":"ROLLBACK"}</span></div>):<p className="muted">No successful Base deployments yet.</p>}{olderBaseHistory.length>0&&<details className="orbitBaseOperations"><summary className="orbitBaseSummary">Older Base history · {olderBaseHistory.length}</summary><div className="orbitBaseHistoryList">{olderBaseHistory.map((r:any)=><div className="listrow" key={r.id}><div><b>{r.release_version}</b><span>{r.action} · retained for audit</span></div><span>{new Date(r.created_at).toLocaleString()}</span></div>)}</div></details>}</details><details className="panel"><summary className="panelTitle orbitBaseSummary"><div><p className="eyebrow">ACTIVITY</p><h2>Setup activity</h2></div><span>{events.length}</span></summary>{events.length?events.slice(0,20).map((e:any)=><div className="listrow" key={e.id}><div><b>{label(e.event_type)}</b><span>{e.message||e.status}</span></div><span>{new Date(e.created_at).toLocaleString()}</span></div>):<p className="muted">No setup activity yet.</p>}</details></div></>}
    </>:<section className="panel"><div className="panelTitle"><div><p className="eyebrow">MY ORBITFS</p><h2>OrbitFS access pending</h2><p className="muted">Licensing and release access are provided by the Master service.</p></div></div></section>}

    {binding&&(!panelReady||selectedSection==="overview")&&<section className="orbitV5Support" aria-label="Deployment support">
      <div><p className="eyebrow">NEED HELP?</p><b>Need a hand with your installation?</b><span>Support can help with configuration or a failed deployment.</span></div>
      <Link className="buttonlink secondary" href="/portal/support">Contact support ↗</Link>
    </section>}

   <V6ConfirmDialog
    open={Boolean(confirmState)}
    title={confirmState?.title||""}
    description={confirmState?.description||""}
    confirmLabel={confirmState?.confirmLabel||"Confirm"}
    danger={confirmState?.danger===true}
    busy={Boolean(busy)}
    onCancel={cancelConfirm}
    onConfirm={acceptConfirm}
  >
    {confirmState?.reasonRequired&&<label className="v6ConfirmReason"><span>Rollback reason</span><textarea autoFocus maxLength={500} value={confirmReason} onChange={event=>setConfirmReason(event.target.value)} placeholder="Why are you rolling this Base deployment back?"/></label>}
  </V6ConfirmDialog>
 </main>;
}
