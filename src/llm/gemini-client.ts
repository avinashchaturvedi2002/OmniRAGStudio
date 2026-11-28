/**
 * GeminiClient
 * ─────────────────────────────────────────────────────────────────────────────
 * Wraps Google Gemini API (@google/genai) for two purposes:
 *   1. Vision / document digitization  → convertImageToMarkdown()
 *   2. Text generation / chat          → generate()
 *
 * Both methods are thin; all prompt engineering lives in the caller.
 *
 * Provider selection (in markdown-converter & ollama-client):
 *   GEMINI  →  Ollama  →  OpenAI  →  mock/error
 *
 * Configure via .env:
 *   GEMINI_API_KEY=your_key_here
 */

import { GoogleGenAI } from "@google/genai";

const VISION_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.1-pro-preview",
  "gemini-2.5-flash",
  "gemini-2.5-pro",
] as const;
const CHAT_MODELS = [
  "gemini-3.8-flash",
  "gemini-3.7-flash",
  "gemini-3.6-flash",
  "gemini-3.5-flash",
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-2.5-flash",
  "gemini-2.5-flash-lite",
] as const;

function isLlmDebugEnabled(): boolean {
  return process.env.LLM_DEBUG?.trim().toLowerCase() === "true";
}

function describeGeminiError(error: unknown, apiKeyOverride?: string): string {
  const details =
    error instanceof Error
      ? `${error.name}: ${error.message}`
      : String(error);
  const apiKey = apiKeyOverride?.trim() || process.env.GEMINI_API_KEY?.trim();
  return apiKey ? details.replaceAll(apiKey, "[REDACTED]") : details;
}

function isDailyQuotaError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : String(error);
  const hasRateLimitStatus =
    (typeof error === "object" &&
      error !== null &&
      "status" in error &&
      Number(error.status) === 429) ||
    /\b429\b|RESOURCE_EXHAUSTED/i.test(message);
  return hasRateLimitStatus && /per[\s_-]*day|daily/i.test(message);
}

function buildClient(apiKeyOverride?: string): GoogleGenAI | null {
  const apiKey = apiKeyOverride?.trim() || process.env.GEMINI_API_KEY?.trim();
  if (!apiKey) return null;
  return new GoogleGenAI({ apiKey });
}

// ─── Vision: image/document buffer → structured Markdown ─────────────────────

export async function geminiConvertImageToMarkdown(
  imageBuffer: Buffer,
  mimeType: string,
  systemPrompt: string,
  fileName: string,
  apiKeyOverride?: string
): Promise<string> {
  const ai = buildClient(apiKeyOverride);
  if (!ai) throw new Error("GEMINI_API_KEY is not set.");

  const b64 = imageBuffer.toString("base64");
  const debug = isLlmDebugEnabled();
  let md = "";

  for (let index = 0; index < VISION_MODELS.length; index++) {
    const model = VISION_MODELS[index]!;
    const startedAt = Date.now();

    if (debug) {
      console.info(`[Gemini] Vision request started (model=${model}).`);
    }

    try {
      const response = await ai.models.generateContent({
        model,
        contents: [
          {
            role: "user",
            parts: [
              { text: `${systemPrompt}\n\nDigitize this document (${fileName}) into structured Markdown:` },
              { inlineData: { data: b64, mimeType } },
            ],
          },
        ],
        config: { temperature: 0.1 },
      });

      md = response.text ?? "";
      if (debug) {
        console.info(
          `[Gemini] Vision request succeeded (model=${model}, elapsedMs=${Date.now() - startedAt}, ` +
          `textChars=${md.length}).`
        );
      }
      break;
    } catch (error) {
      if (debug) {
        console.error(
          `[Gemini] Vision request failed (model=${model}, elapsedMs=${Date.now() - startedAt}): ` +
          describeGeminiError(error, apiKeyOverride)
        );
      }

      if (!isDailyQuotaError(error) || index === VISION_MODELS.length - 1) {
        throw error;
      }

      if (debug) {
        console.warn(
          `[Gemini] Daily quota reached for ${model}; trying ${VISION_MODELS[index + 1]}.`
        );
      }
    }
  }

  // Strip any accidental code fences the model might wrap output in
  if (md.startsWith("```markdown")) md = md.slice("```markdown".length);
  else if (md.startsWith("```")) md = md.slice(3);
  if (md.endsWith("```")) md = md.slice(0, -3);

  return md.trim();
}

// ─── Text generation: used by AnswerGenerator / OllamaClient fallback ────────

export async function geminiGenerate(
  prompt: string,
  apiKeyOverride?: string
): Promise<string> {
  const ai = buildClient(apiKeyOverride);
  if (!ai) throw new Error("GEMINI_API_KEY is not set.");

  const debug = isLlmDebugEnabled();

  for (let index = 0; index < CHAT_MODELS.length; index++) {
    const model = CHAT_MODELS[index]!;
    const startedAt = Date.now();

    if (debug) {
      console.info(`[Gemini] Request started (model=${model}).`);
    }

    try {
      const response = await ai.models.generateContent({
        model,
        contents: [{ role: "user", parts: [{ text: prompt }] }],
        config: { temperature: 0.2 },
      });

      const text = response.text ?? "";
      if (debug) {
        console.info(
          `[Gemini] Request succeeded (model=${model}, elapsedMs=${Date.now() - startedAt}, ` +
          `textChars=${text.length}, finishReason=${response.candidates?.[0]?.finishReason ?? "unknown"}, ` +
          `inputTokens=${response.usageMetadata?.promptTokenCount ?? "unknown"}, ` +
          `outputTokens=${response.usageMetadata?.candidatesTokenCount ?? "unknown"}).`
        );
      }
      return text;
    } catch (error) {
      if (debug) {
        console.error(
          `[Gemini] Request failed (model=${model}, elapsedMs=${Date.now() - startedAt}): ` +
          describeGeminiError(error, apiKeyOverride)
        );
      }

      if (!isDailyQuotaError(error) || index === CHAT_MODELS.length - 1) {
        throw error;
      }

      if (debug) {
        console.warn(
          `[Gemini] Daily quota reached for ${model}; trying ${CHAT_MODELS[index + 1]}.`
        );
      }
    }
  }

  throw new Error("Gemini chat model list is empty.");
}

// ─── Availability check ───────────────────────────────────────────────────────

export function isGeminiConfigured(apiKeyOverride?: string): boolean {
  return !!(apiKeyOverride?.trim() || process.env.GEMINI_API_KEY?.trim());
}
