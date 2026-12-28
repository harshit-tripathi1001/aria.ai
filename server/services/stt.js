/**
 * Deepgram Nova-3 streaming Speech-to-Text client.
 * Uses raw 16-bit PCM (linear16) at 16 kHz with `language=multi` for live
 * English / Hindi / Hinglish code-switching and `endpointing=350` for fast turn-end detection.
 */

import WebSocket from "ws";
import { config } from "../config.js";

export function createSttStream({ onInterim, onUtteranceEnd, onError, onOpen, onClose }) {
  if (!config.deepgramApiKey || config.deepgramApiKey.includes("your_deepgram_api_key")) {
    onError?.("Deepgram API key is missing. Check DEEPGRAM_API_KEY in .env.");
    return null;
  }

  const params = new URLSearchParams({
    model: "nova-3",
    language: "multi",
    encoding: "linear16",
    sample_rate: "16000",
    channels: "1",
    interim_results: "true",
    endpointing: "350",
    punctuate: "true",
  });
  // Bias Nova-3 multilingual detection strictly to Hindi and English
  // so Indian accents are not misdetected as Telugu or other scripts.
  params.append("language_hint", "hi");
  params.append("language_hint", "en");

  const url = `wss://api.deepgram.com/v1/listen?${params.toString()}`;
  const ws = new WebSocket(url, {
    headers: { Authorization: `Token ${config.deepgramApiKey}` },
  });

  let bufferedSegments = [];
  let speechStartDetected = false;
  let lastAudioReceivedAt = 0;

  ws.on("open", () => {
    onOpen?.();
  });

  ws.on("message", (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw.toString());
    } catch {
      return;
    }

    if (msg.type === "Error") {
      onError?.(msg.description || "Deepgram STT stream error.");
      return;
    }

    const alt = msg?.channel?.alternatives?.[0];
    const transcript = (alt?.transcript || "").trim();

    if (transcript) {
      speechStartDetected = true;
      if (msg.is_final) {
        bufferedSegments.push(transcript);
      } else {
        onInterim?.([...bufferedSegments, transcript].join(" "));
      }
    }

    if (msg.speech_final && bufferedSegments.length > 0) {
      const fullText = bufferedSegments.join(" ").trim();
      const now = Date.now();
      // Approximate end of speech: subtract endpointing silence window (350ms) from transcript arrival
      const speechEndAt = Math.min(lastAudioReceivedAt || now, now - 350);
      bufferedSegments = [];
      speechStartDetected = false;

      if (fullText) {
        onUtteranceEnd?.({
          text: fullText,
          speechEndAt,
          transcriptAt: now,
        });
      }
    }
  });

  ws.on("error", (err) => {
    onError?.(`Deepgram connection error: ${err.message}`);
  });

  ws.on("close", (code, reason) => {
    onClose?.(code, reason?.toString() || "");
  });

  return {
    sendAudio(pcmBuffer) {
      if (ws.readyState === WebSocket.OPEN) {
        lastAudioReceivedAt = Date.now();
        ws.send(pcmBuffer);
      }
    },
    hasActiveSpeech() {
      return speechStartDetected;
    },
    close() {
      if (ws.readyState === WebSocket.OPEN) {
        try {
          ws.send(JSON.stringify({ type: "CloseStream" }));
        } catch {
          // ignore close send errors
        }
        ws.close();
      } else if (ws.readyState === WebSocket.CONNECTING) {
        ws.terminate();
      }
    },
  };
}
