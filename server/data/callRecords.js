/**
 * Call Record persistence, summary generation (with deterministic fallback),
 * and Manager Dashboard aggregation (Assignment Feature 5 & Section 4 Option A).
 *
 * Storage strategy:
 *  - If DATABASE_URL is set (e.g. Neon Serverless Postgres on Render), uses Postgres
 *    so call history survives Render's ephemeral filesystem and redeploys.
 *  - Otherwise (local dev without a DB), falls back to server/data/call_history.json.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { config } from "../config.js";
import { createChatCompletion } from "../agent/llm.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_HISTORY_PATH = path.join(__dirname, "call_history.json");

function readHistoryFile(filePath) {
  try {
    if (!fs.existsSync(filePath)) return [];
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeHistoryFile(filePath, records) {
  try {
    fs.writeFileSync(filePath, JSON.stringify(records, null, 2), "utf8");
  } catch (err) {
    console.error("[CallRecords] Failed to persist call history:", err.message);
  }
}

/** Local JSON file store (used for development fallback when DATABASE_URL is empty). */
export function createCallRecordStore(filePath = DEFAULT_HISTORY_PATH) {
  let records = readHistoryFile(filePath);
  let seq = records.reduce((max, r) => {
    const m = String(r.call_id || "").match(/(\d+)$/);
    return m ? Math.max(max, Number(m[1])) : max;
  }, 0);

  return {
    type: "json-file",
    async init() {
      records = readHistoryFile(filePath);
      seq = records.reduce((max, r) => {
        const m = String(r.call_id || "").match(/(\d+)$/);
        return m ? Math.max(max, Number(m[1])) : max;
      }, 0);
    },
    async nextCallId() {
      seq += 1;
      return `CALL-${String(seq).padStart(4, "0")}`;
    },
    async save(record) {
      records.unshift(record);
      writeHistoryFile(filePath, records);
      return record;
    },
    async list() {
      return structuredClone(records);
    },
    async get(callId) {
      const found = records.find((r) => r.call_id === callId);
      return found ? structuredClone(found) : null;
    },
  };
}

/** Hosted Postgres store (Neon Serverless Postgres / any standard DATABASE_URL). */
export function createPostgresCallStore(databaseUrl, PoolClass = pg.Pool) {
  const pool = new PoolClass({
    connectionString: databaseUrl,
    ssl: databaseUrl.includes("localhost") || databaseUrl.includes("127.0.0.1")
      ? false
      : { rejectUnauthorized: false },
  });

  return {
    type: "postgres",
    async init() {
      await pool.query(`
        CREATE TABLE IF NOT EXISTS call_records (
          id SERIAL PRIMARY KEY,
          call_id TEXT UNIQUE NOT NULL,
          ended_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          data JSONB NOT NULL
        );
      `);
    },
    async nextCallId() {
      const res = await pool.query(`
        SELECT COALESCE(MAX(NULLIF(regexp_replace(call_id, '[^0-9]', '', 'g'), '')::int), 0) + 1 AS next_num
        FROM call_records;
      `);
      const nextNum = Number(res.rows[0]?.next_num || 1);
      return `CALL-${String(nextNum).padStart(4, "0")}`;
    },
    async save(record) {
      await pool.query(
        `
        INSERT INTO call_records (call_id, ended_at, data)
        VALUES ($1, $2, $3::jsonb)
        ON CONFLICT (call_id) DO UPDATE
        SET ended_at = EXCLUDED.ended_at, data = EXCLUDED.data;
        `,
        [record.call_id, record.ended_at || new Date().toISOString(), JSON.stringify(record)]
      );
      return record;
    },
    async list() {
      const res = await pool.query(
        `SELECT data FROM call_records ORDER BY ended_at DESC, id DESC LIMIT 200;`
      );
      return res.rows.map((row) => row.data);
    },
    async get(callId) {
      const res = await pool.query(
        `SELECT data FROM call_records WHERE call_id = $1 LIMIT 1;`,
        [callId]
      );
      return res.rows[0]?.data || null;
    },
    async close() {
      await pool.end();
    },
  };
}

/**
 * In-memory-only store (used in production if Postgres is unavailable, so we
 * NEVER write to the ephemeral/read-only local filesystem on Vercel).
 */
export function createMemoryCallStore() {
  let records = [];
  let seq = 0;

  return {
    type: "memory",
    async init() {},
    async nextCallId() {
      seq += 1;
      return `CALL-${String(seq).padStart(4, "0")}`;
    },
    async save(record) {
      records.unshift(record);
      return record;
    },
    async list() {
      return structuredClone(records);
    },
    async get(callId) {
      const found = records.find((r) => r.call_id === callId);
      return found ? structuredClone(found) : null;
    },
  };
}

let activeStore = createCallRecordStore();
let storageWarning = null;

/**
 * Initialize the default store on server startup.
 * Uses Neon/Postgres when DATABASE_URL is set.
 * Never writes to the local filesystem in production (Vercel / NODE_ENV=production).
 */
export async function initCallStore() {
  storageWarning = null;
  const isProd = process.env.NODE_ENV === "production" || Boolean(process.env.VERCEL);

  if (config.databaseUrl && !config.databaseUrl.includes("your_database_url")) {
    const pgStore = createPostgresCallStore(config.databaseUrl);
    try {
      await pgStore.init();
      activeStore = pgStore;
      console.log("[CallRecords] Using Postgres database for persistent call history.");
      return activeStore;
    } catch (err) {
      storageWarning = isProd
        ? "Database connection failed in production: call history is using temporary in-memory storage (no local disk writes) and will be lost on restart or redeploy."
        : `Postgres unreachable (${err.message}); using temporary local JSON file fallback.`;
      console.warn(`[CallRecords] WARNING: ${storageWarning}`);
      await pgStore.close?.().catch(() => {});
    }
  } else if (isProd) {
    storageWarning =
      "DATABASE_URL is not configured in production: call history is using temporary in-memory storage (no local disk writes) and will be lost on restart or redeploy.";
    console.warn(`[CallRecords] WARNING: ${storageWarning}`);
  } else {
    console.log(
      "[CallRecords] DATABASE_URL not set; using local JSON fallback (server/data/call_history.json)."
    );
  }

  activeStore = isProd ? createMemoryCallStore() : createCallRecordStore();
  await activeStore.init();
  return activeStore;
}

export function getStorageWarning() {
  return storageWarning;
}

export const defaultCallStore = {
  get type() {
    return activeStore.type;
  },
  init: () => activeStore.init(),
  nextCallId: () => activeStore.nextCallId(),
  save: (record) => activeStore.save(record),
  list: () => activeStore.list(),
  get: (callId) => activeStore.get(callId),
};

function inferIntent(toolsUsed = [], transcript = []) {
  const userText = transcript
    .filter((t) => t.role === "user")
    .map((t) => t.text.toLowerCase())
    .join(" ");

  if (toolsUsed.includes("cancel_order") || /cancel|कैंसल/.test(userText)) {
    return "CANCEL_ORDER";
  }
  if (/damaged|broken|cracked|defective|टूटा|खराब/.test(userText)) {
    return "DAMAGED_ITEM";
  }
  if (/return|refund|वापस|रिफंड/.test(userText)) {
    return "RETURN_REQUEST";
  }
  if (toolsUsed.includes("transfer_to_human") || /human|agent|person|इंसान/.test(userText)) {
    return "HUMAN_HANDOFF";
  }
  if (toolsUsed.includes("get_order_details") || /order|ord-|ऑर्डर|where|kahan|कहाँ/.test(userText)) {
    return "ORDER_STATUS";
  }
  if (/shipping|delivery|cod|discount|offer/.test(userText)) {
    return "POLICY_QUERY";
  }
  return "GENERAL_INQUIRY";
}

function inferLanguage(transcript = [], settingLanguage = "Auto-detect") {
  if (settingLanguage && settingLanguage !== "Auto-detect") return settingLanguage;
  const userText = transcript
    .filter((t) => t.role === "user")
    .map((t) => t.text)
    .join(" ");
  if (!userText.trim()) return "English";
  const hasDevanagari = /[\u0900-\u097F]/.test(userText);
  const hasLatin = /[A-Za-z]/.test(userText);
  if (hasDevanagari && hasLatin) return "Hinglish";
  if (hasDevanagari) return "Hindi";
  if (/\b(mera|meri|aapka|kahan|hai|hain|haan|nahi|kar|do|kardo|kya|abhi|mein)\b/i.test(userText)) {
    return "Hinglish";
  }
  return "English";
}

function inferResolutionStatus({ handedOffToHuman, endReason, transcript }) {
  if (handedOffToHuman) return "ESCALATED";
  if (endReason === "silence_timeout") return "UNRESOLVED";
  const hasUserTurn = transcript.some((t) => t.role === "user");
  if (!hasUserTurn) return "UNRESOLVED";
  return "RESOLVED";
}

/** Deterministic fallback record — ALWAYS succeeds even when the summary LLM fails. */
export function buildFallbackRecord(sessionData, callId) {
  const {
    transcript = [],
    toolsUsed = [],
    orderId = null,
    customerVerified = false,
    handedOffToHuman = false,
    handoff = null,
    settings = {},
    endReason = "user_ended",
    startedAt = new Date().toISOString(),
    endedAt = new Date().toISOString(),
  } = sessionData;

  const customerIntent = inferIntent(toolsUsed, transcript);
  const resolutionStatus = inferResolutionStatus({
    handedOffToHuman,
    endReason,
    transcript,
  });
  const language = inferLanguage(transcript, settings.language);

  const userTurns = transcript.filter((t) => t.role === "user").length;
  let summary = `Call ended (${endReason}) after ${userTurns} customer message(s).`;
  if (handedOffToHuman && handoff?.reason) {
    summary = `Escalated to human (${handoff.reason})${orderId ? ` for ${orderId}` : ""}.`;
  } else if (toolsUsed.includes("cancel_order") && orderId) {
    summary = `Customer requested cancellation for ${orderId}.`;
  } else if (toolsUsed.includes("get_order_details") && orderId) {
    summary = `Customer checked order ${orderId}.`;
  } else if (endReason === "silence_timeout") {
    summary = "Customer stopped responding; call ended after silence check-in.";
  }

  return {
    call_id: callId,
    customer_intent: customerIntent,
    order_id: orderId || null,
    customer_verified: Boolean(customerVerified),
    resolution_status: resolutionStatus,
    tools_used: [...toolsUsed],
    handed_off_to_human: Boolean(handedOffToHuman),
    language,
    customer_sentiment: handedOffToHuman ? "NEGATIVE" : "NEUTRAL",
    voice_settings: {
      speed: Number(settings.speed ?? 1.0),
      tone: settings.tone || "Friendly",
      reply_length: settings.replyLength || "Short",
    },
    call_summary: summary,
    started_at: startedAt,
    ended_at: endedAt,
    end_reason: endReason,
    handoff: handoff || null,
    transcript,
  };
}

/**
 * Generate a structured call record matching the assignment JSON example.
 * Falls back cleanly to `buildFallbackRecord()` if the summary LLM call fails.
 */
export async function generateCallRecord(
  sessionData,
  { callId, llmFn = createChatCompletion } = {}
) {
  const base = buildFallbackRecord(sessionData, callId);
  const hasUserTurn = (sessionData.transcript || []).some((t) => t.role === "user");
  if (!hasUserTurn) {
    return base;
  }

  const compactTranscript = sessionData.transcript
    .slice(-16)
    .map((t) => `${t.role === "user" ? "Customer" : "Aria"}: ${t.text}`)
    .join("\n");

  const prompt = [
    "Return ONLY valid JSON (no markdown) summarizing this Aura Skincare support call with keys:",
    '{"customer_intent":"CANCEL_ORDER|ORDER_STATUS|DAMAGED_ITEM|RETURN_REQUEST|POLICY_QUERY|HUMAN_HANDOFF|GENERAL_INQUIRY","resolution_status":"RESOLVED|ESCALATED|UNRESOLVED","language":"English|Hindi|Hinglish","customer_sentiment":"POSITIVE|NEUTRAL|NEGATIVE","call_summary":"1-2 short factual sentences"}',
    `Tools used: ${base.tools_used.join(", ") || "none"}`,
    `Verified: ${base.customer_verified} | Order: ${base.order_id || "none"} | Handoff: ${base.handed_off_to_human} | End reason: ${base.end_reason}`,
    "Transcript:",
    compactTranscript,
  ].join("\n");

  try {
    const res = await llmFn({
      messages: [{ role: "user", content: prompt }],
      tools: [],
    });
    const raw = String(res?.message?.content || "").trim();
    const cleaned = raw.replace(/^```json\s*/i, "").replace(/```$/, "").trim();
    const parsed = JSON.parse(cleaned);

    return {
      ...base,
      customer_intent: String(parsed.customer_intent || base.customer_intent),
      resolution_status: String(parsed.resolution_status || base.resolution_status),
      language: String(parsed.language || base.language),
      customer_sentiment: String(parsed.customer_sentiment || base.customer_sentiment),
      call_summary: String(parsed.call_summary || base.call_summary),
    };
  } catch (err) {
    console.warn("[CallRecords] Summary LLM failed; saved fallback record:", err.message);
    return base;
  }
}

/** Compute Manager Dashboard metrics from saved call records (Section 4 Option A). */
export function computeDashboardMetrics(records = []) {
  const totalCalls = records.length;
  const resolvedCount = records.filter((r) => r.resolution_status === "RESOLVED").length;
  const resolvedSharePct =
    totalCalls > 0 ? Math.round((resolvedCount / totalCalls) * 100) : 0;

  const reasonCounts = new Map();
  for (const r of records) {
    const key = r.customer_intent || "GENERAL_INQUIRY";
    reasonCounts.set(key, (reasonCounts.get(key) || 0) + 1);
  }
  const topReasons = Array.from(reasonCounts.entries())
    .sort((a, b) => b[1] - a[1])
    .slice(0, 5)
    .map(([reason, count]) => ({ reason, count }));

  const followUpCalls = records
    .filter((r) => r.handed_off_to_human || r.resolution_status !== "RESOLVED")
    .map((r) => ({
      call_id: r.call_id,
      customer_intent: r.customer_intent,
      order_id: r.order_id,
      resolution_status: r.resolution_status,
      handed_off_to_human: r.handed_off_to_human,
      call_summary: r.call_summary,
    }));

  return {
    totalCalls,
    resolvedCount,
    resolvedSharePct,
    followUpCount: followUpCalls.length,
    topReasons,
    followUpCalls,
  };
}
