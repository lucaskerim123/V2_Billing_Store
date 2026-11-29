import {INTEGRATION_MODULE_RUNTIME} from "./generated-runtime";
import {getBuiltinIntegration} from "./runtime";
export function dispatchAdminIntegration(path:string,method:string){
 return async (request:Request,{params}:{params:Promise<{integrationId:string}>})=>{
  const {integrationId}=await params;
  const server=INTEGRATION_MODULE_RUNTIME[integrationId]?.entrypoints?.server;
  if(!getBuiltinIntegration(integrationId)||typeof server?.handleAdminRequest!=="function")return Response.json({error:"Integration route not found."},{status:404});
  return server.handleAdminRequest(request,path,method);
 };
}
