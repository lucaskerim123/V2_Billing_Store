import test from "node:test";
import assert from "node:assert/strict";
import {hasValidOrbitLicence} from "../src/lib/orbitfs-menu-eligibility.mjs";
const active={api_source:"license_master",license_product_key:"orbitfs_base",authoritative_status:"active"};
test("only authoritative usable OrbitFS licences unlock the menu",()=>{
 assert.equal(hasValidOrbitLicence([]),false);
 assert.equal(hasValidOrbitLicence([active]),true);
 assert.equal(hasValidOrbitLicence([{...active,authoritative_status:"locked"}]),true);
 for(const status of ["pending","expired","terminated","restricted","suspended"]) assert.equal(hasValidOrbitLicence([{...active,authoritative_status:status}]),false);
 assert.equal(hasValidOrbitLicence([{...active,license_product_key:"other_product"}]),false);
 assert.equal(hasValidOrbitLicence([{...active,api_source:"local"}]),false);
 assert.equal(hasValidOrbitLicence([{...active,authoritative_expires_at:"2020-01-01"}]),false);
 assert.equal(hasValidOrbitLicence([{...active,authoritative_expires_at:"invalid"}]),false);
});
