# Security Policy

Folio handles personal tasks, immutable voice/text archives, encrypted private vault entries, and scoped AI Agent capability tokens. Security issues are taken seriously.

## Supported Versions

Security fixes are applied to the `main` branch and included in subsequent tagged releases.

## Reporting a Vulnerability

Please **do not** open a public GitHub issue for security vulnerabilities.

Instead, report vulnerabilities privately via **GitHub Security Advisories** ("Report a vulnerability" under the repository's **Security** tab).

Include as much of the following as possible:

- Affected component (`@folio/core`, `@folio/mcp`, `@folio/api`, `@folio/web`, `@folio/cli`, Windows Desktop, or iOS).
- Reproduction steps, HTTP/MCP payloads, or a minimal test case.
- Security boundary violated (for example: `ai_hidden` isolation, AES-256-GCM ciphertext exposure, bearer token scope escalation, CSRF/origin bypass, RS256 Cloudflare Access JWT validation, or self-update signature verification).

## Architecture Security Guarantees

For the full threat model and implemented controls, see [ARCHITECTURE.md](./ARCHITECTURE.md). In brief:

- **Private vault encryption at rest**: Items, captures, and attachments marked `private` or stored in `ai_hidden` lists are encrypted with per-record AES-256-GCM + HKDF-SHA256 + random 96-bit IV + AAD binding (`entity:id`) and excluded from plaintext FTS5 indexes.
- **Scoped capability tokens**: Prefixed, CRC32-checksummed bearer tokens (`td_<kind>_live_<keyId>_<secret><crc32>`) stored only as `HMAC-SHA256(pepper, token)` with constant-time comparison, per-minute/daily write quotas, list allowlists, and a global Agent write kill switch.
- **MCP prompt-injection containment**: Serialized item text fields (title, body, notes, steps) and raw-capture `rawText`/`sourceContext` are isolated under `untrusted_text` with an explicit `_notice`, browser `Origin` headers are rejected on `/mcp`, human PATs are rejected on `/mcp`, and zero outbound network tools are exposed. (Structural and auxiliary fields—including list names/descriptions, `tags`, `aiTags`, `knownTags`, capture `sourceChannel`/`sourceUri`, `list_proposals` payloads such as `operations`/`agentReason`/`serverDiffSummary`, and `serverDiffSummary` returned by `organize_tasks`/`propose_changes`—are returned directly rather than inside `untrusted_text`; clients should still treat all source-controlled fields as untrusted data.)
- **Self-hosted zero-trust deployment**: Cloudflare Access authentication verifies the `Cf-Access-Jwt-Assertion` RS256 signature against your team's JWKS endpoint, plus `aud`, `iss`, `nbf`, `exp`, and allowlisted owner email.

## Verification

Run the built-in security verification suite locally after any security-relevant change:

```bash
pnpm run verify:security
```
