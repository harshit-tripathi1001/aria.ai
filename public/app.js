/**
 * Minimal browser voice client for Step 4 testing:
 *  - Streams mic audio as 16kHz linear16 PCM to /ws/call
 *  - Plays queued WAV replies from Sarvam Bulbul v4 Flash
 *  - Client-side RMS VAD barge-in (ignores light background noise)
 *  - Reports playback_started back to server for true end-to-end latency
 */

const startBtn = document.getElementById("startBtn");
const endBtn = document.getElementById("endBtn");
const statusPill = document.getElementById("statusPill");
const errorBox = document.getElementById("errorBox");
const transcriptEl = document.getElementById("transcript");
const interimEl = document.getElementById("interim");

const speedInput = document.getElementById("speed");
const speedLabel = document.getElementById("speedLabel");
const toneSelect = document.getElementById("tone");
const languageSelect = document.getElementById("language");
const replyLengthSelect = document.getElementById("replyLength");

let ws = null;
let audioCtx = null;
let mediaStream = null;
let processorNode = null;
let sourceNode = null;
let inCall = false;

let playbackQueue = [];
let isPlaying = false;
let currentAudioEl = null;
let audioDoneForTurn = false;
let activeAudioTurnId = null;

// Barge-in noise threshold (RMS amplitude; tune higher if room is noisy)
const BARGE_IN_RMS_THRESHOLD = 0.055;
const BARGE_IN_FRAMES_REQUIRED = 6;
let loudFrames = 0;

function getSettings() {
  return {
    speed: Number(speedInput.value),
    tone: toneSelect.value,
    language: languageSelect.value,
    replyLength: replyLengthSelect.value,
  };
}

function sendSettingsUpdate() {
  speedLabel.textContent = `${Number(speedInput.value).toFixed(1)}x`;
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "settings_update", settings: getSettings() }));
  }
}

[speedInput, toneSelect, languageSelect, replyLengthSelect].forEach((el) => {
  el.addEventListener("input", sendSettingsUpdate);
  el.addEventListener("change", sendSettingsUpdate);
});

function setStatus(status) {
  statusPill.textContent = status;
  statusPill.className = `status ${status}`;
}

function showError(msg) {
  errorBox.textContent = msg;
  errorBox.style.display = "block";
}

function clearError() {
  errorBox.style.display = "none";
  errorBox.textContent = "";
}

function addMessage(role, text, metaText = "") {
  const div = document.createElement("div");
  div.className = `msg ${role}`;
  div.textContent = text;
  if (metaText) {
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = metaText;
    div.appendChild(meta);
  }
  transcriptEl.appendChild(div);
  transcriptEl.scrollTop = transcriptEl.scrollHeight;
  return div;
}

const msgByTurn = new Map();

function maybeNotifyPlaybackFinished() {
  if (audioDoneForTurn && !isPlaying && playbackQueue.length === 0) {
    audioDoneForTurn = false;
    const finishedTurnId = activeAudioTurnId;
    activeAudioTurnId = null;
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: "playback_finished", turnId: finishedTurnId }));
    }
  }
}

function stopAllAudio() {
  playbackQueue = [];
  audioDoneForTurn = false;
  activeAudioTurnId = null;
  if (currentAudioEl) {
    try {
      currentAudioEl.pause();
      currentAudioEl.src = "";
    } catch {
      // ignore
    }
    currentAudioEl = null;
  }
  isPlaying = false;
}

async function playNextAudio() {
  if (isPlaying || playbackQueue.length === 0) {
    maybeNotifyPlaybackFinished();
    return;
  }
  isPlaying = true;
  const item = playbackQueue.shift();
  activeAudioTurnId = item.turnId || activeAudioTurnId;

  const url = `data:${item.mimeType};base64,${item.audioBase64}`;
  const audio = new Audio(url);
  currentAudioEl = audio;

  audio.onplay = () => {
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(
        JSON.stringify({
          type: "playback_started",
          turnId: item.turnId,
          isFiller: item.isFiller,
        })
      );
    }
  };

  audio.onended = () => {
    currentAudioEl = null;
    isPlaying = false;
    playNextAudio();
  };

  audio.onerror = () => {
    currentAudioEl = null;
    isPlaying = false;
    playNextAudio();
  };

  try {
    await audio.play();
  } catch (err) {
    showError(`Audio playback blocked: ${err.message}`);
    currentAudioEl = null;
    isPlaying = false;
    playNextAudio();
  }
}

function float32ToInt16PCM(float32Array) {
  const buffer = new ArrayBuffer(float32Array.length * 2);
  const view = new DataView(buffer);
  for (let i = 0; i < float32Array.length; i++) {
    const s = Math.max(-1, Math.min(1, float32Array[i]));
    view.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return buffer;
}

function downsampleTo16k(input, inputRate) {
  if (inputRate === 16000) return input;
  const ratio = inputRate / 16000;
  const newLength = Math.round(input.length / ratio);
  const output = new Float32Array(newLength);
  for (let i = 0; i < newLength; i++) {
    const idx = Math.floor(i * ratio);
    output[i] = input[idx];
  }
  return output;
}

async function startMic() {
  mediaStream = await navigator.mediaDevices.getUserMedia({
    audio: {
      echoCancellation: true,
      noiseSuppression: true,
      autoGainControl: true,
    },
  });

  audioCtx = new (window.AudioContext || window.webkitAudioContext)();
  sourceNode = audioCtx.createMediaStreamSource(mediaStream);
  processorNode = audioCtx.createScriptProcessor(4096, 1, 1);

  processorNode.onaudioprocess = (event) => {
    if (!inCall || !ws || ws.readyState !== WebSocket.OPEN) return;
    const input = event.inputBuffer.getChannelData(0);

    // Simple RMS energy check for barge-in while Aria is speaking
    if (isPlaying) {
      let sum = 0;
      for (let i = 0; i < input.length; i++) sum += input[i] * input[i];
      const rms = Math.sqrt(sum / input.length);
      if (rms > BARGE_IN_RMS_THRESHOLD) {
        loudFrames++;
        if (loudFrames >= BARGE_IN_FRAMES_REQUIRED) {
          loudFrames = 0;
          stopAllAudio();
          ws.send(JSON.stringify({ type: "barge_in" }));
        }
      } else {
        loudFrames = 0;
      }
    } else {
      loudFrames = 0;
    }

    const downsampled = downsampleTo16k(input, audioCtx.sampleRate);
    ws.send(float32ToInt16PCM(downsampled));
  };

  sourceNode.connect(processorNode);
  processorNode.connect(audioCtx.destination);
}

function stopMic() {
  if (processorNode) {
    processorNode.disconnect();
    processorNode = null;
  }
  if (sourceNode) {
    sourceNode.disconnect();
    sourceNode = null;
  }
  if (audioCtx) {
    audioCtx.close().catch(() => {});
    audioCtx = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((t) => t.stop());
    mediaStream = null;
  }
}

async function startCall() {
  clearError();
  transcriptEl.innerHTML = "";
  interimEl.textContent = "";
  msgByTurn.clear();

  try {
    await startMic();
  } catch (err) {
    showError(`Microphone access denied or unavailable: ${err.message}`);
    return;
  }

  const proto = location.protocol === "https:" ? "wss" : "ws";
  ws = new WebSocket(`${proto}://${location.host}/ws/call`);

  ws.onopen = () => {
    inCall = true;
    startBtn.disabled = true;
    endBtn.disabled = false;
    ws.send(JSON.stringify({ type: "start_call", settings: getSettings() }));
  };

  ws.onmessage = (event) => {
    let msg;
    try {
      msg = JSON.parse(event.data);
    } catch {
      return;
    }

    switch (msg.type) {
      case "status":
        setStatus(msg.status);
        break;
      case "interim":
        interimEl.textContent = msg.text;
        break;
      case "transcript": {
        if (msg.role === "user") interimEl.textContent = "";
        const time = new Date(msg.timestamp).toLocaleTimeString();
        const extra = [
          time,
          msg.provider ? `${msg.provider}${msg.usedFallback ? " (fallback)" : ""}` : "",
          msg.tools?.length ? `tools: ${msg.tools.join(", ")}` : "",
        ]
          .filter(Boolean)
          .join(" • ");
        const el = addMessage(msg.role, msg.text, extra);
        if (msg.role === "assistant" && msg.turnId) {
          msgByTurn.set(msg.turnId, el);
        }
        break;
      }
      case "audio":
        if (msg.turnId && msg.turnId !== activeAudioTurnId) {
          activeAudioTurnId = msg.turnId;
          audioDoneForTurn = false;
        }
        playbackQueue.push(msg);
        playNextAudio();
        break;
      case "audio_done":
        if (!activeAudioTurnId || msg.turnId === activeAudioTurnId) {
          audioDoneForTurn = true;
          maybeNotifyPlaybackFinished();
        }
        break;
      case "stop_audio":
        stopAllAudio();
        break;
      case "latency": {
        const target = msgByTurn.get(msg.turnId);
        const label =
          msg.kind === "filler"
            ? `filler: ${msg.timeToFillerMs} ms`
            : `answer: ${msg.timeToAnswerMs} ms`;
        if (target) {
          const meta = target.querySelector(".meta");
          if (meta) meta.textContent += ` • ${label}`;
        }
        break;
      }
      case "handoff":
        addMessage(
          "assistant",
          `[Human Handoff] Customer: ${msg.handoff.customer} | Order: ${msg.handoff.order_id} | Reason: ${msg.handoff.reason} | Summary: ${msg.handoff.summary}`
        );
        break;
      case "error":
        showError(msg.message);
        break;
      case "call_ended":
        endCallCleanup();
        break;
      default:
        break;
    }
  };

  ws.onerror = () => {
    showError("WebSocket connection error. Is the server running?");
  };

  ws.onclose = () => {
    if (inCall) endCallCleanup();
  };
}

function endCallCleanup() {
  inCall = false;
  stopAllAudio();
  stopMic();
  startBtn.disabled = false;
  endBtn.disabled = true;
  setStatus("Idle");
}

function endCall() {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "end_call" }));
    ws.close();
  }
  endCallCleanup();
}

startBtn.addEventListener("click", startCall);
endBtn.addEventListener("click", endCall);
