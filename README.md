# Talk to Website

A Cloudflare teaching project that opens a public webpage in Browser Run and lets you navigate, scroll, and hear its content through one continuous voice session.

## What works

- Public-URL validation with private/reserved IP and DNS checks
- One persisted Browser Run session per app session
- WebP viewport screenshots, title, URL, link inspection, guarded link clicks, back navigation, and full-viewport scrolling
- Main-content read-aloud using Mozilla Readability, with resumable spoken chunks
- Dispatch-only Flue `BrowserAssistant` using public Workers AI Kimi K2.6 by default
- Cloudflare Voice continuous Flux STT and selectable Aura 2 English TTS voices
- Fast model-driven turn detection, transcript, mute, and barge-in support
- React launcher and remote-browser UI
- Ten-minute session expiry and explicit browser cleanup

## Prerequisites

- Node.js 22.19 or newer
- pnpm 11.10
- A Cloudflare account authenticated for Wrangler
- Browser Run and Workers AI enabled for that account
- A modern browser with microphone and audio playback support

Browser Run and Workers AI use remote bindings during local development and can consume your Cloudflare allowances.

## Run locally

```sh
pnpm install
pnpm exec wrangler login
pnpm dev
```

Open the local URL printed by Vite (normally `http://localhost:5173`). Then:

1. Open `https://jilles.me/`.
2. Wait for the remote screenshot.
3. Select **Start** and grant microphone access.
4. Say “Click the link about 10 stack server functions,” then pause.
5. Say “Scroll down” or “Scroll up” to move one complete viewport.
6. Say “Read it to me” to hear the page’s main content. For long pages, say “Continue reading” when prompted.
7. After navigation and the spoken confirmation, say “Navigate back.”
8. Select **Stop** and **Close session** when finished to release Browser Run.

There is intentionally no typed browser-command fallback.

## Model configuration

The browser assistant defaults to the public Workers AI model `@cf/moonshotai/kimi-k2.6`. To use another model locally, copy the example environment file and set a Flue provider/model ID:

```sh
cp .env.example .env
```

For example, accounts with access to DeepSeek V4 Flash can use:

```dotenv
BROWSER_ASSISTANT_MODEL=cloudflare/@cf/deepseek-ai/deepseek-v4-flash-0731
```

The `cloudflare/` prefix selects Flue’s Cloudflare provider; the remainder is the Workers AI model ID.

## Checks

```sh
pnpm check:types
pnpm build
```

A health endpoint is available at `GET /api/health`.

## Architecture

- `src/browser/browser-session.ts` — application-owned `BrowserSession` Durable Object
- `src/agents/browser-assistant.ts` — private Flue agent and narrow navigation, scrolling, and read-aloud tools
- `src/voice/website-voice-agent.ts` — Voice Agent → Flue adapter, STT, and TTS
- `src/app.ts` — Hono session API and Agents SDK routing
- `src/client/` — React voice and screenshot UI
- `.tours/` — CodeTour walkthroughs of the main request and safety flows

See [`PLAN.md`](./PLAN.md) for work that is intentionally not implemented yet.

## Deployment warning

This repository is designed for local development and teaching. The session-creation and agent routes do not include authentication, per-user authorization, or rate limiting. Deploying the Worker publicly as-is can allow other people to consume your Browser Run and Workers AI allowances. Add access control and abuse protection before a public deployment.

URL validation constrains top-level browser destinations; it is not a complete sandbox for every subresource a remote page may request.

## License

[MIT](./LICENSE)
