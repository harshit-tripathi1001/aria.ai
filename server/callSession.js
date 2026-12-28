/**
 * Manages one live browser voice call session:
 *  - Deepgram Nova-3 STT stream
 *  - Streaming LLM orchestrator -> sequential Sarvam Bulbul v4 Flash TTS queue
 *  - Full stage latency logging (end of speech -> transcript -> first token -> first audio -> playback)
 *  - Neutral filler speech during tool calls (reports BOTH time-to-filler and time-to-answer)
 *  - Instant barge-in cancellation via AbortController
 *  - Two-stage silence timer that ONLY starts after browser sends `playback_finished`
 */

import { config } from "./config.js";
import { createToolSession } from "./agent/tools.js";
import { runAgentTurnStream } from "./agent/orchestrator.js";
import { createSttStream } from "./services/stt.js";
import { synthesizeSpeech } from "./services/tts.js";
import { defaultCallStore, generateCallRecord } from "./data/callRecords.js";

/**
 * Detect explicit customer requests to end/hang up the call
 * in English, Hinglish, or Hindi.
 */
export function isEndCallRequest(text) {
  if (typeof text !== "string") return false;
  const normalized = text
    .trim()
    .toLowerCase()
    .replace(/[.,!?।]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  if (!normalized) return false;
  const pattern =
    /\b(end the call|end this call|end call|hang up|cut the call|disconnect the call|disconnect call|stop the call|goodbye|bye aria|call band karo|call band kar do|call kaat do|call cut karo|call cut kar do|call end karo|call end kar do|phone rakh do)\b|(कॉल बंद|कॉल काट|कॉल खत्म|फोन रख दो|अलविदा)/u;
  return pattern.test(normalized);
}

export class CallSession {
  constructor(ws, options = {}) {
    this.ws = ws;
    this.active = false;
    this.stt = null;
    this.history = [];
    this.toolSession = createToolSession();
    this.settings = {
      speed: 1.0,
      tone: "Friendly",
      voice: config.sarvamDefaultSpeaker,
      language: "Auto-detect",
      replyLength: "Short",
      customInstructions: "",
    };

    // Injectable dependencies / timings for unit testing
    this.silenceCheckInMs = options.silenceCheckInMs ?? config.silenceCheckInMs;
    this.silenceEndCallMs = options.silenceEndCallMs ?? config.silenceEndCallMs;
    this.maxCallDurationWarningMs =
      options.maxCallDurationWarningMs ?? config.maxCallDurationWarningMs;
    this.maxCallDurationEndMs =
      options.maxCallDurationEndMs ?? config.maxCallDurationEndMs;
    this.ttsFn = options.ttsFn ?? synthesizeSpeech;
    this.sttFactory = options.sttFactory ?? createSttStream;
    this.callStore = options.callStore ?? defaultCallStore;
    this.summaryLlmFn = options.summaryLlmFn;

    this.maxWarnTimer = null;
    this.maxEndTimer = null;
    this.maxEndSafetyTimer = null;

    this.callId = null;
    this.startedAt = null;
    this.transcript = [];
    this.recordSaved = false;

    this.turnSeq = 0;
    this.activeAbort = null;
    this.currentMetrics = new Map();
    this.ttsChain = Promise.resolve();

    // Playback & silence timer state
    this.isThinking = false;
    this.isSpeaking = false;
    this.awaitingPlaybackFinish = false;
    this.pendingEndAfterPlayback = false;
    this.endReason = "silence_timeout";
    this.silenceTimer = null;
    this.silenceStage = 0; // 0 = waiting for check-in, 1 = checked in once, waiting to end
  }

  send(payload) {
    if (this.ws.readyState === 1 /* OPEN */) {
      this.ws.send(JSON.stringify(payload));
    }
  }

  setStatus(status) {
    this.send({ type: "status", status });
  }

  clearSilenceTimer() {
    if (this.silenceTimer) {
      clearTimeout(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  clearMaxDurationTimers() {
    if (this.maxWarnTimer) {
      clearTimeout(this.maxWarnTimer);
      this.maxWarnTimer = null;
    }
    if (this.maxEndTimer) {
      clearTimeout(this.maxEndTimer);
      this.maxEndTimer = null;
    }
    if (this.maxEndSafetyTimer) {
      clearTimeout(this.maxEndSafetyTimer);
      this.maxEndSafetyTimer = null;
    }
  }

  /**
   * Arm timers for Vercel Fluid compute's 300s function limit:
   *  - Warn the caller politely before time runs out
   *  - End the call politely and save the call record before Vercel terminates the socket
   */
  armMaxDurationTimers() {
    this.clearMaxDurationTimers();
    if (!this.active) return;

    if (this.maxCallDurationWarningMs > 0) {
      this.maxWarnTimer = setTimeout(async () => {
        if (!this.active) return;
        const warning =
          this.settings.language === "Hindi"
            ? "एक छोटी सी सूचना: इस कॉल के लिए लगभग 45 सेकंड बाकी हैं। कृपया अपना सवाल जल्दी पूरा करें।"
            : this.settings.language === "Hinglish"
              ? "Ek chhota update: is call mein lagbhag 45 seconds bache hain. Main aapki kya last help kar sakti hoon?"
              : "Just a quick heads-up: we have about 45 seconds left on this call. Is there anything else I can help you with?";
        await this.speakSystemMessage(warning, false);
      }, this.maxCallDurationWarningMs);
    }

    if (this.maxCallDurationEndMs > 0) {
      this.maxEndTimer = setTimeout(async () => {
        if (!this.active) return;
        this.clearSilenceTimer();
        this.abortActiveTurn("max_duration");
        this.endReason = "max_duration";
        const goodbye =
          this.settings.language === "Hindi"
            ? "इस कॉल की अधिकतम समय सीमा पूरी हो गई है। मैं अब कॉल समाप्त कर रही हूँ। ऑरा स्किनकेयर को कॉल करने के लिए धन्यवाद!"
            : this.settings.language === "Hinglish"
              ? "Is call ki maximum time limit poori ho gayi hai, isliye main call end kar rahi hoon. Thank you for calling Aura Skincare!"
              : "We have reached the maximum length for this call, so I'll end it now. Thank you for calling Aura Skincare!";
        await this.speakSystemMessage(goodbye, true);
        if (!this.awaitingPlaybackFinish) {
          this.stop("max_duration");
        } else {
          // Safety cap so the record ALWAYS saves before Vercel's hard 300s cutoff
          this.maxEndSafetyTimer = setTimeout(() => {
            if (this.active) this.stop("max_duration");
          }, 4000);
        }
      }, this.maxCallDurationEndMs);
    }
  }

  /**
   * Arm the silence countdown ONLY when the call is active, Aria is neither
   * thinking nor speaking, and the browser is not still playing audio.
   */
  armSilenceTimer() {
    this.clearSilenceTimer();
    if (!this.active || this.isThinking || this.isSpeaking || this.awaitingPlaybackFinish) {
      return;
    }

    const delay =
      this.silenceStage === 0 ? this.silenceCheckInMs : this.silenceEndCallMs;

    this.silenceTimer = setTimeout(async () => {
      if (
        !this.active ||
        this.isThinking ||
        this.isSpeaking ||
        this.awaitingPlaybackFinish ||
        this.activeAbort
      ) {
        return;
      }

      if (this.silenceStage === 0) {
        this.silenceStage = 1;
        const checkIn =
          this.settings.language === "Hindi"
            ? "क्या आप अभी भी कॉल पर हैं? मैं आपकी कैसे मदद कर सकती हूँ?"
            : this.settings.language === "Hinglish"
              ? "Kya aap abhi bhi call par hain? Main aapki kaise help kar sakti hoon?"
              : "Are you still there? How can I help you with your order?";
        await this.speakSystemMessage(checkIn, false);
        // Do NOT re-arm here; wait for browser `playback_finished` of the check-in audio.
      } else {
        this.endReason = "silence_timeout";
        const goodbye =
          this.settings.language === "Hindi"
            ? "अभी कोई जवाब नहीं मिला, इसलिए मैं कॉल समाप्त कर रही हूँ। धन्यवाद!"
            : this.settings.language === "Hinglish"
              ? "Koi response nahi mila, isliye main call end kar rahi hoon. Thank you for calling Aura Skincare!"
              : "Since I haven't heard anything, I'll end the call now. Thank you for calling Aura Skincare!";
        await this.speakSystemMessage(goodbye, true);
        // If TTS failed to send audio, end immediately; otherwise wait for goodbye playback_finished.
        if (!this.awaitingPlaybackFinish) {
          this.stop("silence_timeout");
        }
      }
    }, delay);
  }

  /**
   * Called by the browser ONLY after the entire audio queue for the current
   * turn/message has finished playing.
   */
  handlePlaybackFinished() {
    if (!this.active) return;
    this.isSpeaking = false;
    this.awaitingPlaybackFinish = false;

    if (this.pendingEndAfterPlayback) {
      this.pendingEndAfterPlayback = false;
      this.stop(this.endReason || "silence_timeout");
      return;
    }

    if (!this.isThinking) {
      this.setStatus("Listening");
      this.armSilenceTimer();
    }
  }

  async speakSystemMessage(text, isEnding = false) {
    this.clearSilenceTimer();
    const turnId = `sys_${++this.turnSeq}`;
    const timestamp = new Date().toISOString();
    this.transcript.push({ role: "assistant", text, timestamp, tools: [] });
    this.send({
      type: "transcript",
      role: "assistant",
      text,
      turnId,
      timestamp,
    });
    this.setStatus("Speaking");
    this.isSpeaking = true;
    this.awaitingPlaybackFinish = true;
    if (isEnding) {
      this.pendingEndAfterPlayback = true;
      if (!this.endReason) this.endReason = "silence_timeout";
    }

    try {
      const tts = await this.ttsFn({
        text,
        pace: this.settings.speed,
        speaker: this.settings.voice,
        language: this.settings.language,
      });
      if (!this.active) return;
      this.send({
        type: "audio",
        turnId,
        isFiller: false,
        audioBase64: tts.audioBase64,
        mimeType: tts.mimeType,
        text,
      });
      this.send({ type: "audio_done", turnId });
    } catch (err) {
      this.send({ type: "error", message: `TTS error: ${err.message}` });
      this.isSpeaking = false;
      this.awaitingPlaybackFinish = false;
      if (isEnding) {
        this.pendingEndAfterPlayback = false;
      } else if (this.active) {
        this.setStatus("Listening");
        this.armSilenceTimer();
      }
    }
  }

  start(initialSettings = {}) {
    if (this.active) return;
    this.active = true;
    this.callId = null;
    this.callIdPromise = Promise.resolve(this.callStore.nextCallId()).then((id) => {
      this.callId = id;
      return id;
    });
    this.startedAt = new Date().toISOString();
    this.transcript = [];
    this.recordSaved = false;
    this.history = [];
    this.toolSession = createToolSession();
    this.settings = { ...this.settings, ...initialSettings };
    this.silenceStage = 0;
    this.isThinking = false;
    this.isSpeaking = false;
    this.awaitingPlaybackFinish = false;
    this.pendingEndAfterPlayback = false;

    this.stt = this.sttFactory({
      onOpen: () => {
        // Greeting plays on start; timer will arm once greeting's `playback_finished` arrives.
        if (!this.isSpeaking && !this.awaitingPlaybackFinish) {
          this.setStatus("Listening");
          this.armSilenceTimer();
        }
      },
      onInterim: (text) => {
        // Ignore echo / tiny noise fragments while Aria is speaking or playing back
        if (this.isSpeaking || this.awaitingPlaybackFinish) return;
        const cleaned = String(text || "").trim();
        if (cleaned.length < 2) return;
        this.silenceStage = 0;
        this.clearSilenceTimer();
        this.send({ type: "interim", text: cleaned });
      },
      onUtteranceEnd: ({ text, speechEndAt, transcriptAt }) => {
        // Ignore speaker echo while Aria is speaking (real interruptions trigger barge_in)
        if (this.isSpeaking || this.awaitingPlaybackFinish) return;
        this.silenceStage = 0;
        this.clearSilenceTimer();
        this.handleCustomerTurn({ text, speechEndAt, transcriptAt });
      },
      onError: (msg) => {
        this.send({ type: "error", message: msg });
      },
      onClose: () => {
        // Ignore if call already stopped
      },
    });

    if (!this.stt) {
      this.active = false;
      this.setStatus("Idle");
      return;
    }

    // Brief warm greeting + arm Vercel 300s safety timers
    this.armMaxDurationTimers();
    const greeting =
      this.settings.language === "Hindi"
        ? "नमस्ते! मैं आरिया हूँ ऑरा स्किनकेयर से। आज मैं आपकी कैसे मदद कर सकती हूँ?"
        : this.settings.language === "Hinglish"
          ? "Namaste! Main Aria hoon Aura Skincare se. Aaj main aapki kaise help kar sakti hoon?"
          : "Hello! I'm Aria from Aura Skincare. How can I help you today?";
    this.speakSystemMessage(greeting, false);
  }

  updateSettings(next = {}) {
    this.settings = { ...this.settings, ...next };
    console.log(
      `[Settings] speed=${this.settings.speed} tone=${this.settings.tone} lang=${this.settings.language} len=${this.settings.replyLength}`
    );
  }

  handleAudio(pcmBuffer) {
    if (!this.active || !this.stt) return;
    this.stt.sendAudio(pcmBuffer);
  }

  abortActiveTurn(reason = "barge_in") {
    if (this.activeAbort) {
      this.activeAbort.abort(new Error(reason));
      this.activeAbort = null;
    }
    this.isThinking = false;
    this.isSpeaking = false;
    this.awaitingPlaybackFinish = false;
    this.pendingEndAfterPlayback = false;
  }

  handleBargeIn() {
    if (!this.active) return;
    console.log("[Call] Barge-in detected — aborting active LLM/TTS turn.");
    this.abortActiveTurn("barge_in");
    this.silenceStage = 0;
    this.clearSilenceTimer();
    this.setStatus("Listening");
    this.send({ type: "stop_audio" });
  }

  handlePlaybackStarted({ turnId, isFiller }) {
    const m = this.currentMetrics.get(turnId);
    if (!m) return;
    const now = Date.now();
    const fromEndMs = now - m.speechEndAt;

    if (isFiller && !m.fillerPlaybackAt) {
      m.fillerPlaybackAt = now;
      console.log(
        `[Latency ${turnId}] FILLER playback: ${fromEndMs}ms from end of speech (transcript=${m.transcriptAt - m.speechEndAt}ms, tts=${m.firstFillerAudioAt - m.transcriptAt}ms)`
      );
      this.send({
        type: "latency",
        turnId,
        kind: "filler",
        timeToFillerMs: fromEndMs,
        transcriptMs: m.transcriptAt - m.speechEndAt,
      });
    } else if (!isFiller && !m.realPlaybackAt) {
      m.realPlaybackAt = now;
      console.log(
        `[Latency ${turnId}] ANSWER playback: ${fromEndMs}ms from end of speech | transcript=${m.transcriptAt - m.speechEndAt}ms | firstToken=${m.firstTokenAt ? m.firstTokenAt - m.speechEndAt : "?"}ms | firstTTS=${m.firstRealAudioAt ? m.firstRealAudioAt - m.speechEndAt : "?"}ms`
      );
      this.send({
        type: "latency",
        turnId,
        kind: "answer",
        timeToAnswerMs: fromEndMs,
        transcriptMs: m.transcriptAt - m.speechEndAt,
        firstTokenMs: m.firstTokenAt ? m.firstTokenAt - m.speechEndAt : null,
        firstTtsAudioMs: m.firstRealAudioAt ? m.firstRealAudioAt - m.speechEndAt : null,
      });
    }
  }

  enqueueTts(turnId, text, isFiller, signal, metrics) {
    this.ttsChain = this.ttsChain.then(async () => {
      if (signal.aborted || !this.active) return;
      try {
        const tts = await this.ttsFn({
          text,
          pace: this.settings.speed,
          speaker: this.settings.voice,
          language: this.settings.language,
          signal,
        });
        if (signal.aborted || !this.active) return;

        const now = Date.now();
        if (isFiller && !metrics.firstFillerAudioAt) {
          metrics.firstFillerAudioAt = now;
        } else if (!isFiller && !metrics.firstRealAudioAt) {
          metrics.firstRealAudioAt = now;
        }

        metrics.audioChunksSent = (metrics.audioChunksSent || 0) + 1;
        this.isSpeaking = true;
        this.awaitingPlaybackFinish = true;
        this.clearSilenceTimer();
        this.setStatus("Speaking");
        this.send({
          type: "audio",
          turnId,
          isFiller,
          audioBase64: tts.audioBase64,
          mimeType: tts.mimeType,
          text,
        });
      } catch (err) {
        if (signal.aborted) return;
        this.send({
          type: "error",
          message: `Voice synthesis failed: ${err.message}`,
        });
      }
    });
  }

  async handleCustomerTurn({ text, speechEndAt, transcriptAt }) {
    if (!this.active) return;
    this.abortActiveTurn("new_turn");
    this.clearSilenceTimer();

    const turnId = `t_${++this.turnSeq}`;
    const abortController = new AbortController();
    this.activeAbort = abortController;
    const { signal } = abortController;

    const metrics = {
      turnId,
      speechEndAt,
      transcriptAt,
      firstTokenAt: null,
      firstFillerAudioAt: null,
      firstRealAudioAt: null,
      fillerPlaybackAt: null,
      realPlaybackAt: null,
      audioChunksSent: 0,
    };
    this.currentMetrics.set(turnId, metrics);

    this.isThinking = true;
    const userTimestamp = new Date().toISOString();
    this.transcript.push({ role: "user", text, timestamp: userTimestamp, tools: [] });
    this.send({
      type: "transcript",
      role: "user",
      text,
      turnId,
      timestamp: userTimestamp,
    });

    // Honor explicit "end the call" / goodbye requests by playing a polite goodbye and closing
    if (isEndCallRequest(text)) {
      if (this.activeAbort === abortController) {
        this.activeAbort = null;
      }
      this.isThinking = false;
      this.endReason = "user_requested_end";
      const goodbye =
        /[\u0900-\u097F]/.test(text) || this.settings.language === "Hindi"
          ? "ऑरा स्किनकेयर को कॉल करने के लिए धन्यवाद! आपका दिन शुभ हो।"
          : /\b(band|kaat|cut|rakh|shukriya|dhanyavad)\b/i.test(text) ||
              this.settings.language === "Hinglish"
            ? "Aura Skincare ko call karne ke liye thank you! Aapka din shubh ho."
            : "Thank you for calling Aura Skincare! Have a wonderful day.";
      await this.speakSystemMessage(goodbye, true);
      if (!this.awaitingPlaybackFinish) {
        this.stop("user_requested_end");
      }
      return;
    }

    this.setStatus("Thinking");

    console.log(
      `[Turn ${turnId}] end_of_speech -> transcript: ${transcriptAt - speechEndAt}ms | "${text}"`
    );

    try {
      const result = await runAgentTurnStream({
        history: this.history,
        userText: text,
        settings: this.settings,
        session: this.toolSession,
        signal,
        onFirstToken: (ts) => {
          if (!metrics.firstTokenAt) {
            metrics.firstTokenAt = ts;
            console.log(
              `[Turn ${turnId}] first_llm_token: ${ts - speechEndAt}ms from end of speech`
            );
          }
        },
        onFiller: (fillerText) => {
          this.enqueueTts(turnId, fillerText, true, signal, metrics);
        },
        onSentence: (sentence) => {
          this.enqueueTts(turnId, sentence, false, signal, metrics);
        },
        onToolEvent: (evt) => {
          this.send({ type: "tool", turnId, name: evt.name, ok: evt.result.ok });
        },
      });

      if (signal.aborted) return;

      // Wait until all sentence TTS chunks have been sent to the browser
      await this.ttsChain;
      if (signal.aborted) return;

      const assistantTimestamp = new Date().toISOString();
      const toolsForTurn = result.toolEvents.map((t) => t.name);
      this.transcript.push({
        role: "assistant",
        text: result.reply,
        timestamp: assistantTimestamp,
        tools: toolsForTurn,
      });
      this.send({
        type: "transcript",
        role: "assistant",
        text: result.reply,
        turnId,
        timestamp: assistantTimestamp,
        provider: result.provider,
        usedFallback: result.usedFallback,
        tools: toolsForTurn,
      });

      if (this.toolSession.handoff) {
        this.send({ type: "handoff", handoff: this.toolSession.handoff });
      }

      if (metrics.audioChunksSent > 0) {
        // Tell browser no more chunks will arrive for this turn; browser will send
        // `playback_finished` ONLY after the entire queue finishes playing.
        this.send({ type: "audio_done", turnId });
      }
    } catch (err) {
      if (signal.aborted || err?.name === "AbortError") return;
      this.send({
        type: "error",
        message: err.userMessage || err.message || "Something went wrong during the call.",
      });
    } finally {
      if (this.activeAbort === abortController) {
        this.activeAbort = null;
      }
      this.isThinking = false;
      // Only return to Listening and start the silence timer immediately if NO audio
      // was sent (e.g., TTS failed). Otherwise wait for browser `playback_finished`.
      if (!this.awaitingPlaybackFinish && this.active) {
        this.isSpeaking = false;
        this.setStatus("Listening");
        this.armSilenceTimer();
      }
    }
  }

  async saveCallRecord(reason) {
    if (this.recordSaved) return null;
    this.recordSaved = true;

    const callId = this.callId || (this.callIdPromise ? await this.callIdPromise : null);
    if (!callId) return null;

    const record = await generateCallRecord(
      {
        transcript: structuredClone(this.transcript),
        toolsUsed: [...this.toolSession.toolsUsed],
        orderId: this.toolSession.orderId,
        customerVerified: this.toolSession.customerVerified,
        handedOffToHuman: this.toolSession.handedOffToHuman,
        handoff: this.toolSession.handoff,
        settings: { ...this.settings },
        endReason: reason,
        startedAt: this.startedAt,
        endedAt: new Date().toISOString(),
      },
      {
        callId,
        ...(this.summaryLlmFn ? { llmFn: this.summaryLlmFn } : {}),
      }
    );

    await this.callStore.save(record);
    this.send({ type: "call_record", record });
    return record;
  }

  stop(reason = "user_ended") {
    if (!this.active) return;
    this.active = false;
    this.clearSilenceTimer();
    this.clearMaxDurationTimers();
    this.abortActiveTurn(reason);
    if (this.stt) {
      this.stt.close();
      this.stt = null;
    }
    this.setStatus("Idle");
    this.send({ type: "call_ended", reason });
    // Save record asynchronously even if browser tab disconnected
    void this.saveCallRecord(reason);
  }
}
