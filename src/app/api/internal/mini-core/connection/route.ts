import {timingSafeEqual} from "node:crypto";
import {licenseDb} from "@/lib/license-api";
import {isMainApiUrl,readMiniCore} from "@/lib/mini-core";
export const dynamic="force-dynamic";
const reply=(body:unknown,status=200)=>Response.json(body,{status,headers:{"cache-control":"no-store"}});
export async function POST(req:Request){
 const key=String(process.env.MINI_CORE_API||process.env.MINI_CORE_API_TOKEN||"").trim(),supplied=/^Bearer ([A-Za-z0-9_-]+)$/.exec(req.headers.get("authorization")||"")?.[1]||"";
 if(!/^[A-Za-z0-9_-]{43,128}$/.test(key)||supplied.length!==key.length||!timingSafeEqual(Buffer.from(supplied),Buffer.from(key)))return reply({ok:false,code:"CORE_UNAUTHORIZED"},401);
 try{
  const raw=await req.text();if(raw.length>1024)return reply({ok:false,code:"CORE_INVALID_MIRROR"},400);
  const body=JSON.parse(raw);if(!body||Object.keys(body).some(k=>!["url","revision"].includes(k))||!isMainApiUrl(body.url)||typeof body.revision!=="string"||!/^[1-9][0-9]{0,14}$/.test(body.revision))return reply({ok:false,code:"CORE_INVALID_MIRROR"},400);
  const core=await readMiniCore();
  if(core.mode!=="main"||core.selectedUrl!==body.url||core.revision!==body.revision||core.syncState!=="syncing")return reply({ok:false,code:"CORE_REVISION_MISMATCH"},409);
  const {data,error}=await licenseDb().rpc("mini_core_mirror_connection",{p_url:body.url,p_revision:Number(body.revision)});
  const saved=Array.isArray(data)?data[0]:null;
  if(error||saved?.url!==body.url||saved?.revision!==body.revision)return reply({ok:false,code:"CORE_MIRROR_NOT_CONFIRMED"},409);
  return reply({ok:true,url:saved.url,revision:saved.revision});
 }catch{return reply({ok:false,code:"CORE_MIRROR_UNAVAILABLE"},503);}
}
