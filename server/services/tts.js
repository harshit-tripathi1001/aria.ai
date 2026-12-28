/**
 * Sarvam Bulbul v4 Flash Text-to-Speech client.
 * Supports live `pace` (0.7–1.3) and `speaker` on every request, with timeout
 * and AbortSignal support for instant barge-in cancellation.
 */

import { config } from "../config.js";

/** Pick best Sarvam language_code for a given text and panel setting. */
export function pickTtsLanguageCode(text, settingLanguage = "Auto-detect") {
  if (settingLanguage === "English") return "en-IN";
  if (settingLanguage === "Hindi" || settingLanguage === "Hinglish") return "hi-IN";
  // Auto-detect: Devanagari script -> hi-IN; common Hinglish words -> hi-IN; else en-IN
  if (/[\u0900-\u097F]/.test(text)) return "hi-IN";
  if (/\b(aapka|mera|kahan|hai|hain|hoon|karti|karna|chahiye|nahi|haan|ji|bhai|please|abhi|mein|aur|kya|theek|kar|do|ek)\b/i.test(text)) {
    return "hi-IN";
  }
  return "en-IN";
}

function combineSignals(userSignal, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new Error(`TTS timeout after ${timeoutMs}ms`));
  }, timeoutMs);

  const onUserAbort = () => controller.abort(userSignal?.reason || new Error("Aborted"));
  if (userSignal) {
    if (userSignal.aborted) {
      clearTimeout(timer);
      controller.abort(userSignal.reason);
    } else {
      userSignal.addEventListener("abort", onUserAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      userSignal?.removeEventListener("abort", onUserAbort);
    },
  };
}

/**
 * Synthesize a single sentence or preview text using Sarvam Bulbul v4 Flash.
 * Returns { audioBase64, elapsedMs, languageCode, mimeType }.
 */
export async function synthesizeSpeech({
  text,
  pace = 1.0,
  speaker = config.sarvamDefaultSpeaker,
  language = "Auto-detect",
  signal,
}) {
  if (!config.sarvamApiKey || config.sarvamApiKey.includes("your_sarvam_api_key")) {
    throw new Error("Sarvam API key is missing. Check SARVAM_API_KEY in .env.");
  }

  const clampedPace = Math.max(0.7, Math.min(1.3, Number(pace) || 1.0));
  const languageCode = pickTtsLanguageCode(text, language);
  const startedAt = Date.now();
  const { signal: combinedSignal, cleanup } = combineSignals(signal, config.ttsTimeoutMs);

  try {
    const response = await fetch("https://api.sarvam.ai/text-to-speech", {
      method: "POST",
      headers: {
        "api-subscription-key": config.sarvamApiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        text,
        language_code: languageCode,
        model: config.sarvamTtsModel,
        speaker: speaker || config.sarvamDefaultSpeaker,
        pace: clampedPace,
        speech_sample_rate: 24000,
      }),
      signal: combinedSignal,
    });

    if (!response.ok) {
      const errorBody = await response.text().catch(() => "");
      throw new Error(`Sarvam TTS HTTP ${response.status}: ${errorBody.slice(0, 200)}`);
    }

    const data = await response.json();
    const audioBase64 = data?.audios?.[0];
    if (!audioBase64) {
      throw new Error("Sarvam TTS returned empty audio.");
    }

    return {
      audioBase64,
      elapsedMs: Date.now() - startedAt,
      languageCode,
      mimeType: "audio/wav",
    };
  } finally {
    cleanup();
  }
}
