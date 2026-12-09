# HENDY MASTER — Secure Desktop + Render Relay

This branch separates the HENDY MASTER Windows desktop client from its authenticated cloud relay. It reuses selected, safe concepts from the legacy HENDY/HADES server rather than exposing the legacy control plane unchanged.

## Reused concepts

- Central WebSocket hub and device presence.
- Slave/device registry and targeted commands.
- Bot metadata registry and CSV reporting.
- Master Control Panel AI Manager, restricted to read-only status and listing operations.

## Replaced for security

The legacy server accepted unauthenticated HTTP/WebSocket connections, exposed remote command endpoints without authorization, broadcast messages broadly and logged raw WebSocket payloads. The rebuilt relay requires a generated 256-bit Bearer token, authenticates HTTP and WebSocket access, routes only allowlisted commands to one target device, applies per-client rate limits and does not accept credentials.

The rebuilt Windows desktop source is delivered separately as `HENDY-MASTER-Rebuild-Source.zip`. It includes account profiles, isolated browser sessions, multi-tab controls, HTTP/HTTPS/SOCKS5 Proxy management, encrypted local storage, HomeProxy balance/inventory integration, device management and a remote control client. HomeProxy purchases/deposits and bulk Bot start/stop remain disabled pending a separately reviewed provider adapter. The desktop application does not implement CAPTCHA bypass, remote password filling, credential scraping or password synchronization.

## Local relay

Requirements: Node.js 24 or newer.

Generate a high-entropy development token in PowerShell:

```powershell
$bytes = New-Object byte[] 32
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$rng.GetBytes($bytes)
$env:HENDY_RELAY_TOKEN = [Convert]::ToBase64String($bytes)
$rng.Dispose()
$env:PORT = "8787"
npm install
npm run check
npm test
npm start
```

For an internet-facing desktop connection use a TLS endpoint (`wss://`). Do not expose a local plain `ws://` listener to the internet.

## Render

`render.yaml` defines a separate `hendy-master-relay` web service in Singapore, with a generated `HENDY_RELAY_TOKEN`, `/health` health check and deployment after CI checks pass. It is configured as a new service; it does not adopt, replace or modify the existing HENDY services.

The Render Blueprint must be reviewed before its first sync is approved. It uses the Free plan for initial smoke tests; free services may sleep when idle and are not a production always-on control plane. Upgrade only after reviewing current pricing and explicitly approving the change.

After deployment, copy the generated relay token from Render's Environment page into the desktop client's Remote settings. The desktop app keeps it in its encrypted local vault. Never commit the token or post it in chat/issues.

## CI and next release stage

GitHub Actions runs relay syntax and security tests on Node 24. The next stage, after Render deployment and live smoke tests, is to add the desktop source to this repository, run the Windows x64 build on a Windows runner, and sign the EXE. Signing requires a trusted certificate supplied as GitHub Actions secrets `WIN_CSC_LINK` and `WIN_CSC_KEY_PASSWORD`. Those secrets must never be committed or pasted into chat.

## API

- `GET /health` — public readiness only.
- `GET /api/slaves` — authenticated connected-device metadata.
- `GET /api/bots` — authenticated Bot metadata.
- `GET /api/ai/capabilities` — authenticated read-only capability list.
- `POST /api/ai/manage` — authenticated, read-only AI Manager.
- `GET /api/bots/export.csv` — authenticated Bot metadata export.
- `POST /api/bots/register` — authenticated metadata registration (no credentials).
- `wss://<render-host>/relay` — authenticated native WebSocket presence and targeted command relay.

Registry state is in memory. Connected devices and Bots must re-register after a relay restart. Durable storage can be added later with a separately reviewed datastore.
