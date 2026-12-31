# luma-studio — Shagbark Lights

Phone web app (index.html, served by GitHub Pages) → Cloudflare Worker `luma-govee-bridge` (worker/luma-govee-bridge.js) → Govee cloud API → 12 Govee H601A lights.

## v5.8.0 (Dec 2026): kitchen off at sunrise
- New switch: the 6 kitchen lights go off 15 minutes after sunrise every morning, however they were turned on. The older sunrise switch only covers lights the Night Light button turned on.
- Misses are retried for an hour. A light turned on in the app after the first try stays on. Lights with no power at the wall are not reported as failures.
- Endpoints: `GET/PUT /automation/kitchen-off`, stored in D1 `household_settings` id `kitchen_sunrise_v1`. Test: `node worker/test-kitchen-off.mjs`.

## v5.7.0 (Dec 2026): automations retry, one bad light no longer fails a scene
- Sunrise off and sunset on: lights the first try missed are retried on every 5-minute cron for an hour (was one try). A light changed by hand meanwhile is left alone. If any are still unconfirmed after the hour, one Pushover alert names them (only when Worker secrets `PUSHOVER_TOKEN` and `PUSHOVER_USER` are set; without them it just retries).
- An unknown light id (e.g. a light re-added in the Govee app while a phone keeps the old pairing) fails only that light. `/batch` and `/status` no longer answer 404 for the whole action. The EliteDesk bridge does the same (bridge/govee-bridge.py), so the other lights stay on the fast home path.
- Found by the simulated overnight stress test in `stress/` (no live calls).

## v5.4.0 (Dec 2026): faster on/off
- Worker remembers the fixture list for an hour instead of downloading it before every command (was 2 Govee calls per light per setting).
- New `/batch` endpoint: one request per action; all lights in parallel, each light's steps in order.
- Govee calls time out after 6 s, so one hung light no longer stalls the action for 15 s.
- Status reads all lights at once; the app checks every 2 minutes instead of every 30 s.
- Old app + new Worker and new app + old Worker both keep working (the app only batches when the Worker says `batch: true`).

## v6.0 (Dec 2026): new look is the main page
- `index.html` is the new design (was the /v2/ preview). The old page lives at `/classic/`; `/v2/` redirects to the main page.
- Same Worker, same saved sign-in, pairings and scenes, so phones and Home Screen icons keep working.

## v5.5.0 (Dec 2026): sunset on, retry, new look
- New look at `/v2/` (classic `index.html` unchanged). Same Worker, same saved sign-in/pairings/scenes.
- Sunset on: pick a saved scene and a time around sunset; the Worker's */5 cron turns that scene's lights on once each evening (never turns lights off). A sunset Night Light is tracked for sunrise shutoff. Endpoints: `GET/PUT /automation/sunset`, stored in D1 `household_settings` id `sunset_on_v1`.
- Try again: when lights miss an action, the new look offers one tap to re-send only to those lights. Never automatic.

## Deploy (Worker first, then app)
1. Cloudflare dashboard → Workers & Pages → luma-govee-bridge → Edit code. Replace everything with worker/luma-govee-bridge.js → Deploy. Secrets and the D1 binding are unchanged.
2. Merge the PR; GitHub Pages publishes the app. On the phone, close and reopen the app (pull to refresh if it still shows v5.3.0).
3. Rollback: Cloudflare → luma-govee-bridge → Deployments → previous version → Rollback.

Secrets (GOVEE_API_KEY, LUMA_ACCESS_TOKEN, HOUSEHOLD_PASSWORD) live only in the Worker's settings. Never commit them: this repo is public.
