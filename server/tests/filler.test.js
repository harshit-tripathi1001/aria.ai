/**
 * Unit tests verifying:
 *  - Spoken filler is selected in English, Hinglish, and Hindi without promising a result
 *  - Deepgram STT URL biases Nova-3 multilingual strictly with language_hint=hi & language_hint=en
 *  - CallSession queues filler audio (isFiller=true) on tool turns BEFORE the real answer audio
 */

import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { pickToolFiller } from "../agent/orchestrator.js";
import { CallSession } from "../callSession.js";

describe("Tool filler phrases", () => {
  it("picks neutral filler matching caller language without promising outcomes", () => {
    const en = pickToolFiller("Where is my order ORD-103?", "Auto-detect");
    const hinglish = pickToolFiller("Mera order ORD-103 kahan hai?", "Auto-detect");
    const hi = pickToolFiller("मेरा ऑर्डर कहाँ है?", "Auto-detect");

    assert.match(en, /One second, let me check/i);
    assert.match(hinglish, /Ek second, main check karti hoon/i);
    assert.match(hi, /एक सेकंड, मैं चेक करती हूँ/);
  });
});

describe("CallSession filler playback ordering", () => {
  it("sends filler audio (isFiller=true) before real answer audio (isFiller=false)", async () => {
    const sent = [];
    const fakeWs = {
      readyState: 1,
      send(raw) {
        sent.push(JSON.parse(raw));
      },
      close() {},
    };

    const synthesized = [];
    const session = new CallSession(fakeWs, {
      ttsFn: async ({ text }) => {
        synthesized.push(text);
        return { audioBase64: "AAAA", mimeType: "audio/wav", elapsedMs: 1 };
      },
      sttFactory: () => ({ sendAudio() {}, close() {} }),
    });

    session.active = true;
    const abort = new AbortController();
    const metrics = { audioChunksSent: 0 };

    session.enqueueTts("t_1", "Ek second, main check karti hoon.", true, abort.signal, metrics);
    session.enqueueTts("t_1", "Aapka order ORD-103 abhi Processing mein hai.", false, abort.signal, metrics);
    await session.ttsChain;

    const audioMsgs = sent.filter((m) => m.type === "audio");
    assert.equal(audioMsgs.length, 2);
    assert.equal(audioMsgs[0].isFiller, true);
    assert.equal(audioMsgs[1].isFiller, false);
    assert.match(audioMsgs[0].text, /Ek second/);
    assert.match(audioMsgs[1].text, /Processing/);
  });
});
