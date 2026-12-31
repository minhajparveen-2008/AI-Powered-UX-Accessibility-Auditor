import { applyCors, getRequestMethod, sendJson, sendMethodNotAllowed } from "./_lib/http.js";
import { isGeminiConfigured } from "./_lib/gemini.js";
import { isEphemeralStorage } from "./_lib/db.js";

export default async function handler(req: any, res: any) {
  if (applyCors(req, res)) return;

  if (getRequestMethod(req) !== "GET") {
    sendMethodNotAllowed(res, ["GET"]);
    return;
  }

  sendJson(res, 200, {
    success: true,
    status: "ok",
    environment: process.env.VERCEL ? "vercel" : process.env.NODE_ENV || "production",
    aiConfigured: isGeminiConfigured(),
    ephemeralStorage: isEphemeralStorage(),
    timestamp: new Date().toISOString(),
  });
}
