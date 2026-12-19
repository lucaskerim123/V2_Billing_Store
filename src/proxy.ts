import type {NextRequest} from 'next/server';
import {NextResponse} from 'next/server';
import {standbyStoreUrl} from './lib/source-routing';
import {readAuthoritySourceState} from './lib/authority-source-state';
function localRecovery(path:string,method:string){
 if(path==='/api/internal/mini-core/connection')return method==='POST';
 if(path==='/api/admin/settings/license-master')return method==='GET'||method==='POST';
 if(/^\/api\/auth\//.test(path))return true;
 if(['/api/account/activity','/api/admin/customers','/api/store/catalog'].includes(path)&&['GET','HEAD'].includes(method))return true;
 return !path.startsWith('/api/')&&!path.startsWith('/_next/')&&['GET','HEAD'].includes(method);
}
export async function proxy(request:NextRequest){
 const path=request.nextUrl.pathname;
 if(path==='/api/handover-health')return NextResponse.json({ready:true},{headers:{'cache-control':'no-store'}});
 const standby=()=>NextResponse.json({error:'SOURCE_MODE_STANDBY',activeMode:'fallback'},{status:503,headers:{'cache-control':'no-store'}});
 let source:Awaited<ReturnType<typeof readAuthoritySourceState>>|null=null;
 try{source=await readAuthoritySourceState();}catch(error){if(error instanceof Error&&error.message==='SOURCE_DISCOVERY_CORE_STANDBY')return standby();}
 const local=localRecovery(path,request.method);
 if(source?.mode==='fallback')return standby();
 if(local){
  if(source?.mode==='main'&&!path.startsWith('/api/')){const target=await standbyStoreUrl(request.url,request.method,request.headers.get('accept')||'');if(target)return NextResponse.redirect(target,307);}
  return NextResponse.next();
 }
 if(source?.mode!=='main')return NextResponse.json({error:'SOURCE_MODE_UNVERIFIED'},{status:503,headers:{'cache-control':'no-store'}});
 return NextResponse.next();
}
export const config={matcher:['/((?!_next/static|_next/image|favicon.ico).*)']};
