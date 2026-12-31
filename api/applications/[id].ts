import { readDB, writeDB } from "../_lib/db.js";
import {
  applyCors,
  getRequestMethod,
  parseJsonBody,
  sendError,
  sendJson,
  sendMethodNotAllowed,
} from "../_lib/http.js";

export default async function handler(req: any, res: any) {
  if (applyCors(req, res)) return;

  if (getRequestMethod(req) !== "PATCH") {
    sendMethodNotAllowed(res, ["PATCH"]);
    return;
  }

  try {
    const rawId = req?.query?.id;
    const id = Array.isArray(rawId) ? rawId[0] : String(rawId || "").trim();
    if (!id) {
      sendError(res, 400, "Application ID is required.");
      return;
    }

    const body = await parseJsonBody(req);
    const { status } = body;

    if (!status || !["Approved 👍", "Rejected ⚠️", "Pending"].includes(status)) {
      sendError(res, 400, "Invalid status value");
      return;
    }

    const db = readDB();
    const appIndex = db.applications.findIndex((a) => a.id === id);
    if (appIndex === -1) {
      sendError(res, 404, "Application not found");
      return;
    }

    db.applications[appIndex].status = status;
    writeDB(db);

    sendJson(res, 200, {
      success: true,
      application: db.applications[appIndex],
      message: `Request status updated to: ${status}`,
    });
  } catch (err: any) {
    const status = Number(err?.status) || 500;
    sendError(res, status, err?.message || "Failed to update application.");
  }
}
