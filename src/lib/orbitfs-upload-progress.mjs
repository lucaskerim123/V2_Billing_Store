// A failed upload stops scheduling new work, but already-started calls are
// drained before the operation reports failure. Progress is acknowledgement-only.
export async function runAcknowledgedUploads(count,upload,onProgress,{concurrency=6,now=Date.now}={}){
 if(!Number.isSafeInteger(count)||count<0||!Number.isSafeInteger(concurrency)||concurrency<1)throw new Error("Invalid upload work count");
 let cursor=0,acknowledged=0,failed=false,failure,lastCount=0,lastAt=now(),report=Promise.resolve();
 function stop(error){if(!failed){failed=true;failure=error;}}
 async function record(){
  if(!onProgress||failed)return;
  const snapshot=acknowledged,stamp=now();
  if(snapshot<=lastCount||(snapshot!==count&&snapshot-lastCount<25&&stamp-lastAt<1000))return;
  lastCount=snapshot;lastAt=stamp;
  report=report.then(async()=>{if(!failed)await onProgress(snapshot,count);}).catch(stop);
  await report;
 }
 const workers=Array.from({length:Math.min(concurrency,count)},async()=>{
  while(!failed){
   const index=cursor++;
   if(index>=count)return;
   try{await upload(index);acknowledged++;await record();}
   catch(error){stop(error);}
  }
 });
 await Promise.all(workers);
 await report;
 if(failed)throw failure;
 return acknowledged;
}
