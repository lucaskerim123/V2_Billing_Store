// Next.js route adapter; implementation belongs to the integration package.
import {dispatchAdminIntegration} from "@/lib/integrations/admin-dispatch";
export const runtime="nodejs";
export const GET=dispatchAdminIntegration("mail-connection","GET");
export const POST=dispatchAdminIntegration("mail-connection","POST");
