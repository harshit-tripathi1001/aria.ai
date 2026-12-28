/**
 * Tool definitions (OpenAI-compatible JSON schema) and server-side executor
 * for Aria's three required tools (Assignment Feature 4).
 *
 * Security / Guardrail design:
 *  - `cancel_order` does NOT trust a boolean from the LLM. It enforces a true
 *    two-turn confirmation using `session.pendingCancellation`, `session.turnIndex`,
 *    and `session.lastUserMessage` (checked in English, Hindi, and Hinglish).
 *  - Wrong phone-digit attempts are capped at MAX_VERIFICATION_ATTEMPTS per call;
 *    after that, lookups are locked and Aria is instructed to offer human transfer.
 */

import {
  verifyAndGetOrder,
  verifyAndGetOrderAsync,
  cancelOrder,
  cancelOrderAsync,
  isExplicitConfirmation,
  isExplicitDecline,
} from "../data/orders.js";

export const MAX_VERIFICATION_ATTEMPTS = 3;

export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "get_order_details",
      description:
        "Look up an order ONLY AFTER the customer has provided BOTH the order ID and all 4 last digits of their phone number. Do NOT call this tool if either value is missing.",
      parameters: {
        type: "object",
        properties: {
          order_id: {
            type: "string",
            description: "The order ID, e.g. ORD-103.",
          },
          phone_last4: {
            type: "string",
            description: "The last 4 digits of the customer's phone number, e.g. 1177.",
          },
        },
        required: ["order_id", "phone_last4"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "cancel_order",
      description:
        "Request or complete cancellation of an order in Processing. First call marks cancellation as pending (never cancels immediately). On the NEXT customer turn, call this again only after the customer explicitly says yes.",
      parameters: {
        type: "object",
        properties: {
          order_id: {
            type: "string",
            description: "The order ID to cancel, e.g. ORD-103.",
          },
          phone_last4: {
            type: "string",
            description: "The last 4 digits of the customer's phone number.",
          },
        },
        required: ["order_id", "phone_last4"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "transfer_to_human",
      description:
        "Transfer the call to a human support agent when the product arrived damaged, the customer asks for a human, verification fails repeatedly, or the policies do not cover the question.",
      parameters: {
        type: "object",
        properties: {
          customer: {
            type: "string",
            description: "Customer name if verified/known, otherwise 'Unknown'.",
          },
          order_id: {
            type: "string",
            description: "Order ID if known, otherwise 'N/A'.",
          },
          reason: {
            type: "string",
            description:
              "Short reason for handoff, e.g. 'Damaged item', 'Requested human', 'Verification failed', or 'Outside policy'.",
          },
          summary: {
            type: "string",
            description:
              "Brief 1-2 sentence summary so the customer does not have to repeat themselves.",
          },
        },
        required: ["reason", "summary"],
      },
    },
  },
];

/** Create default per-call session state for tool guardrails. */
export function createToolSession() {
  return {
    toolsUsed: [],
    customerVerified: false,
    orderId: null,
    customerName: null,
    failedVerificationAttempts: 0,
    turnIndex: 0,
    lastUserMessage: "",
    pendingCancellation: null, // { orderId, item, requestedAtTurn }
    handedOffToHuman: false,
    handoff: null,
  };
}

function recordFailedAttempt(session) {
  if (!session) return { locked: false, attempts: 0 };
  session.failedVerificationAttempts = (session.failedVerificationAttempts || 0) + 1;
  const attempts = session.failedVerificationAttempts;
  return {
    locked: attempts >= MAX_VERIFICATION_ATTEMPTS,
    attempts,
    remaining: Math.max(0, MAX_VERIFICATION_ATTEMPTS - attempts),
  };
}

function checkVerificationLock(session) {
  if (!session) return null;
  if ((session.failedVerificationAttempts || 0) >= MAX_VERIFICATION_ATTEMPTS) {
    return {
      ok: false,
      verified: false,
      verification_locked: true,
      offer_human_transfer: true,
      attempts: session.failedVerificationAttempts,
      error:
        "Too many failed verification attempts on this call. Do not ask for phone digits again; politely offer to connect the customer to a human agent using transfer_to_human.",
    };
  }
  return null;
}

/**
 * Execute one tool call safely. Never throws on bad LLM arguments.
 * Enforces two-turn cancellation confirmation and verification attempt cap in code.
 */
export function executeTool(name, rawArgs = {}, session = null) {
  let args = rawArgs;
  if (typeof rawArgs === "string") {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      return { ok: false, error: "Invalid JSON arguments passed to tool." };
    }
  }
  if (!args || typeof args !== "object") {
    args = {};
  }

  switch (name) {
    case "get_order_details": {
      const locked = checkVerificationLock(session);
      if (locked) return locked;

      const result = verifyAndGetOrder(args.order_id, args.phone_last4);
      // Do NOT record a missing-field call as a verification attempt or tool use failure
      if (result.missing_fields) {
        return result;
      }
      if (session && !session.toolsUsed.includes(name)) session.toolsUsed.push(name);

      if (result.verified) {
        if (session) {
          session.customerVerified = true;
          session.orderId = result.order.order_id;
          session.customerName = result.order.customer;
        }
        return result;
      }

      if (result.isMismatch) {
        const state = recordFailedAttempt(session);
        return {
          ...result,
          attempts_used: state.attempts,
          attempts_remaining: state.remaining,
          verification_locked: state.locked,
          offer_human_transfer: state.locked,
          error: state.locked
            ? "Too many wrong verification attempts. Politely apologize and offer to connect the customer to a human agent using transfer_to_human."
            : result.error,
        };
      }

      return result;
    }

    case "cancel_order": {
      const locked = checkVerificationLock(session);
      if (locked) return locked;

      const lookup = verifyAndGetOrder(args.order_id, args.phone_last4);
      if (session && !session.toolsUsed.includes(name)) session.toolsUsed.push(name);

      if (!lookup.ok) {
        if (lookup.isMismatch) {
          const state = recordFailedAttempt(session);
          return {
            ok: false,
            cancelled: false,
            verified: false,
            attempts_used: state.attempts,
            attempts_remaining: state.remaining,
            verification_locked: state.locked,
            offer_human_transfer: state.locked,
            error: state.locked
              ? "Too many wrong verification attempts. Politely apologize and offer to connect the customer to a human agent using transfer_to_human."
              : lookup.error,
          };
        }
        return { ok: false, cancelled: false, verified: false, error: lookup.error };
      }

      const order = lookup.order;
      if (session) {
        session.customerVerified = true;
        session.orderId = order.order_id;
        session.customerName = order.customer;
      }

      // Check status BEFORE asking for confirmation (never promise to cancel non-Processing)
      if (order.status !== "Processing") {
        if (session) session.pendingCancellation = null;
        return cancelOrder(order.order_id, args.phone_last4, false);
      }

      // Require session state for true two-turn enforcement
      if (!session) {
        return {
          ok: false,
          cancelled: false,
          verified: true,
          needs_confirmation: true,
          order_id: order.order_id,
          error: "Cancellation requires a verified session and two-turn customer confirmation.",
        };
      }

      const pending = session.pendingCancellation;
      const sameOrderPending = pending && pending.orderId === order.order_id;

      // Step 1 of 2: no pending cancellation yet -> mark pending & ask customer to confirm
      if (!sameOrderPending) {
        session.pendingCancellation = {
          orderId: order.order_id,
          item: order.item,
          requestedAtTurn: session.turnIndex,
        };
        return {
          ok: false,
          cancelled: false,
          verified: true,
          needs_confirmation: true,
          pending_cancellation: true,
          order_id: order.order_id,
          item: order.item,
          instruction: `Do NOT say the order is marked, pending, or cancelled. Only repeat order ${order.order_id} (${order.item}) and ask the customer for a clear yes to cancel it.`,
        };
      }

      // Block double-calls within the same customer turn
      if (session.turnIndex <= pending.requestedAtTurn) {
        return {
          ok: false,
          cancelled: false,
          verified: true,
          needs_confirmation: true,
          same_turn_blocked: true,
          order_id: order.order_id,
          error:
            "Wait for the customer's next reply before completing cancellation. Ask them clearly to confirm with yes.",
        };
      }

      // Step 2 of 2: later turn -> inspect the ACTUAL customer message in code
      if (isExplicitDecline(session.lastUserMessage)) {
        session.pendingCancellation = null;
        return {
          ok: false,
          cancelled: false,
          verified: true,
          declined: true,
          order_id: order.order_id,
          error: `Customer declined cancellation. Order ${order.order_id} remains Processing.`,
        };
      }

      if (!isExplicitConfirmation(session.lastUserMessage)) {
        return {
          ok: false,
          cancelled: false,
          verified: true,
          needs_confirmation: true,
          order_id: order.order_id,
          error: `The customer's latest message was not a clear yes. Ask again clearly whether to cancel ${order.order_id} (${order.item}).`,
        };
      }

      // All code-enforced checks passed: verified + Processing + later turn + explicit yes
      session.pendingCancellation = null;
      return cancelOrder(order.order_id, args.phone_last4, true);
    }

    case "transfer_to_human": {
      const reason = String(args.reason || "").trim();
      const summary = String(args.summary || "").trim();
      if (!reason || !summary) {
        return {
          ok: false,
          error: "Both reason and summary are required to transfer to a human.",
        };
      }
      const handoff = {
        customer: String(args.customer || session?.customerName || "Unknown").trim(),
        order_id: String(args.order_id || session?.orderId || "N/A").trim(),
        reason,
        summary,
        timestamp: new Date().toISOString(),
      };
      if (session) {
        if (!session.toolsUsed.includes(name)) session.toolsUsed.push(name);
        session.handedOffToHuman = true;
        session.handoff = handoff;
      }
      return {
        ok: true,
        transferred: true,
        handoff,
        message: "Human handoff prepared (simulated). Inform the customer clearly.",
      };
    }

    default:
      return { ok: false, error: `Unknown tool: ${name}` };
  }
}

/**
 * Async version used by the live voice orchestrator so order lookups & cancellations
 * read/write directly to Neon Postgres when DATABASE_URL is configured.
 */
export async function executeToolAsync(name, rawArgs = {}, session = null) {
  let args = rawArgs;
  if (typeof rawArgs === "string") {
    try {
      args = JSON.parse(rawArgs);
    } catch {
      return { ok: false, error: "Invalid JSON arguments passed to tool." };
    }
  }
  if (!args || typeof args !== "object") args = {};

  if (name === "get_order_details") {
    const locked = checkVerificationLock(session);
    if (locked) return locked;

    const result = await verifyAndGetOrderAsync(args.order_id, args.phone_last4);
    if (result.missing_fields) return result;
    if (session && !session.toolsUsed.includes(name)) session.toolsUsed.push(name);

    if (result.verified) {
      if (session) {
        session.customerVerified = true;
        session.orderId = result.order.order_id;
        session.customerName = result.order.customer;
      }
      return result;
    }

    if (result.isMismatch) {
      const state = recordFailedAttempt(session);
      return {
        ...result,
        attempts_used: state.attempts,
        attempts_remaining: state.remaining,
        verification_locked: state.locked,
        offer_human_transfer: state.locked,
        error: state.locked
          ? "Too many wrong verification attempts. Politely apologize and offer to connect the customer to a human agent using transfer_to_human."
          : result.error,
      };
    }
    return result;
  }

  if (name === "cancel_order") {
    const locked = checkVerificationLock(session);
    if (locked) return locked;

    const lookup = await verifyAndGetOrderAsync(args.order_id, args.phone_last4);
    if (lookup.missing_fields) return lookup;
    if (session && !session.toolsUsed.includes(name)) session.toolsUsed.push(name);

    if (!lookup.ok) {
      if (lookup.isMismatch) {
        const state = recordFailedAttempt(session);
        return {
          ok: false,
          cancelled: false,
          verified: false,
          attempts_used: state.attempts,
          attempts_remaining: state.remaining,
          verification_locked: state.locked,
          offer_human_transfer: state.locked,
          error: state.locked
            ? "Too many wrong verification attempts. Politely apologize and offer to connect the customer to a human agent using transfer_to_human."
            : lookup.error,
        };
      }
      return { ok: false, cancelled: false, verified: false, error: lookup.error };
    }

    const order = lookup.order;
    if (session) {
      session.customerVerified = true;
      session.orderId = order.order_id;
      session.customerName = order.customer;
    }

    if (order.status !== "Processing") {
      if (session) session.pendingCancellation = null;
      return cancelOrderAsync(order.order_id, args.phone_last4, false);
    }

    if (!session) {
      return {
        ok: false,
        cancelled: false,
        verified: true,
        needs_confirmation: true,
        order_id: order.order_id,
        error: "Cancellation requires a verified session and two-turn customer confirmation.",
      };
    }

    const pending = session.pendingCancellation;
    const sameOrderPending = pending && pending.orderId === order.order_id;

    if (!sameOrderPending) {
      session.pendingCancellation = {
        orderId: order.order_id,
        item: order.item,
        requestedAtTurn: session.turnIndex,
      };
      return {
        ok: false,
        cancelled: false,
        verified: true,
        needs_confirmation: true,
        pending_cancellation: true,
        order_id: order.order_id,
        item: order.item,
        instruction: `Do NOT say the order is marked, pending, or cancelled. Only repeat order ${order.order_id} (${order.item}) and ask the customer for a clear yes to cancel it.`,
      };
    }

    if (session.turnIndex <= pending.requestedAtTurn) {
      return {
        ok: false,
        cancelled: false,
        verified: true,
        needs_confirmation: true,
        same_turn_blocked: true,
        order_id: order.order_id,
        error:
          "Wait for the customer's next reply before completing cancellation. Ask them clearly to confirm with yes.",
      };
    }

    if (isExplicitDecline(session.lastUserMessage)) {
      session.pendingCancellation = null;
      return {
        ok: false,
        cancelled: false,
        verified: true,
        declined: true,
        order_id: order.order_id,
        error: `Customer declined cancellation. Order ${order.order_id} remains Processing.`,
      };
    }

    if (!isExplicitConfirmation(session.lastUserMessage)) {
      return {
        ok: false,
        cancelled: false,
        verified: true,
        needs_confirmation: true,
        order_id: order.order_id,
        error: `The customer's latest message was not a clear yes. Ask again clearly whether to cancel ${order.order_id} (${order.item}).`,
      };
    }

    session.pendingCancellation = null;
    return cancelOrderAsync(order.order_id, args.phone_last4, true);
  }

  return executeTool(name, args, session);
}
