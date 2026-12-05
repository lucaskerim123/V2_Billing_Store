import Link from "next/link";

/** Compatibility landing page: each final-review queue owns its own state. */
export default function OrbitFSReleaseReview(){
 return <main className="orbitAdminPage">
  <header className="orbitAdminHeader"><div><p className="eyebrow">ORBITFS CONTROL · STAGE 3</p><h1>Release Control</h1><p className="muted">Choose a release system. License Manager owns technical approval; Billing Centre owns final customer review. Publication does not deploy infrastructure.</p></div></header>
  <section className="orbitCompactPanel">
   <div className="orbitPanelHead"><div><h2>Final review workspaces</h2></div></div>
   <div className="orbitAdminActions">
    <Link className="orbitAction orbitActionPrimary" href="/admin/orbitfs/base-deployment">Base Deployment releases</Link>
    <Link className="orbitAction orbitActionPrimary" href="/admin/orbitfs/update-release-deployer">System Updates</Link>
   </div>
  </section>
 </main>;
}
