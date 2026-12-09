# Security Policy

## Supported release

Only the secure rebuild branch and later reviewed releases are intended for production use. The legacy Railway-era WebSocket implementation is not supported as a public control plane.

## Reporting a vulnerability

Do not publish credentials, live proxy endpoints, session cookies, access tokens or personal data in a public issue. Contact the repository owner privately through GitHub's private vulnerability reporting feature when enabled.

## Security invariants

- Desktop account passwords, HomeProxy tokens, relay tokens and proxy credentials remain in the local OS-backed encrypted store.
- Desktop-to-relay messages must never contain usernames/passwords, CAPTCHA values, cookies, bearer credentials or proxy authentication secrets.
- The relay requires a high-entropy Bearer token for HTTP APIs and WebSocket upgrades.
- The relay exposes only device and Bot metadata and a strict command allowlist.
- Destructive/bulk Bot actions remain disabled until a separately reviewed Bot Agent adapter with scoped authorization exists.
- Never commit `.env`, PFX/P12 certificates, certificate passwords, API tokens or production account notes.

Report suspected credential exposure by rotating the affected secret first, then documenting the affected component without including the secret itself.
