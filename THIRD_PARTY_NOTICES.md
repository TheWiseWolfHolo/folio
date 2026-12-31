# Third-Party Notices

Folio is licensed under the **GNU General Public License v3.0 only (`GPL-3.0-only`)**. See [`LICENSE`](./LICENSE) for the full license text.

This project bundles or depends on the following third-party fonts and open-source software components, each governed by its own license.

## Bundled Fonts (SIL Open Font License 1.1)

The web application self-hosts WOFF2 font assets via `@fontsource/*` so the client makes zero external CDN requests.

| Font Package | License | Copyright / Upstream |
|---|---|---|
| `@fontsource/instrument-serif` | SIL Open Font License 1.1 (`OFL-1.1`) | Copyright 2022 The Instrument Serif Project Authors (`https://github.com/Instrument/instrument-serif`) |
| `@fontsource/inter-tight` | SIL Open Font License 1.1 (`OFL-1.1`) | Copyright 2022 The Inter Project Authors (`https://github.com/rsms/inter-tight`) |
| `@fontsource/jetbrains-mono` | SIL Open Font License 1.1 (`OFL-1.1`) | Copyright 2020 The JetBrains Mono Project Authors (`https://github.com/JetBrains/JetBrainsMono`) |

Under the SIL Open Font License 1.1, the font files themselves remain licensed under `OFL-1.1` (not GPL-3.0), may be bundled and redistributed with software under any license, and may not be sold by themselves. Full OFL-1.1 license text is distributed in each package's `LICENSE` file and at `https://openfontlicense.org/`.

## TypeScript & Web Dependencies

| Package | License | Role |
|---|---|---|
| `hono`, `@hono/node-server` | MIT | Web-Standard HTTP router for Node 24 and Cloudflare Workers |
| `@modelcontextprotocol/sdk` | MIT | Model Context Protocol server (`stdio` and Streamable HTTP) |
| `zod` | MIT | Runtime schema validation for API, CLI, and MCP inputs |
| `react`, `react-dom` | MIT | Web and PWA user interface |
| `vite`, `@vitejs/plugin-react` | MIT | Frontend build tooling |
| `lucide-react` | ISC | Monochrome UI iconography |
| `uqr` | MIT | Client-side SVG QR code generation for device pairing |
| `typescript` | Apache-2.0 | Static type checking and compilation |

## Windows Desktop (Rust / Tauri v2) Dependencies

| Crate | License | Role |
|---|---|---|
| `tauri`, `tauri-build`, `tauri-plugin-global-shortcut`, `tauri-plugin-single-instance` | Apache-2.0 OR MIT | Native Windows desktop shell, tray icon, global hotkey, WebView2 host |
| `axum`, `tokio`, `tokio-tungstenite`, `futures-util` | MIT / Apache-2.0 | Local loopback authenticated proxy and WebSocket bridge |
| `reqwest` | MIT OR Apache-2.0 | TLS HTTP client (`rustls`) |
| `ring` | ISC / BoringSSL / OpenSSL | Ed25519 manifest signature and SHA-256 package verification |
| `serde`, `serde_json`, `url`, `uuid`, `crc32fast`, `base64`, `regex`, `tempfile`, `mime_guess`, `winreg`, `windows-sys` | MIT / Apache-2.0 | Serialization, token checksum, Windows Credential Manager, DWM backdrop |

## iOS Companion (`apps/ios`)

The native iOS 26 client, WidgetKit extension, Live Activity, and Share Extension link solely against Apple system frameworks (`SwiftUI`, `CryptoKit`, `WidgetKit`, `ActivityKit`, `AppIntents`, `AVFoundation`, `Speech`, `LocalAuthentication`, `UserNotifications`) with zero third-party Swift package dependencies.
