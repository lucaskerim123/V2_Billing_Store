import {authorityVersion} from '@/lib/authority-v2.server';
import {releaseDatabasePackageReferences,resolveReleaseDatabasePackage} from "@/lib/orbitfs-database-packages";
import {masterRequest} from "@/lib/master-api";
import {licenseDb} from "@/lib/license-api";
export async function assertCustomerPublicationReady(id:string,expectedType?:string){
    const [current,channelResult]=await Promise.all([
      masterRequest(`/api/v1/releases/${encodeURIComponent(id)}`,{method:"GET"},"billing"),
      masterRequest("/api/v1/release-channels?include_disabled=true",{method:"GET"},"billing")
    ]);
    const release=current?.release;
    const releaseType=String(release?.release_type||"").toLowerCase();
    if(!["base","update"].includes(releaseType))throw Object.assign(new Error("Unsupported OrbitFS release type"),{status:403});
    if(expectedType&&releaseType!==expectedType)throw Object.assign(new Error("Release belongs to a different review workspace"),{status:409});
    if(release?.archived_at||!["draft","withdrawn"].includes(String(release?.status||"")))throw Object.assign(new Error("Only active draft or withdrawn releases can be published"),{status:409});
    if(String(release?.review_status||"")!=="approved")throw Object.assign(new Error("License Manager technical approval is required before final publication"),{status:409});
    if(authorityVersion()==="v2"?release?.exactly_validated!==true:String(release?.manifest?.validation?.status||"")!=="passed")throw Object.assign(new Error("License Manager validation must pass before final publication"),{status:409});
    if(!/^[a-f0-9]{64}$/i.test(String(release?.checksum||"").trim()))throw Object.assign(new Error("Release artifact checksum is missing"),{status:409});

    const channelName=String(release?.channel||"").trim().toLowerCase();
    const channels=Array.isArray(channelResult?.channels)?channelResult.channels:[];
    const channel=channels.find((c:any)=>String(c.channel||"").trim().toLowerCase()===channelName);
    if(!channel||channel.enabled!==true||channel.customer_visible!==true)throw Object.assign(new Error("Select an enabled customer-visible release channel before publishing"),{status:409});

    const manifest=release?.manifest&&typeof release.manifest==="object"?release.manifest:{};
    const refs=releaseDatabasePackageReferences(release);
    const components=Array.isArray(manifest.components)?manifest.components.map((c:any)=>String(typeof c==="string"?c:c?.id||c?.component||"").toLowerCase()):[];
    const engine=components.filter((c:string)=>["engine-shared","mcp","apex","studio"].includes(c));
    const required=releaseType==="base"?["base"]:[...(components.includes("base")?["base"]:[]),...(engine.length?[...new Set(["engine-shared",...engine])]:[])];
    if(required.some(c=>!refs.some(ref=>ref.component===c)))throw Object.assign(new Error("Approved release is missing required central database packages"),{status:409});
    if(refs.some(ref=>!required.includes(ref.component)))throw Object.assign(new Error("Release database packages exceed the approved component scope"),{status:409});
    // V2 publication rechecks the immutable packages and exact evidence centrally;
    // Billing cannot download candidate SQL before an execution grant.
    if(authorityVersion()!=='v2')for(const ref of refs)await resolveReleaseDatabasePackage(release,ref.component,{allowCandidate:true});
    const presentationResult=await licenseDb().from("orbitfs_release_presentation_overrides").select("*").eq("release_id",id).maybeSingle();
    if(presentationResult.error)throw presentationResult.error;
    const presentation=presentationResult.data||null;
    const configuredTitle=String(presentation?.title??manifest.title??"").trim();
    const title=configuredTitle||(releaseType==="update"?`OrbitFS Update v${String(release?.version||"").trim()}`:"");
    const changelog=String(presentation?.changelog??manifest.customer_changelog??manifest.customerChangelog??release?.notes??release?.changelog??"").trim();
    if(releaseType==="base"&&!title)throw Object.assign(new Error("Add a customer-facing release title before publishing"),{status:409});
    if(!changelog)throw Object.assign(new Error("Add a customer-facing changelog before publishing"),{status:409});
    if(String(manifest.rollout||"public").toLowerCase()==="internal")throw Object.assign(new Error("Internal rollout cannot be published to the customer portal"),{status:409});

  return release;
}
