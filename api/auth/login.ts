import { readDB } from "../_lib/db.js";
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

  if (getRequestMethod(req) !== "POST") {
    sendMethodNotAllowed(res, ["POST"]);
    return;
  }

  try {
    const body = await parseJsonBody(req);
    const { email } = body;

    if (!email) {
      sendError(res, 400, "Email is required");
      return;
    }

    const db = readDB();
    const user = db.users.find((u) => u.email.toLowerCase() === String(email).toLowerCase());
    if (!user) {
      sendError(res, 404, "User not found. Please register first.");
      return;
    }

    sendJson(res, 200, { success: true, user });
  } catch (err: any) {
    const status = Number(err?.status) || 500;
    sendError(res, status, err?.message || "Failed to login.");
  }
}
