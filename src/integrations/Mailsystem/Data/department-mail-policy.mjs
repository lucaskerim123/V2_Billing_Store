// @ts-check
/** @type {Record<string,number>} */
const ranks={"support":1,"customer-service-officer":2,"senior-support":3,"customer-service-supervisor":4,"customer-service-manager":5};
/** Return real group/department pairs, never generated groups.
 * @param {readonly string[]} groupCodes
 * @param {readonly {department_id:string,position_rank?:number|null}[]} memberships
 * @param {readonly {id:string,slug?:string,enabled?:boolean}[]} departments
 */
export function staffGroupDepartmentAssignments(groupCodes,memberships,departments){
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
