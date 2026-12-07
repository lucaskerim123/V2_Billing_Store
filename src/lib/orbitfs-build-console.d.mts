export type BuildLog={timestamp:string|null;label:string;technical:string|null};
export function matchesBuildTarget(provider:unknown,target:{projectId:string;deploymentId:string}):boolean;
export function projectBuildLogs(rows:unknown):BuildLog[];
