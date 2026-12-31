import express, { NextFunction, Request, Response } from "express";
import { AuditHttpError, runWebsiteAudit } from "./audit.js";
import { handleChatMessage } from "./chat.js";
import { Application, isEphemeralStorage, readDB, User, writeDB } from "./db.js";
import { isGeminiConfigured } from "./gemini.js";
import { applyCors, sendError, sendJson } from "./http.js";

const app = express();

// CORS middleware for same-origin and optional cross-origin API deployments
app.use((req: Request, res: Response, next: NextFunction) => {
  if (applyCors(req, res)) {
    return;
  }
  next();
});

app.use(express.json({ limit: "10mb" }));

// Handle malformed JSON request bodies cleanly as JSON
app.use((err: any, _req: Request, res: Response, next: NextFunction) => {
  if (err && (err.type === "entity.parse.failed" || err instanceof SyntaxError)) {
    sendError(res, 400, "Invalid JSON request body.");
    return;
  }
  next(err);
});

// Health Check Endpoint
app.get("/api/health", (_req: Request, res: Response) => {
  sendJson(res, 200, {
    success: true,
    status: "ok",
    environment: process.env.VERCEL ? "vercel" : process.env.NODE_ENV || "development",
    aiConfigured: isGeminiConfigured(),
    ephemeralStorage: isEphemeralStorage(),
    timestamp: new Date().toISOString(),
  });
});

// Authentication Endpoints
app.post("/api/auth/register", (req: Request, res: Response) => {
  const { email, name, role } = req.body || {};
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
});

app.post("/api/auth/login", (req: Request, res: Response) => {
  const { email } = req.body || {};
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
});

// Internship Applications API
app.get("/api/applications", (_req: Request, res: Response) => {
  const db = readDB();
  sendJson(res, 200, { success: true, applications: db.applications || [] });
});

app.post("/api/applications", (req: Request, res: Response) => {
  const { userId, name, college, email, skills, portfolio, github, experience, targetUrl } = req.body || {};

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
});

app.patch("/api/applications/:id", (req: Request, res: Response) => {
  const { id } = req.params;
  const { status } = req.body || {};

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
});

// Website Audit Endpoint
app.post("/api/audit", async (req: Request, res: Response) => {
  try {
    const result = await runWebsiteAudit(req.body || {});
    sendJson(res, 200, result);
  } catch (err: any) {
    const status = err instanceof AuditHttpError ? err.status : Number(err?.status) || 500;
    const message = err?.message || "An unexpected error occurred during website analysis.";
    console.error(`[Audit API Error ${status}]:`, message);
    sendError(res, status, message);
  }
});

// AI Chatbot Consultant Endpoint
app.post("/api/chat", async (req: Request, res: Response) => {
  try {
    const result = await handleChatMessage(req.body || {});
    sendJson(res, 200, result);
  } catch (err: any) {
    const status = Number(err?.status) || 500;
    sendError(res, status, err?.message || "Failed to process chat message.");
  }
});

// Return consistent JSON 404 for any unknown /api route
app.all("/api/*", (req: Request, res: Response) => {
  sendError(res, 404, `API endpoint not found: ${req.method} ${req.originalUrl}`);
});

// Global error handler for API requests
app.use((err: any, req: Request, res: Response, next: NextFunction) => {
  if (req.path.startsWith("/api")) {
    console.error("[Express API Error]:", err);
    sendError(res, Number(err?.status) || 500, err?.message || "Internal server error.");
    return;
  }
  next(err);
});

export default app;
