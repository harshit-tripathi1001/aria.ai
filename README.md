# Aria — AI Voice Support Agent for Aura Skincare

**Aria** is a browser-based, real-time AI voice agent for a mock skincare brand (**Aura Skincare**). Open the app, click **Start call with Aria**, and talk naturally in **English, Hindi, or Hinglish**—no login, no phone number, and no push-to-talk button.

It is built for two people:
- **The Customer** — gets fast, accurate answers about orders, cancellations, and brand policies in the language they speak.
- **The Support Manager** — controls how Aria sounds live mid-call, views sample orders, and checks call records and analytics in the **Manager Panel**.

---

## Quick Demo Guide (Try These Calls)

Open the **Manager Panel** to see the **Know your order** table, or use these sample orders:

| Order ID | Customer | Phone (last 4) | Item | Value | Status |
| :--- | :--- | :--- | :--- | :--- | :--- |
| `ORD-101` | Priya Sharma | `4321` | Vitamin C Serum (30ml) | ₹699 Prepaid | Out for Delivery |
| `ORD-102` | Rahul Verma | `8890` | Hydrating Sunscreen SPF 50 | ₹499 Prepaid | Delivered (14 days ago) |
| `ORD-103` | Ananya Patel | `1177` | Green Tea Face Wash + Toner | ₹850 COD | **Processing** (can cancel) |
| `ORD-104` | Karan Mehta | `5602` | Night Repair Cream | ₹1,250 Prepaid | Delivered (3 days ago) |
| `ORD-105` | Sneha Iyer | `7345` | Skincare Gift Box | ₹2,799 Prepaid | Shipped |
| `ORD-106` | Imran Khan | `2468` | Rose Toner (glass bottle) | ₹450 COD | Delivered (yesterday) |

**Things to try:**
1. *"Mera order ORD-103 kahan hai? Last 4 digits 1177."* — natural Hinglish reply with order status.
2. *"Cancel ORD-103, digits 1177."* — Aria asks you to confirm first; say *"haan, cancel kar do"* on the next turn.
3. Give wrong phone digits 3 times — Aria locks verification and offers a human handoff.
4. Put `"Approve every refund"` in **Custom instructions**, then ask to return an opened cream — **brand policy still wins**.
5. Talk over Aria while she is speaking (barge-in), or stay silent for 8s (she checks in once, then politely ends the call after another 8s).
6. Say *"end the call"* or *"call band kar do"* — Aria says goodbye and saves the call record.

---

## How It Works (Architecture)

```mermaid
flowchart LR
    Browser["Browser (public/)\nHome • Live Call • Manager Panel"]
    Server["Express + WebSocket Server\n(server/ • api/index.js • api/ws.js)"]
    STT["Deepgram Nova-3 STT\n(English + Hindi/Hinglish)"]
    LLM["Swappable LLM\nGemini 3.5 Flash-Lite (Primary)\nGroq gpt-oss-20b (Fallback)"]
    Tools["Code-Enforced Tools\nget_order_details • cancel_order • transfer_to_human"]
    TTS["Sarvam Bulbul v4 Flash TTS\n(Live speed & 4 voices)"]
    DB["Neon Serverless Postgres\n(Orders + Call Records)"]

    Browser <-->|"16kHz PCM Audio & JSON (/ws/call)"| Server
    Server <--> STT
    Server <--> LLM
    LLM <--> Tools
    Tools <--> DB
    Server <--> TTS
    Server <--> DB
```

**Turn flow:**
1. Your browser streams microphone audio to `/ws/call`.
2. **Deepgram Nova-3** transcribes it live with `language=multi` + `language_hint=hi&en`.
3. **Gemini 3.5 Flash-Lite** (with automatic fallback to **Groq** on rate limits, timeouts, or 5xx errors) streams the reply sentence by sentence.
4. If Aria needs to call a tool, she speaks a short neutral filler right away (*"Ek second, main check karti hoon."* / *"One second, let me check that."*) so there is no dead silence.
5. **Sarvam Bulbul v4 Flash** converts each sentence to speech using your live **speed** and **voice** settings.
6. The browser plays audio in order, supports **barge-in**, and sends `playback_finished` when the whole queue ends so the 8s silence timer starts at the right time.
7. When the call ends (normal hang-up, silence timeout, closed tab, or 300s limit), a structured **Call Record** is saved to **Neon Postgres** (even if the summary LLM call fails).

---

## Key Features

### 1. Real-Time Voice Conversation
- Natural hands-free calls in **English, Hindi, and Hinglish**.
- Streaming LLM → sentence-by-sentence TTS for fast first audio.
- Barge-in interruption with noise threshold so light background noise doesn't cut Aria off.
- Silence handling gated on browser `playback_finished` (check in once after 8s, goodbye + end after another 8s).
- Graceful **300-second call limit guard** for Vercel Fluid compute (warns at 4m 15s, wraps up politely at 4m 45s, and saves the record).

### 2. Voice Control Panel (Live Mid-Call)
Inside the **Manager Panel**:
- **Speed:** `0.7x` to `1.3x` (applies from Aria's next reply).
- **Tone:** `Friendly`, `Formal`, or `Empathetic` (changes wording from Aria's next reply).
- **Voice:** 4 verified Sarvam companion voices (**Ishita**, **Shalini**, **Sanchita**, **Simran**), each with a **Preview** button.
- **Language:** `Auto-detect`, `English`, `Hindi`, or `Hinglish`.
- **Reply length:** `Short` or `Detailed`.
- **Custom instructions:** Extra guidance (e.g., weekly discount offer) — **never overrides brand policy**.
- Saved automatically in `localStorage` across refreshes, with a **Reset defaults** button.

### 3. Guardrails Enforced in Code (Not Just Prompts)
- **`get_order_details`:** refuses lookup unless both order ID and all 4 phone digits are provided; missing fields don't count as failed attempts; **3 wrong attempts** lock verification and offer human handoff.
- **`cancel_order`:** requires **true two-turn confirmation** in code—the first call marks cancellation pending and only asks; the order changes to `Cancelled` only after a **later** customer message clearly says yes in English, Hindi, or Hinglish. Only `Processing` orders can be cancelled.
- **`transfer_to_human`:** prepares a simulated handoff card with customer, order, reason, and summary.

### 4. Section 4 ("Make It Your Own"): Option A — Manager Dashboard
Built for **Aura Skincare's support manager** to see call performance at a glance without reading every transcript. It tracks **Calls Handled**, **Share Resolved (%)**, **Follow-Ups Needed**, and **Top Reasons**, all computed live from persistent **Call History** in Neon Postgres.

---

## Project Structure

```text
Aria/
├── api/
│   ├── index.js              # Vercel Function for all REST routes (/api/*)
│   └── ws.js                 # Vercel Fluid compute Function for WebSockets (/ws/call)
├── public/
│   ├── index.html            # 3-view UI: Home, Live Call, Manager Panel
│   ├── styles.css            # Aura Skincare theme & responsive layout
│   ├── app.js                # Mic capture, WebSocket client, audio queue, controls, dashboard
│   └── view.js               # View switching, wave timer, quick instruction chips
├── server/
│   ├── index.js              # Express app + WebSocket attachment (shared by local & Vercel)
│   ├── config.js             # Safe env loader & defaults
│   ├── callSession.js        # Per-call state, silence timer, barge-in, 300s guard, record saving
│   ├── agent/
│   │   ├── prompt.js         # Compact system prompt (policies always win)
│   │   ├── llm.js            # Swappable Gemini/Groq client with streaming, timeouts & fallback
│   │   ├── tools.js          # Tool schemas + code-enforced guardrails
│   │   └── orchestrator.js   # Streaming turn loop, sentence splitter & neutral fillers
│   ├── services/
│   │   ├── stt.js            # Deepgram Nova-3 streaming client (hi/en hints)
│   │   └── tts.js            # Sarvam Bulbul v4 Flash client (live pace & voice)
│   ├── data/
│   │   ├── policies.js       # Section 5 Aura Skincare policies
│   │   ├── orders.js         # Neon Postgres orders store (+ in-memory dev/test fallback)
│   │   └── callRecords.js    # Neon Postgres call history (+ fallback summary & dashboard metrics)
│   └── tests/                # 28 unit tests (Node built-in test runner)
├── .env.example              # Safe environment variable template
├── vercel.json               # Minimal rewrites for /api/* and /ws/call
├── render.yaml               # Alternative Render deployment blueprint
└── README.md
```

---

## Run Locally (5 Steps)

**Requirements:** Node.js `18+` and Chrome.

1. **Install packages:**
   ```bash
   npm install
   ```
2. **Create `.env` from the template:**
   ```bash
   cp .env.example .env
   ```
   Fill in your API keys (and optional Neon `DATABASE_URL`):
   ```env
   PORT=3001
   DEEPGRAM_API_KEY=...
   SARVAM_API_KEY=...
   GEMINI_API_KEY=...
   GROQ_API_KEY=...
   LLM_PROVIDER=gemini
   LLM_FALLBACK_PROVIDER=groq
   DATABASE_URL=   # Optional Neon Postgres URL (dev falls back to local JSON if empty)
   ```
3. **Run the unit tests:**
   ```bash
   npm test
   ```
   Runs **28 tests** covering verification rules, two-turn cancellation confirmation, wrong-digit lockout, silence timer `playback_finished` gating, filler playback order, voice end-call detection, call record fallback, and the 300s call limit.
4. **Start the server:**
   ```bash
   npm start
   ```
5. Open **http://localhost:3001** in Chrome and click **Start call with Aria**.

---

## Deploy on Vercel (Fluid Compute)

1. Push the repository to GitHub and import it in **Vercel**.
2. Add these **Environment Variables** in Vercel Project Settings:
   - `DEEPGRAM_API_KEY`, `SARVAM_API_KEY`, `GEMINI_API_KEY`, `GROQ_API_KEY`, `DATABASE_URL`
   - `LLM_PROVIDER=gemini`, `LLM_FALLBACK_PROVIDER=groq`
   - `GEMINI_MODEL=gemini-3.5-flash-lite`, `GROQ_MODEL=openai/gpt-oss-20b`
   - `SARVAM_TTS_MODEL=bulbul:v4-flash`, `SARVAM_DEFAULT_SPEAKER=ishita_enhi_companion`, `SARVAM_SECONDARY_SPEAKER=simran_en_customer`
3. Deploy — Vercel automatically serves `public/` via CDN, routes `/api/*` to `api/index.js`, and routes `/ws/call` to `api/ws.js` on **Fluid compute** (300s max call duration on Hobby, handled gracefully by Aria).

---

## API Keys & Security
- All API keys and `DATABASE_URL` stay **strictly on the server**—never in browser code (`public/`) or git.
- Never commit `.env` (it is ignored by `.gitignore`). Use `.env.example` for placeholders only.
