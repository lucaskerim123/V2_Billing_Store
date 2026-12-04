export function hasValidOrbitLicence(bindings, now = Date.now()) {
  return Array.isArray(bindings) && bindings.some(row => {
    if (row?.api_source !== "license_master") return false;
    const product = String(row.license_product_key || "").toLowerCase();
    if (product !== "orbitfs_base" && !product.startsWith("orbitfs_")) return false;
    if (!["active", "locked"].includes(row.authoritative_status)) return false;
    const expiry = row.authoritative_expires_at;
    return !expiry || (Number.isFinite(Date.parse(expiry)) && Date.parse(expiry) > now);
  });
}
