import type {NextRequest} from 'next/server';
import {NextResponse} from 'next/server';
import {standbyStoreUrl} from './lib/source-routing';
const CORE='https://lpopvzrgxsfedzkvjpac.supabase.co/functions/v1/mini-core';
const CANONICAL='https://incendiarynetworks.cc/api/source-state';
const URLS=['https://incendiarynetworks.cc/api/v2','https://panel.incendiarynetworks.cc/api/v2'];
function localRecovery(path:string,method:string){
 if(path==='/api/internal/mini-core/connection')return method==='POST';
 if(path==='/api/admin/settings/license-master')return method==='GET'||method==='POST';
 if(/^\/api\/auth\//.test(path))return true;
 if(['/api/account/activity','/api/admin/customers','/api/store/catalog'].includes(path)&&['GET','HEAD'].includes(method))return true;
 return !path.startsWith('/api/')&&!path.startsWith('/_next/')&&['GET','HEAD'].includes(method);
}
async function discover(url:string){
 try{const r=await fetch(url,{cache:'no-store',redirect:'error',signal:AbortSignal.timeout(3500),headers:{accept:'application/json'}});return r.ok?await r.json():null;}catch{return null;}
}
export async function proxy(request:NextRequest){
 const path=request.nextUrl.pathname;
 if(path==='/api/handover-health')return NextResponse.json({ready:true},{headers:{'cache-control':'no-store'}});
 const raw=await discover(CORE);
 const core=raw?.ok===true&&raw.core==='orbitfs-mini-core'&&raw.final_authorization===false&&raw.apiVersion==='v2'&&URLS.includes(raw.selectedUrl)&&['main','fallback'].includes(raw.mode)?raw:null;
 const standby=()=>NextResponse.json({error:'SOURCE_MODE_STANDBY',activeMode:'fallback'},{status:503,headers:{'cache-control':'no-store'}});
 if(core?.mode==='fallback')return standby();
 const local=localRecovery(path,request.method);
 const source=core&&local?null:await discover(core?new URL(core.selectedUrl).origin+'/api/source-state':CANONICAL);
 if(source?.mode==='fallback')return standby();
 if(local){
  if((core?.mode==='main'||source?.mode==='main')&&!path.startsWith('/api/')){const target=await standbyStoreUrl(request.url,request.method,request.headers.get('accept')||'');if(target)return NextResponse.redirect(target,307);}
  return NextResponse.next();
 }
 if(source?.mode!=='main')return NextResponse.json({error:'SOURCE_MODE_UNVERIFIED'},{status:503,headers:{'cache-control':'no-store'}});
 return NextResponse.next();
}
export const config={matcher:['/((?!_next/static|_next/image|favicon.ico).*)']};
