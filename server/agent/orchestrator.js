/**
 * Agent orchestrator: runs one customer turn through the LLM + tool-calling loop.
 *
 * - Rebuilds the system prompt fresh on every turn (so live Tone / Language /
 *   Reply length / Custom instructions apply starting from the very next reply).
 * - Updates session.turnIndex and session.lastUserMessage so tools enforce
 *   true two-turn cancellation confirmation in code.
 */

import { buildSystemPrompt } from "./prompt.js";
import { createChatCompletion } from "./llm.js";
import { TOOL_DEFINITIONS, executeTool } from "./tools.js";

const MAX_TOOL_ROUNDS = 4;

/**
 * Run one conversation turn.
 *
 * @param {Array<object>} history   Conversation history WITHOUT the system prompt.
 * @param {string} userText         Latest customer utterance.
 * @param {object} settings         Live voice panel settings.
 * @param {object} session          Per-call tool session state (`createToolSession()`).
 * @param {AbortSignal} [signal]    Optional abort signal for barge-in cancellation.
 */
export async function runAgentTurn({
  history,
  userText,
  settings = {},
  session,
  signal,
}) {
  const startedAt = Date.now();

  // Advance turn counter and store actual user message for code-level checks
  session.turnIndex = (session.turnIndex || 0) + 1;
  session.lastUserMessage = String(userText || "").trim();

  history.push({ role: "user", content: session.lastUserMessage });

  const toolEvents = [];
  let lastProvider = null;
  let lastModel = null;
  let usedFallback = false;
  let fallbackReason = null;

  for (let round = 0; round < MAX_TOOL_ROUNDS; round++) {
    const systemPrompt = buildSystemPrompt(settings);
    const messages = [{ role: "system", content: systemPrompt }, ...history];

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
        toolEvents,
      };
    }

    // Preserve assistant tool_calls message exactly as required by OpenAI / Gemini APIs
    history.push({
      role: "assistant",
      content: assistantMsg.content || "",
      tool_calls: toolCalls,
    });

    // Execute tool calls strictly in order and match tool_call_id exactly
    for (const tc of toolCalls) {
      const name = tc?.function?.name || "";
      const rawArgs = tc?.function?.arguments || "{}";
      const result = executeTool(name, rawArgs, session);

      toolEvents.push({
        id: tc.id,
        name,
        args: rawArgs,
        result,
      });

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
    toolEvents,
  };
}
