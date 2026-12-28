/**
 * Browser voice client for Aria (Step 5):
 *  - Live 16kHz PCM mic stream to /ws/call
 *  - Full Voice Control Panel with localStorage persistence, voice previews & reset
 *  - Test Helper showing live orders + "Reset demo data"
 *  - Human handoff screen card (simulated)
 *  - RMS VAD barge-in + audio_done/playback_finished handshake for silence timer
 */

const SETTINGS_STORAGE_KEY = "aria_voice_settings_v1";

const DEFAULT_SETTINGS = {
  speed: 1.0,
  tone: "Friendly",
  voice: "",
  language: "Auto-detect",
  replyLength: "Short",
  customInstructions: "",
};

const startBtn = document.getElementById("startBtn");
const endBtn = document.getElementById("endBtn");
const statusPill = document.getElementById("statusPill");
const errorBox = document.getElementById("errorBox");
const transcriptEl = document.getElementById("transcript");
const interimEl = document.getElementById("interim");

const handoffCard = document.getElementById("handoffCard");
const hoCustomer = document.getElementById("hoCustomer");
const hoOrder = document.getElementById("hoOrder");
const hoReason = document.getElementById("hoReason");
const hoSummary = document.getElementById("hoSummary");

const ordersBody = document.getElementById("ordersBody");
const resetOrdersBtn = document.getElementById("resetOrdersBtn");
const resetSettingsBtn = document.getElementById("resetSettingsBtn");
const voiceListEl = document.getElementById("voiceList");

const speedInput = document.getElementById("speed");
const speedLabel = document.getElementById("speedLabel");
const toneSelect = document.getElementById("tone");
const languageSelect = document.getElementById("language");
const replyLengthSelect = document.getElementById("replyLength");
const customInstructionsInput = document.getElementById("customInstructions");

const refreshCallsBtn = document.getElementById("refreshCallsBtn");
const statTotal = document.getElementById("statTotal");
const statResolved = document.getElementById("statResolved");
const statFollowUps = document.getElementById("statFollowUps");
const statTopReason = document.getElementById("statTopReason");
const topReasonsLine = document.getElementById("topReasonsLine");
const callHistoryList = document.getElementById("callHistoryList");
const recordTitle = document.getElementById("recordTitle");
const recordTools = document.getElementById("recordTools");
const recordEmpty = document.getElementById("recordEmpty");
const recordContent = document.getElementById("recordContent");
const recordJson = document.getElementById("recordJson");
const recordTranscript = document.getElementById("recordTranscript");
const storageWarningBanner = document.getElementById("storageWarningBanner");
const storageWarningText = document.getElementById("storageWarningText");

let availableVoices = [];
let currentSettings = loadSavedSettings();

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

const msgByTurn = new Map();

function loadSavedSettings() {
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_SETTINGS };
    const parsed = JSON.parse(raw);
    return { ...DEFAULT_SETTINGS, ...parsed };
  } catch {
    return { ...DEFAULT_SETTINGS };
  }
}

function saveSettings() {
  try {
    localStorage.setItem(SETTINGS_STORAGE_KEY, JSON.stringify(currentSettings));
  } catch {
    // ignore quota errors
  }
}

function applySettingsToUI() {
  speedInput.value = String(currentSettings.speed);
  speedLabel.textContent = `${Number(currentSettings.speed).toFixed(1)}x`;
  toneSelect.value = currentSettings.tone;
  languageSelect.value = currentSettings.language;
  replyLengthSelect.value = currentSettings.replyLength;
  customInstructionsInput.value = currentSettings.customInstructions || "";

  document.querySelectorAll('input[name="voice"]').forEach((radio) => {
    radio.checked = radio.value === currentSettings.voice;
  });
}

function readSettingsFromUI() {
  const checkedVoice = document.querySelector('input[name="voice"]:checked');
  currentSettings = {
    speed: Number(speedInput.value),
    tone: toneSelect.value,
    voice: checkedVoice ? checkedVoice.value : currentSettings.voice,
    language: languageSelect.value,
    replyLength: replyLengthSelect.value,
    customInstructions: customInstructionsInput.value,
  };
  speedLabel.textContent = `${Number(currentSettings.speed).toFixed(1)}x`;
  saveSettings();
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "settings_update", settings: currentSettings }));
  }
}

[speedInput, toneSelect, languageSelect, replyLengthSelect, customInstructionsInput].forEach((el) => {
  el.addEventListener("input", readSettingsFromUI);
  el.addEventListener("change", readSettingsFromUI);
});

resetSettingsBtn.addEventListener("click", () => {
  currentSettings = {
    ...DEFAULT_SETTINGS,
    voice: availableVoices[0]?.id || "",
  };
  applySettingsToUI();
  saveSettings();
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify({ type: "settings_update", settings: currentSettings }));
  }
});

function renderVoices() {
  voiceListEl.innerHTML = "";
  if (!currentSettings.voice && availableVoices.length > 0) {
    currentSettings.voice = availableVoices[0].id;
    saveSettings();
  }

  for (const voice of availableVoices) {
    const row = document.createElement("div");
    row.className = "voice-row";

    const label = document.createElement("label");
    const radio = document.createElement("input");
    radio.type = "radio";
    radio.name = "voice";
    radio.value = voice.id;
    radio.checked = currentSettings.voice === voice.id;
    radio.addEventListener("change", readSettingsFromUI);

    const span = document.createElement("span");
    span.textContent = voice.label;
    label.appendChild(radio);
    label.appendChild(span);

    const previewBtn = document.createElement("button");
    previewBtn.type = "button";
    previewBtn.className = "secondary small";
    previewBtn.textContent = "Preview";
    previewBtn.addEventListener("click", () => previewVoice(voice.id, previewBtn));

    row.appendChild(label);
    row.appendChild(previewBtn);
    voiceListEl.appendChild(row);
  }
}

async function previewVoice(voiceId, btn) {
  clearError();
  const originalText = btn.textContent;
  btn.disabled = true;
  btn.textContent = "Playing…";

  const previewText =
    currentSettings.language === "Hindi"
      ? "नमस्ते! मैं आरिया हूँ ऑरा स्किनकेयर से।"
      : currentSettings.language === "Hinglish"
        ? "Namaste! Main Aria hoon Aura Skincare se."
        : "Hello! I am Aria from Aura Skincare.";

  try {
    const res = await fetch("/api/tts-preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        text: previewText,
        pace: currentSettings.speed,
        speaker: voiceId,
        language: currentSettings.language,
      }),
    });
    const data = await res.json();
    if (!res.ok || !data.audioBase64) {
      throw new Error(data.error || "Preview failed");
    }
    const audio = new Audio(`data:${data.mimeType || "audio/wav"};base64,${data.audioBase64}`);
    await audio.play();
    audio.onended = () => {
      btn.disabled = false;
      btn.textContent = originalText;
    };
    audio.onerror = () => {
      btn.disabled = false;
      btn.textContent = originalText;
    };
  } catch (err) {
    showError(`Voice preview error: ${err.message}`);
    btn.disabled = false;
    btn.textContent = originalText;
  }
}

async function loadVoices() {
  try {
    const res = await fetch("/api/voices");
    const data = await res.json();
    availableVoices = Array.isArray(data.voices) ? data.voices : [];
    renderVoices();
  } catch (err) {
    showError(`Could not load voices: ${err.message}`);
  }
}

function renderOrders(orders) {
  ordersBody.innerHTML = "";
  for (const o of orders) {
    const tr = document.createElement("tr");
    const statusClass = o.status.split(" ")[0];
    tr.innerHTML = `
      <td><strong>${o.order_id}</strong></td>
      <td>${o.customer}</td>
      <td>${o.phone_last4}</td>
      <td>${o.item}</td>
      <td><span class="pill ${statusClass}">${o.status}</span></td>
    `;
    ordersBody.appendChild(tr);
  }
}

async function refreshOrders() {
  try {
    const res = await fetch("/api/orders");
    const data = await res.json();
    renderOrders(data.orders || []);
  } catch {
    // ignore transient poll failure
  }
}

resetOrdersBtn.addEventListener("click", async () => {
  clearError();
  try {
    const res = await fetch("/api/reset", { method: "POST" });
    const data = await res.json();
    renderOrders(data.orders || []);
  } catch (err) {
    showError(`Reset demo data failed: ${err.message}`);
  }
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

function showHandoff(handoff) {
  hoCustomer.textContent = handoff.customer || "Unknown";
  hoOrder.textContent = handoff.order_id || "N/A";
  hoReason.textContent = handoff.reason || "-";
  hoSummary.textContent = handoff.summary || "-";
  handoffCard.style.display = "block";
}

function hideHandoff() {
  handoffCard.style.display = "none";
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
    output[i] = input[Math.floor(i * ratio)];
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
  hideHandoff();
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
    ws.send(JSON.stringify({ type: "start_call", settings: currentSettings }));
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
      case "tool":
        if (msg.name === "cancel_order" && msg.ok) {
          refreshOrders();
        }
        break;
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
        showHandoff(msg.handoff);
        break;
      case "error":
        showError(msg.message);
        break;
      case "call_ended":
        endCallCleanup();
        refreshOrders();
        refreshCalls();
        break;
      case "call_record":
        showCallRecord(msg.record);
        refreshCalls();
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

function showCallRecord(record) {
  if (!record) return;
  recordEmpty.style.display = "none";
  recordContent.style.display = "block";
  recordTitle.textContent = `Call Record — ${record.call_id}`;
  recordTools.textContent =
    record.tools_used && record.tools_used.length > 0
      ? `Tools: ${record.tools_used.join(", ")}`
      : "Tools: none";

  // Show exact assignment JSON structure first
  const assignmentJson = {
    call_id: record.call_id,
    customer_intent: record.customer_intent,
    order_id: record.order_id,
    customer_verified: record.customer_verified,
    resolution_status: record.resolution_status,
    tools_used: record.tools_used,
    handed_off_to_human: record.handed_off_to_human,
    language: record.language,
    customer_sentiment: record.customer_sentiment,
    voice_settings: record.voice_settings,
    call_summary: record.call_summary,
  };
  recordJson.textContent = JSON.stringify(assignmentJson, null, 2);

  recordTranscript.innerHTML = "";
  for (const t of record.transcript || []) {
    const row = document.createElement("div");
    row.className = "detail-row";
    const time = t.timestamp ? new Date(t.timestamp).toLocaleTimeString() : "";
    const roleLabel = t.role === "user" ? "Customer" : "Aria";
    const toolsNote = t.tools?.length ? ` [tools: ${t.tools.join(", ")}]` : "";
    row.textContent = `[${time}] ${roleLabel}: ${t.text}${toolsNote}`;
    recordTranscript.appendChild(row);
  }
}

function renderDashboard(metrics) {
  statTotal.textContent = String(metrics.totalCalls ?? 0);
  statResolved.textContent = `${metrics.resolvedSharePct ?? 0}%`;
  statFollowUps.textContent = String(metrics.followUpCount ?? 0);
  statTopReason.textContent = metrics.topReasons?.[0]?.reason || "—";
  topReasonsLine.textContent =
    metrics.topReasons && metrics.topReasons.length > 0
      ? `Top reasons: ${metrics.topReasons.map((r) => `${r.reason} (${r.count})`).join(" • ")}`
      : "Top reasons: —";
}

function renderCallHistory(calls) {
  callHistoryList.innerHTML = "";
  if (!calls || calls.length === 0) {
    callHistoryList.innerHTML = '<div class="note">No calls recorded yet.</div>';
    return;
  }

  for (const c of calls) {
    const item = document.createElement("div");
    item.className = "history-item";
    const when = c.ended_at ? new Date(c.ended_at).toLocaleString() : "";
    item.innerHTML = `
      <div>
        <strong>${c.call_id}</strong> — ${c.customer_intent || "GENERAL_INQUIRY"}
        <div class="note">${when} • ${c.language || "English"}${c.order_id ? ` • ${c.order_id}` : ""}</div>
      </div>
      <span class="pill ${c.resolution_status || "RESOLVED"}">${c.resolution_status || "RESOLVED"}</span>
    `;
    item.addEventListener("click", () => showCallRecord(c));
    callHistoryList.appendChild(item);
  }
}

async function refreshCalls() {
  try {
    const res = await fetch("/api/calls");
    const data = await res.json();
    if (data.storageWarning) {
      storageWarningText.textContent = data.storageWarning;
      storageWarningBanner.style.display = "block";
    } else {
      storageWarningBanner.style.display = "none";
    }
    renderDashboard(data.metrics || {});
    renderCallHistory(data.calls || []);
  } catch {
    // ignore transient poll error
  }
}

refreshCallsBtn.addEventListener("click", refreshCalls);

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

applySettingsToUI();
loadVoices();
refreshOrders();
refreshCalls();
