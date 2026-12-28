/**
 * Tool definitions (OpenAI-compatible JSON schema) and server-side executor
 * for Aria's three required tools (Assignment Feature 4).
 */

import { verifyAndGetOrder, cancelOrder } from "../data/orders.js";

export const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "get_order_details",
      description:
        "Look up an order after collecting BOTH the order ID and the last 4 digits of the customer's phone number. Never share order details unless this returns ok: true.",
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
        "Cancel an order that is in Processing. Only call with confirmed=true AFTER you repeated the order ID to the customer and they gave a clear yes. Verification and status rules are enforced in code.",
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
          confirmed: {
            type: "boolean",
            description:
              "True ONLY if the customer explicitly confirmed cancelling this specific order after being asked.",
          },
        },
        required: ["order_id", "phone_last4", "confirmed"],
      },
    },
  },
  {
    type: "function",
    function: {
      name: "transfer_to_human",
      description:
        "Transfer the call to a human support agent when the product arrived damaged, the customer asks for a human, or the policies do not cover the question.",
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
              "Short reason for handoff, e.g. 'Damaged item', 'Requested human', or 'Outside policy'.",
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

/**
 * Execute one tool call safely. Never throws on bad LLM arguments.
 * Optionally updates `session` metadata (used for call records & handoff card).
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

  let result;

  switch (name) {
    case "get_order_details": {
      result = verifyAndGetOrder(args.order_id, args.phone_last4);
      if (session) {
        if (!session.toolsUsed.includes(name)) session.toolsUsed.push(name);
        if (result.verified) {
          session.customerVerified = true;
          session.orderId = result.order.order_id;
          session.customerName = result.order.customer;
        }
      }
      return result;
    }

    case "cancel_order": {
      result = cancelOrder(args.order_id, args.phone_last4, args.confirmed === true);
      if (session) {
        if (!session.toolsUsed.includes(name)) session.toolsUsed.push(name);
        if (result.verified) {
          session.customerVerified = true;
          session.orderId = result.order?.order_id || result.order_id || session.orderId;
        }
      }
      return result;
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
