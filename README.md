# Aria — AI Voice Agent with Control Panel (Aura Skincare)

Browser-based real-time customer support voice agent built for **Aura Skincare**, featuring live English / Hindi / Hinglish conversation, a mid-call voice control panel, code-enforced guardrails & tool calling, persistent call history, and a manager dashboard.

## Architecture

```mermaid
flowchart LR
    Browser["Browser UI (public/index.html, app.js)\nMic + VAD Barge-in + Control Panel + Dashboard"]
    Server["Node.js / Express + WebSocket Server\n(server/index.js, callSession.js)"]
    STT["Deepgram Nova-3 STT\n(language=multi + hi/en hints)"]
    LLM["Swappable LLM\nGemini 3.5 Flash-Lite (Primary)\nGroq gpt-oss-20b (Fallback)"]
    Tools["Code-Enforced Tools\nget_order_details | cancel_order | transfer_to_human"]
    TTS["Sarvam Bulbul v4 Flash TTS\n(live speed & 4 voices)"]
    DB["Neon Serverless Postgres\n(local JSON fallback in dev)"]

    Browser <-->|"PCM Audio & JSON Events (/ws/call)"| Server
    Server <--> STT
    Server <--> LLM
    LLM <--> Tools
    Server <--> TTS
    Server <--> DB
```

## Key Features
- **Real-time voice conversation** in English, Hindi, and Hinglish with streaming LLM → sentence-by-sentence TTS, neutral tool fillers, barge-in cancellation, and two-stage silence handling gated on browser `playback_finished`.
- **Voice Control Panel** — Speed (`0.7x–1.3x`), Tone (`Friendly` / `Formal` / `Empathetic`), 4 Voices with live Preview buttons, Language (`Auto-detect` / `English` / `Hindi` / `Hinglish`), Reply length (`Short` / `Detailed`), and Custom instructions (policy always wins). Settings persist in `localStorage` with a reset button.
- **Guardrails & Tool Calling (enforced in code)** — verifies both order ID and last 4 phone digits before revealing details, ignores missing fields as failed attempts, locks verification after 3 wrong attempts and offers human transfer, and requires a **true two-turn confirmation** checked against the customer's actual latest message before cancelling `Processing` orders.
- **Call Records & History** — saves structured JSON records (all assignment fields + timestamped transcript + tools used) on normal end, voice `"end the call"`, silence timeout, **and closed browser tabs**. Falls back to a deterministic record if the summary LLM call fails. Persisted in **Neon Serverless Postgres** when `DATABASE_URL` is set (with local JSON fallback in development and a visible banner warning if Postgres is unreachable in production).
- **Test Helper** — live sample orders table (`ORD-101` to `ORD-106`) with a **Reset demo data** button.

## Section 4 ("Make It Your Own"): Option A — Manager Dashboard
I built the **Manager Dashboard** to help Aura Skincare's support manager immediately spot how well Aria is performing without opening individual calls. It aggregates **calls handled**, **share resolved (%)**, **top call reasons**, and **calls needing follow-up** (escalations and unresolved calls) directly from persistent call records.

## Local Setup

1. **Prerequisites:** Node.js 18+
2. **Install dependencies:**
   ```bash
   npm install
   ```
3. **Configure environment variables:**
   Copy `.env.example` to `.env` and fill in your keys:
   ```env
   PORT=3001
   DEEPGRAM_API_KEY=...
   SARVAM_API_KEY=...
   GEMINI_API_KEY=...
   GROQ_API_KEY=...
   LLM_PROVIDER=gemini
   LLM_FALLBACK_PROVIDER=groq
   DATABASE_URL=   # Optional Neon Postgres URL (falls back to local JSON if empty)
   ```
4. **Run tests:**
   ```bash
   npm test
   ```
5. **Start the server:**
   ```bash
   npm start
   ```
   Open `http://localhost:3001` in Chrome and allow microphone access.

## Deployment (Render Free Tier)
- Connect this repository to Render using the included `render.yaml` Blueprint.
- Add the secret environment variables (`DEEPGRAM_API_KEY`, `SARVAM_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `DATABASE_URL`) in the Render Dashboard.
- **Free tier note:** Render Free web services spin down after **15 minutes** without inbound HTTP/WebSocket traffic and take ~1 minute to wake on the first request. Neon Serverless Postgres auto-scales to zero after 5 minutes and wakes automatically on the next query.

## API Keys & Security
All API keys and database credentials live strictly on the server via `.env` / host environment variables—never in browser code or git.
