import { HttpError, ModelRouter } from "./modelRouter.ts";
import type { ModelSpec } from "./modelRouter.ts";

/**
 * Tier 1 limits, read from AI Studio rate-limit pages (Oct-Dec 2026
 * readings). Google does not publish a guaranteed per-model table and
 * limits attach to the project, not the key, so verify against your own
 * project's AI Studio page before relying on these numbers.
 *
 * Text:  Flash 1,000 RPM / 2M TPM / 10,000 RPD.
 *        Flash-Lite 4,000 RPM / 150,000 RPD (TPM not published; the
 *        4M figure here is a pacing placeholder, not a Google number).
 * TTS:   both 3.8 TTS models 10 RPM / 10K TPM / 100 RPD on Tier 1.
 *        That tiny daily cap is the whole reason this router exists:
 *        pack lines and cache speech, or 100 calls vanish fast.
 */
export const GEMINI_MODELS: ModelSpec[] = [
  { id: "gemini-3.8-flash", limits: { rpm: 1000, tpm: 2_000_000, rpd: 10_000 } },
  { id: "gemini-3.5-flash-lite", limits: { rpm: 4000, tpm: 4_000_000, rpd: 150_000 } },
  { id: "gemini-3.8-flash-tts", limits: { rpm: 10, tpm: 10_000, rpd: 100 } },
  { id: "gemini-3.8-flash-lite-tts", limits: { rpm: 10, tpm: 10_000, rpd: 100 } },
  // Still present in Gypsy's project (most-used TTS model on her
  // screenshot) despite a scheduled preview shutdown. Kept as the
  // last TTS fallback; if Google kills it, calls fail over past it
  // only on error, so remove it once AI Studio drops it.
  { id: "gemini-3.1-flash-tts-preview", limits: { rpm: 10, tpm: 10_000, rpd: 100 } },
];

export const CHAINS: Record<string, string[]> = {
  text: ["gemini-3.8-flash", "gemini-3.5-flash-lite"],
  fast: ["gemini-3.5-flash-lite", "gemini-3.8-flash"],
  tts: ["gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts", "gemini-3.1-flash-tts-preview"],
};

/** Rough pacing estimate only: ~4 characters per token. Not billing. */
export function estimateTokens(text: string): number {
  return Math.max(1, Math.ceil(text.length / 4));
}

/**
 * Pack short lines into as few TTS calls as possible under a character
 * budget, preserving order. Lines longer than the budget pass through
 * alone (splitting mid-line wrecks delivery).
 */
export function packLines(lines: string[], maxChars = 1500): string[] {
  const packed: string[] = [];
  let current = "";
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (!current) {
      current = trimmed;
    } else if (current.length + 1 + trimmed.length <= maxChars) {
      current += "\n" + trimmed;
    } else {
      packed.push(current);
      current = trimmed;
    }
  }
  if (current) packed.push(current);
  return packed;
}

/** In-memory cache for repeated speech: same voice + text, one call. */
export class SpeechCache {
  private readonly store = new Map<string, unknown>();
  private key(voice: string, text: string): string {
    return voice + "\u0000" + text;
  }
  get(voice: string, text: string): unknown {
    return this.store.get(this.key(voice, text));
  }
  set(voice: string, text: string, audio: unknown): void {
    this.store.set(this.key(voice, text), audio);
  }
  get size(): number {
    return this.store.size;
  }
}

export interface GeminiRequest {
  /** Full generateContent request body, minus the model. */
  body: Record<string, unknown>;
  /** Text used only for token pacing. */
  pacingText?: string;
}

/**
 * REST transport for the Gemini API. The API key must come from the
 * project that holds the Tier 1 billing, or the limits above are fiction.
 */
export function createGeminiTransport(apiKey: string, fetchFn: typeof fetch = fetch) {
  if (!apiKey) throw new Error("GEMINI_API_KEY is required");
  return async (modelId: string, request: GeminiRequest): Promise<unknown> => {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelId}:generateContent`;
    const res = await fetchFn(url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
      body: JSON.stringify(request.body),
    });
    if (!res.ok) {
      const retryAfter = res.headers.get("retry-after");
      let retryAfterMs: number | undefined;
      if (retryAfter) {
        const seconds = Number(retryAfter);
        if (Number.isFinite(seconds)) retryAfterMs = seconds * 1000;
        else {
          const when = Date.parse(retryAfter);
          if (Number.isFinite(when)) retryAfterMs = Math.max(0, when - Date.now());
        }
      }
      const detail = await res.text().catch(() => "");
      throw new HttpError(res.status, `Gemini ${modelId} ${res.status}: ${detail.slice(0, 300)}`, retryAfterMs);
    }
    return res.json();
  };
}

export function createGeminiRouter(): ModelRouter {
  return new ModelRouter(GEMINI_MODELS, {
    estimateTokens: (req) => estimateTokens((req as GeminiRequest).pacingText ?? ""),
  });
}
