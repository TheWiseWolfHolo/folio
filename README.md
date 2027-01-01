<p align="center">
  <img src="apps/web/public/icon-512.png" width="76" height="76" alt="Folio icon" />
</p>

<h1 align="center">Folio.</h1>

<p align="center">
  Zero-loss capture vault, ADHD-safe focus ledger, and scoped AI Agent workspace.<br />
  One TypeScript core running on Node 24 or Cloudflare Workers, paired with native Windows, iOS 26, CLI, MCP, and Telegram clients.
</p>

<p align="center">
  <strong>English</strong> | <a href="./README.zh-CN.md">简体中文</a>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--only-191816.svg" alt="License: GPL-3.0-only" /></a>
  <img src="https://img.shields.io/badge/runtime-Node%2024%20%7C%20Cloudflare%20Workers-2B5E4B.svg" alt="Runtime: Node 24 | Cloudflare Workers" />
  <img src="https://img.shields.io/badge/MCP-15%20scoped%20tools-B83B28.svg" alt="MCP: 15 scoped tools" />
</p>

---

![Folio Desktop Light (Archival Paper)](./docs/images/folio-desktop-light.png)

<details>
<summary>Darkroom theme (Studio Graphite) & Mobile PWA</summary>

![Folio Desktop Dark (Studio Graphite)](./docs/images/folio-desktop-dark.png)

<p align="center">
  <img src="./docs/images/folio-mobile-light.png" width="340" alt="Folio Mobile PWA Light" />
</p>

</details>

## Why Folio

Most task managers collapse two incompatible jobs into one list: catching every fleeting thought without fear of losing it, and staying calm enough to finish the next 20 minutes of work. Folio splits them physically and adds a strict governance layer for AI Agents.

- **Zero-Loss Hoarder Vault**: Every raw capture goes into `raw_captures`, protected by SQLite `BEFORE UPDATE` and `BEFORE DELETE` triggers that abort any mutation of text, timestamp, hash, or visibility. Each capture gets a monotonic `#001` receipt, a SHA-256 content hash, and an atomic create-once JSON receipt in the archive (`captures/YYYY/MM/<id>.json`). Moving items between horizons never overwrites `created_at`, so dwell age stays honest.
- **ADHD-Safe Calm Ledger & Living Dates**: No red overdue badges, no streak flames, no guilt metrics. Soft horizons (`Now`, `Today`, `Evening`, `Soon`, `Someday`, `Vault`) stay separate from real external deadlines and reminders (`hardDeadlineAt` / `remindAt`), while dated items surface automatically on their workspace calendar day. Browse future schedules in the margin-gutter `Agenda`, track recurring renewals in an encrypted exact-decimal `Billing Ledger`, organize lists inside 1-level `List Groups`, and switch daily views across `Standard`, `Floor`, and `Rescue`.
- **Four-Tier Reminders & Workspace Rhythm**: Choose per-item `Off`, `Passive` (notification center only), `Standard`, or `Alarm` (native iOS 26 `AlarmKit` + Telegram follow-up), backed by configurable workspace rhythm (`dayStartTime` / `eveningTime`) and opt-in morning/evening briefings.
- **Granola Ink Sovereignty**: Human-authored text renders in 100% primary ink. Agent-authored drafts, summaries, and proposed micro-steps render in 58% secondary ink with a `2px` margin rule. Editing a single character claims 100% human ink immediately.
- **Safe Agent Governance**: AI Agents operate through narrow capability tokens (`read_only`, `propose_only`, `direct_safe`, or opt-in `direct_full` for trusted personal stewards), mandatory `If-Match` / `ETag` concurrency checks, server-generated Tier-2 **Proposals**, conflict-safe `rollback_run`, invisible `ai_hidden` partitions, and a global kill switch.

See [DESIGN.md](./DESIGN.md) for the archival visual specification and [ARCHITECTURE.md](./ARCHITECTURE.md) for the full threat model.

## Seven Surfaces, One Core

| Surface | Location | Implementation & Capabilities |
|---|---|---|
| **Web & Mobile PWA** | `apps/web` | React 19 + Vite, zero external CDN requests (self-hosted `@fontsource/*` WOFF2 fonts), strict CSP, offline capture outbox, SSE/WebSocket live sync, CJK IME-safe keyboard shortcuts, mobile dual floating capsules. |
| **Local Node 24 Server** | `apps/api` (`entry-node.ts`) | Built-in `node:sqlite` (WAL) + local filesystem archive (or optional S3/R2 SigV4 offsite sync) serving REST `/api/v1/*`, stateless `/mcp`, SSE `/api/v1/events`, and the built Web/PWA bundle. |
| **Cloudflare Workers Edge** | `apps/api` (`entry-cf.ts`) | Identical TypeScript engine on Workers + D1 SQLite + R2 (`ARCHIVE` & `RELEASES`) + Hibernatable WebSocket Durable Object (`WorkspaceSyncDO`) for low-latency sync and reminder alarms + daily encrypted cron backups. |
| **Native iOS 26 App** | `apps/ios` | SwiftUI Liquid Glass client with QR pairing, Face ID biometric vault lock, native `AlarmKit` alarms with 10-min snooze, timerless Dynamic Island Now-Pin & Live Activity focus timer, Home Screen & Control Center Widgets (`FolioWidget`), Share Extension (`FolioShare`), offline capture/attachment/reminder outboxes, local tiered notifications & briefings, and resumable dual-signed updater. Zero third-party Swift dependencies. |
| **Native Windows 11 Desktop** | `apps/desktop` | Rust + Tauri v2 tray companion with an always-on-top collapsible Today Mini-Float (`/?mini=1`), global Quick Capture hotkey (`Alt+Space`), offline capture outbox, Windows Credential Manager token storage, DWM Mica/Acrylic backdrop, and authenticated local WebView2 bridge. |
| **CLI (`td` / `folio`)** | `apps/cli` | Stdin-pipable voice ASR capture, automatic JSON output when piped (`--json`, `--md`), CJK bigram-first fuzzy recall, semantic exit codes (`0..6`), token and encrypted backup management, and `td mcp` stdio server. |
| **Telegram Bot** | `apps/api/src/telegram.ts` | Bidirectional webhook capture (text, photos, voice memos, files up to 15 MiB) with inline triage buttons, tiered reminder & alarm follow-up delivery, and idempotent morning/evening briefings with one-tap carryover; `private` and `ai_hidden` items are always redacted. |

## AI Agent Integration (15 MCP Tools + 2 Resources + Skill)

`@folio/mcp` exposes a scope-filtered MCP server over both stateless **Streamable HTTP** (`POST /mcp`) and local **stdio** (`pnpm mcp` / `td mcp`). Every request dynamically filters `tools/list` to the caller's token scopes, wraps serialized item titles/bodies/notes/steps and raw-capture `rawText`/`sourceContext` in `untrusted_text` with an explicit `_notice` (structural/auxiliary fields such as list names/descriptions, `tags`, `aiTags`, `knownTags`, capture `sourceChannel`/`sourceUri`, `list_proposals` records including `operations`/`agentReason`/`serverDiffSummary`, and `serverDiffSummary` returned by `organize_tasks`/`propose_changes` are returned directly and should still be treated as untrusted data), blocks browser `Origin` headers and human PATs, and exposes zero outbound network tools.

| # | Tool | Required Scope | Purpose |
|---|---|---|---|
| 1 | `whoami_and_limits` | Any valid token | Inspect caller identity, scopes, `writeMode`, `allowedLists`, quotas, and kill-switch state. |
| 2 | `capture_append` | `capture:append` | Append immutable text/voice capture to `raw_captures` and archive receipt. |
| 3 | `get_context_snapshot` | `tasks:read` or `inbox:read` | Fetch active lists, `knownTags`, `todayCapacityLimit`, Today/Evening items, raw captures, and pending proposal count (`pendingProposalsCount`). |
| 4 | `query_items` | `tasks:read`, `vault:read`, or `capture:read` | Filter items by horizon/list/status or run CJK bigram-first + soft temporal recall search. |
| 5 | `query_agenda` | `tasks:read` or `vault:read` | Inspect upcoming dated items, overdue items, and projected recurring occurrences by workspace calendar day. |
| 6 | `get_billing_summary` | `billing:read` | Retrieve exact-decimal recurring billing totals grouped by payment alias and currency (30/90-day window). |
| 7 | `get_item_detail` | `tasks:read`, `inbox:read`, or `vault:read` | Retrieve full item detail, current `etag`, micro-steps, annotations, attachment metadata, and source capture provenance. |
| 8 | `triage_capture` | `capture:read`, `tasks:create` | Split a raw capture into structured `task`, `idea`, `reference`, or `waiting_for` items with verbatim `sourceQuote` links. |
| 9 | `annotate_items` | `tasks:annotate` | Non-destructively attach `firstStep`, `aiSummary`, `energyLevel`, `effortMin`, `aiTags`, notes, or proposed steps. |
| 10 | `organize_tasks` | `tasks:organize` (or `tasks:complete`) | Single or batch horizon/list/tag/reminder updates under one shared `runId` (ETag-protected; routes protected edits to Proposals unless `direct_full`). |
| 11 | `manage_lists` | `lists:manage` | Manage lists and 1-level `listGroups` (create, rename, reorder, dissolve, archive, restore, or merge) while protecting `inbox` and `private`. |
| 12 | `archive_items` | `tasks:archive` | Soft-archive or mark items `wont_do` with an explicit reason (never hard-deletes). |
| 13 | `propose_changes` | `proposals:create` or `tasks:organize` | Submit Tier-2 changes to human-authored fields for owner approval with server-computed diff summaries. |
| 14 | `list_proposals` | `proposals:read` | Inspect pending, approved, rejected, or conflicted change proposals. |
| 15 | `rollback_run` | `runs:rollback` | Conflict-safe rollback of an Agent `runId` without clobbering newer human edits. |

**MCP Resources & Agent Skill**

- `skill://folio-triage/SKILL.md`: Co-located at [`skills/folio-triage/SKILL.md`](./skills/folio-triage/SKILL.md) (with [`adhd-triage-rules.md`](./skills/folio-triage/references/adhd-triage-rules.md) and [`safety-invariants.md`](./skills/folio-triage/references/safety-invariants.md)).
- `folio://views/today`: Live Today and Evening focus view (requires `tasks:read` or `inbox:read`).

**Connecting an MCP Client**

1. Create a scoped `agt` token (`td_agt_live_...`) in **Security** or via `pnpm cli -- tokens create "Cloud Assistant" --kind agt`.
2. **Remote Streamable HTTP**:
   - Endpoint: `https://<your-domain>/mcp` (or `http://127.0.0.1:8787/mcp`)
   - Header: `Authorization: Bearer <td_agt_live_...>`
3. **Local stdio**:
   ```bash
   FOLIO_AGENT_TOKEN=<td_agt_live_...> pnpm mcp
   # or read from a file instead of an environment variable:
   FOLIO_AGENT_TOKEN_FILE=/path/to/token pnpm mcp
   ```

## Security & Encryption Model

- **Per-Record AES-256-GCM at Rest**: Private items, captures, and attachments (`visibility = 'private'` or `ai_hidden` lists such as `private`) are encrypted with `AES-256-GCM` + `HKDF-SHA256` + per-record random 96-bit IV + AAD binding (`entity:id`). Binary private attachments are written in an encrypted `FLB1` envelope. Private records are excluded from unencrypted FTS5 indexes.
- **Encrypted Database Snapshots**: `POST /api/v1/backups/export` and the daily Workers cron export structured workspace records (items, lists, captures, steps, proposals, runs, and attachment metadata/digests/`storageKey` references) inside an AES-256-GCM + SHA-256 `EncryptedBackupEnvelope`. Raw binary attachment blobs stay in your archive filesystem or R2 bucket and should be backed up separately if you need full binary recovery.
- **Cloudflare Zero Trust Access Verification**: Browser auth cryptographically verifies `Cf-Access-Jwt-Assertion` RS256 signatures against `https://<team-domain>/cdn-cgi/access/certs`, checking `aud`, `iss`, `nbf`, `exp`, and the allowlisted owner email. Spoofed `Cf-Access-Authenticated-User-Email` headers fail closed (`401`).
- **Prefixed Capability Tokens**: Tokens follow `td_<kind>_live_<keyId>_<secret><crc32>` (`pat` device owner, `agt` agent, `cap` write-only capture, `ro` read-only) and are stored exclusively as `HMAC-SHA256(pepper, token)` with constant-time comparison, per-minute and daily write limits, and `allowedLists` scoping.

## Self-Hosting Guide

### Option 1: Local Node 24 (Quick Start)

Requires **Node.js 24+** (uses built-in `node:sqlite`) and **pnpm 10+**.

```bash
pnpm install
pnpm run build
pnpm test
pnpm run verify:security

# Start unified API + Remote MCP (/mcp) + SSE + built Web/PWA at http://127.0.0.1:8787
pnpm start
```

To explore with realistic bilingual demo data in an isolated directory (without touching `.folio-data/`):

```bash
FOLIO_DATA_DIR=./.folio-demo pnpm run seed:demo
FOLIO_DATA_DIR=./.folio-demo pnpm start
```

Copy `.env.example` to `.env` when configuring `FOLIO_OWNER_PASSPHRASE`, `FOLIO_PUBLIC_URL`, Cloudflare R2 sync, or Telegram Bot tokens. When binding to a non-loopback address, you must set `FOLIO_OWNER_PASSPHRASE` or Cloudflare Access variables; otherwise requests fail closed (`401`).

### Option 2: Cloudflare Workers + D1 + R2 + Durable Objects

1. Copy the template config (real `wrangler.toml` is gitignored):
   ```bash
   cp wrangler.toml.example wrangler.toml
   ```
2. Provision Cloudflare resources:
   ```bash
   npx wrangler d1 create folio-db
   npx wrangler r2 bucket create folio-archive
   npx wrangler r2 bucket create folio-releases
   ```
3. Edit `wrangler.toml`:
   - Set your custom domain in `routes` and `FOLIO_PUBLIC_URL`.
   - Paste your D1 `database_id`.
   - Set `FOLIO_CF_ACCESS_EMAILS`, `FOLIO_CF_ACCESS_TEAM_DOMAIN`, and `FOLIO_CF_ACCESS_AUD` from your Cloudflare Zero Trust Access self-hosted application.
4. Upload production secrets (never commit these):
   ```bash
   npx wrangler secret put FOLIO_TOKEN_PEPPER      # 32-byte hex
   npx wrangler secret put FOLIO_ENCRYPTION_KEY    # 32-byte hex
   npx wrangler secret put FOLIO_SESSION_SECRET    # 32-byte hex
   # Optional:
   npx wrangler secret put FOLIO_OWNER_PASSPHRASE
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   ```
5. Build the web assets and deploy:
   ```bash
   pnpm run build
   npx wrangler deploy
   ```
6. **Cloudflare Zero Trust Access topology**:
   - Protect `https://folio.example.com` with an **Allow** policy for your owner email.
   - Add a **Bypass** policy (or Cloudflare Access Service Token policy) for `/mcp` and `/api/v1/*` so native iOS/Windows apps, CLI/MCP Agents, iOS Shortcuts, and Telegram webhooks can authenticate directly with Folio's scoped Bearer tokens and webhook secrets (every route still fails closed without valid credentials).

### Optional: Native Clients & Self-Hosted Updates

- **Windows Desktop**: Build from source with `pnpm --filter @folio/web build` followed by `cargo tauri build` inside `apps/desktop`, or download the NSIS installer from GitHub Releases. Set optional compile-time `FOLIO_DEFAULT_SERVER`, `FOLIO_BUNDLE_ID`, and `FOLIO_UPDATE_PUBKEY` (base64 Ed25519 SPKI) if you run your own private R2 update channel via `scripts/Publish-FolioRelease.ps1`.
- **iOS 26**: Build an unsigned IPA on macOS with Xcode + XcodeGen (`bash apps/ios/scripts/build-ipa.sh`) or download from GitHub Releases and sign with your preferred sideloading tool (AltStore, SideStore, TrollStore, or Xcode). Set `FOLIO_UPDATE_PUBKEY` in Xcode build settings (`project.yml`) if you publish dual-signed updates to your own `folio-releases` R2 bucket.

## CLI (`td`) Quick Examples

```bash
# Pipe voice ASR text directly into immutable raw_captures
echo "Check Cloudflare R2 backup script tomorrow and shortlist a quiet mechanical keyboard" | pnpm cli -- capture --voice --stdin

# Fetch workspace snapshot (auto-JSON when piped; Markdown with --md)
pnpm cli -- snapshot --md

# CJK bigram-first + fuzzy temporal recall
pnpm cli -- query --q "last month keyboard"

# Mint a write-only blind-capture token for iOS Shortcuts (zero read access)
pnpm cli -- tokens create "iPhone Action Button" --kind cap --scopes capture:append

# Export an AES-256-GCM encrypted workspace backup
pnpm cli -- backup --encrypt
```

## Migrating from Microsoft To Do

Microsoft To Do is scheduled to retire on June 30, 2027. `scripts/migrate-mstodo.mjs` performs a read-only Microsoft Graph v1.0 (`Tasks.Read`) export and structured import preserving `createdDateTime` (truthful dwell age), checklists (up to 30 micro-steps per item in structured view), linked resources, and the full raw JSON archive copy (unmapped custom lists default to `inbox` with original list metadata preserved in the raw JSON archive; transient `checklistItems` or `linkedResources` sub-requests degrade to empty arrays if Graph rejects them, so inspect the exported JSON before retiring your Microsoft account):

```bash
# Step 1: Read-only export via Microsoft Graph v1.0
MS_GRAPH_TOKEN=<token> node scripts/migrate-mstodo.mjs export --out ./mstodo-export.json

# Step 2: Import into Folio (loads .env so FOLIO_DATA_DIR and keys match `pnpm start`)
node --env-file-if-exists=.env scripts/migrate-mstodo.mjs import --in ./mstodo-export.json
```

Note: Microsoft Graph v1.0 does not expose "My Day" membership or sidebar list folders. Tag or mark any "My Day" items before exporting if you want them lifted to `Today`.

## License & Notices

Folio is licensed under the **GNU General Public License v3.0 only (`GPL-3.0-only`)**. See [`LICENSE`](./LICENSE) and [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md) (including SIL OFL-1.1 notices for bundled fonts).

- **Unsigned binaries**: Prebuilt Windows NSIS installers are not Authenticode-signed (Windows SmartScreen may prompt; verify `SHA256SUMS.txt`). Prebuilt iOS `.ipa` files are intentionally unsigned for user-managed sideloading.
