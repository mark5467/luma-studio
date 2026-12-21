# Lights stress test (simulation only)

Nothing here talks to Cloudflare, Govee, Home Assistant or any light. It loads the real
`worker/luma-govee-bridge.js` and `bridge/govee-bridge.py` and fakes everything around them:
Workers limits (6 open connections, 50 subrequests, cancel on phone timeout), D1 (SQLite with
latency/errors), the Govee OpenAPI (latency, hangs, 502s, rate limits), the EliteDesk bridge over
the tunnel, the MQTT app channel, and 12 simulated lights that remember what they were told.

    ./overnight.sh 2026-12-21T12:20:00Z 12   # Node 22+, python3; results in results/report.md
