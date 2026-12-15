# luma-studio — Shagbark Lights

Phone web app (index.html, served by GitHub Pages) → Cloudflare Worker `luma-govee-bridge` (worker/luma-govee-bridge.js) → Govee cloud API → 12 Govee H601A lights.

## v5.4.0 (Dec 2026): faster on/off
- Worker remembers the fixture list for an hour instead of downloading it before every command (was 2 Govee calls per light per setting).
- New `/batch` endpoint: one request per action; all lights in parallel, each light's steps in order.
- Govee calls time out after 6 s, so one hung light no longer stalls the action for 15 s.
- Status reads all lights at once; the app checks every 2 minutes instead of every 30 s.
- Old app + new Worker and new app + old Worker both keep working (the app only batches when the Worker says `batch: true`).

## Deploy (Worker first, then app)
1. Cloudflare dashboard → Workers & Pages → luma-govee-bridge → Edit code. Replace everything with worker/luma-govee-bridge.js → Deploy. Secrets and the D1 binding are unchanged.
2. Merge the PR; GitHub Pages publishes the app. On the phone, close and reopen the app (pull to refresh if it still shows v5.3.0).
3. Rollback: Cloudflare → luma-govee-bridge → Deployments → previous version → Rollback.

Secrets (GOVEE_API_KEY, LUMA_ACCESS_TOKEN, HOUSEHOLD_PASSWORD) live only in the Worker's settings. Never commit them: this repo is public.
