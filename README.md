# Multi-Router

A local-first AI API gateway for Android users running Node.js in Termux. Configure OpenAI-compatible upstreams and multiple API keys in a web dashboard, then send requests through one OpenAI-style base URL. If a key or upstream returns an authentication, rate-limit, timeout, or server error, the gateway tries the next configured key/route.

## Run locally in Termux

Install Node.js and Git in Termux, then clone this repository and run:

```sh
npm install
npm run build
npm start
```

Open **http://127.0.0.1:8787** on the same device. The gateway has no client-token or account system and always binds to loopback. Any non-loopback `HOST` value is ignored and the server binds to `127.0.0.1`; access it from the same device or through a separately secured tunnel/proxy.

For development, use `npm run dev` and open **http://127.0.0.1:5173**. Vite serves the dashboard and proxies API requests to the local Node server.

## Connect a provider and choose models

1. Open **Providers** and add a provider with only a **name** and **OpenAI-compatible API base URL** (for example, `https://api.example.com/v1`).
2. Open **API keys** in the sidebar, choose that provider, and add as many API keys as you need. Requests start with the provider's last successful key, then cycle through the saved key order if it fails. Before any key succeeds, the first saved key is tried first. The last-success preference is kept in memory and resets when the gateway restarts.
3. Open **Models** in the sidebar, choose a provider, and load its model catalog. Search the model IDs and check only the models you want clients to access. Each selected model can be enabled independently for **Chat** and **Image**. Use the pencil action beside a selected model’s gateway ID to give clients a custom ID; this does not rename the model at the provider. Turn off Chat for image-only models, and check Image to enable `POST /v1/images/generations`. Save the selection.
4. Only checked model IDs from enabled providers with keys are exposed by `GET /v1/models`. For duplicate detection, Multi-Router compares the last `/`-separated component: `vendor-a/llama-3.3-70b` and `vendor-b/llama-3.3-70b` share the canonical name `llama-3.3-70b`. By default, the original full upstream IDs stay available, and the API also exposes the canonical pooled ID plus provider-pinned IDs such as `groq::llama-3.3-70b` and `together::llama-3.3-70b`. A custom gateway ID replaces that provider’s default route ID; it is listed by `/v1/models` and routes only to its provider. Pooled IDs continue to use configured failover order. In every case the gateway forwards the exact original upstream ID. If one provider has multiple selected IDs with the same last component, it avoids guessing and leaves those IDs unaliased.

Each dashboard section has its own direct URL: `/`, `/provider`, `/api-keys`, `/models`, `/api-access`, and `/activity`. A provider's separate key and model pages are `/api-keys/<provider-id>` and `/models/<provider-id>`. These routes can be opened directly or bookmarked.

Provider keys are not returned to the browser after saving. The dashboard shows only the last four characters as a local key-slot hint.

The **Chat** page lets you test exposed models directly through the gateway. The **Images** page tests models marked for image generation. The gateway supports OpenAI-compatible `POST /v1/images/generations`; image-edit uploads and vision-specific chat handling are not included yet. The **Reports** page keeps an append-only local history of chat and image-generation calls, including successes, failures, provider/key attempts, duration, image counts, and token usage when the upstream returns it. Reports can be filtered to the last 24 hours, 7 days, 30 days, or lifetime. Prompts and responses are not written to report files; token counts are marked unknown when an upstream omits usage.

## Client configuration

Use `http://127.0.0.1:8787/v1` as the base URL in a local client. The gateway currently supports:

- `GET /v1/models`
- `POST /v1/chat/completions` (including upstream streaming passthrough)
- `POST /v1/images/generations` (for provider/model routes manually marked for image generation)

Example:

```sh
curl http://127.0.0.1:8787/v1/chat/completions \
  -H 'Content-Type: application/json' \
  -d '{"model":"provider-model-id-you-enabled","messages":[{"role":"user","content":"Hello!"}]}'
```

No gateway bearer token is required. Provider API keys are selected by the local gateway; SDKs that require an `apiKey` option may use a placeholder because the gateway does not authenticate clients. The gateway still imposes no request-duration or JSON body-size limit. A silent provider can leave a request pending indefinitely; disconnecting/cancelling the client now aborts the in-flight upstream request. Provider/network failures can still occur independently.

## Local data and security

Provider configuration and keys are written to `data/multi-router.json`, which is ignored by Git and created with owner-only file permissions where supported. Saves use an atomic replacement and retain the previous valid configuration at `data/multi-router.json.bak`; damaged files are preserved as `.corrupt-*` instead of silently discarded. The JSON file is **not encrypted**; protect the device and its local storage. Activity history stores route metadata and timing, not prompts or responses. Set `MULTI_ROUTER_DATA_DIR` to choose a different local data directory.

## Current MVP boundaries

- Generic OpenAI-compatible chat-completions upstreams; provider-specific API differences may need adapters.
- For chat and image-generation calls, the gateway cycles through every configured key/provider route for the same model, then repeats that cycle until a success or 30 failed upstream attempts. Exhaustion returns HTTP 502 with `all_upstreams_failed`; locally invalid requests are rejected without retries.
- A silent upstream can still leave the current attempt pending indefinitely because the gateway imposes no timeout; the 30-attempt cap advances only after an attempt returns an HTTP failure or a network error. The client may cancel at any time. Upstream `Retry-After` instructions are honored. If a streaming chat response fails after bytes reach the client, the gateway closes that stream rather than replaying partial output from another provider.
- No health-based cooldown, load balancing, or per-provider rate accounting yet.
- Local dashboard and file-backed storage; no hosted accounts or cloud sync.
- Local reports are append-only JSONL and automatically compact to a recent-history window around 12 MiB after crossing 16 MiB; this keeps disk and report-query costs bounded. The Reports “Lifetime” range covers retained history.
- The gateway caps concurrent inbound requests at 128 and returns a retryable 503 when saturated. This is a concurrency safeguard only: there is no request-duration, upstream-response, or JSON body-size limit. The server binds to loopback only because client authentication is intentionally not provided.
- `/api/status` reports process availability separately from route readiness; provider health is marked unknown until tested or used, then reflects the latest upstream result.
- `npm test` runs the production build and gateway integration tests covering unauthenticated loopback access, bind safety, config recovery, custom public model IDs, bounded reports, 30-attempt route/key cycling, cancellation, large JSON requests, delayed upstream responses, and process health.
