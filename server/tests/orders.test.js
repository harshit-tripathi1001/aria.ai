/**
 * Unit tests for order verification, two-turn cancellation confirmation,
 * failed verification attempt cap, and tool guardrails.
 * Uses Node's built-in test runner (zero external dependencies).
 *
 * Run: npm test
 */

import { describe, it, beforeEach } from "node:test";
import assert from "node:assert/strict";
import {
  listOrders,
  resetOrders,
  verifyAndGetOrder,
  cancelOrder,
  normalizeOrderId,
  isExplicitConfirmation,
} from "../data/orders.js";
import {
  executeTool,
  createToolSession,
  MAX_VERIFICATION_ATTEMPTS,
} from "../agent/tools.js";

describe("Order verification rules", () => {
  beforeEach(() => {
    resetOrders();
  });

  it("normalizes common spoken/typed order ID formats", () => {
    assert.equal(normalizeOrderId("ord 103"), "ORD-103");
    assert.equal(normalizeOrderId("103"), "ORD-103");
    assert.equal(normalizeOrderId("ORD-103"), "ORD-103");
  });

  it("returns order details when order ID and last 4 phone digits match", () => {
    const res = verifyAndGetOrder("ORD-103", "1177");
    assert.equal(res.ok, true);
    assert.equal(res.verified, true);
    assert.equal(res.order.customer, "Ananya Patel");
    assert.equal(res.order.status, "Processing");
  });

  it("refuses lookup and leaks nothing when phone digits do not match", () => {
    const res = verifyAndGetOrder("ORD-103", "9999");
    assert.equal(res.ok, false);
    assert.equal(res.verified, false);
    assert.equal(res.order, undefined);
  });

  it("refuses lookup for a non-existent order ID", () => {
    const res = verifyAndGetOrder("ORD-999", "1177");
    assert.equal(res.ok, false);
    assert.equal(res.verified, false);
    assert.equal(res.order, undefined);
  });

  it("rejects missing or partial phone digits without crashing or counting as a failed attempt", () => {
    const session = createToolSession();
    const r1 = executeTool("get_order_details", { order_id: "ORD-103", phone_last4: "" }, session);
    const r2 = executeTool("get_order_details", { order_id: "ORD-103", phone_last4: "11" }, session);
    const r3 = executeTool("get_order_details", { order_id: "", phone_last4: "1177" }, session);

    assert.equal(r1.ok, false);
    assert.equal(r1.missing_fields, true);
    assert.equal(r2.ok, false);
    assert.equal(r2.missing_fields, true);
    assert.equal(r3.ok, false);
    assert.equal(r3.missing_fields, true);
    assert.equal(session.failedVerificationAttempts, 0);
  });
});

describe("Two-turn cancellation confirmation (enforced in code)", () => {
  beforeEach(() => {
    resetOrders();
  });

  it("recognizes explicit yes in English, Hindi, and Hinglish and rejects negations", () => {
    assert.equal(isExplicitConfirmation("Yes, please cancel it."), true);
    assert.equal(isExplicitConfirmation("haan kar do"), true);
    assert.equal(isExplicitConfirmation("हाँ, कैंसल कर दो"), true);
    assert.equal(isExplicitConfirmation("No, wait"), false);
    assert.equal(isExplicitConfirmation("nahi mat karo"), false);
    assert.equal(isExplicitConfirmation("नहीं, रहने दो"), false);
    assert.equal(isExplicitConfirmation("What is the shipping fee?"), false);
  });

  it("blocks cancellation on the first call even if LLM tries to call twice on the same turn", () => {
    const session = createToolSession();
    session.turnIndex = 1;
    session.lastUserMessage = "Cancel my order ORD-103, phone 1177";

    const first = executeTool(
      "cancel_order",
      { order_id: "ORD-103", phone_last4: "1177" },
      session
    );
    assert.equal(first.ok, false);
    assert.equal(first.pending_cancellation, true);
    assert.equal(session.pendingCancellation.orderId, "ORD-103");
    assert.equal(verifyAndGetOrder("ORD-103", "1177").order.status, "Processing");

    // Same-turn second call MUST be blocked in code
    const sameTurn = executeTool(
      "cancel_order",
      { order_id: "ORD-103", phone_last4: "1177" },
      session
    );
    assert.equal(sameTurn.ok, false);
    assert.equal(sameTurn.same_turn_blocked, true);
    assert.equal(verifyAndGetOrder("ORD-103", "1177").order.status, "Processing");
  });

  it("completes cancellation only on a later turn with explicit yes (Hinglish/Hindi/English)", () => {
    const session = createToolSession();
    session.turnIndex = 1;
    session.lastUserMessage = "Cancel ORD-103, digits 1177";

    executeTool("cancel_order", { order_id: "ORD-103", phone_last4: "1177" }, session);

    // Later turn, unclear reply -> still refused
    session.turnIndex = 2;
    session.lastUserMessage = "maybe let me check";
    const unclear = executeTool(
      "cancel_order",
      { order_id: "ORD-103", phone_last4: "1177" },
      session
    );
    assert.equal(unclear.ok, false);
    assert.equal(unclear.needs_confirmation, true);
    assert.equal(verifyAndGetOrder("ORD-103", "1177").order.status, "Processing");

    // Later turn, clear Hinglish yes -> succeeds!
    session.turnIndex = 3;
    session.lastUserMessage = "Haan, cancel kar do";
    const confirmed = executeTool(
      "cancel_order",
      { order_id: "ORD-103", phone_last4: "1177" },
      session
    );
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.cancelled, true);
    assert.equal(confirmed.order.status, "Cancelled");
    assert.equal(session.pendingCancellation, null);
    assert.equal(verifyAndGetOrder("ORD-103", "1177").order.status, "Cancelled");
  });

  it("clears pending cancellation if customer says no on the next turn", () => {
    const session = createToolSession();
    session.turnIndex = 1;
    session.lastUserMessage = "Cancel ORD-103, phone 1177";
    executeTool("cancel_order", { order_id: "ORD-103", phone_last4: "1177" }, session);

    session.turnIndex = 2;
    session.lastUserMessage = "nahi, mat karo";
    const declined = executeTool(
      "cancel_order",
      { order_id: "ORD-103", phone_last4: "1177" },
      session
    );
    assert.equal(declined.ok, false);
    assert.equal(declined.declined, true);
    assert.equal(session.pendingCancellation, null);
    assert.equal(verifyAndGetOrder("ORD-103", "1177").order.status, "Processing");
  });

  it("refuses to cancel Out for Delivery (ORD-101), Shipped (ORD-105), and Delivered (ORD-104) orders", () => {
    const outForDelivery = cancelOrder("ORD-101", "4321", true);
    assert.equal(outForDelivery.ok, false);
    assert.match(outForDelivery.error, /Out for Delivery/);

    const shipped = cancelOrder("ORD-105", "7345", true);
    assert.equal(shipped.ok, false);
    assert.match(shipped.error, /Shipped/);

    const delivered = cancelOrder("ORD-104", "5602", true);
    assert.equal(delivered.ok, false);
    assert.match(delivered.error, /Delivered/);
  });

  it("resetOrders restores original statuses after a cancellation", () => {
    cancelOrder("ORD-103", "1177", true);
    assert.equal(verifyAndGetOrder("ORD-103", "1177").order.status, "Cancelled");

    const restored = resetOrders();
    assert.equal(restored.length, 6);
    assert.equal(listOrders().find((o) => o.order_id === "ORD-103").status, "Processing");
  });
});

describe("Verification attempt limit", () => {
  beforeEach(() => {
    resetOrders();
  });

  it(`locks verification and offers human transfer after ${MAX_VERIFICATION_ATTEMPTS} wrong attempts`, () => {
    const session = createToolSession();

    for (let i = 1; i < MAX_VERIFICATION_ATTEMPTS; i++) {
      const res = executeTool(
        "get_order_details",
        { order_id: "ORD-103", phone_last4: "0000" },
        session
      );
      assert.equal(res.ok, false);
      assert.equal(res.verification_locked, false);
      assert.equal(res.attempts_used, i);
    }

    // Final allowed wrong attempt triggers lock + offer human transfer
    const lockedRes = executeTool(
      "get_order_details",
      { order_id: "ORD-103", phone_last4: "9999" },
      session
    );
    assert.equal(lockedRes.ok, false);
    assert.equal(lockedRes.verification_locked, true);
    assert.equal(lockedRes.offer_human_transfer, true);

    // Even the correct digits are blocked once locked for this call
    const afterLock = executeTool(
      "get_order_details",
      { order_id: "ORD-103", phone_last4: "1177" },
      session
    );
    assert.equal(afterLock.ok, false);
    assert.equal(afterLock.verification_locked, true);
    assert.equal(afterLock.offer_human_transfer, true);
  });
});

describe("Tool dispatcher", () => {
  beforeEach(() => {
    resetOrders();
  });

  it("handles transfer_to_human and stores handoff summary on session", () => {
    const session = createToolSession();
    session.customerVerified = true;
    session.orderId = "ORD-106";
    session.customerName = "Imran Khan";

    const res = executeTool(
      "transfer_to_human",
      {
        reason: "Damaged item",
        summary: "Rose Toner glass bottle arrived cracked; customer wants a replacement.",
      },
      session
    );
    assert.equal(res.ok, true);
    assert.equal(session.handedOffToHuman, true);
    assert.equal(session.handoff.customer, "Imran Khan");
    assert.equal(session.handoff.order_id, "ORD-106");
  });

  it("handles invalid JSON args and unknown tools without crashing", () => {
    assert.equal(executeTool("get_order_details", "{bad json").ok, false);
    assert.equal(executeTool("non_existent_tool", {}).ok, false);
  });
});
