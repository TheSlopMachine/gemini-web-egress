# gemini-web-egress

Runs `gemini.google.com` sessions inside headless Chromium, exposing HTTP and SSE endpoints for `llm-router`'s `gemini-web` plugin. Because the real Gemini page runs its own scripts, `processSession` (WebChannel), `X-Server-Token`, `X-Goog-Api-Key`, `SAPISIDHASH`, cookie rotation, and file uploads all stay handled by Google's frontend.

Each account gets its own isolated browser context and cookie jar. Idle pages and their dedicated workers pause via CDP after 30 seconds and close after 30 minutes.

## Run

```sh
docker run -p 8791:8791 ghcr.io/theslopmachine/gemini-web-egress:latest
```

The browser goes out through `HTTPS_PROXY` when set. Proxy credentials in the URL are supported.

## API

- `GET /health`: returns `200 {"status":"ok"}` once Chromium is running.
- `POST /verify`: `{ account, cookies }` -> injects cookies, opens `https://gemini.google.com/app`, verifies sign-in, returns `{ signed_in, models, cookies }`.
- `POST /chat`: `{ account, cookies, prompt, model?, conversation_url?, attachments? }` -> streams SSE events (`reasoning`, `content`, `meta`, `error`, `done`). `attachments` items are `{ filename, mime_type, data_base64 }`.
- `POST /delete`: `{ account, cookies, conversation_id, detach? }` -> runs `batchexecute` RPC `GzXR5e` inside the account's page. With `detach: true`, answers `202` immediately.

Errors from the server carry the `x-egress-error` header and `{"error": {"code", "message"}}`.

| Code | Status | Meaning |
|---|---|---|
| `auth_required` | 401 | Cookies were rejected or the session signed out. |
| `risk_challenge` | 429 | Google showed a CAPTCHA or unusual-traffic check. |
| `model_limit` | 429 | Daily limit reached for the selected model. |
| `timeout` | 504 | Page load or response timed out. |
| `page_unavailable` | 503 | `gemini.google.com` did not load. |
| `generation_failed` | 502 | Prompt submission or stream extraction failed. |
| `bad_request` | 400 | Invalid request body. |

## Release

Push a `v*` tag. GitHub Actions builds `linux/amd64` and `linux/arm64`, pushes `ghcr.io/<owner>/gemini-web-egress:<tag>`, and prints the digest to the workflow summary.
