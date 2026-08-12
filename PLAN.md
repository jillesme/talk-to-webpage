# Talk to Website — Unimplemented Work

The implemented architecture and local workflow are documented in [`README.md`](./README.md) and the walkthroughs under [`.tours/`](./.tours/). This file intentionally contains only work that has not been implemented.

## Tests and evaluation

- Add unit tests for URL normalization, DNS/IP rejection, reading chunk boundaries, and command normalization.
- Add Durable Object integration tests for session creation, stale link versions, action idempotency, scrolling, read-aloud continuation, recovery, expiry, and cleanup.
- Add a small live Browser Run smoke suite against a stable public fixture.
- Add model evaluations for ambiguous links, prompt injection in page labels, STT mistakes, unsupported actions, and concise spoken responses.
- Add CI for typechecking, tests, builds, and dependency auditing.

## Production access and abuse controls

- Add authentication and bind every browser capability to an authenticated user.
- Add rate limits, concurrent-session limits, quotas, and request-body limits that do not rely only on `Content-Length`.
- Protect or remove public deployment paths until those controls exist.
- Define retention and privacy policies for transcripts, screenshots, and traces.
- Review Browser Run subresource isolation and strengthen SSRF defenses before describing the app as production-safe.

## Observability and operations

- Record content-light metrics for browser lifecycle, navigation latency, screenshot size, tool outcomes, voice latency, and provider errors.
- Add dashboards and alerts for leaked sessions, elevated failure rates, and allowance consumption.
- Benchmark the default model and speech settings for latency, quality, and cost.
- Add explicit production configuration and deployment documentation.

## Browser and agent capabilities

- Answer questions and summarize pages from bounded, untrusted page representations.
- Highlight a selected link before navigation.
- Make link inspection viewport-aware.
- Support safe non-link controls with explicit confirmation for consequential actions.
- Add a Cloudflare Live View handoff for human intervention.
- Support multiple tabs.
- Evaluate Stagehand or Playwright MCP for broader automation without weakening the capability boundary.
- Add saved journeys only after per-user storage and authorization exist.

## Voice and accessibility

- Evaluate wake-word or call auto-start behavior within browser permission and autoplay constraints.
- Tune STT keyterms, end-of-turn thresholds, and TTS defaults using measured results.
- Add broader accessibility testing, keyboard-only testing, and mobile layout testing.
- Consider opt-in session recordings only with explicit consent and retention controls.
