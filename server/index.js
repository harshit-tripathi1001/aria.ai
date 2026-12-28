/**
 * Express + WebSocket Server for Aria (Aura Skincare).
 * Compatible with both:
 *  - Local Node.js (`npm start`)
 *  - Vercel Functions with Fluid compute (WebSockets + Express + Neon Postgres)
 *
 * All API keys and DATABASE_URL stay strictly on the server.
 */

import http from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import express from "express";
import { WebSocketServer } from "ws";
import { config } from "./config.js";
import {
  initOrdersStore,
  getOrdersStoreType,
  listOrdersAsync,
  resetOrdersAsync,
} from "./data/orders.js";
import {
  defaultCallStore,
  initCallStore,
  getStorageWarning,
  computeDashboardMetrics,
} from "./data/callRecords.js";
import { synthesizeSpeech } from "./services/tts.js";
import { CallSession } from "./callSession.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "..", "public");

// Lazy one-time initialization for serverless cold starts
let initPromise = null;
function ensureStoresReady() {
  if (!initPromise) {
    initPromise = Promise.all([initOrdersStore(), initCallStore()]).catch((err) => {
      console.error("[Init] Store initialization error:", err.message);
      initPromise = null;
    });
  }
  return initPromise;
}

const app = express();
app.use(express.json());
// Used in local dev; Vercel CDN serves public/ directly in production.
app.use(express.static(PUBLIC_DIR));

app.use("/api", async (_req, _res, next) => {
  await ensureStoresReady();
  next();
});

app.get("/api/health", (_req, res) => {
  res.json({
    ok: true,
    llmProvider: config.llmProvider,
    llmFallbackProvider: config.llmFallbackProvider,
    ttsModel: config.sarvamTtsModel,
    callStore: defaultCallStore.type,
    ordersStore: getOrdersStoreType(),
    storageWarning: getStorageWarning(),
  });
});

app.get("/api/voices", (_req, res) => {
  res.json({
    voices: [
      { id: config.sarvamDefaultSpeaker, label: "Ishita (Soft & Expressive)" },
      { id: "shalini_enhi_companion", label: "Shalini (Sweet Hinglish)" },
      { id: "sanchita_en_companion", label: "Sanchita (Lively & Bright)" },
      { id: config.sarvamSecondarySpeaker, label: "Simran (Clear Support)" },
    ],
  });
});

app.get("/api/orders", async (_req, res) => {
  try {
    const orders = await listOrdersAsync();
    res.json({ orders, ordersStore: getOrdersStoreType() });
  } catch (err) {
    res.status(500).json({ error: `Failed to load orders: ${err.message}` });
  }
});

app.post("/api/reset", async (_req, res) => {
  try {
    const orders = await resetOrdersAsync();
    res.json({ orders, ordersStore: getOrdersStoreType() });
  } catch (err) {
    res.status(500).json({ error: `Failed to reset orders: ${err.message}` });
  }
});

app.get("/api/calls", async (_req, res) => {
  try {
    const calls = await defaultCallStore.list();
    const metrics = computeDashboardMetrics(calls);
    res.json({
      calls,
      metrics,
      storeType: defaultCallStore.type,
      storageWarning: getStorageWarning(),
    });
  } catch (err) {
    res.status(500).json({ error: `Failed to load call history: ${err.message}` });
  }
});

app.get("/api/calls/:id", async (req, res) => {
  try {
    const call = await defaultCallStore.get(req.params.id);
    if (!call) {
      res.status(404).json({ error: "Call record not found." });
      return;
    }
    res.json({ call });
  } catch (err) {
    res.status(500).json({ error: `Failed to load call record: ${err.message}` });
  }
});

app.post("/api/tts-preview", async (req, res) => {
  try {
    const { text, pace, speaker, language } = req.body || {};
    const sampleText =
      String(text || "").trim() ||
      "Hello! I am Aria from Aura Skincare. How can I help you today?";
    const result = await synthesizeSpeech({
      text: sampleText,
      pace: Number(pace) || 1.0,
      speaker: speaker || config.sarvamDefaultSpeaker,
      language: language || "Auto-detect",
    });
    res.json(result);
  } catch (err) {
    res.status(502).json({ error: err.message });
  }
});

export function attachWsServer(targetServer, wsPath) {
  const options = wsPath ? { server: targetServer, path: wsPath } : { server: targetServer };
  const wss = new WebSocketServer(options);

  wss.on("connection", async (ws) => {
    await ensureStoresReady();
    const session = new CallSession(ws);

    ws.on("message", (data, isBinary) => {
      if (isBinary) {
        session.handleAudio(data);
        return;
      }

      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }

      switch (msg.type) {
        case "start_call":
          session.start(msg.settings || {});
          break;
        case "end_call":
          session.stop("user_ended");
          break;
        case "settings_update":
          session.updateSettings(msg.settings || {});
          break;
        case "barge_in":
          session.handleBargeIn();
          break;
        case "playback_started":
          session.handlePlaybackStarted({
            turnId: msg.turnId,
            isFiller: Boolean(msg.isFiller),
          });
          break;
        case "playback_finished":
          session.handlePlaybackFinished();
          break;
        default:
          break;
      }
    });

    ws.on("close", () => {
      session.stop("disconnect");
    });
  });

  return wss;
}

const server = http.createServer(app);
attachWsServer(server, "/ws/call");

// Start HTTP listener locally; Vercel invokes api/index.js and api/ws.js
if (!process.env.VERCEL) {
  ensureStoresReady().finally(() => {
    server.listen(config.port, () => {
      console.log(`Aria server listening on http://localhost:${config.port}`);
      console.log(
        `LLM primary=${config.llmProvider} | fallback=${config.llmFallbackProvider || "none"} | TTS=${config.sarvamTtsModel} | calls=${defaultCallStore.type} | orders=${getOrdersStoreType()}`
      );
    });
  });
}

export { app, server };
export default app;
