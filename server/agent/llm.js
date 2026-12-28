/**
 * Swappable OpenAI-compatible LLM client with streaming, timeouts, token logging,
 * and automatic fallback on HTTP 429, timeout, or 5xx errors.
 *
 * Official docs note for gemini-3.5-flash-lite:
 *  - Supports function calling on the Google AI Studio free tier.
 *  - Does NOT support custom temperature/top_p/top_k overrides.
 *  - Lowest reasoning setting is `reasoning_effort: "minimal"` (benchmarked 12% faster on tool turns).
 */

import { config } from "../config.js";

export class LlmError extends Error {
  constructor(message, userMessage, status = 500, provider = null) {
    super(message);
    this.name = "LlmError";
    this.userMessage = userMessage;
    this.status = status;
    this.provider = provider;
  }
}

function getProviderConfig(providerName) {
  const name = (providerName || "").toLowerCase();
  if (name === "groq") {
    return {
      name: "groq",
      apiKey: config.groqApiKey,
      model: config.groqModel,
      url: `${config.groqBaseUrl.replace(/\/$/, "")}/chat/completions`,
      supportsTemperature: true,
      reasoningEffort: null,
    };
  }
  if (name === "gemini") {
    return {
      name: "gemini",
      apiKey: config.geminiApiKey,
      model: config.geminiModel,
      url: `${config.geminiBaseUrl.replace(/\/$/, "")}/chat/completions`,
      supportsTemperature: false,
      reasoningEffort: "minimal",
    };
  }
  return null;
}

function isPlaceholderKey(key) {
  return !key || key.includes("your_groq_api_key") || key.includes("your_gemini_api_key");
}

function shouldTriggerFallback(err) {
  if (!err) return false;
  if (err.rateLimited || err.timedOut) return true;
  if (typeof err.status === "number" && err.status >= 500) return true;
  return false;
}

function isRateLimitError(status, bodyText = "") {
  if (status === 429) return true;
  const lower = bodyText.toLowerCase();
  return lower.includes("rate limit") || lower.includes("quota") || lower.includes("resource_exhausted");
}

function combineSignals(userSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error(`LLM timeout after ${timeoutMs}ms`));
  }, timeoutMs);

  const onUserAbort = () => controller.abort(userSignal?.reason || new Error("User aborted"));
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
    didTimeout: () => timedOut,
    cleanup: () => {
      clearTimeout(timer);
      userSignal?.removeEventListener("abort", onUserAbort);
    },
  };
}

function buildRequestBody(providerCfg, messages, tools, stream) {
  const body = {
    model: providerCfg.model,
    messages,
    stream,
  };
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }
  if (providerCfg.supportsTemperature) {
    body.temperature = 0.3;
  }
  if (providerCfg.reasoningEffort) {
    body.reasoning_effort = providerCfg.reasoningEffort;
  }
  if (stream) {
    body.stream_options = { include_usage: true };
  }
  return body;
}

async function callSingleProvider(providerCfg, messages, tools, userSignal) {
  if (isPlaceholderKey(providerCfg.apiKey)) {
    throw new LlmError(
      `Missing API key for provider "${providerCfg.name}".`,
      `The AI service (${providerCfg.name}) is not configured. Check your server .env file.`,
      500,
      providerCfg.name
    );
  }

  const { signal, didTimeout, cleanup } = combineSignals(userSignal, config.llmTimeoutMs);
  try {
    const response = await fetch(providerCfg.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${providerCfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildRequestBody(providerCfg, messages, tools, false)),
      signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const rateLimited = isRateLimitError(response.status, errorText);
      const err = new LlmError(
        `${providerCfg.name} HTTP ${response.status}: ${errorText.slice(0, 300)}`,
        rateLimited
          ? `The AI provider (${providerCfg.name}) hit its rate limit.`
          : `The AI provider (${providerCfg.name}) returned an error (${response.status}).`,
        response.status,
        providerCfg.name
      );
      err.rateLimited = rateLimited;
      throw err;
    }

    const data = await response.json();
    const choice = data?.choices?.[0];
    if (!choice?.message) {
      throw new LlmError(
        `${providerCfg.name} returned no message`,
        `The AI provider (${providerCfg.name}) returned an empty response.`,
        502,
        providerCfg.name
      );
    }

    const usage = {
      promptTokens: data?.usage?.prompt_tokens ?? 0,
      completionTokens: data?.usage?.completion_tokens ?? 0,
      totalTokens: data?.usage?.total_tokens ?? 0,
    };

    console.log(
      `[LLM] ${providerCfg.name}/${providerCfg.model} | prompt=${usage.promptTokens} completion=${usage.completionTokens} total=${usage.totalTokens}`
    );

    return {
      message: choice.message,
      provider: providerCfg.name,
      model: providerCfg.model,
      usage,
    };
  } catch (err) {
    if (didTimeout()) {
      const timeoutErr = new LlmError(
        `${providerCfg.name} timed out after ${config.llmTimeoutMs}ms`,
        `The AI provider (${providerCfg.name}) timed out.`,
        504,
        providerCfg.name
      );
      timeoutErr.timedOut = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    cleanup();
  }
}

async function callSingleProviderStream(providerCfg, messages, tools, userSignal, onTextDelta) {
  if (isPlaceholderKey(providerCfg.apiKey)) {
    throw new LlmError(
      `Missing API key for provider "${providerCfg.name}".`,
      `The AI service (${providerCfg.name}) is not configured. Check your server .env file.`,
      500,
      providerCfg.name
    );
  }

  const { signal, didTimeout, cleanup } = combineSignals(userSignal, config.llmTimeoutMs);
  let fullContent = "";
  const toolCallsByIndex = new Map();
  let usage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };

  try {
    const response = await fetch(providerCfg.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${providerCfg.apiKey}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(buildRequestBody(providerCfg, messages, tools, true)),
      signal,
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      const rateLimited = isRateLimitError(response.status, errorText);
      const err = new LlmError(
        `${providerCfg.name} HTTP ${response.status}: ${errorText.slice(0, 300)}`,
        rateLimited
          ? `The AI provider (${providerCfg.name}) hit its rate limit.`
          : `The AI provider (${providerCfg.name}) returned an error (${response.status}).`,
        response.status,
        providerCfg.name
      );
      err.rateLimited = rateLimited;
      throw err;
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";

    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });

      const lines = buffer.split(/\r?\n/);
      buffer = lines.pop() || "";

      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line.startsWith("data:")) continue;
        const payload = line.slice(5).trim();
        if (!payload || payload === "[DONE]") continue;

        let chunk;
        try {
          chunk = JSON.parse(payload);
        } catch {
          continue;
        }

        if (chunk.usage) {
          usage = {
            promptTokens: chunk.usage.prompt_tokens ?? usage.promptTokens,
            completionTokens: chunk.usage.completion_tokens ?? usage.completionTokens,
            totalTokens: chunk.usage.total_tokens ?? usage.totalTokens,
          };
        }

        const delta = chunk?.choices?.[0]?.delta;
        if (!delta) continue;

        if (delta.content) {
          fullContent += delta.content;
          onTextDelta?.(delta.content);
        }

        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0;
            if (!toolCallsByIndex.has(idx)) {
              toolCallsByIndex.set(idx, {
                id: tc.id || `call_${idx}_${Date.now()}`,
                type: "function",
                function: { name: "", arguments: "" },
              });
            }
            const entry = toolCallsByIndex.get(idx);
            if (tc.id) entry.id = tc.id;
            if (tc.function?.name) entry.function.name += tc.function.name;
            if (tc.function?.arguments) entry.function.arguments += tc.function.arguments;
          }
        }
      }
    }

    const toolCalls = Array.from(toolCallsByIndex.entries())
      .sort(([a], [b]) => a - b)
      .map(([, v]) => v);

    console.log(
      `[LLM stream] ${providerCfg.name}/${providerCfg.model} | prompt=${usage.promptTokens} completion=${usage.completionTokens} total=${usage.totalTokens}`
    );

    const message = {
      role: "assistant",
      content: fullContent,
      ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
    };

    return {
      message,
      provider: providerCfg.name,
      model: providerCfg.model,
      usage,
    };
  } catch (err) {
    if (didTimeout()) {
      const timeoutErr = new LlmError(
        `${providerCfg.name} stream timed out after ${config.llmTimeoutMs}ms`,
        `The AI provider (${providerCfg.name}) timed out.`,
        504,
        providerCfg.name
      );
      timeoutErr.timedOut = true;
      throw timeoutErr;
    }
    throw err;
  } finally {
    cleanup();
  }
}

async function runWithFallback(fn, userSignal) {
  const primary = getProviderConfig(config.llmProvider);
  if (!primary) {
    throw new LlmError(
      `Unsupported LLM_PROVIDER: ${config.llmProvider}`,
      `Unsupported AI provider configured: ${config.llmProvider}.`,
      500,
      config.llmProvider
    );
  }

  const fallback =
    config.llmFallbackProvider && config.llmFallbackProvider !== config.llmProvider
      ? getProviderConfig(config.llmFallbackProvider)
      : null;

  try {
    const res = await fn(primary);
    return { ...res, usedFallback: false, fallbackReason: null };
  } catch (primaryErr) {
    if (userSignal?.aborted || primaryErr?.name === "AbortError") throw primaryErr;
    if (!fallback || !shouldTriggerFallback(primaryErr)) throw primaryErr;

    console.warn(
      `[LLM] Falling back from ${primary.name} to ${fallback.name}: ${primaryErr.message}`
    );

    try {
      const res = await fn(fallback);
      return {
        ...res,
        usedFallback: true,
        fallbackReason: `${primary.name} failed (${primaryErr.status || "timeout"})`,
      };
    } catch (fallbackErr) {
      if (userSignal?.aborted || fallbackErr?.name === "AbortError") throw fallbackErr;
      throw new LlmError(
        `Both ${primary.name} and ${fallback.name} failed. Primary: ${primaryErr.message} | Fallback: ${fallbackErr.message}`,
        `Both AI providers (${primary.name} and ${fallback.name}) are currently unavailable or rate-limited. Please wait a moment and try again.`,
        503,
        `${primary.name}+${fallback.name}`
      );
    }
  }
}

export async function createChatCompletion({ messages, tools = [], signal } = {}) {
  return runWithFallback(
    (providerCfg) => callSingleProvider(providerCfg, messages, tools, signal),
    signal
  );
}

export async function createChatCompletionStream({
  messages,
  tools = [],
  signal,
  onTextDelta,
} = {}) {
  return runWithFallback(
    (providerCfg) => callSingleProviderStream(providerCfg, messages, tools, signal, onTextDelta),
    signal
  );
}
