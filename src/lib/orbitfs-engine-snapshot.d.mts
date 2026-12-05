export type EngineInventoryFile={file:string;component:string;sha256:string;size:number;data?:string};
export function composeEngineSnapshot(previous:EngineInventoryFile[],incoming:EngineInventoryFile[],components:string[]):Array<EngineInventoryFile&{origin:"previous"|"package"}>;
