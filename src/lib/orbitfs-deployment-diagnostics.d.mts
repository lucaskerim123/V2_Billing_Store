export type ProviderBuildObservation={projectId:string;deploymentId:string;providerState:string};
export function providerBuildObservation(provider:any,target:{projectId:string;deploymentId:string}):ProviderBuildObservation|null;
export type DeploymentIncident={version:1;authority?:"license-manager";errorId:string;incidentId:string|null;originalCode:string;action:string|null;stage:string|null;httpStatus:number|null;occurredAt:string|null;title:string;guidance:string;recoveryState:string};
export function verifiedAuthorityIncident(row:any,remote:any):DeploymentIncident|null;
export function createDeploymentIncident(input:{operationId:unknown;action:unknown;state?:unknown;error:any;reconciliationRequired?:boolean;occurredAt?:string}):DeploymentIncident;
export type ExecutionCheckpoint={heartbeatStale:boolean;reconciliationRequired:boolean;phase:string|null;label:string|null;submission:{projectId:string;releaseId:string;startedAt:string;candidateDeploymentId:string|null}|null;fileCount:number|null;uploadedFileCount:number|null};
export function executionCheckpoint(row:any,observedAt:string):ExecutionCheckpoint;
export function deploymentProgress(row:any,events:any[],observedAt?:string):{version:1;operationId:string|null;action:string|null;state:string|null;startedAt:string|null;completedAt:string|null;heartbeatAt:string|null;lastActivityAt:string|null;observedAt:string|null;projectId:string|null;deploymentId:string|null;incident:DeploymentIncident|null;checkpoint:ExecutionCheckpoint;providerBuilds:(ProviderBuildObservation&{componentGroup:string;observedAt:string})[];events:{id:string|null;type:string;label:string;status:string;createdAt:string;fileCount:number|null;migrationCount:number|null;projectId?:string;deploymentId?:string;providerState?:string;componentGroup?:string}[]};

export function operationProgressLabel(state:string|null|undefined,reconciliationRequired:boolean):string;
