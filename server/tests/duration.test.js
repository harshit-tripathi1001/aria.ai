/**
 * Unit tests for Vercel 300s Fluid compute call-limit handling:
 *  - Warns the caller politely before time runs out
 *  - Ends politely with `max_duration` reason and saves the call record
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CallSession } from "../callSession.js";
import { createMemoryCallStore } from "../data/callRecords.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

describe("Max call duration (Vercel 300s Fluid compute guard)", () => {
  it("warns caller, ends politely, and saves call record with reason=max_duration", async () => {
    const sent = [];
    const ttsCalls = [];
    const store = createMemoryCallStore();

    const fakeWs = {
      readyState: 1,
      send(raw) {
        sent.push(JSON.parse(raw));
      },
      close() {},
    };

    const session = new CallSession(fakeWs, {
      callStore: store,
      silenceCheckInMs: 60000,
      silenceEndCallMs: 60000,
      maxCallDurationWarningMs: 50,
      maxCallDurationEndMs: 120,
      summaryLlmFn: async () => {
        throw new Error("skip LLM in unit test");
      },
      ttsFn: async ({ text }) => {
        ttsCalls.push(text);
        return { audioBase64: "AAAA", mimeType: "audio/wav", elapsedMs: 1 };
      },
      sttFactory: () => ({ sendAudio() {}, close() {} }),
    });

    session.start();
    await sleep(15);
    session.handlePlaybackFinished(); // greeting done

    // Wait for warning
    await sleep(65);
    assert.ok(
      ttsCalls.some((t) => /45 seconds/i.test(t)),
      "Expected 45-second warning before max duration"
    );
    assert.equal(session.active, true);

    // Wait for max-duration goodbye
    await sleep(80);
    assert.ok(
      ttsCalls.some((t) => /maximum length/i.test(t)),
      "Expected polite goodbye when reaching max duration"
    );

    // Browser finishes playing goodbye -> call ends & saves record
    session.handlePlaybackFinished();
    await sleep(25);

    assert.equal(session.active, false);
    const saved = await store.list();
    assert.equal(saved.length, 1);
    assert.equal(saved[0].end_reason, "max_duration");
    assert.ok(sent.some((m) => m.type === "call_ended" && m.reason === "max_duration"));
  });
});
