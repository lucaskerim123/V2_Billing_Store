// Next.js route adapter; implementation belongs to the integration package.
import {dispatchAdminIntegration} from "@/lib/integrations/admin-dispatch";
export const runtime="nodejs";
export const GET=dispatchAdminIntegration("mail-discovery","GET");
export const POST=dispatchAdminIntegration("mail-discovery","POST");
export const PUT=dispatchAdminIntegration("mail-discovery","PUT");
