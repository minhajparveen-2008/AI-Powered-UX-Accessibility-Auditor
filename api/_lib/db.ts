import fs from "fs";
import path from "path";

export interface User {
  id: string;
  email: string;
  name: string;
  role: "user" | "company";
}

export interface Application {
  id: string;
  userId: string;
  name: string;
  college: string;
  email: string;
  skills: string;
  portfolio: string;
  github: string;
  experience: string;
  targetUrl: string;
  status: "Pending" | "Approved 👍" | "Rejected ⚠️";
  submittedAt: string;
}

export interface DatabaseSchema {
  applications: Application[];
  users: User[];
}

function resolveDbPath(): string {
  if (process.env.DB_PATH) {
    return process.env.DB_PATH;
  }
  if (process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) {
    return path.join("/tmp", "contributions.json");
  }
  return path.join(process.cwd(), "contributions.json");
}

let memoryStore: DatabaseSchema = { applications: [], users: [] };

export function readDB(): DatabaseSchema {
  const dbPath = resolveDbPath();
  try {
    if (!fs.existsSync(dbPath)) {
      return {
        applications: [...memoryStore.applications],
        users: [...memoryStore.users],
      };
    }
    const raw = fs.readFileSync(dbPath, "utf-8");
    const parsed = JSON.parse(raw);
    const normalized: DatabaseSchema = {
      applications: Array.isArray(parsed?.applications) ? parsed.applications : [],
      users: Array.isArray(parsed?.users) ? parsed.users : [],
    };
    memoryStore = normalized;
    return normalized;
  } catch (err) {
    console.warn("[DB] Falling back to in-memory store:", err);
    return {
      applications: [...memoryStore.applications],
      users: [...memoryStore.users],
    };
  }
}

export function writeDB(data: DatabaseSchema): void {
  memoryStore = {
    applications: Array.isArray(data?.applications) ? data.applications : [],
    users: Array.isArray(data?.users) ? data.users : [],
  };

  const dbPath = resolveDbPath();
  try {
    const dir = path.dirname(dbPath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.writeFileSync(dbPath, JSON.stringify(memoryStore, null, 2), "utf-8");
  } catch (err) {
    console.warn("[DB] Unable to persist database file (using in-memory fallback):", err);
  }
}

export function isEphemeralStorage(): boolean {
  return Boolean((process.env.VERCEL || process.env.AWS_LAMBDA_FUNCTION_NAME) && !process.env.DB_PATH);
}
