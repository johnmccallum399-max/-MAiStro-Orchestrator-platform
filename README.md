# MAiStro Orchestrator: Gemini model router

Zero-dependency TypeScript (Node 22+, no build step, no network needed
for the tests). Routes Gemini requests across fallback chains while
respecting per-model rate limits at 90% of each ceiling.

## Why

Tier 1 TTS limits are tiny: 10 requests/minute and 100 requests/day per
model. One line per call burns the day in minutes. This router packs
lines into fewer calls, caches repeated speech, paces requests inside
the RPM/TPM windows, and fails over to the next model when one is
exhausted or erroring.

## Use

```ts
import { CHAINS, createGeminiRouter, createGeminiTransport, packLines } from "./src/index.ts";

const router = createGeminiRouter();
const transport = createGeminiTransport(process.env.GEMINI_API_KEY!);

// Text
const { modelId, result } = await router.run(CHAINS.text, {
  pacingText: prompt,
  body: { contents: [{ parts: [{ text: prompt }] }] },
}, transport);

// Speech: pack first, then call once per pack
for (const chunk of packLines(lines)) {
  await router.run(CHAINS.tts, {
    pacingText: chunk,
    body: {
      contents: [{ parts: [{ text: chunk }] }],
      generationConfig: {
        responseModalities: ["AUDIO"],
        speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: "Kore" } } },
      },
    },
  }, transport);
}
```

Chains: `text` (Flash, then Flash-Lite), `fast` (Flash-Lite, then
Flash), `tts` (Flash TTS, then Flash-Lite TTS).

## Verify before relying on it

- **Limits** in `src/gemini.ts` are Tier 1 readings from AI Studio
  pages. Google publishes no guaranteed per-model table; check your
  own project's rate-limit page and adjust.
- **API key** must belong to the project with Tier 1 billing. Limits
  attach to the project, not the key.
- **Token counts** are estimated at ~4 characters per token. Fine for
  pacing, not for billing.
- Daily counts reset on UTC date change here; Google resets at
  midnight Pacific. Conservative, not exact.

## Tests

```sh
npm test
```

Virtual-clock tests cover the RPM/TPM windows, daily quota, failover,
Retry-After handling, 4xx behaviour, and backoff. No network, no key.
