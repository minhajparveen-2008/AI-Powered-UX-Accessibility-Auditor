import { Application, readDB, writeDB } from "../_lib/db.js";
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

  const method = getRequestMethod(req);

  if (method === "GET") {
    const db = readDB();
    sendJson(res, 200, { success: true, applications: db.applications || [] });
    return;
  }

  if (method === "POST") {
    try {
      const body = await parseJsonBody(req);
      const { userId, name, college, email, skills, portfolio, github, experience, targetUrl } = body;

      if (!userId || !name || !email || !skills || !college) {
        sendError(res, 400, "Missing required profile details");
        return;
      }

      const db = readDB();
      const newApp: Application = {
        id: "app_" + Math.random().toString(36).substring(2, 11),
        userId: String(userId),
        name: String(name).trim(),
        college: String(college).trim(),
        email: String(email).trim(),
        skills: String(skills).trim(),
        portfolio: portfolio ? String(portfolio).trim() : "",
        github: github ? String(github).trim() : "",
        experience: experience ? String(experience).trim() : "",
        targetUrl: targetUrl ? String(targetUrl).trim() : "",
        status: "Pending",
        submittedAt: new Date().toISOString(),
      };

      if (!db.applications) db.applications = [];
      db.applications.push(newApp);
      writeDB(db);

      sendJson(res, 201, {
        success: true,
        application: newApp,
        message: "Contribution request submitted successfully!",
      });
    } catch (err: any) {
      const status = Number(err?.status) || 500;
      sendError(res, status, err?.message || "Failed to submit application.");
    }
    return;
  }

  sendMethodNotAllowed(res, ["GET", "POST"]);
}
