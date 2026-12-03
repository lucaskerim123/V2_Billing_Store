import {licenseDb} from "@/lib/license-api";
import {masterHealthState,masterPulseState} from "@/lib/master-api";

type FulfillmentMode="automatic"|"manual"|"paused";

function scalar(v:any){return v&&typeof v==="object"&&"value" in v?v.value:v}

export async function getLicenseMasterAvailability(options:{interactive?:boolean}={}){
  let settings:any={};
  try{
    const db=licenseDb();
    const {data:rows,error}=await db.from("app_settings").select("key,value").in("key",[
      "products.fulfillment_mode",
      "products.pause_fulfillment_when_master_restricted",
      "products.pause_fulfillment_when_master_unreachable",
      "general.master_restricted_notice",
      "general.maintenance_mode",
      "general.maintenance_message"
    ]);
    if(error)throw error;
    settings=Object.fromEntries((rows||[]).map((r:any)=>[r.key,scalar(r.value)]));
  }catch(error:any){
    return {reachable:false,restricted:true,reason:"billing_database_unavailable",authority:null,pulseRevision:0,configuredMode:"manual" as FulfillmentMode,effectiveMode:"manual" as FulfillmentMode,automaticFulfillmentAllowed:false,manualFulfillmentAllowed:false,releaseAuthorityAvailable:false,deploymentAuthorityAvailable:false,baseDeploymentAvailable:false,updateDeploymentAvailable:false,rollbackAvailable:false,notice:"OrbitFS order fulfilment is temporarily paused while the Billing Store database is unavailable.",error:String(error?.message||"Billing Store database unavailable")};
  }
  const configuredMode=String(settings["products.fulfillment_mode"]||"automatic") as FulfillmentMode;
  const pauseRestricted=settings["products.pause_fulfillment_when_master_restricted"]!==false;
  const pauseUnreachable=settings["products.pause_fulfillment_when_master_unreachable"]!==false;
  const notice=String(settings["general.master_restricted_notice"]||"OrbitFS licensing services are temporarily restricted. New licence fulfilment is paused until License Master is available.");
  const storeMaintenance=Boolean(settings["general.maintenance_mode"]);
  const storeMaintenanceMessage=String(settings["general.maintenance_message"]||"OrbitFS Store is temporarily under maintenance.");
  if(storeMaintenance){
    return {reachable:true,restricted:true,reason:"store_maintenance",authority:null,pulseRevision:0,configuredMode,effectiveMode:"manual" as FulfillmentMode,automaticFulfillmentAllowed:false,manualFulfillmentAllowed:false,releaseAuthorityAvailable:false,deploymentAuthorityAvailable:false,baseDeploymentAvailable:false,updateDeploymentAvailable:false,rollbackAvailable:false,notice:storeMaintenanceMessage,storeMaintenance:true};
  }
  try{
    // Health is read-only. Retry a transient 503/timeout once before
    // classifying the remote authority as unreachable. No fail-open:
    // a second failed read still blocks all mutations and deployments.
    const interactivePulse=options.interactive?masterPulseState().catch(()=>null):null;
    let health=await masterHealthState();
    if(!health?.reachable&&!options.interactive){
      health=await masterHealthState();
    }
    if(!health?.reachable){
      const effectiveMode:FulfillmentMode=configuredMode==="paused"?"paused":configuredMode==="manual"?"manual":pauseUnreachable?"manual":"automatic";
      return {reachable:false,restricted:true,reason:"unreachable",authority:null,health,pulseRevision:0,configuredMode,effectiveMode,automaticFulfillmentAllowed:false,manualFulfillmentAllowed:false,releaseAuthorityAvailable:false,deploymentAuthorityAvailable:false,baseDeploymentAvailable:false,updateDeploymentAvailable:false,rollbackAvailable:false,notice,error:String(health?.error||"License Manager unavailable")};
    }
    let pulse:any={};
    if(health.external_authority_online!==false){
      try{pulse=interactivePulse?await interactivePulse:await masterPulseState()}catch{}
    }
    const authority={
      system_enabled:health.external_authority_online!==false,
      licensing_enabled:health.licensing_enabled!==false,
      release_system_enabled:health.capabilities?.releases!==false,
      deployment_enabled:health.capabilities?.deployment!==false,
      maintenance_mode:Boolean(health.maintenance_mode),
      ...(pulse?.authority||{}),
      // A stale or inconsistent pulse must not override restrictive health state.
      ...(health.external_authority_online===false?{system_enabled:false}:{}),
      ...(health.licensing_enabled===false?{licensing_enabled:false}:{}),
      ...(health.maintenance_mode===true?{maintenance_mode:true}:{}),
      ...(health.capabilities?.releases===false?{release_system_enabled:false}:{}),
      ...(health.capabilities?.deployment===false?{deployment_enabled:false}:{})
    };
    const restricted=!authority.system_enabled||!authority.licensing_enabled||Boolean(authority.maintenance_mode);
    const reason=Boolean(authority.maintenance_mode)?"maintenance":!authority.system_enabled?"api_disabled":!authority.licensing_enabled?"licensing_disabled":"online";
    const effectiveMode:FulfillmentMode=configuredMode==="paused"?"paused":configuredMode==="manual"?"manual":restricted&&pauseRestricted?"manual":"automatic";
    const releaseAuthorityAvailable=!restricted&&authority.release_system_enabled!==false;
    const pulseVerified=Boolean(pulse?.authority&&typeof pulse.authority.deployment_enabled==="boolean");
    const deploymentAuthorityAvailable=!restricted&&authority.deployment_enabled!==false&&pulseVerified;
    const baseDeploymentAvailable=deploymentAuthorityAvailable&&(pulse?.authority?.base_deployment_enabled!==false);
    const updateDeploymentAvailable=deploymentAuthorityAvailable&&(pulse?.authority?.update_deployment_enabled!==false);
    const rollbackAvailable=deploymentAuthorityAvailable&&(pulse?.authority?.rollback_enabled!==false);
    return {reachable:true,restricted,reason,authority,health,pulseRevision:Number(pulse?.pulse_revision||health?.pulse_revision||0),configuredMode,effectiveMode,automaticFulfillmentAllowed:!restricted&&effectiveMode==="automatic",manualFulfillmentAllowed:!restricted&&effectiveMode!=="paused",releaseAuthorityAvailable,deploymentAuthorityAvailable,baseDeploymentAvailable,updateDeploymentAvailable,rollbackAvailable,notice:restricted?notice:null};
  }catch(error:any){
    const effectiveMode:FulfillmentMode=configuredMode==="paused"?"paused":configuredMode==="manual"?"manual":pauseUnreachable?"manual":"automatic";
    return {reachable:false,restricted:true,reason:"unreachable",authority:null,pulseRevision:0,configuredMode,effectiveMode,automaticFulfillmentAllowed:false,manualFulfillmentAllowed:false,releaseAuthorityAvailable:false,deploymentAuthorityAvailable:false,baseDeploymentAvailable:false,updateDeploymentAvailable:false,rollbackAvailable:false,notice,error:String(error?.message||"License Manager unavailable")};
  }
}


export async function requireLicenseMasterForMutation(){
  const state=await getLicenseMasterAvailability();
  if(!state.reachable||state.restricted){
    const reason=state.reason==="maintenance"
      ?"License Manager is in maintenance mode."
      :state.reason==="api_disabled"
        ?"License Manager API authority is disabled."
        :state.reason==="licensing_disabled"
          ?"License Manager licensing authority is disabled."
          :"License Manager is unavailable.";
    throw Object.assign(new Error(reason),{status:503,code:"LICENSE_AUTHORITY_UNAVAILABLE",authority:state.authority||null});
  }
  return state;
}


export async function requireLicenseMasterForDeployment(capability:"deploy"|"update"|"rollback"="deploy"){
  const state=await getLicenseMasterAvailability();
  if(!state.reachable||state.restricted){
    const reason=state.reason==="maintenance"
      ?"License Manager is in maintenance mode."
      :state.reason==="api_disabled"
        ?"License Manager API authority is disabled."
        :state.reason==="licensing_disabled"
          ?"License Manager licensing authority is disabled."
          :"License Manager is unavailable.";
    throw Object.assign(new Error(reason),{status:503,code:"LICENSE_AUTHORITY_UNAVAILABLE",authority:state.authority||null});
  }
  if(state.releaseAuthorityAvailable===false)throw Object.assign(new Error("License Manager release authority is disabled."),{status:503,code:"RELEASE_AUTHORITY_UNAVAILABLE",authority:state.authority||null});
  if(state.deploymentAuthorityAvailable===false)throw Object.assign(new Error("License Manager deployment authorization is disabled."),{status:503,code:"DEPLOYMENT_AUTHORITY_UNAVAILABLE",authority:state.authority||null});
  if(capability==="deploy"&&state.baseDeploymentAvailable===false)throw Object.assign(new Error("License Manager Base deployment authorization is disabled."),{status:503,code:"BASE_DEPLOYMENT_AUTHORITY_UNAVAILABLE",authority:state.authority||null});
  if(capability==="update"&&state.updateDeploymentAvailable===false)throw Object.assign(new Error("License Manager Update deployment authorization is disabled."),{status:503,code:"UPDATE_DEPLOYMENT_AUTHORITY_UNAVAILABLE",authority:state.authority||null});
  if(capability==="rollback"&&state.rollbackAvailable===false)throw Object.assign(new Error("License Manager rollback authorization is disabled."),{status:503,code:"ROLLBACK_AUTHORITY_UNAVAILABLE",authority:state.authority||null});
  return state;
}
