/**
 * Unit tests for order verification, cancellation rules, and tool guardrails.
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
} from "../data/orders.js";
import { executeTool } from "../agent/tools.js";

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

  it("rejects missing or invalid phone digit counts without crashing", () => {
    assert.equal(verifyAndGetOrder("ORD-103", "").ok, false);
    assert.equal(verifyAndGetOrder("ORD-103", "11").ok, false);
    assert.equal(verifyAndGetOrder("", "1177").ok, false);
  });
});

describe("Cancellation rules (enforced in code)", () => {
  beforeEach(() => {
    resetOrders();
  });

  it("refuses cancellation without verification even if order is Processing", () => {
    const res = cancelOrder("ORD-103", "0000", true);
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, false);
    assert.equal(verifyAndGetOrder("ORD-103", "1177").order.status, "Processing");
  });

  it("refuses cancellation until customer explicitly confirms", () => {
    const res = cancelOrder("ORD-103", "1177", false);
    assert.equal(res.ok, false);
    assert.equal(res.cancelled, false);
    assert.equal(res.needs_confirmation, true);
    assert.equal(verifyAndGetOrder("ORD-103", "1177").order.status, "Processing");
  });

  it("cancels a Processing order after verification + confirmation and persists it", () => {
    const res = cancelOrder("ORD-103", "1177", true);
    assert.equal(res.ok, true);
    assert.equal(res.cancelled, true);
    assert.equal(res.order.status, "Cancelled");

    // Next lookup sees Cancelled
    const followUp = verifyAndGetOrder("ORD-103", "1177");
    assert.equal(followUp.order.status, "Cancelled");

    // Second cancel attempt refuses
    const again = cancelOrder("ORD-103", "1177", true);
    assert.equal(again.ok, false);
    assert.equal(again.cancelled, false);
  });

  it("refuses to cancel Out for Delivery (ORD-101), Shipped (ORD-105), and Delivered (ORD-104) orders", () => {
    const outForDelivery = cancelOrder("ORD-101", "4321", true);
    assert.equal(outForDelivery.ok, false);
    assert.equal(outForDelivery.cancelled, false);
    assert.match(outForDelivery.error, /Out for Delivery/);

    const shipped = cancelOrder("ORD-105", "7345", true);
    assert.equal(shipped.ok, false);
    assert.equal(shipped.cancelled, false);
    assert.match(shipped.error, /Shipped/);

    const delivered = cancelOrder("ORD-104", "5602", true);
    assert.equal(delivered.ok, false);
    assert.equal(delivered.cancelled, false);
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

describe("Tool dispatcher", () => {
  beforeEach(() => {
    resetOrders();
  });

  it("tracks verification and tools used on session", () => {
    const session = {
      toolsUsed: [],
      customerVerified: false,
      orderId: null,
      customerName: null,
      handedOffToHuman: false,
      handoff: null,
    };

    const res = executeTool(
      "get_order_details",
      { order_id: "ORD-106", phone_last4: "2468" },
      session
    );
    assert.equal(res.ok, true);
    assert.equal(session.customerVerified, true);
    assert.equal(session.orderId, "ORD-106");
    assert.deepEqual(session.toolsUsed, ["get_order_details"]);
  });

  it("handles transfer_to_human and stores handoff summary on session", () => {
    const session = {
      toolsUsed: [],
      customerVerified: true,
      orderId: "ORD-106",
      customerName: "Imran Khan",
      handedOffToHuman: false,
      handoff: null,
    };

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
