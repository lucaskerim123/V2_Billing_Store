// @ts-check
/** Read rank values from the authoritative Billing Store rank function.
 * @param {{rpc:(name:string,args:{p_slug:string})=>PromiseLike<{data:any,error:any}>}} db
 * @param {readonly {id?:string,slug?:string,code?:string}[]} groups
 * @returns {Promise<Record<string,number>>}
 */
export async function loadStaffGroupRanks(db,groups){
 const entries=await Promise.all(groups.map(async group=>{
  const code=String(group.slug||group.code||group.id||"");
  if(!code)throw new Error("Billing Store staff group has no code.");
  const {data,error}=await db.rpc("staff_group_rank",{p_slug:code});
  if(error)throw new Error(error.message||"Billing Store rank unavailable.");
  if(typeof data!=="number"||!Number.isInteger(data)||data<0)throw new Error("Invalid Billing Store rank for "+code);
  return /** @type {[string,number]} */ ([code,data]);
 }));
 return Object.fromEntries(entries);
}
/** Return real group/department pairs, never generated groups.
 * @param {readonly string[]} groupCodes
 * @param {readonly {department_id:string,position_rank?:number|null}[]} memberships
 * @param {readonly {id:string,slug?:string,enabled?:boolean}[]} departments
 * @param {Record<string,number>} ranks
 */
export function staffGroupDepartmentAssignments(groupCodes,memberships,departments,ranks){
 const assigned=groupCodes.filter(code=>ranks[code]>=1&&ranks[code]<=5);
 const fallback=assigned.length?Math.min(...assigned.map(code=>ranks[code])):0;
 /** @type {Map<string,{group_code:string,department_code:string}>} */
 const result=new Map();
 for(const member of memberships){
  const dept=departments.find(d=>String(d.id)===String(member.department_id)&&d.enabled!==false);
  if(!dept)continue;
  const rank=member.position_rank==null?fallback:Number(member.position_rank);
  const group=assigned.find(code=>ranks[code]===rank);
  if(!group)continue;
  const department=String(dept.slug||dept.id);
  result.set(group+"|"+department,{group_code:group,department_code:department});
 }
 return [...result.values()].sort((a,b)=>a.department_code.localeCompare(b.department_code)||a.group_code.localeCompare(b.group_code));
}
