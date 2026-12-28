/**
 * Unit tests for Step 6:
 *  - Every required field from the assignment JSON example is present
 *  - Fallback record still saves when the summary LLM call fails
 *  - CallSession saves records on silence_timeout and disconnect (no duplicates)
 *  - Manager Dashboard metrics calculation
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createCallRecordStore,
  generateCallRecord,
  computeDashboardMetrics,
} from "../data/callRecords.js";
import { CallSession } from "../callSession.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createTempStore() {
  const tmpFile = path.join(
    os.tmpdir(),
    `aria_test_calls_${Date.now()}_${Math.random().toString(16).slice(2)}.json`
  );
  return {
    tmpFile,
    store: createCallRecordStore(tmpFile),
    cleanup: () => {
      try {
        fs.unlinkSync(tmpFile);
      } catch {
        // ignore
      }
    },
  };
}

const REQUIRED_FIELDS = [
  "call_id",
  "customer_intent",
  "order_id",
  "customer_verified",
  "resolution_status",
  "tools_used",
  "handed_off_to_human",
  "language",
  "customer_sentiment",
  "voice_settings",
  "call_summary",
  "transcript",
];

describe("Call records & fallback", () => {
  it("saves all assignment JSON fields when summary LLM succeeds", async () => {
    const rec = await generateCallRecord(
      {
        transcript: [
          { role: "user", text: "Cancel ORD-103, 1177", timestamp: "2026-12-28T10:00:00Z", tools: [] },
          { role: "assistant", text: "Cancelled.", timestamp: "2026-12-28T10:00:02Z", tools: ["cancel_order"] },
        ],
        toolsUsed: ["get_order_details", "cancel_order"],
        orderId: "ORD-103",
        customerVerified: true,
        handedOffToHuman: false,
        settings: { speed: 1.1, tone: "Empathetic", replyLength: "Short", language: "Hinglish" },
        endReason: "user_ended",
      },
      {
        callId: "CALL-0007",
        llmFn: async () => ({
          message: {
            content: JSON.stringify({
              customer_intent: "CANCEL_ORDER",
              resolution_status: "RESOLVED",
              language: "Hinglish",
              customer_sentiment: "NEUTRAL",
              call_summary: "Customer asked to cancel ORD-103. Order was in Processing, so it was cancelled.",
            }),
          },
        }),
      }
    );

    for (const field of REQUIRED_FIELDS) {
      assert.ok(field in rec, `Missing required field: ${field}`);
    }
    assert.equal(rec.call_id, "CALL-0007");
    assert.deepEqual(rec.tools_used, ["get_order_details", "cancel_order"]);
    assert.deepEqual(rec.voice_settings, { speed: 1.1, tone: "Empathetic", reply_length: "Short" });
    assert.equal(rec.transcript.length, 2);
  });

  it("still saves a complete basic record when the summary LLM call fails", async () => {
    const rec = await generateCallRecord(
      {
        transcript: [
          { role: "user", text: "Mera order ORD-103 cancel kar do", timestamp: "2026-12-28T10:00:00Z", tools: [] },
        ],
        toolsUsed: ["get_order_details", "cancel_order"],
        orderId: "ORD-103",
        customerVerified: true,
        handedOffToHuman: false,
        settings: { speed: 1.0, tone: "Friendly", replyLength: "Short", language: "Auto-detect" },
        endReason: "disconnect",
      },
      {
        callId: "CALL-0008",
        llmFn: async () => {
          throw new Error("Simulated LLM outage (503)");
        },
      }
    );

    for (const field of REQUIRED_FIELDS) {
      assert.ok(field in rec, `Missing required field: ${field}`);
    }
    assert.equal(rec.customer_intent, "CANCEL_ORDER");
    assert.equal(rec.language, "Hinglish");
    assert.equal(rec.resolution_status, "RESOLVED");
    assert.ok(rec.call_summary.length > 0);
  });

  it("persists record on tab disconnect and does not duplicate on double stop", async () => {
    const { store, cleanup } = createTempStore();
    try {
      const ws = { readyState: 1, send() {}, close() {} };
      const session = new CallSession(ws, {
        callStore: store,
        summaryLlmFn: async () => {
          throw new Error("fail");
        },
        ttsFn: async () => ({ audioBase64: "AAAA", mimeType: "audio/wav", elapsedMs: 1 }),
        sttFactory: () => ({ sendAudio() {}, close() {} }),
      });

      session.start();
      await sleep(10);
      session.stop("disconnect");
      session.stop("disconnect"); // duplicate call must be ignored
      await sleep(25);

      const calls = await store.list();
      assert.equal(calls.length, 1);
      assert.equal(calls[0].end_reason, "disconnect");
      assert.equal(calls[0].call_id, "CALL-0001");
      assert.ok(calls[0].transcript.length >= 1);
    } finally {
      cleanup();
    }
  });

  it("survives a simulated server restart and continues call_id sequence", async () => {
    const { tmpFile, store, cleanup } = createTempStore();
    try {
      const id1 = await store.nextCallId();
      await store.save({
        call_id: id1,
        customer_intent: "ORDER_STATUS",
        order_id: "ORD-103",
        customer_verified: true,
        resolution_status: "RESOLVED",
        tools_used: ["get_order_details"],
        handed_off_to_human: false,
        language: "Hinglish",
        customer_sentiment: "NEUTRAL",
        voice_settings: { speed: 1.0, tone: "Friendly", reply_length: "Short" },
        call_summary: "Checked ORD-103.",
        transcript: [],
      });

      // Simulate server restart: create a brand-new store instance reading the same file
      const restartedStore = createCallRecordStore(tmpFile);
      await restartedStore.init();
      const loaded = await restartedStore.list();
      assert.equal(loaded.length, 1);
      assert.equal(loaded[0].call_id, "CALL-0001");
      assert.equal(await restartedStore.nextCallId(), "CALL-0002");
    } finally {
      cleanup();
    }
  });
});

describe("Manager Dashboard metrics", () => {
  it("computes total calls, share resolved, top reasons, and follow-ups", () => {
    const metrics = computeDashboardMetrics([
      { call_id: "CALL-0001", customer_intent: "CANCEL_ORDER", resolution_status: "RESOLVED", handed_off_to_human: false },
      { call_id: "CALL-0002", customer_intent: "CANCEL_ORDER", resolution_status: "RESOLVED", handed_off_to_human: false },
      { call_id: "CALL-0003", customer_intent: "DAMAGED_ITEM", resolution_status: "ESCALATED", handed_off_to_human: true },
      { call_id: "CALL-0004", customer_intent: "ORDER_STATUS", resolution_status: "UNRESOLVED", handed_off_to_human: false },
    ]);

    assert.equal(metrics.totalCalls, 4);
    assert.equal(metrics.resolvedCount, 2);
    assert.equal(metrics.resolvedSharePct, 50);
    assert.equal(metrics.followUpCount, 2);
    assert.equal(metrics.topReasons[0].reason, "CANCEL_ORDER");
    assert.equal(metrics.topReasons[0].count, 2);
  });
});
