/**
 * Agent orchestrator: runs one customer turn through the LLM + tool-calling loop.
 *
 * Includes both:
 *  - runAgentTurn()       (non-streaming, used by CLI scripts)
 *  - runAgentTurnStream() (SSE streaming -> sentence-by-sentence TTS + neutral filler on tool calls)
 */

import { buildSystemPrompt } from "./prompt.js";
import { createChatCompletion, createChatCompletionStream } from "./llm.js";
import { TOOL_DEFINITIONS, executeToolAsync } from "./tools.js";

const MAX_TOOL_ROUNDS = 4;
const MAX_HISTORY_MESSAGES = 12;

function trimHistory(history) {
  if (history.length <= MAX_HISTORY_MESSAGES) return history;
  let start = history.length - MAX_HISTORY_MESSAGES;
  while (start < history.length && history[start].role !== "user") {
    start++;
  }
  return history.slice(start);
}

/** Neutral filler phrase in the caller's language (never promises any result). */
export function pickToolFiller(userText = "", settingLanguage = "Auto-detect") {
  if (settingLanguage === "English") return "One second, let me check that.";
  if (settingLanguage === "Hindi") return "एक सेकंड, मैं चेक करती हूँ।";
  if (settingLanguage === "Hinglish") return "Ek second, main check karti hoon.";
  // Auto-detect from caller's latest message
  if (/[\u0900-\u097F]/.test(userText)) return "एक सेकंड, मैं चेक करती हूँ।";
  if (/\b(mera|meri|aapka|kahan|hai|hain|kar|do|kardo|kya|batao|bataiye|nahi|haan|ji|abhi|mera)\b/i.test(userText)) {
    return "Ek second, main check karti hoon.";
  }
  return "One second, let me check that.";
}

/**
 * Simple sentence splitter for streaming TTS.
 * Emits complete sentences ending in `.`, `?`, `!`, or Hindi danda `।`
 * once at least ~12 characters have accumulated (avoids tiny fragments).
 */
function createSentenceBuffer(onSentence) {
  let buf = "";
  const flush = (force = false) => {
    while (buf.length > 0) {
      const match = buf.match(/^(.*?[.!?।])(\s+|$)/);
      if (match && match[1].trim().length >= (force ? 1 : 12)) {
        const sentence = match[1].trim();
        buf = buf.slice(match[0].length);
        if (sentence) onSentence(sentence);
      } else if (force) {
        const rest = buf.trim();
        buf = "";
        if (rest) onSentence(rest);
      } else {
        break;
      }
    }
  };
  return {
    push(chunk) {
      buf += chunk;
      flush(false);
    },
    end() {
      flush(true);
    },
  };
}

/** Non-streaming turn (used by CLI test scripts). */
export async function runAgentTurn({
  history,
  userText,
  settings = {},
  session,
  signal,
}) {
  const startedAt = Date.now();
  session.turnIndex = (session.turnIndex || 0) + 1;
  session.lastUserMessage = String(userText || "").trim();
  history.push({ role: "user", content: session.lastUserMessage });

  const toolEvents = [];
  const totalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let lastProvider = null;
  let lastModel = null;
  let usedFallback = false;
  let fallbackReason = null;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const messages = [
      { role: "system", content: buildSystemPrompt(settings) },
      ...trimHistory(history),
    ];
    const completion = await createChatCompletion({
      messages,
      tools: TOOL_DEFINITIONS,
      signal,
    });

    lastProvider = completion.provider;
    lastModel = completion.model;
    if (completion.usedFallback) {
      usedFallback = true;
      fallbackReason = completion.fallbackReason;
    }
    if (completion.usage) {
      totalUsage.promptTokens += completion.usage.promptTokens;
      totalUsage.completionTokens += completion.usage.completionTokens;
      totalUsage.totalTokens += completion.usage.totalTokens;
    }

    const assistantMsg = completion.message;
    const toolCalls = assistantMsg.tool_calls;

    if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
      const reply = String(assistantMsg.content || "").trim();
      history.push({ role: "assistant", content: reply });
      return {
        reply,
        latencyMs: Date.now() - startedAt,
        provider: lastProvider,
        model: lastModel,
        usedFallback,
        fallbackReason,
        usage: totalUsage,
        toolEvents,
      };
    }

    history.push({
      role: "assistant",
      content: assistantMsg.content || "",
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      const name = tc?.function?.name || "";
      const rawArgs = tc?.function?.arguments || "{}";
      const result = await executeToolAsync(name, rawArgs, session);
      toolEvents.push({ id: tc.id, name, args: rawArgs, result });
      history.push({
        role: "tool",
        tool_call_id: tc.id,
        name,
        content: JSON.stringify(result),
      });
    }
  }

  const fallbackReply =
    "I'm having trouble finishing that request right now. Would you like me to connect you to a human agent?";
  history.push({ role: "assistant", content: fallbackReply });
  return {
    reply: fallbackReply,
    latencyMs: Date.now() - startedAt,
    provider: lastProvider,
    model: lastModel,
    usedFallback,
    fallbackReason,
    usage: totalUsage,
    toolEvents,
  };
}

/**
 * Streaming turn for live voice calls.
 * Streams sentences to `onSentence` as soon as they finish generating,
 * and triggers `onFiller` immediately once if a tool call happens.
 */
export async function runAgentTurnStream({
  history,
  userText,
  settings = {},
  session,
  signal,
  onFirstToken,
  onSentence,
  onFiller,
  onToolEvent,
}) {
  const startedAt = Date.now();
  session.turnIndex = (session.turnIndex || 0) + 1;
  session.lastUserMessage = String(userText || "").trim();
  history.push({ role: "user", content: session.lastUserMessage });

  const toolEvents = [];
  const totalUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let lastProvider = null;
  let lastModel = null;
  let usedFallback = false;
  let fallbackReason = null;
  let fillerSent = false;
  let firstTokenSent = false;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const messages = [
      { role: "system", content: buildSystemPrompt(settings) },
      ...trimHistory(history),
    ];

    const sentenceBuf = createSentenceBuffer((sentence) => {
      onSentence?.(sentence);
    });

    const completion = await createChatCompletionStream({
      messages,
      tools: TOOL_DEFINITIONS,
      signal,
      onTextDelta: (delta) => {
        if (!firstTokenSent) {
          firstTokenSent = true;
          onFirstToken?.(Date.now());
        }
        sentenceBuf.push(delta);
      },
    });

    sentenceBuf.end();

    lastProvider = completion.provider;
    lastModel = completion.model;
    if (completion.usedFallback) {
      usedFallback = true;
      fallbackReason = completion.fallbackReason;
    }
    if (completion.usage) {
      totalUsage.promptTokens += completion.usage.promptTokens;
      totalUsage.completionTokens += completion.usage.completionTokens;
      totalUsage.totalTokens += completion.usage.totalTokens;
    }

    const assistantMsg = completion.message;
    const toolCalls = assistantMsg.tool_calls;

    if (!Array.isArray(toolCalls) || toolCalls.length === 0) {
      const reply = String(assistantMsg.content || "").trim();
      history.push({ role: "assistant", content: reply });
      return {
        reply,
        latencyMs: Date.now() - startedAt,
        provider: lastProvider,
        model: lastModel,
        usedFallback,
        fallbackReason,
        usage: totalUsage,
        toolEvents,
      };
    }

    // Play a single short neutral filler right away so the caller hears no dead silence
    if (!fillerSent) {
      fillerSent = true;
      const fillerText = pickToolFiller(session.lastUserMessage, settings.language);
      onFiller?.(fillerText);
    }

    history.push({
      role: "assistant",
      content: assistantMsg.content || "",
      tool_calls: toolCalls,
    });

    for (const tc of toolCalls) {
      const name = tc?.function?.name || "";
      const rawArgs = tc?.function?.arguments || "{}";
      const result = await executeToolAsync(name, rawArgs, session);
      const evt = { id: tc.id, name, args: rawArgs, result };
      toolEvents.push(evt);
      onToolEvent?.(evt);
      history.push({
        role: "tool",
        tool_call_id: tc.id,
        name,
        content: JSON.stringify(result),
      });
    }
  }

  const fallbackReply =
    "I'm having trouble finishing that request right now. Would you like me to connect you to a human agent?";
  onSentence?.(fallbackReply);
  history.push({ role: "assistant", content: fallbackReply });
  return {
    reply: fallbackReply,
    latencyMs: Date.now() - startedAt,
    provider: lastProvider,
    model: lastModel,
    usedFallback,
    fallbackReason,
    usage: totalUsage,
    toolEvents,
  };
}
