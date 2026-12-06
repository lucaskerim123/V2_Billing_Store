import {AsyncLocalStorage} from "node:async_hooks";

export type ExecutionLease={
 operationId:string;
 installationId:string;
 licenseId?:string;
 releaseId?:string;
 kind?:string;
 lifecycleAction?:string;
 authorizationAttempted?:boolean;
 acquisitionAttempted:boolean;
 acquired:boolean;
 authorized:boolean;
 reported:boolean;
 notApplicable:boolean;
 executionComponents?:string[];
 initialization?:{databaseProjectRef:string;databaseSchemaSha256:string};
 databaseVerified?:boolean;
 persistClaim?:(identity:{operationId:string;installationId:string;licenseId:string;releaseId:string;kind:string})=>Promise<void>;
};
const context=new AsyncLocalStorage<ExecutionLease>();
export function currentExecutionLease(){return context.getStore();}
export function withExecutionLease<T>(lease:ExecutionLease,run:()=>Promise<T>){return context.run(lease,run);}
