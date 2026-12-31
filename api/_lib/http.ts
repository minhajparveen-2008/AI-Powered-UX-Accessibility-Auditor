export function getRequestMethod(req: any): string {
  return String(req?.method || "GET").toUpperCase();
}

export function applyCors(req: any, res: any): boolean {
  const origin = req?.headers?.origin;
  const configured = process.env.ALLOWED_ORIGINS
    ? process.env.ALLOWED_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  if (configured.length > 0 && !configured.includes("*")) {
    if (origin && configured.includes(origin)) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
    }
  } else {
    res.setHeader("Access-Control-Allow-Origin", "*");
  }

  res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
  res.setHeader("Cache-Control", "no-store");

  if (getRequestMethod(req) === "OPTIONS") {
    res.statusCode = 204;
    if (typeof res.end === "function") {
      res.end();
    }
    return true;
  }

  return false;
}

export function sendJson(res: any, status: number, payload: unknown): void {
  res.setHeader("Content-Type", "application/json; charset=utf-8");
  if (typeof res.status === "function" && typeof res.json === "function") {
    res.status(status).json(payload);
    return;
  }
  res.statusCode = status;
  res.end(JSON.stringify(payload));
}

export function sendError(
  res: any,
  status: number,
  message: string,
  extra?: Record<string, unknown>
): void {
  sendJson(res, status, {
    success: false,
    error: message,
    ...(extra || {}),
  });
}

export function sendMethodNotAllowed(res: any, allowedMethods: string[]): void {
  res.setHeader("Allow", allowedMethods.join(", "));
  sendError(res, 405, `Method not allowed. Expected: ${allowedMethods.join(", ")}.`);
}

export async function parseJsonBody(req: any): Promise<Record<string, any>> {
  if (req?.body !== undefined && req?.body !== null) {
    if (typeof req.body === "object" && !Buffer.isBuffer(req.body)) {
      return req.body;
    }
    const rawStr = Buffer.isBuffer(req.body) ? req.body.toString("utf-8") : String(req.body);
    if (!rawStr.trim()) {
      return {};
    }
    try {
      const parsed = JSON.parse(rawStr);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
      throw new Error("JSON payload must be an object.");
    } catch {
      const err: any = new Error("Invalid JSON request body.");
      err.status = 400;
      throw err;
    }
  }

  // Fallback for raw Node.js IncomingMessage streams when body is not pre-parsed
  if (typeof req?.on === "function" && !req.readableEnded) {
    const chunks: Buffer[] = [];
    for await (const chunk of req) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString("utf-8").trim();
    if (!raw) {
      return {};
    }
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
      throw new Error("JSON payload must be an object.");
    } catch {
      const err: any = new Error("Invalid JSON request body.");
      err.status = 400;
      throw err;
    }
  }

  return {};
}
