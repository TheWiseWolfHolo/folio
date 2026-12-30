# DESIGN — Folio.

> Archival Paper & Ink (`#F3F1EC` / `#FAF9F6`) ↔ Warm Studio Graphite (`#131210` / `#1A1917`), surgical mineral lacquer vermilion (`#B83B28` / `#DC5B46`, `< 5%` viewport), zero card walls, zero red overdue shame, zero purple AI sparkles.

## Visual Direction

Folio is built as a **quiet archival monograph and executive-function instrument**, combining:
- **Archival Monograph materiality**: warm cotton paper ground (`#F3F1EC`), elevated sheet (`#FAF9F6`), smoked obsidian darkroom (`#131210`), `1px` rgba hairlines, subconscious inline SVG `feTurbulence` paper grain, and surgical lacquer vermilion (`#B83B28` / `#DC5B46`) strictly below 5% viewport coverage.
- **Awwwards editorial & spatial craft**: 4-corner proof-sheet registration ticks (`No Art`), top hairline Folio Ruler with superscript tabular counts (`twks`, `Signal-A`), single-lamp row hover spotlight, whisper `20px` archival dot-grid substrate shift when entering Vault/Inbox (`Cipher`), and quiet colophon empty states with cropped 4%-opacity edition numerals (`Creative Reference Library`).
- **ADHD cognitive safety** (aligned with `Things 3`, `Sunsama`, `Granola`, `Linear`):
  - **Zero red overdue shame**, zero fragile streak flames, zero confetti or failure sounds.
  - **Two-layer separation**: Layer 1 (`Raw Capture Stream` / `Vault`) is physically immutable and zero-loss to satisfy hoarder/fear-of-forgetting anxiety; Layer 2 (`Focus`) stays strictly calm with soft horizons (`Now`, `Today`, `Evening`, `Soon`, `Someday`, `Vault`) decoupled from real external hard deadlines.
  - **Three energy modes**: `Standard` (Today + collapsible This Evening), `Floor` (top 3 essentials / low-friction quick wins), and `Rescue` (single-lamp 1-task cockpit with 2-minute physical first step and live finish-time countdown timer).
  - **Granola Ink Sovereignty**: human text renders in 100% primary ink; Agent-authored drafts, summaries, and proposed steps render in 58% secondary ink with a quiet `2px` margin mark — editing any word claims 100% human ink immediately.

## Palette Tokens (`apps/web/src/styles/tokens.css`)

| Semantic Token | Light (Archival Paper) | Dark (Studio Graphite) | Role |
|---|---|---|---|
| `--bg` | `#F3F1EC` | `#131210` | Primary canvas ground |
| `--surface` | `#FAF9F6` | `#1A1917` | Folio sheets, composer, side inspector |
| `--recess` | `#EAE7E0` | `#24221F` | Segmented tracks, citation chips |
| `--ink` | `#191816` | `#EFECE6` | Primary human ink (`>= 13:1` contrast) |
| `--ink-agent` | `rgba(25,24,22,0.58)` | `rgba(239,236,230,0.58)` | Agent-authored drafts & sidecar notes |
| `--accent` | `#B83B28` | `#DC5B46` | Active view pip, `Now` focus marker, Agent margin pen |
| `--pine` | `#2B5E4B` | `#56B490` | Calm completion, encrypted private lock, vault receipts |
| `--focus-ring` | `#2B6D94` | `#74B6DC` | Separate cool slate-blue `:focus-visible` ring |

## Typography & Zero-CDN Policy

All Latin fonts are **self-hosted WOFF2** via `@fontsource/*` bundled into `apps/web/dist/assets/` so the app issues **zero external CDN requests** (strict `CSP default-src 'self'`, instant mobile load without proxy):
- **Display / Editorial Serif**: `Instrument Serif` + native `Noto Serif SC` / `Songti SC` — used strictly for edition dates, empty-state colophons, and Side-Folio titles; never for dense task controls.
- **Operational UI Sans**: `Inter Tight` (OpenType `"cv01", "ss03"`) + native `PingFang SC` / `Noto Sans SC` / `Microsoft YaHei UI`.
- **Telemetry & Code Mono**: `JetBrains Mono` with CJK Sans placed *before* generic `monospace` (preventing SimSun fallback), globally enforcing `font-variant-numeric: tabular-nums`.

## Motion & Accessibility Discipline

- **0ms instant operations**: `Cmd/Ctrl+K`, `C` capture summon, `J`/`K` keyboard traversal (via `data-kbd` modality detection), and Side-Folio swap during keyboard navigation.
- **Calibrated deceleration**: `110ms` press (`scale(0.92–0.97)`), `160–220ms cubic-bezier(0.23, 1, 0.32, 1)` UI transitions, `360ms cubic-bezier(0.32, 0.72, 0, 1)` mobile spring sheet, zero `transition: all`, full `prefers-reduced-motion` override (including explicit `::view-transition-group(*)` override).
- **CJK IME Guard**: All keyboard shortcuts ignore `event.isComposing || event.keyCode === 229`.
- **Mobile PWA (`390px`)**: Craft-style dual floating bottom capsules, `100dvh`, `env(safe-area-inset-bottom)`, `>= 44×44px` hitboxes via invisible `::before` expansion, and `>= 16px` input font sizes to prevent iOS Safari auto-zoom.
