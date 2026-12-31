import { GoogleGenAI } from "@google/genai";

let cachedClient: GoogleGenAI | null = null;
let cachedKey: string | null = null;

export function getGeminiApiKey(): string | null {
  const key = process.env.GEMINI_API_KEY?.trim();
  if (!key || key === "MY_GEMINI_API_KEY") {
    return null;
  }
  return key;
}

export function isGeminiConfigured(): boolean {
  return getGeminiApiKey() !== null;
}

function getGeminiClient(): GoogleGenAI {
  const apiKey = getGeminiApiKey();
  if (!apiKey) {
    throw new Error("GEMINI_API_KEY is not configured.");
  }
  if (!cachedClient || cachedKey !== apiKey) {
    cachedClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        headers: {
          "User-Agent": "aistudio-build",
        },
      },
    });
    cachedKey = apiKey;
  }
  return cachedClient;
}

function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      }
    );
  });
}

export async function callGeminiWithFallback(params: {
  contents: any;
  config?: any;
  timeoutMs?: number;
}) {
  const ai = getGeminiClient();
  const timeoutMs = params.timeoutMs ?? 15000;
  const modelsToTry = ["gemini-3.5-flash", "gemini-flash-latest"];

  let lastError: any = null;
  for (const modelName of modelsToTry) {
    try {
      console.log(`[Gemini API] Requesting ${modelName}...`);
      const response = await withTimeout(
        ai.models.generateContent({
          contents: params.contents,
          config: params.config,
          model: modelName,
        }),
        timeoutMs,
        `Gemini model ${modelName}`
      );
      console.log(`[Gemini API] Success using ${modelName}`);
      return response;
    } catch (err: any) {
      console.warn(`[Gemini API] Model ${modelName} failed:`, err?.message || err);
      lastError = err;
    }
  }
  throw lastError || new Error("All Gemini model attempts failed.");
}
