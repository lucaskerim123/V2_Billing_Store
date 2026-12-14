import {AsyncLocalStorage} from "node:async_hooks";

export type ExecutionLease={
 operationId:string;
 stage?:string;
 recoveryToken?:string;
 installationId:string;
 licenseId?:string;
 customerExternalId?:string;
 releaseId?:string;
 kind?:string;
 lifecycleAction?:string;
 authorizationAttempted?:boolean;
 // False means the tracked operation has not started customer infrastructure mutations.
 providerMutationAttempted?:boolean;
 persistMutationStart?:()=>Promise<void>;
 acquisitionAttempted:boolean;
 acquired:boolean;
 authorized:boolean;
 reported:boolean;
 notApplicable:boolean;
 executionComponents?:string[];
 initialization?:{databaseProjectRef:string;databaseSchemaSha256:string};
 databaseVerified?:boolean;
 persistClaim?:(identity:{operationId:string;installationId:string;licenseId:string;releaseId:string;kind:string;customerExternalId?:string})=>Promise<void>;
};
const context=new AsyncLocalStorage<ExecutionLease>();
export function currentExecutionLease(){return context.getStore();}
export function withExecutionLease<T>(lease:ExecutionLease,run:()=>Promise<T>){return context.run(lease,run);}

export async function markUpdateMutation(){
 const lease=currentExecutionLease();
 if(!lease?.acquired||!lease.authorized||lease.providerMutationAttempted===undefined)throw Object.assign(new Error("Provider mutation requires exact tracked authority."),{status:409,code:"OPERATION_CONTEXT_REQUIRED"});
 if(lease.providerMutationAttempted)return;
 lease.providerMutationAttempted=true;
 await lease.persistMutationStart?.();
}
