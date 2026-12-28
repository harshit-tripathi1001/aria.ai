/**
 * Unit tests for voice-triggered "end the call" handling in English, Hinglish, and Hindi.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { isEndCallRequest } from "../callSession.js";

describe("Voice end-call detection", () => {
  it("detects explicit end-call requests in English, Hinglish, and Hindi", () => {
    assert.equal(isEndCallRequest("Please end the call now."), true);
    assert.equal(isEndCallRequest("Okay, hang up"), true);
    assert.equal(isEndCallRequest("call band kar do"), true);
    assert.equal(isEndCallRequest("कॉल बंद कर दो"), true);
    assert.equal(isEndCallRequest("bye aria"), true);
  });

  it("does not trigger on normal order queries or cancellations", () => {
    assert.equal(isEndCallRequest("Cancel my order ORD-103"), false);
    assert.equal(isEndCallRequest("Where is my delivery?"), false);
    assert.equal(isEndCallRequest("haan cancel kar do"), false);
  });
});
