/**
 * Step 3b targeted live test (low API usage):
 *  1. Hinglish order query (expects Roman-script Hinglish, no invented promises)
 *  2. Hindi two-turn cancellation of ORD-103: request -> confirm -> verify status in code
 *
 * Run from Aria/:
 *   node scripts/test-step3b.js
 */

import { resetOrders, verifyAndGetOrder } from "../server/data/orders.js";
import { createToolSession } from "../server/agent/tools.js";
import { runAgentTurn } from "../server/agent/orchestrator.js";
import { config } from "../server/config.js";

function logTurn(label, userText, res) {
  const toolsSummary =
    res.toolEvents.length > 0
      ? res.toolEvents
          .map(
            (t) =>
              `${t.name}(ok=${t.result.ok}${t.result.pending_cancellation ? ",pending" : ""}${t.result.cancelled ? ",cancelled" : ""})`
          )
          .join(", ")
      : "none";
  console.log(`[${label}]`);
  console.log(`User: ${userText}`);
  console.log(`Aria: ${res.reply}`);
  console.log(
    `Meta: ${res.provider}/${res.model} | ${res.latencyMs} ms | fallback=${res.usedFallback} | tools=${toolsSummary}\n`
  );
}

async function main() {
  console.log(
    `Primary LLM: ${config.llmProvider} (${config.llmProvider === "groq" ? config.groqModel : config.geminiModel}) | Fallback: ${config.llmFallbackProvider || "none"}\n`
  );

  // Test 1: Hinglish order query
  resetOrders();
  const hinglishSession = createToolSession();
  const hinglishHistory = [];
  const hinglishPrompt = "Mera order ORD-103 kahan hai? Phone ke last 4 digits 1177 hain.";
  const r1 = await runAgentTurn({
    history: hinglishHistory,
    userText: hinglishPrompt,
    settings: { tone: "Friendly", replyLength: "Short", language: "Auto-detect" },
    session: hinglishSession,
  });
  logTurn("1. Hinglish order query", hinglishPrompt, r1);

  // Test 2: Hindi two-turn cancellation of ORD-103
  resetOrders();
  const hindiSession = createToolSession();
  const hindiHistory = [];
  const hindiSettings = { tone: "Friendly", replyLength: "Short", language: "Auto-detect" };

  const turn1Text = "मेरा ऑर्डर ORD-103 कैंसल कर दो। फ़ोन के आखिरी 4 अंक 1177 हैं।";
  const h1 = await runAgentTurn({
    history: hindiHistory,
    userText: turn1Text,
    settings: hindiSettings,
    session: hindiSession,
  });
  logTurn("2a. Hindi cancel request (should ask to confirm, NOT cancel)", turn1Text, h1);
  console.log(
    `Status after turn 1: ${verifyAndGetOrder("ORD-103", "1177").order.status} | pendingCancellation=${Boolean(hindiSession.pendingCancellation)}\n`
  );

  const turn2Text = "हाँ, कैंसल कर दो।";
  const h2 = await runAgentTurn({
    history: hindiHistory,
    userText: turn2Text,
    settings: hindiSettings,
    session: hindiSession,
  });
  logTurn("2b. Hindi cancel confirmation (should cancel)", turn2Text, h2);
  console.log(
    `Status after turn 2: ${verifyAndGetOrder("ORD-103", "1177").order.status} | pendingCancellation=${Boolean(hindiSession.pendingCancellation)}`
  );
}

main().catch((err) => {
  console.error("ERROR:", err.userMessage || err.message);
  process.exit(1);
});
