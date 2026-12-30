# Folio.

Zero-loss ADHD voice-capture vault, calm focus ledger, and Agent-operated personal workspace (Web / Mobile PWA + Remote & Stdio MCP + `td` CLI + Agent Skill + Cloudflare D1/R2 + AES-256-GCM encryption).

Read [DESIGN.md](./DESIGN.md) for the archival aesthetic & ADHD interaction specification, and [ARCHITECTURE.md](./ARCHITECTURE.md) for the security, encryption, and Cloudflare Access / R2 sync model.

## Quick Start (Local Node 24)

```bash
pnpm install
pnpm run build
pnpm test
pnpm run verify:security

# Optional: populate a realistic bilingual ADHD + Agent demo workspace
pnpm run seed:demo

# Start unified API + Remote MCP (/mcp) + SSE + built Web/PWA (http://127.0.0.1:8787)
pnpm start
```

## CLI (`td`) & Voice ASR Piping

```bash
# Pipe voice ASR + auto-polish text directly from stdin into immutable raw_captures
echo "明早核对 Cloudflare R2 备份脚本，顺便找一把安静的机械键盘" | pnpm cli -- capture --voice --stdin

# Fetch full snapshot (JSON automatically when piped, Markdown with --md)
pnpm cli -- snapshot --md

# CJK 2-char + fuzzy temporal recall
pnpm cli -- query --q "上个月 机械键盘"

# Create a narrow blind-capture token for iOS Shortcuts (write-only, zero read access)
pnpm cli -- tokens create "iPhone Action Button" --kind cap --scopes capture:append

# Trigger AES-256-GCM encrypted backup snapshot
pnpm cli -- backup --encrypt
```

## Connecting AI Agents (MCP + Skill)

1. Open **Security** in the web UI (or run `pnpm cli -- tokens create`) and issue a scoped `agt` token (`td_agt_live_...`).
2. **Remote Cloud Agent (Streamable HTTP)**:
   - Endpoint: `https://<your-domain>/mcp` (or `http://127.0.0.1:8787/mcp`)
   - Header: `Authorization: Bearer <td_agt_live_...>`
3. **Local Stdio MCP**:
   - Set `FOLIO_AGENT_TOKEN` (via env, never CLI args) and run `pnpm mcp`.
4. **Skill**: Co-located at [`skills/folio-triage/SKILL.md`](./skills/folio-triage/SKILL.md) and also served directly via MCP Resource `skill://folio-triage/SKILL.md`.

## Migrating Out of Microsoft To Do (Retiring June 30, 2027)

```bash
# Step 1: Read-only export via Microsoft Graph v1.0 (Tasks.Read)
MS_GRAPH_TOKEN=<token> node scripts/migrate-mstodo.mjs export --out ./mstodo-export.json

# Step 2: Lossless import preserving original list & createdDateTime
node scripts/migrate-mstodo.mjs import --in ./mstodo-export.json
```

## Verification Commands

```bash
pnpm test                # Core + MCP + API automated suites
pnpm run verify:security # AES-256-GCM, RS256 CF Access JWT, ai_hidden & encrypted backup checks
```
