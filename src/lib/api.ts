export class ApiError extends Error {
  status: number;
  isNonJson: boolean;
  rawPreview?: string;

  constructor(message: string, status = 0, isNonJson = false, rawPreview?: string) {
    super(message);
    this.name = "ApiError";
    this.status = status;
    this.isNonJson = isNonJson;
    this.rawPreview = rawPreview;
  }
}

const rawApiBase = (import.meta.env.VITE_API_BASE_URL || "").trim().replace(/\/+$/, "");

export function getApiUrl(path: string): string {
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  return rawApiBase ? `${rawApiBase}${normalizedPath}` : normalizedPath;
}

function summarizeNonJsonBody(rawText: string): string {
  const singleLine = rawText.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
  if (!singleLine) return "(empty response body)";
  return singleLine.length > 140 ? `${singleLine.slice(0, 140)}...` : singleLine;
}

export async function apiRequest<T = any>(
  path: string,
  options?: RequestInit
): Promise<T> {
  const url = getApiUrl(path);
  let res: Response;

  try {
    res = await fetch(url, {
      ...options,
      headers: {
        ...(options?.body ? { "Content-Type": "application/json" } : {}),
        ...(options?.headers || {}),
      },
    });
  } catch (err: any) {
    const reason = err?.message ? ` (${err.message})` : "";
    throw new ApiError(
      `Network error: Unable to reach the API server at ${url}${reason}. Check your internet connection and verify the backend is deployed.`,
      0,
      false
    );
  }

  const contentType = (res.headers.get("content-type") || "").toLowerCase();
  const rawText = await res.text();
  const isJsonHeader = contentType.includes("application/json") || contentType.includes("+json");

  let parsed: any = null;
  if (rawText.trim()) {
    try {
      parsed = JSON.parse(rawText);
    } catch {
      const preview = summarizeNonJsonBody(rawText);
      const hint =
        res.status === 404
          ? " The API route was not found on this deployment — confirm the backend / Vercel API functions are deployed."
          : res.status === 401 || res.status === 403
          ? " The endpoint denied access (check Vercel Deployment Protection or authentication settings)."
          : res.status >= 500
          ? " The backend encountered a server error or timed out."
          : "";
      throw new ApiError(
        `Server returned a non-JSON response (HTTP ${res.status}): "${preview}".${hint}`,
        res.status,
        true,
        preview
      );
    }
  } else if (!res.ok) {
    throw new ApiError(
      `Request failed with HTTP ${res.status} ${res.statusText || ""} and an empty response body.`,
      res.status,
      true
    );
  }

  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new ApiError(
      `Invalid API response format from ${url} (HTTP ${res.status}).${isJsonHeader ? "" : " Expected a JSON object."}`,
      res.status,
      !isJsonHeader
    );
  }

  if (!res.ok) {
    const message =
      typeof parsed.error === "string" && parsed.error.trim()
        ? parsed.error.trim()
        : `Request failed with HTTP ${res.status} ${res.statusText || ""}.`;
    throw new ApiError(message, res.status, false);
  }

  return parsed as T;
}
