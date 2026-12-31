import { handleChatMessage } from "./_lib/chat.js";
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
    const result = await handleChatMessage(body);
    sendJson(res, 200, result);
  } catch (err: any) {
    const status = Number(err?.status) || 500;
    sendError(res, status, err?.message || "Failed to process chat message.");
  }
}
