import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { runInNewContext } from "node:vm";
import ts from "typescript";

const require = createRequire(import.meta.url);

const source = readFileSync(new URL("../src/integrations/Mailsystem/Data/remote-staff.ts", import.meta.url), "utf8");
const moduleSource = readFileSync(new URL("../src/integrations/Mailsystem/Data/module.ts", import.meta.url), "utf8");
const typesSource = readFileSync(new URL("../src/integrations/Mailsystem/Data/remote-staff-types.ts", import.meta.url), "utf8");
const manifest = JSON.parse(readFileSync(new URL("../src/integrations/Mailsystem/manifest.json", import.meta.url), "utf8"));

test("remote login provisioning requires an active, fully mapped remote identity", () => {
  assert.match(source, /export async function provisionRemoteStaffLogin/);
  assert.match(source, /synced\.remote_user\.status !== "active"/);
  assert.match(source, /synced\.access\.state === "pending_review"/);
  assert.match(source, /exchangeRemoteIdentity\(assertion\)/);
});

test("remote actor assertions are short-lived RS256 assertions with manager-configured issuer and audience", () => {
  assert.match(source, /createSign\("RSA-SHA256"\)/);
  assert.match(source, /getMailRemoteIdentityConfig/);
  assert.match(source, /exp: nowSeconds \+ 120/);
  assert.match(source, /jti: randomUUID\(\)/);
});

test("remote staff API exposes group sync, session lifecycle and delegated permission assignment", () => {
  assert.match(typesSource, /group_codes\?: string\[\]/);
  assert.match(source, /syncRemoteStaff\(input: RemoteStaffSyncInput\)/);
  assert.match(source, /body: JSON\.stringify\(input\)/);
  assert.match(moduleSource, /assignRemoteAdminPermissions/);
  assert.match(moduleSource, /refreshRemoteSession/);
  assert.match(moduleSource, /terminateRemoteStaff/);
});

test("remote staff sync sends group assignments without changing omitted or empty arrays", async () => {
  const requests = [];
  const compiled = ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 },
  });
  const exports = {};
  runInNewContext(compiled.outputText, {
    exports,
    require(id) {
      if (id === "node:crypto") return require(id);
      if (id === "./config") return {
        getMailModuleConfig: async () => ({ baseUrl: "https://mail.example.test", apiKey: "test-key" }),
      };
      throw new Error("Unexpected dependency: " + id);
    },
    fetch: async (url, init) => {
      requests.push({ url, init });
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });

  for (const groups of [["support", "billing"], [], undefined]) {
    const input = {
      event_id: "event-" + requests.length,
      source_revision: 1,
      user: {
        external_user_id: "staff-1",
        status: "active",
        role_codes: ["staff"],
        department_codes: ["billing"],
        ...(groups === undefined ? {} : { group_codes: groups }),
      },
    };
    await exports.syncRemoteStaff(input);
    const { url, init } = requests.at(-1);
    assert.equal(url, "https://mail.example.test/api/integrations/remote-staff/sync");
    assert.equal(init.method, "POST");
    assert.equal(init.headers.Authorization, "Bearer test-key");
    assert.equal(init.headers["Idempotency-Key"], input.event_id);
    assert.deepEqual(JSON.parse(init.body), input);
  }
  assert.equal(requests.length, 3);
});

test("integration manifest advertises remote login and delegated permission features", () => {
  assert.ok(manifest.features.includes("remote-login-provisioning"));
  assert.ok(manifest.features.includes("delegated-remote-admin-permissions"));
});

const managerPage = readFileSync(new URL("../src/app/admin/integrations/page.tsx", import.meta.url), "utf8");
const mailSettingsPage = readFileSync(new URL("../src/integrations/Mailsystem/Pages/mail-settings/page.tsx", import.meta.url), "utf8");
const connectionRoute = readFileSync(new URL("../src/app/api/admin/integrations/[integrationId]/mail-connection/route.ts", import.meta.url), "utf8");
const directoryRoute = readFileSync(new URL("../src/app/api/admin/integrations/[integrationId]/mail-directory/route.ts", import.meta.url), "utf8");

test("Integration Manager owns Mail System lifecycle, credentials and automatic remote trust setup", () => {
  assert.match(managerPage, /Mail System Core URL/);
  assert.match(managerPage, /Save connection/);
  assert.match(managerPage, /Install/);
  assert.match(managerPage, /Uninstall/);
  assert.match(connectionRoute, /generateKeyPairSync\("rsa"/);
  assert.match(connectionRoute, /register-key/);
  assert.match(connectionRoute, /encryptedRemoteIdentity/);
});

test("Mail Settings contains working templates and routing UI without core credentials", () => {
  assert.match(mailSettingsPage, /Edit template/);
  assert.match(mailSettingsPage, /saveConfiguration/);
  assert.match(mailSettingsPage, /Sender mailbox/);
  assert.doesNotMatch(mailSettingsPage, /MailModuleConsole/);
  assert.doesNotMatch(mailSettingsPage, /privateKey|apiKey|baseUrl/);
  assert.match(managerPage, /Open Mail Settings/);
});

test("Billing Store directory sync detects roles, departments, groups and permission flags", () => {
  assert.match(directoryRoute, /admin_get_staff_snapshot/);
  assert.match(directoryRoute, /profile_role/);
  assert.match(directoryRoute, /support_department_staff/);
  assert.match(directoryRoute, /group_ids/);
  assert.match(directoryRoute, /permissions: Object\.entries/);
  assert.match(directoryRoute, /remote-staff\/sync/);
  assert.match(directoryRoute, /complete_snapshot/);
  assert.doesNotMatch(directoryRoute, /\\n\\s+failures:/, "directory response must use valid TypeScript line breaks, not an escaped newline token");
});

const accessManager = readFileSync(new URL("../src/integrations/Mailsystem/Data/access-manager.tsx", import.meta.url), "utf8");

test("Billing Store owns access configuration and provides manual sync", () => {
  assert.match(accessManager, /Save access and sync/);
  assert.match(accessManager, /onSave\(/);
  assert.match(accessManager, /Sync now/);
  assert.match(mailSettingsPage, /MailAccessManager/);
  assert.match(mailSettingsPage, /mail-directory/);
  assert.match(mailSettingsPage, /Enable ready events/);
});

test("directory catalogue and staff sync use the same canonical profile role", () => {
  assert.match(directoryRoute, /const roleCode = .*member\.profile_role/);
  assert.match(directoryRoute, /const code = roleCode\(member\)/);
  assert.match(directoryRoute, /const role = roleCode\(member\)/);
  assert.match(directoryRoute, /role_codes: \[role\]/);
});

test("directory sync repairs signing trust using the saved connection", () => {
  assert.match(directoryRoute, /getMailRemoteIdentityConfig/);
  assert.match(directoryRoute, /register-key/);
  assert.match(directoryRoute, /createPublicKey/);
  assert.ok(directoryRoute.indexOf("register-key") < directoryRoute.indexOf("/remote-staff/directory"));
});


// Execute the actual directory route with fake database and Mail System boundaries.
function directoryHarness(snapshot, policy = {departmentMailGroups:()=>[],staffDepartmentMailGroups:()=>[]}, remoteFetch) {
  const calls = [];
  const departments = [{ id: "dep-1", slug: "help", name: "Help" }];
  const db = {
    rpc: async () => ({ data: snapshot, error: null }),
    from(table) {
      if (table === "app_integrations") return { select: () => ({ eq: () => ({ maybeSingle: async () => ({ data: { installed: true, enabled: true } }) }) }) };
      if (table === "support_departments") return { select: () => ({ eq: async () => ({ data: departments }) }) };
      if (table === "support_department_staff") return { select: async () => ({ data: [{ user_id: "user-1", department_id: "dep-1" }] }) };
      throw new Error("Unexpected table: " + table);
    },
  };
  const mockedModules = {
    "@/integrations/Mailsystem/Data/department-mail-policy.mjs": policy,
    "@/lib/integrations/admin-context": {
      requireIntegrationAdmin: async () => ({ db, access: {} }),
      hasIntegrationPermission: () => true,
      integrationErrorResponse: (error) => Response.json({ error: error.message }, { status: error.status || 500 }),
    },
    "@/integrations/Mailsystem/Data/config": {
      getMailModuleConfig: async () => ({ baseUrl: "https://mail.example.test", apiKey: "fake-key" }),
      getMailRemoteIdentityConfig: async () => ({ privateKey: "fake-private-key", keyId: "key-1", issuer: "billing", audience: "mail" }),
    },
    "node:crypto": { randomUUID: () => "event-1", createPublicKey: () => ({ export: () => ({ kty: "RSA" }) }) },
  };
  const exports = {};
  const compiled = ts.transpileModule(directoryRoute, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } }).outputText;
  runInNewContext(compiled, {
    exports, Response, AbortSignal,
    require: (name) => { if (!(name in mockedModules)) throw new Error("Unexpected module: " + name); return mockedModules[name]; },
    fetch: async (url, options) => { const call={ path: new URL(url).pathname, body: JSON.parse(options.body) }; calls.push(call); return remoteFetch?remoteFetch(call):Response.json({ ok: true }); },
  });
  return { calls, POST: exports.POST };
}

test("directory sync rejects an incomplete or invalid snapshot before contacting Mail System", async () => {
  for (const snapshot of [null, { groups: [] }, { members: [], groups: null }, { members: [{ status: "active" }], groups: [] }, { members: [{ user_id: "user-1", status: "unknown" }], groups: [] }, { members: [{ user_id: "user-1", status: "active" }, { user_id: "user-1", status: "active" }], groups: [] }]) {
    const { POST, calls } = directoryHarness(snapshot);
    const response = await POST(new Request("https://billing.example.test"));
    assert.equal(response.status, 503);
    assert.equal(calls.length, 0);
  }
});

test("directory sync transmits group and department codes and preserves non-active staff status", async () => {
  const groups = [{ id: "group-1", slug: "support", name: "Support", permissions: { "support.view": true } }];
  const { POST, calls } = directoryHarness({ groups, members: [{ user_id: "user-1", status: "locked", profile_role: "support", group_ids: ["group-1"] }] });
  const response = await POST(new Request("https://billing.example.test"));
  assert.equal(response.status, 200);
  assert.equal((await response.json()).ok, true);
  const sync = calls.find((call) => call.path.endsWith("/sync"));
  assert.deepEqual(sync.body.user.group_codes, ["support"]);
  assert.deepEqual(sync.body.user.department_codes, ["help"]);
  assert.deepEqual(sync.body.user.role_codes, ["support"]);
  assert.equal(sync.body.user.status, "locked");
  assert.deepEqual(calls.at(-1).body.user_ids, ["user-1"]);
  assert.equal(calls.at(-1).body.complete_snapshot, true);
});

test("department mailbox rank derives only from valid department membership and assigned ranks",async()=>{
 const {departmentMailGroups,staffDepartmentMailGroups}=await import("../src/integrations/Mailsystem/Data/department-mail-policy.mjs");
 const deps=[{id:"a",slug:"general-support"},{id:"b",slug:"advanced-general-support"},{id:"c",slug:"technical-support"},{id:"d",slug:"sales-enquiries"}];
 assert.equal(departmentMailGroups(deps).length,15);
 assert.deepEqual(staffDepartmentMailGroups(["support","senior-support"],[{department_id:"a",position_rank:1},{department_id:"c",position_rank:3}],deps),["mail-dept-general-rank-1","mail-dept-technical-rank-3"]);
 assert.deepEqual(staffDepartmentMailGroups(["support"],[{department_id:"b",position_rank:3}],deps),[]);
 assert.deepEqual(staffDepartmentMailGroups(["support","senior-support"],[{department_id:"a",position_rank:null}],deps),["mail-dept-general-rank-1"]);
 assert.deepEqual(staffDepartmentMailGroups(["senior-support"],[{department_id:"b",position_rank:3}],deps),["mail-dept-general-rank-3"]);
 assert.deepEqual(staffDepartmentMailGroups(["senior-support"],[],deps),[]);
 assert.deepEqual(staffDepartmentMailGroups(["support"],[{department_id:"d",position_rank:1}],deps),["mail-dept-sales-rank-1"]);
});

test("directory synchronization reports pending and failed users without reconciling an incomplete snapshot",async()=>{
 const members=["pending","timeout","success","review"].map(id=>({user_id:id,status:"active",profile_role:"support",group_ids:[]}));
 const {POST,calls}=directoryHarness({groups:[],members},undefined,call=>{
  if(!call.path.endsWith("/sync"))return Response.json({ok:true});
  switch(call.body.user.external_user_id){
   case "pending":return Response.json({status:"processing"},{status:202});
   case "timeout":throw new Error("Network timeout");
   case "review":return Response.json({ok:true,access:{state:"pending_review",pending_review:true}});
   default:return Response.json({ok:true,access:{state:"applied"}});
  }
 });
 const response=await POST(new Request("https://billing.example.test"));
 const result=await response.json();
 assert.equal(response.status,200);
 assert.equal(result.ok,false);
 assert.equal(result.users.synced,2);
 assert.equal(result.users.failed,2);
 assert.equal(result.users.pendingReview,1);
 assert.ok(result.failures.some(item=>item.external_user_id==="timeout"));
 assert.ok(result.failures.some(item=>item.external_user_id==="pending"));
 assert.equal(calls.some(call=>call.body.complete_snapshot===true),false);
});

test("combined mailbox selectors retain independent department identity",async()=>{
 const {readFile}=await import("node:fs/promises");
 const ui=await readFile(new URL("../src/integrations/Mailsystem/Data/access-manager.tsx",import.meta.url),"utf8");
 const api=await readFile(new URL("../src/app/api/admin/integrations/[integrationId]/mail-access/route.ts",import.meta.url),"utf8");
 assert.match(ui,/group_department/); assert.match(ui,/r.department_code===department/); assert.match(api,/encodeURIComponent\(rule.department_code\)/);
});
