"use client";

import Link from "next/link";
import {OrbitEligibilityContext} from "@/lib/orbit-eligibility-context";
import {hasValidOrbitLicence} from "@/lib/orbitfs-menu-eligibility.mjs";
import {useCallback,useEffect,useMemo,useRef,useState} from "react";
import {usePathname,useRouter} from "next/navigation";
import {createClient} from "@/lib/supabase";
import {trackCustomerActivity} from "@/lib/customer-activity";
import NotificationCenter from "@/components/NotificationCenter";
import PortalGlobalBanner,{type PortalBannerConfig} from "@/components/PortalGlobalBanner";
import ThemeRuntime from "@/components/ThemeRuntime";
import themeDefaults from "@/themes/active/defaults.json";
import V6CDesignShell from "@/themes/V6C/V6CDesignShell";
import {canonicalAccountStatus} from "@/lib/license-status";

type NavItem={label:string;href:string;short:string};

export default function PortalLayoutClient({children}:{children:React.ReactNode}){
 const sb=useMemo(()=>createClient(),[]),path=usePathname(),router=useRouter();
 const [d,setD]=useState<any>(),[enforcement,setEnforcement]=useState<any>({state:"active"}),[loggingOut,setLoggingOut]=useState(false),[mobileMenuOpen,setMobileMenuOpen]=useState(false),[activeTheme,setActiveTheme]=useState(String(themeDefaults.customer)),[portalBanner,setPortalBanner]=useState<PortalBannerConfig|null>(null);
 const [orbitEligible,setOrbitEligible]=useState<boolean|null>(null);
 const lastEnforcementCheck=useRef(0),lastPulseRevision=useRef<number|null>(null),billingMenuRef=useRef<HTMLDetailsElement|null>(null),orbitfsMenuRef=useRef<HTMLDetailsElement|null>(null);

 useEffect(()=>{
  let alive=true;
  async function applyEnforcement(enf:any){
   if(!alive)return false;
   const state=canonicalAccountStatus({status:enf?.state,banned_at:enf?.state==="banned"});
   const normalized={...(enf||{}),state};
   if(state==="terminated"){
    try{const payload=JSON.stringify({...normalized,stored_at:new Date().toISOString()});localStorage.setItem("orbitfs_account_blocked",payload);sessionStorage.setItem("orbitfs_account_blocked",payload)}catch{}
    await fetch("/api/auth/logout",{method:"POST"}).catch(()=>null);
    await sb.auth.signOut();location.replace("/account-blocked");return false;
   }
   if(state==="active"){try{localStorage.removeItem("orbitfs_account_blocked");sessionStorage.removeItem("orbitfs_account_blocked")}catch{}}
   setEnforcement(normalized);return true;
  }
  async function loadInitial(){
   const {data:{user}}=await sb.auth.getUser();if(!user){const next=path.startsWith("/portal/staff-invite")?`?next=${encodeURIComponent(location.pathname+location.search)}`:"";location.href="/login"+next;return}
   const [{data:p},{data:s},{data:staff},{data:enf},{data:bannerRows}]=await Promise.all([
    sb.from("user_profiles").select("display_name,first_name").eq("id",user.id).single(),
    sb.from("app_settings").select("key,value").eq("category","identity"),
    sb.rpc("get_my_staff_access"),
    sb.rpc("account_enforcement_status"),
    sb.from("app_settings").select("key,value,updated_at").eq("category","portal_banner").eq("public_read",true)
   ]);
   lastEnforcementCheck.current=Date.now();if(!alive||!(await applyEnforcement(enf)))return;
   const id=Object.fromEntries((s||[]).map((x:any)=>[x.key.split(".").pop(),x.value]));
   const bannerMap=Object.fromEntries((bannerRows||[]).map((x:any)=>[x.key.split(".").pop(),x.value]));
   const bannerUpdated=(bannerRows||[]).reduce((latest:string,row:any)=>String(row.updated_at||"")>latest?String(row.updated_at||""):latest,"");
   setPortalBanner({
    enabled:bannerMap.enabled===true,
    level:["info","warning","alert"].includes(String(bannerMap.level))?bannerMap.level:"info",
    title:String(bannerMap.title||""),
    message:String(bannerMap.message||""),
    dismissible:bannerMap.dismissible!==false,
    revision:String(bannerMap.revision||bannerUpdated||"1")
   });
   setD({user,p,id,staff});
  }
  async function refreshEnforcement(force=false){
   if(!force&&Date.now()-lastEnforcementCheck.current<5400000)return;
   const {data:enf,error}=await sb.rpc("account_enforcement_status");if(error||!alive)return;
   lastEnforcementCheck.current=Date.now();await applyEnforcement(enf);
  }
  void loadInitial();
  const timer=setInterval(()=>void refreshEnforcement(),5400000),onFocus=()=>void refreshEnforcement(false);
  window.addEventListener("focus",onFocus);
  return()=>{alive=false;clearInterval(timer);window.removeEventListener("focus",onFocus)};
 },[sb]);

 useEffect(()=>{
  let alive=true,timer:ReturnType<typeof setTimeout>|undefined;
  async function checkPulse(){
   try{
    const r=await fetch("/api/orbitfs/license-pulse",{cache:"no-store"});if(!r.ok)throw new Error("pulse unavailable");
    const j=await r.json();if(!alive)return;
    const revision=Number(j?.pulse_revision||0),poll=Math.min(86400,Math.max(60,Number(j?.runtime_policy?.pulse_poll_seconds||5400)));
    if(lastPulseRevision.current===null)lastPulseRevision.current=revision;
    else if(revision>0&&revision!==lastPulseRevision.current){lastPulseRevision.current=revision;location.reload();return}
    timer=setTimeout(()=>void checkPulse(),poll*1000);
   }catch{if(alive)timer=setTimeout(()=>void checkPulse(),86400000)}
  }
  void checkPulse();return()=>{alive=false;if(timer)clearTimeout(timer)};
 },[]);

 useEffect(()=>{
  if(!d?.user)return;
  let alive=true;
  async function check(){

   try{const {data:{session}}=await sb.auth.getSession();if(!session?.access_token)throw new Error("No session");const response=await fetch("/api/orbitfs/status?view=bootstrap",{headers:{authorization:"Bearer "+session.access_token},cache:"no-store"});if(!response.ok)throw new Error("Licence unavailable");const payload=await response.json();if(alive)setOrbitEligible(hasValidOrbitLicence(payload.bindings));}catch{if(alive)setOrbitEligible(false);}
  }
  void check();const timer=setInterval(()=>void check(),60000);return()=>{alive=false;clearInterval(timer)};
 },[sb,d?.user?.id,path]);
 const onThemeResolved=useCallback((theme:{id:string})=>setActiveTheme(String(theme.id||themeDefaults.customer)),[]);

 const closeDropdowns=useCallback((except?:HTMLDetailsElement|null)=>{
  if(billingMenuRef.current&&billingMenuRef.current!==except)billingMenuRef.current.open=false;
  if(orbitfsMenuRef.current&&orbitfsMenuRef.current!==except)orbitfsMenuRef.current.open=false;
 },[]);

 useEffect(()=>{
  const onPointer=(event:PointerEvent)=>{
   const target=event.target as Node;
   const inBilling=billingMenuRef.current?.contains(target);
   const inOrbitfs=orbitfsMenuRef.current?.contains(target);
   if(!inBilling&&!inOrbitfs)closeDropdowns();
  };
  document.addEventListener("pointerdown",onPointer);
  return()=>document.removeEventListener("pointerdown",onPointer);
 },[closeDropdowns]);

 useEffect(()=>{trackCustomerActivity("page_view",{source:"portal",route:path});setMobileMenuOpen(false);closeDropdowns()},[path,closeDropdowns]);
 const suspended=enforcement?.state==="suspended";
 useEffect(()=>{if(suspended&&path!=="/portal"&&!path.startsWith("/portal/support"))router.replace("/portal")},[suspended,path,router]);

 if(!d)return <div className="adminGate">Loading portal…</div>;

 const primary:NavItem[]=suspended
  ?[{label:"Home",href:"/portal",short:"HM"},{label:"Support",href:"/portal/support",short:"SP"}]
  :[
   {label:"Home",href:"/portal",short:"HM"},
   {label:"Store",href:"/portal/products",short:"ST"},
   {label:"Downloads",href:"/portal/downloads",short:"DL"},
   {label:"Support",href:"/portal/support",short:"SP"}
  ];
 const active=(h:string)=>{
  if(h==="/portal")return path==="/portal";
  if(h==="/portal/orders")return path.startsWith("/portal/orders")||path.startsWith("/portal/invoices")||path.startsWith("/portal/checkout");
  if(h==="/portal/orbitfs")return path==="/portal/orbitfs";
  return path===h||path.startsWith(h+"/");
 };
 const pageName=
  path.startsWith("/portal/orbitfs/license")?"Licence":
  path.startsWith("/portal/orbitfs/channels")?"Release Channel Management":
  path.startsWith("/portal/orbitfs/releases")?"Orbit Updater":
  path.startsWith("/portal/orbitfs/base")?"Orbit Deployer":
  path==="/portal/orbitfs"?"My OrbitFS":
  path.startsWith("/portal/invoices")?"Invoices":
  path.startsWith("/portal/orders")||path.startsWith("/portal/checkout")?"Orders":
  path.startsWith("/portal/products")?"Store":
  path.startsWith("/portal/downloads")?"Downloads":
  path.startsWith("/portal/support")?"Support":
  path.startsWith("/portal/settings")?"Account":
  "Home";

 async function logout(){
  if(loggingOut)return;setLoggingOut(true);
  await trackCustomerActivity("logout",{source:"auth",route:path});
  const response=await fetch("/api/auth/logout",{method:"POST"}).catch(()=>null);
  if(!response?.ok){setLoggingOut(false);return;}
  await sb.auth.signOut();location.replace("/login");
 }

 const orbitRestricted=path.startsWith("/portal/orbitfs")&&!path.startsWith("/portal/orbitfs/license")&&orbitEligible!==true;
 const portalBody=orbitRestricted&&!suspended?<section className="portalPage"><div className="panel"><h1>{orbitEligible===null?"Checking licence…":"Valid OrbitFS licence required"}</h1><Link href="/portal/products">Browse products</Link></div></section>:suspended&&path==="/portal"
  ?<section className="portalPage"><div className="panel"><p className="eyebrow">ACCOUNT SUSPENDED</p><h1>Your account is suspended</h1><p>{enforcement.reason||"Your account has been suspended."}</p><div className="listrow"><b>Suspension expiry</b><span>{enforcement.expires_at?new Date(enforcement.expires_at).toLocaleString():"No automatic expiry"}</span></div><p>While suspended, your licences are suspended and Store, Billing, Licences, My OrbitFS and Downloads are unavailable. Support remains available.</p><p>Contact support via ticket or <a href="mailto:support@orbitfs.cc">support@orbitfs.cc</a>.</p><Link className="buttonlink" href="/portal/support">Open support</Link></div></section>
  :children;

 return <OrbitEligibilityContext.Provider value={!suspended&&orbitEligible===true}><div className="portalLayout portalCustomerSite">
  <ThemeRuntime surface="customer" fallback={themeDefaults.customer} onResolved={onThemeResolved}/>
  {activeTheme==="V6C"?<V6CDesignShell
    path={path}
    orbitEligible={!suspended&&orbitEligible===true}
    canAccessAdmin={Boolean(d.staff?.is_staff)}
    loggingOut={loggingOut}
    onLogout={()=>void logout()}
    tools={<NotificationCenter surface="portal" compact/>}
    banner={<PortalGlobalBanner config={portalBanner}/>}
    accountName={d.p?.display_name||d.p?.first_name||"Customer"}
    accountEmail={d.user?.email||""}
  >{portalBody}</V6CDesignShell>:<>

  <header className="portalTopbar">
   <Link className="portalTopBrand" href="/portal"><img src="/logos/Incendiary-Billing-Centre.png" alt="" width={32} height={32} style={{objectFit:"contain",flexShrink:0}}/>Incendiary Billing Centre</Link>
   <button className="portalMobileBrandMenu" type="button" aria-expanded={mobileMenuOpen} aria-controls="portal-mobile-nav" onClick={()=>setMobileMenuOpen(v=>!v)}>
    <span>Incendiary Billing Centre</span><span className="portalMobileBrandSeparator">–</span><span className="portalMobilePageName">{pageName}</span><span className="portalTopNavChevron">⌄</span>
   </button>

   <nav id="portal-mobile-nav" className={"portalTopNav "+(mobileMenuOpen?"mobileOpen":"")}>
    {primary.slice(0,2).map(item=><Link key={item.href} className={active(item.href)?"active":""} href={item.href}>{item.label}</Link>)}
    {!suspended&&<details ref={billingMenuRef} onToggle={e=>{const el=e.currentTarget;if(el.open)closeDropdowns(el)}} className={"portalTopNavGroup "+((path.startsWith("/portal/orders")||path.startsWith("/portal/invoices")||path.startsWith("/portal/checkout"))?"active":"")}>
     <summary>Billing <span className="portalTopNavChevron">⌄</span></summary>
     <div className="portalTopNavSub">
      <Link onClick={()=>closeDropdowns()} className={path.startsWith("/portal/orders")?"active":""} href="/portal/orders">Orders</Link>
      <Link onClick={()=>closeDropdowns()} className={path.startsWith("/portal/invoices")?"active":""} href="/portal/invoices">Invoices</Link>
     </div>
    </details>}
    {primary.slice(2).map(item=><Link key={item.href} className={active(item.href)?"active":""} href={item.href}>{item.label}</Link>)}
    {!suspended&&orbitEligible===true&&<details ref={orbitfsMenuRef} onToggle={e=>{const el=e.currentTarget;if(el.open)closeDropdowns(el)}} className={"portalTopNavGroup "+(path.startsWith("/portal/orbitfs")?"active":"")}>
     <summary>My OrbitFS <span className="portalTopNavChevron">⌄</span></summary>
     <div className="portalTopNavSub">
      <Link onClick={()=>closeDropdowns()} className={path.startsWith("/portal/orbitfs/base")?"active":""} href="/portal/orbitfs/base">Orbit Deployer</Link>
      <Link onClick={()=>closeDropdowns()} className={path.startsWith("/portal/orbitfs/releases")?"active":""} href="/portal/orbitfs/releases">Orbit Updater</Link>
      <Link onClick={()=>closeDropdowns()} className={path.startsWith("/portal/orbitfs/channels")?"active":""} href="/portal/orbitfs/channels">Release Channel Management</Link>
     </div>
    </details>}
   </nav>

   <div className="portalTopTools">
    {d.staff?.is_staff&&<Link className="portalAdminLink" href="/admin">Admin</Link>}
    {!suspended&&<Link className="portalAccountLink" href="/portal/settings">Account</Link>}
    <NotificationCenter surface="portal"/>
    <button className="portalLogoutButton" type="button" onClick={logout} disabled={loggingOut}>{loggingOut?"…":"Logout"}</button>
   </div>
  </header>

  <main className="portalMain"><PortalGlobalBanner config={portalBanner}/>{portalBody}</main>
  </>}
 </div></OrbitEligibilityContext.Provider>;
}
