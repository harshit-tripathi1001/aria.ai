/**
 * Unit tests for CallSession silence timer & playback_finished gating.
 * Uses short injected timers (e.g., 60ms) so tests finish in < 1 second.
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { CallSession } from "../callSession.js";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createFakeWs() {
  const sent = [];
  return {
    readyState: 1,
    sent,
    send(raw) {
      sent.push(JSON.parse(raw));
    },
    close() {
      this.readyState = 3;
    },
  };
}

function createSession(overrides = {}) {
  const ws = createFakeWs();
  const ttsCalls = [];
  const session = new CallSession(ws, {
    silenceCheckInMs: 60,
    silenceEndCallMs: 60,
    ttsFn: async ({ text }) => {
      ttsCalls.push(text);
      return { audioBase64: "AAAA", mimeType: "audio/wav", elapsedMs: 1 };
    },
    sttFactory: (cbs) => {
      session._sttCbs = cbs;
      return { sendAudio() {}, close() {} };
    },
    ...overrides,
  });
  return { ws, session, ttsCalls };
}

describe("Silence timer & playback_finished gating", () => {
  it("does NOT fire check-in while browser playback has not finished", async () => {
    const { ws, session, ttsCalls } = createSession();
    session.start();
    await sleep(15);

    // Greeting audio sent, browser has NOT sent playback_finished yet
    assert.equal(ttsCalls.length, 1);
    assert.equal(session.awaitingPlaybackFinish, true);
    assert.ok(ws.sent.some((m) => m.type === "audio_done"));

    // Wait longer than check-in window (60ms)
    await sleep(120);
    assert.equal(
      ttsCalls.length,
      1,
      "Check-in must NOT play while greeting/reply is still playing in browser"
    );

    session.stop("test_done");
  });

  it("checks in once after playback_finished + wait, then ends ONLY after goodbye finishes", async () => {
    const { ws, session, ttsCalls } = createSession();
    session.start();
    await sleep(15);

    // 1. Greeting finishes playing -> silence timer starts now
    session.handlePlaybackFinished();
    await sleep(100);

    // Check-in should have played ONCE and NOT ended the call yet
    assert.equal(ttsCalls.length, 2);
    assert.match(ttsCalls[1], /still there/i);
    assert.equal(session.active, true);
    assert.equal(session.awaitingPlaybackFinish, true);

    // While check-in is still playing, goodbye must NOT fire
    await sleep(100);
    assert.equal(ttsCalls.length, 2);

    // 2. Check-in finishes playing -> second silence timer starts now
    session.handlePlaybackFinished();
    await sleep(100);

    // Goodbye sent, waiting for its playback_finished before closing call
    assert.equal(ttsCalls.length, 3);
    assert.match(ttsCalls[2], /end the call/i);
    assert.equal(session.active, true);

    // 3. Goodbye finishes playing -> call ends cleanly
    session.handlePlaybackFinished();
    assert.equal(session.active, false);
    assert.ok(ws.sent.some((m) => m.type === "call_ended" && m.reason === "silence_timeout"));
  });

  it("cancels the silence timer on meaningful interim transcript when listening", async () => {
    const { session, ttsCalls } = createSession();
    session.start();
    await sleep(15);

    session.handlePlaybackFinished();
    await sleep(30);
    // Customer begins speaking -> interim transcript cancels the silence timer
    session._sttCbs.onInterim("Where is my");
    await sleep(90);

    assert.equal(ttsCalls.length, 1, "Check-in must NOT fire after customer started talking");
    session.stop("test_done");
  });

  it("ignores echo/interim transcripts while Aria is still playing audio", async () => {
    const { ws, session } = createSession();
    session.start();
    await sleep(15);

    // Simulate speaker echo arriving while awaitingPlaybackFinish === true
    session._sttCbs.onInterim("Are you still there");
    assert.equal(
      ws.sent.some((m) => m.type === "interim"),
      false,
      "Echo during playback must be ignored"
    );
    session.stop("test_done");
  });
});
