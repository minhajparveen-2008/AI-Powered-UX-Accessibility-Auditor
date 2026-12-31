import { AuditHttpError, runWebsiteAudit } from "./_lib/audit.js";
import {
  applyCors,
  getRequestMethod,
  parseJsonBody,
  sendError,
  sendJson,
  sendMethodNotAllowed,
} from "./_lib/http.js";

export default async function handler(req: any, res: any) {
  if (applyCors(req, res)) return;

  if (getRequestMethod(req) !== "POST") {
    sendMethodNotAllowed(res, ["POST"]);
    return;
  }

  try {
    const body = await parseJsonBody(req);
    const result = await runWebsiteAudit(body);
    sendJson(res, 200, result);
  } catch (err: any) {
    const status = err instanceof AuditHttpError ? err.status : Number(err?.status) || 500;
    const message = err?.message || "An unexpected error occurred during website analysis.";
    console.error(`[Vercel /api/audit Error ${status}]:`, message);
    sendError(res, status, message);
  }
}
