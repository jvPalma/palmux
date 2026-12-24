# Design: native clients

Moved from the `palmux-v2-0-0` change (its D12), which only specified it. The protocol that proves identity is an open question here and needs a design of its own before any code.

## Decisions

- **Framework:** Tauri 2 (Linux, macOS, Windows, Android from one webview app).
- **Bundle:** it ships `packages/client/dist`, so the page origin is the app's own secure origin and `getUserMedia` works whatever address the server has.
- **Transport is native.** A secure webview page cannot fetch plain HTTP, and the client builds its URLs from `location.host`. So the bundled page talks to the server only through a Rust transport in the app (Tauri commands and a local event channel) that carries HTTP requests, the WebSocket streams, uploads, media and dictation to the selected server. The client gains a `transport` seam (`lib/transport.ts`) with a browser implementation (today's `fetch` and `WebSocket` on `location`) and a native one.
- **Pairing** (entering the secret once, or scanning a QR of `palmux://pair?url=&code=`) registers the app as a device in `<configDir>/devices.json` (ignored, like `secret`), revocable from Settings.
- **Addresses.** A server profile holds `home` and `external` URLs. On start, on a network change and on a socket close, the app probes `home` within 1.5 s and uses it only if the server proves its identity; otherwise `external` (the public HTTPS name).
- **Plain http at home is the owner's choice** (2026-12-14: dictation "in http" on the home address, Home Assistant style), so traffic on the home network is not encrypted.
- **Requirements the change must meet** (the credential protocol is an open question for that change, not designed here):
  - no reusable credential ever travels on the plain-http home channel: each request or WebSocket upgrade there carries a proof bound to that request (for example a signature over method, path, a timestamp and a server nonce, with a key that never leaves the device, in the spirit of RFC 9449 DPoP), so a forwarding service at the home address learns nothing it can replay;
  - the identity probe and the request proofs are bound together, so a service that relays one genuine proof cannot use it for its own requests;
  - the external address uses HTTPS and the same device identity;
  - the established stream is protected too, not only its set-up: a proof on the WebSocket upgrade says nothing about the frames that follow it, so each frame needs integrity and replay protection (RFC 6455 section 10.6 leaves both to the transport, and plain http has none);
  - a revoked device fails both.
- **Server work** (change): the device registry and revoke, the proof check beside the cookie, and the probe.

**Rejected:**
- Electron: no Android.
- Capacitor: needs Electron on desktop.
- Expo / React Native: a second UI codebase, where Orca needed one only because it has no web client.
- An unauthenticated 204 probe, or a bearer token after an identity probe: a service at the same address could answer or relay the probe and receive a reusable credential (round 2 review).

## Open questions

- Which protocol gives the home channel identity, integrity and replay protection without a certificate the owner has to manage.
- Whether the traffic on the home network should be encrypted as well, once that protocol exists.
