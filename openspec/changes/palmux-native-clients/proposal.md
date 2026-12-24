## Why

palmux runs in a browser. An installed app can pick the home or the external address by itself, and it can use the microphone on the plain-http home address, which a browser refuses.

## What Changes

- A Tauri 2 app for Linux, macOS, Windows and Android that ships the client bundle.
- A server profile with a home and an external address, chosen by proof of identity.
- Device registration and revoke on the server.

## Capabilities

### New Capabilities

- `native-clients`: the desktop and Android apps, their addresses, dictation and device access.

## Impact

- Client: a transport seam in `packages/client/src/lib/`.
- Server: a device registry and a proof check beside the cookie.
- New toolchain: Tauri 2 with an Android build.
