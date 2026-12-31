# Contributing to Folio

Thank you for contributing to Folio. Folio is licensed under **GPL-3.0-only**; by submitting a pull request, you agree that your contributions are licensed under the same terms.

## Repository Layout

- `packages/core`: Domain engine (`FolioEngine`), WebCrypto encryption/auth, CJK bigram-first FTS5 search, SQL adapters (`node:sqlite`, Cloudflare `D1`), and archive adapters (`LocalFs`, Cloudflare `R2`, AWS SigV4 `S3`).
- `packages/mcp`: 13-tool scoped MCP server (`stdio` and stateless Streamable HTTP) plus MCP resources.
- `apps/api`: Hono HTTP API (`/api/v1/*`, `/mcp`, SSE / Hibernatable WebSocket Durable Object, Telegram Bot webhook & reminder scheduler).
- `apps/cli`: `td` / `folio` command-line client.
- `apps/web`: React 19 + Vite offline-capable Desktop & Mobile PWA (zero external CDN requests, self-hosted WOFF2 fonts).
- `apps/desktop`: Native Windows 11 Tauri v2 companion (Rust + WebView2).
- `apps/ios`: Native iOS 26 SwiftUI app, WidgetKit extension, Live Activity, and Share Extension (XcodeGen).
- `skills/folio-triage`: Agent triage skill and safety invariants.

## Prerequisites

- **Node.js 24+** (`node:sqlite` built-in) and **pnpm 10+**
- **Rust stable** (optional, for `apps/desktop`)
- **macOS + Xcode + XcodeGen** (optional, for `apps/ios`)

## Local Development

```bash
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
pnpm run verify:security
```

For Windows desktop Rust tests (after building `apps/web`):

```bash
pnpm --filter @folio/web build
cargo test --manifest-path apps/desktop/src-tauri/Cargo.toml
```

To run locally with isolated sample data (without touching `.folio-data/`):

```bash
FOLIO_DATA_DIR=./.tmp-demo pnpm run seed:demo
FOLIO_DATA_DIR=./.tmp-demo pnpm start
```

## Contribution Guidelines

- **Respect core invariants**:
  - `raw_captures` must remain physically immutable via database triggers.
  - Private (`visibility = 'private'` / `ai_hidden`) data must stay encrypted at rest and completely invisible to Agent tokens.
  - Keep `packages/core` 100% WebCrypto-portable across Node 24 and Cloudflare Workers (no Node-only crypto in shared core files).
  - Never commit secrets, personal domains, real emails, Cloudflare IDs, or real `.folio-data/` / `wrangler.toml` files.
- **UI & design changes**: Follow [DESIGN.md](./DESIGN.md) (archival paper/graphite tokens, zero external CDNs, CJK IME guard on shortcuts, `prefers-reduced-motion` support, and no overdue shame UI).
- **Pull requests**: Keep diffs focused, add or update tests for behavior changes, and make sure `pnpm run build`, `pnpm run typecheck`, `pnpm test`, and `pnpm run verify:security` pass before opening a PR.
