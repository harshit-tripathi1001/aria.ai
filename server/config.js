/**
 * Central server configuration loaded from Aria/.env (if present).
 * API keys stay strictly on the server and are never sent to the browser.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, "..");
const ENV_PATH = path.join(ROOT_DIR, ".env");

export function loadEnv(envPath = ENV_PATH) {
  if (!fs.existsSync(envPath)) return;
  const lines = fs.readFileSync(envPath, "utf8").split(/\r?\n/);
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const eqIndex = trimmed.indexOf("=");
    if (eqIndex === -1) continue;
    const key = trimmed.slice(0, eqIndex).trim();
    const value = trimmed.slice(eqIndex + 1).trim();
    if (process.env[key] === undefined) {
      process.env[key] = value;
    }
  }
}

loadEnv();

export const config = {
  port: Number(process.env.PORT || 3001),

  // STT (Deepgram Nova-3)
  deepgramApiKey: process.env.DEEPGRAM_API_KEY || "",

  // TTS (Sarvam Bulbul v4 Flash)
  sarvamApiKey: process.env.SARVAM_API_KEY || "",
  sarvamTtsModel: process.env.SARVAM_TTS_MODEL || "bulbul:v4-flash",
  sarvamDefaultSpeaker: process.env.SARVAM_DEFAULT_SPEAKER || "ishita_enhi_companion",
  sarvamSecondarySpeaker: process.env.SARVAM_SECONDARY_SPEAKER || "simran_en_customer",

  // LLM (swappable primary + optional free fallback)
  llmProvider: (process.env.LLM_PROVIDER || "gemini").toLowerCase(),
  llmFallbackProvider: (process.env.LLM_FALLBACK_PROVIDER || "groq").toLowerCase(),
  llmTimeoutMs: Number(process.env.LLM_TIMEOUT_MS || 10000),
  ttsTimeoutMs: Number(process.env.TTS_TIMEOUT_MS || 10000),

  groqApiKey: process.env.GROQ_API_KEY || "",
  groqModel: process.env.GROQ_MODEL || "openai/gpt-oss-20b",
  groqBaseUrl: "https://api.groq.com/openai/v1",

  geminiApiKey: process.env.GEMINI_API_KEY || "",
  geminiModel: process.env.GEMINI_MODEL || "gemini-3.5-flash-lite",
  geminiBaseUrl:
    process.env.GEMINI_BASE_URL ||
    "https://generativelanguage.googleapis.com/v1beta/openai/",

  // Silence handling (milliseconds)
  silenceCheckInMs: 8000,
  silenceEndCallMs: 8000,

  // Vercel Fluid compute max call duration (300s limit):
  // warn at 255s (4m 15s), wrap up politely at 285s (4m 45s) so the record saves cleanly.
  maxCallDurationWarningMs: Number(process.env.MAX_CALL_WARNING_MS || 255000),
  maxCallDurationEndMs: Number(process.env.MAX_CALL_END_MS || 285000),

  // Optional hosted Postgres URL (Neon). Falls back to local JSON file if empty (dev only).
  databaseUrl: process.env.DATABASE_URL || "",
};
