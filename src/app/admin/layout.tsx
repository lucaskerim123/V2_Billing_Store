import type { ReactNode } from "react";
import "@/themes/active/admin.css";
import AdminLayoutClient from "./AdminLayoutClient";
import {readAuthoritySourceState} from "@/lib/authority-source-state";

type GithubProfileStatus="primary"|"fallback"|"unknown";

async function githubProfileStatus():Promise<GithubProfileStatus>{
  try{
    const body=await readAuthoritySourceState();
    if(body.mode==="fallback")return "fallback";
    if(body.mode==="main")return "primary";
  }catch{}
  return "unknown";
}

export default async function AdminLayout({ children }: { children: ReactNode }) {
  const githubProfile=await githubProfileStatus();
  return <AdminLayoutClient githubProfile={githubProfile}>{children}</AdminLayoutClient>;
}
