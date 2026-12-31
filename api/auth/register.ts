import { readDB, User, writeDB } from "../_lib/db.js";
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
    const { email, name, role } = body;

    if (!email || !name || !role) {
      sendError(res, 400, "Missing required fields");
      return;
    }

    if (role !== "user" && role !== "company") {
      sendError(res, 400, "Invalid role. Expected 'user' or 'company'.");
      return;
    }

    const db = readDB();
    const existing = db.users.find((u) => u.email.toLowerCase() === String(email).toLowerCase());
    if (existing) {
      sendJson(res, 200, { success: true, user: existing, message: "User loaded successfully" });
      return;
    }

    const newUser: User = {
      id: "user_" + Math.random().toString(36).substring(2, 11),
      email: String(email).trim(),
      name: String(name).trim(),
      role,
    };

    db.users.push(newUser);
    writeDB(db);
    sendJson(res, 201, { success: true, user: newUser, message: "User registered successfully" });
  } catch (err: any) {
    const status = Number(err?.status) || 500;
    sendError(res, status, err?.message || "Failed to register user.");
  }
}
