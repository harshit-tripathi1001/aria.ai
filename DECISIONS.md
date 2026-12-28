# Aria — AI Voice Support Agent for Aura Skincare
# Decisions

## Who use this
- Customers who would wait in a queue for a support executive.

## Three choices

1. Voice stack: I built my own pipeline (Deepgram + Gemini + Sarvam) instead of Vapi or Gemini Live, to control speed and understand each step. The downside is that I have more code to maintain.

2. Cancellation: The code checks the order and waits for a "yes" in a later turn, instead of trusting the AI's true/false, so the AI cannot confirm on its own. The downside is one extra step for the customer.

3. Storage: I saved call history in Neon Postgres instead of a local file, because hosted files can be lost. The downside is one more service that can fail.

## What the AI got wrong

- While testing by voice, "Are you still there?" played right after Aria's long replies, giving me no time to answer. The silence timer started when the audio was sent. It now starts after playback ends.

## What breaks first at 50 calls

- The free API limits would run out first, so Aria could stop replying. I would move to paid plans and show a clear "busy" message when a limit is hit.