/**
 * Swappable OpenAI-compatible LLM client with automatic free fallback.
 *
 * Supports:
 *  - groq   (https://api.groq.com/openai/v1, e.g. openai/gpt-oss-20b)
 *  - gemini (https://generativelanguage.googleapis.com/v1beta/openai/, e.g. gemini-3.5-flash-lite)
 *
 * Official docs note for gemini-3.5-flash-lite:
 *  - Supports function calling on the Google AI Studio free tier.
 *  - Does NOT support custom temperature/top_p/top_k overrides, so we omit them for Gemini.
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
    };
  }
  if (name === "gemini") {
    return {
      name: "gemini",
      apiKey: config.geminiApiKey,
      model: config.geminiModel,
      url: `${config.geminiBaseUrl.replace(/\/$/, "")}/chat/completions`,
      supportsTemperature: false,
    };
  }
  return null;
}

function isPlaceholderKey(key) {
  return !key || key.includes("your_groq_api_key") || key.includes("your_gemini_api_key");
}

function isRateLimitError(status, bodyText = "") {
  if (status === 429) return true;
  const lower = bodyText.toLowerCase();
  return lower.includes("rate limit") || lower.includes("quota") || lower.includes("resource_exhausted");
}

async function callSingleProvider(providerCfg, messages, tools, signal) {
  if (isPlaceholderKey(providerCfg.apiKey)) {
    throw new LlmError(
      `Missing API key for provider "${providerCfg.name}".`,
      `The AI service (${providerCfg.name}) is not configured. Check your server .env file.`,
      500,
      providerCfg.name
    );
  }

  const body = {
    model: providerCfg.model,
    messages,
  };

  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = "auto";
  }

  if (providerCfg.supportsTemperature) {
    body.temperature = 0.3;
  }

  const response = await fetch(providerCfg.url, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${providerCfg.apiKey}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
    signal,
  });

  if (!response.ok) {
    const errorText = await response.text().catch(() => "");
    const rateLimited = isRateLimitError(response.status, errorText);
    const err = new LlmError(
      `${providerCfg.name} HTTP ${response.status}: ${errorText.slice(0, 300)}`,
      rateLimited
        ? `The AI provider (${providerCfg.name}) hit its rate limit. Please try again in a moment.`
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
      `${providerCfg.name} returned no message: ${JSON.stringify(data).slice(0, 300)}`,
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
}

/**
 * Call the configured primary LLM provider; on rate limit (HTTP 429),
 * automatically fall back to LLM_FALLBACK_PROVIDER if configured.
 */
export async function createChatCompletion({ messages, tools = [], signal } = {}) {
  const primaryName = config.llmProvider;
  const fallbackName = config.llmFallbackProvider;

  const primary = getProviderConfig(primaryName);
  if (!primary) {
    throw new LlmError(
      `Unsupported LLM_PROVIDER: ${primaryName}`,
      `Unsupported AI provider configured: ${primaryName}.`,
      500,
      primaryName
    );
  }

  const fallback =
    fallbackName && fallbackName !== primaryName
      ? getProviderConfig(fallbackName)
      : null;

  try {
    const res = await callSingleProvider(primary, messages, tools, signal);
    return { ...res, usedFallback: false, fallbackReason: null };
  } catch (primaryErr) {
    if (primaryErr?.name === "AbortError") throw primaryErr;

    const shouldFallback = Boolean(fallback) && primaryErr.rateLimited;
    if (!shouldFallback) {
      throw primaryErr;
    }

    try {
      const res = await callSingleProvider(fallback, messages, tools, signal);
      return {
        ...res,
        usedFallback: true,
        fallbackReason: `${primary.name} rate limited (HTTP ${primaryErr.status})`,
      };
    } catch (fallbackErr) {
      if (fallbackErr?.name === "AbortError") throw fallbackErr;
      throw new LlmError(
        `Both ${primary.name} and ${fallback.name} failed. Primary: ${primaryErr.message} | Fallback: ${fallbackErr.message}`,
        `Both AI providers (${primary.name} and ${fallback.name}) are currently unavailable or rate-limited. Please wait a minute and try again.`,
        503,
        `${primary.name}+${fallback.name}`
      );
    }
  }
}
