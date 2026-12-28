/**
 * Step 1 Test Script: Sarvam Bulbul v4 Flash
 * Generates 9 WAV samples: Hindi, English, and Hinglish at pace 0.7, 1.0, and 1.3.
 *
 * Run from Aria/:
 *   npm run test:tts
 *
 * Uses zero external dependencies (Node 18+ built-in fetch + fs).
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ENV_PATH = path.join(ROOT_DIR, ".env");
const OUT_DIR = path.join(__dirname, "audio_samples");

function loadEnv(envPath) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (!process.env[key]) {
      process.env[key] = value;
    }
  }
}

loadEnv(ENV_PATH);

const SARVAM_API_KEY = process.env.SARVAM_API_KEY;
const MODEL = process.env.SARVAM_TTS_MODEL || "bulbul:v4-flash";
const SPEAKER = process.env.SARVAM_DEFAULT_SPEAKER || "ishita_enhi_companion";

if (!SARVAM_API_KEY || SARVAM_API_KEY.includes("your_sarvam_api_key")) {
  console.error(
    "ERROR: Set your real SARVAM_API_KEY in Aria/.env (copy from .env.example first)."
  );
  process.exit(1);
}

const SAMPLES = [
  {
    label: "hindi",
    language_code: "hi-IN",
    text: "नमस्ते! मैं आरिया हूँ, ऑरा स्किनकेयर से। आपके ऑर्डर में मैं कैसे मदद कर सकती हूँ?",
  },
  {
    label: "english",
    language_code: "en-IN",
    text: "Hello! I am Aria from Aura Skincare. How can I help you with your order today?",
  },
  {
    label: "hinglish",
    language_code: "hi-IN",
    text: "Namaste! Main Aria hoon Aura Skincare se. Aapka order check karun? Please order ID aur phone ke last 4 digits bataiye.",
  },
];

const PACES = [0.7, 1.0, 1.3];

async function synthesize({ label, language_code, text, pace }) {
  const startedAt = Date.now();
  const response = await fetch("https://api.sarvam.ai/text-to-speech", {
    method: "POST",
    headers: {
      "api-subscription-key": SARVAM_API_KEY,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      text,
      language_code,
      model: MODEL,
      speaker: SPEAKER,
      pace,
      speech_sample_rate: 24000,
    }),
  });

  const elapsedMs = Date.now() - startedAt;

  if (!response.ok) {
    const errorBody = await response.text();
    throw new Error(
      `Sarvam API failed (${response.status}) for ${label} pace=${pace}: ${errorBody}`
    );
  }

  const data = await response.json();
  const base64Audio = data?.audios?.[0];
  if (!base64Audio) {
    throw new Error(
      `Sarvam API returned no audio for ${label} pace=${pace}: ${JSON.stringify(data)}`
    );
  }

  const audioBuffer = Buffer.from(base64Audio, "base64");
  const filename = `${label}_pace_${pace.toFixed(1)}.wav`;
  const outPath = path.join(OUT_DIR, filename);
  fs.writeFileSync(outPath, audioBuffer);

  console.log(
    `OK  ${filename.padEnd(24)} ${String(audioBuffer.length).padStart(7)} bytes   ${elapsedMs} ms`
  );
}

async function main() {
  fs.mkdirSync(OUT_DIR, { recursive: true });
  console.log(`Model: ${MODEL} | Speaker: ${SPEAKER}`);
  console.log(`Saving samples to: ${OUT_DIR}\n`);

  for (const sample of SAMPLES) {
    for (const pace of PACES) {
      await synthesize({ ...sample, pace });
    }
  }

  console.log("\nDone! Open scripts/audio_samples/ and compare pace 0.7, 1.0, and 1.3.");
}

main().catch((err) => {
  console.error("\nFAILED:", err.message);
  process.exit(1);
});
