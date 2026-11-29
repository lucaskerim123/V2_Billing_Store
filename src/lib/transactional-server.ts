import {INTEGRATION_MODULE_RUNTIME} from "@/lib/integrations/generated-runtime";
import {getBillingEmailEvent} from "@/lib/billing-email-events.mjs";
export async function sendAutomation(eventKey:string,to:string,vars:Record<string,string>,relatedType?:string,relatedId?:string){
 if(!getBillingEmailEvent(eventKey))throw new Error("Unknown Billing Store email event: "+eventKey);
 const handler=INTEGRATION_MODULE_RUNTIME.mailsystem?.entrypoints?.server?.sendAutomation;
 if(typeof handler!=="function")return {ok:true,skipped:true as const,eventKey,reason:"no_email_integration_installed"};
 return handler(eventKey,to,vars,relatedType,relatedId) as Awaited<ReturnType<typeof import("@/integrations/Mailsystem/Server/transactional").sendAutomation>>;
}
