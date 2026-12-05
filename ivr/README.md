# xdipx IVR (Fly.io) - ARCHIVED

> **ARCHIVED (2026-12-05).** The phone IVR is deprecated and the Fly.io apps
> (`xdipx-ivr`, `xdipx-ivr-preview`) are being shut down. This directory is kept for
> reference only. The Vercel voice webhook sends every call to voicemail, and the
> `/api/emma-engine/turn` and `/api/internal/*` routes this service called return
> 410. The Emma web chatbot never ran on Fly and is unaffected. To revive: rename
> the `fly*.toml.archived` files, `fly launch`, set `IVR_WS_URL` / `IVR_WS_SECRET`
> in Vercel, and flip `LIVE_AGENT_ENABLED` in `app/routes/api.twilio.voice.tsx`
> and `BRIDGE_ARCHIVED` in the bridge routes.


Conversational IVR bridge. Accepts Twilio ConversationRelay WebSocket
connections, runs the Claude turn loop, and streams text back to Twilio for
ElevenLabs TTS.

Lives outside the React Router app because it needs a sustained WebSocket for
the duration of each call — Vercel serverless is not a good fit for that.

## Phase A (current)

Minimal WebSocket server that:

- Accepts `wss://.../relay` connections from Twilio
- Logs every `setup` / `prompt` / `interrupt` / `dtmf` frame
- Replies to the first utterance with a hardcoded line so TTS can be verified

Phase B replaces the hardcoded reply with a streaming Claude loop.

## Develop locally

```bash
cd ivr
cp .env.example .env
npm install
npm run dev
```

Then expose via ngrok and point Twilio at it:

```bash
ngrok http 8080
# Set IVR_WS_URL=wss://<ngrok-host>/relay in the parent app's .env
```

## Deploy to Fly

First time:

```bash
fly launch --no-deploy      # creates the app; keep fly.toml values
fly secrets set ANTHROPIC_API_KEY=... TWILIO_AUTH_TOKEN=... \
               SHOPIFY_ADMIN_ACCESS_TOKEN=... DATABASE_URL=... \
               INTERNAL_API_SECRET=... SENTRY_DSN=...
fly deploy
```

Subsequent deploys: `fly deploy`.

Health check: `curl https://xdipx-ivr.fly.dev/health` → `ok`.
