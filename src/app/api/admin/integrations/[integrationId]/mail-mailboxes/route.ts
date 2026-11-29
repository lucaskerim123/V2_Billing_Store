// Next.js route adapter; implementation belongs to the integration package.
import {dispatchAdminIntegration} from "@/lib/integrations/admin-dispatch";
export const runtime="nodejs";
export const POST=dispatchAdminIntegration("mail-mailboxes","POST");
