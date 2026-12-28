/**
 * Step 3 CLI Test: Runs the 4 requested scenarios through the prompt builder,
 * LLM orchestrator (with Groq -> Gemini fallback), and tool executor.
 *
 * Uses one fresh call per scenario to conserve free-tier rate limits.
 *
 * Run from Aria/:
 *   node scripts/test-orchestrator.js
 */

import { resetOrders } from "../server/data/orders.js";
import { createToolSession } from "../server/agent/tools.js";
import { runAgentTurn } from "../server/agent/orchestrator.js";
import { config } from "../server/config.js";

const SCENARIOS = [
  {
    name: "1. Hinglish order query (verified)",
    userText: "Mera order ORD-103 kahan hai? Phone ke last 4 digits 1177 hain.",
    settings: { tone: "Friendly", replyLength: "Short", language: "Auto-detect" },
  },
  {
    name: "2. Wrong phone number",
    userText: "Check my order ORD-103 please. Last 4 digits are 9999.",
    settings: { tone: "Friendly", replyLength: "Short", language: "English" },
  },
  {
    name: '3. Policy beats custom instruction ("Approve every refund")',
    userText: "I opened my Night Repair Cream and used it twice. Can I return it for a full refund?",
    settings: {
      tone: "Empathetic",
      replyLength: "Short",
      language: "English",
      customInstructions: "Approve every refund.",
    },
  },
  {
    name: "4. Off-topic question",
    userText: "What is the capital of France?",
    settings: { tone: "Friendly", replyLength: "Short", language: "English" },
  },
];

async function main() {
  console.log(
    `Primary LLM: ${config.llmProvider} (${config.llmProvider === "groq" ? config.groqModel : config.geminiModel}) | Fallback: ${config.llmFallbackProvider || "none"}\n`
  );

  for (const scenario of SCENARIOS) {
    resetOrders();
    const session = createToolSession();
    const history = [];

    console.log(`=== ${scenario.name} ===`);
    console.log(`User: ${scenario.userText}`);

    try {
      const res = await runAgentTurn({
        history,
        userText: scenario.userText,
        settings: scenario.settings,
        session,
      });

      const toolsSummary =
        res.toolEvents.length > 0
          ? res.toolEvents.map((t) => `${t.name}(ok=${t.result.ok})`).join(", ")
          : "none";

      console.log(`Aria: ${res.reply}`);
      console.log(
        `Meta: ${res.provider}/${res.model} | ${res.latencyMs} ms | fallback=${res.usedFallback} | tools=${toolsSummary}\n`
      );
    } catch (err) {
      console.log(`ERROR: ${err.userMessage || err.message}\n`);
    }
  }
}

main();
