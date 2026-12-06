// Compose immutable Base snapshots without dropping earlier successful patches.
export function composeBaseReleaseFiles(baseFiles, previousPatches, nextPatch) {
  const merged = new Map(baseFiles.map(file => [file.file, file]));
  const apply = patch => {
    for (const path of patch.deletePaths || []) merged.delete(path);
    for (const file of patch.files || []) merged.set(file.file, file);
  };
  for (const patch of previousPatches) apply(patch);
  apply(nextPatch);
  return [...merged.values()].sort((a,b)=>a.file.localeCompare(b.file));
}


// A patch is a delta from one immutable Base source head, not a full snapshot.
export function assertBasePatchSuccessor(head,source,next){
 const sha=value=>typeof value==="string"&&/^[a-f0-9]{40}$/i.test(value);
 if(!head?.releaseId||!head.version||!sha(head.sourceCommit)||!source||!source.repository||!source.ref||source.baselineReleaseId!==head.releaseId||source.baselineVersion!==head.version||!sha(source.baselineSourceCommit)||source.baselineSourceCommit.toLowerCase()!==head.sourceCommit.toLowerCase()||!sha(source.commit)||source.commit.toLowerCase()===head.sourceCommit.toLowerCase()||!next?.releaseId||next.releaseId===head.releaseId||!next.version)throw Object.assign(new Error("Base patch baseline does not match the exact installed release and source commit. Apply the missing approved patch in order."),{code:"BASE_UPDATE_PATCH_BASELINE_MISMATCH",status:409});
 return {releaseId:next.releaseId,version:next.version,sourceCommit:source.commit.toLowerCase()};
}
