// Next.js route adapter; implementation belongs to the integration package.
import {dispatchAdminIntegration} from "@/lib/integrations/admin-dispatch";
export const runtime="nodejs";
export const GET=dispatchAdminIntegration("mail-access","GET");
export const PUT=dispatchAdminIntegration("mail-access","PUT");
