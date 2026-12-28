/**
 * Agent orchestrator: runs one customer turn through the LLM + tool-calling loop.
 *
 * - Rebuilds the system prompt fresh on every turn (live settings apply next reply).
 * - Trims history safely to keep token usage low without splitting tool_calls/tool pairs.
 * - Updates session.turnIndex and session.lastUserMessage for code-enforced
 *   two-turn cancellation confirmation.
 */

import { buildSystemPrompt } from "./prompt.js";
import { createChatCompletion } from "./llm.js";
import { TOOL_DEFINITIONS, executeTool } from "./tools.js";

const MAX_TOOL_ROUNDS = 4;
const MAX_HISTORY_MESSAGES = 12;

/**
 * Trim oldest messages while ensuring we never leave an orphaned `tool` message
 * or break an `assistant(tool_calls)` -> `tool` sequence.
 */
function trimHistory(history) {
  if (history.length <= MAX_HISTORY_MESSAGES) return history;
  let start = history.length - MAX_HISTORY_MESSAGES;
  while (start < history.length && history[start].role !== "user") {
    start++;
  }
  return history.slice(start);
}

/**
 * Run one conversation turn.
 */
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
    const systemPrompt = buildSystemPrompt(settings);
    const trimmed = trimHistory(history);
    const messages = [{ role: "system", content: systemPrompt }, ...trimmed];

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
    usage: totalUsage,
    toolEvents,
  };
}
