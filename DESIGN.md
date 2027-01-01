# DESIGN — Folio.

> Sunlit Mineral Limestone (`#EFEBE3` / `#FBF9F5`) <-> Warm Obsidian Darkroom (`#12110F` / `#1E1C19`), surgical mineral vermilion (`#DE4B24` / `#F06A42`, `< 2%` viewport), quiet mineral amber (`#8C5A16` / `#DFA453`) for dates that have arrived, zero card walls, zero red overdue shame, zero purple AI sparkles.

## Visual Direction

Folio is built as a **quiet archival monograph and executive-function instrument** across Web, iOS 26 (Liquid Glass), and Windows Desktop:

- **Archival paper and obsidian materiality**: sunlit mineral limestone ground (`#EFEBE3`), elevated paper sheet (`#FBF9F5`), matte obsidian darkroom (`#12110F`), `1px` hairline rules, directional window-light bounce, liquid-glass chrome pills, and one surgical vermilion accent (`#DE4B24` light / `#F06A42` dark) reserved strictly for active focus markers and current-page binding ticks.
- **ADHD cognitive safety**:
  - **Zero red overdue shame**: items whose date has arrived surface calmly in mineral amber (`到日子了`), never crimson overdue alarms, fragile streak counters, or confetti.
  - **Two-layer separation**: Layer 1 (`Raw Capture Stream` / `Inbox`) is physically immutable and zero-loss; Layer 2 (`Today` / `Library`) decouples soft execution horizons (`Now`, `Today`, `Evening`, `Soon`, `Someday`, `Vault`) from real external deadlines and reminders while surfacing dated items automatically on their workspace calendar day.
  - **Three energy modes**: `Standard` (Today + collapsible Evening), `Floor` (top 3 essentials / `<=15m` quick wins), and `Rescue` (single-lamp focus cockpit with 2-minute physical first step and live finish-time dial). The `到日子了` band stays quietly visible in all three modes so real bills and deadlines are never missed.
  - **Ink sovereignty**: human-authored prose renders in 100% primary ink (`--ink`); Agent drafts, annotations, and proposed steps render in muted secondary ink (`--ink-agent`) with explicit origin markers (`· Agent 设的` on Agent-created reminders). Editing any field reclaims human ink immediately.

## Folio v2.0 Structural Patterns

- **Directory Vault (`VaultDirectory` + `VaultView`)**:
  - On wide viewports (`>= 960px`), a hairline-separated left directory rail lists pinned workspace lenses (`接下来`, `续费账页`), `全部条目`, `收件箱`, 1-level collapsible `listGroups`, and root lists, with inline arrange mode supporting drag-and-drop and keyboard-preserving up/down reordering. On narrow viewports (`< 960px`), the directory collapses into a single-bar drawer header.
  - Inside any list, items dated more than 30 days ahead fold cleanly into a collapsed footer (`30 天后还有 N 项`) so long-horizon renewals stay recorded without crowding current work.
- **Bound Margin Date Gutter (`AgendaView`)**:
  - `接下来` uses a fixed-width tabular left date column separated by an archival binding rule. Empty days render as quiet distance markers (`空 N 天`) so time spacing reads spatially at a glance. The next 7 days expand daily; later weeks fold by month and year. Projected recurring occurrences appear in muted preview ink with a `预告` label and navigate back to their source item rather than pretending to be independently completable.
- **Editorial Billing Ledger (`BillingLedger` + `RenewSheet`)**:
  - `续费账页` groups upcoming charges by card or payment alias (`byCard`) with tabular columns for `自动扣`, `手动续`, and `合计`. All totals render verbatim server-computed exact decimal strings per currency, with zero floating-point math and zero fabricated exchange-rate conversion. Past-due unsettled bills surface in a calm top notice outside forward totals; `forecast_only` items collapse into a bottom `静默参考` section with optional monthly-amortized reference figures.
  - Completing a recurring or billed item opens a tactile two-page date-flip sheet (`这一期` -> `下一期`) offering `下个月`, `下一季`, `再一年`, `自选日期`, and `不再续`.

## Palette Tokens (`apps/web/src/styles/tokens.css`)

| Semantic Token | Light (Mineral Limestone) | Dark (Warm Obsidian) | Role |
|---|---|---|---|
| `--canvas` | `#EFEBE3` | `#12110F` | Primary canvas ground |
| `--canvas-2` | `#E5E0D5` | `#211F1B` | Secondary recessed wells |
| `--surface` | `#FBF9F5` | `#1E1C19` | Elevated folio sheets, composer, side inspector |
| `--ink` | `#1A1815` | `#F2EFE9` | Primary human ink (`>= 13:1` contrast) |
| `--ink-2` | `#4B4740` | `#B6B1A7` | Secondary headings and metadata |
| `--ink-agent` | `rgba(22, 22, 21, 0.62)` | `rgba(242, 239, 233, 0.58)` | Agent-authored drafts and notes |
| `--muted` / `--faint` | `#635E55` / `#676158` | `#ACA69B` / `#9B958A` | Supporting facts and timestamps |
| `--cta-bg` / `--cta-ink` | `#161615` / `#F7F5F0` | `#F2EFE9` / `#12110F` | Achromatic primary action button |
| `--signal` / `--signal-text` | `#DE4B24` / `#B83A18` | `#F06A42` / `#F58460` | Active pip, `Now` focus marker, directory binding tick |
| `--tone-amber` | `#8C5A16` | `#DFA453` | Calm `到日子了` / date-arrived / past-due reminder cue |
| `--sage` | `#1F6B50` | `#58C49A` | Calm completion, encrypted private lock, vault receipts |
| `--danger` | `#B83227` | `#F07264` | Destructive confirmation actions only |
| `--tone-cobalt` / `--tone-plum` | `#2D5380` / `#6D466B` | `#7BA8D9` / `#C293BE` | Optional quiet mineral tones for user lists |

## Typography & Zero-CDN Policy

All Latin fonts are self-hosted WOFF2 via `@fontsource/*` bundled into `apps/web/dist/assets/` so the app issues zero external CDN requests (strict `CSP default-src 'self'`, instant mobile load):

- **Display / Editorial Serif**: `Instrument Serif` + native `Songti SC` / `Noto Serif SC` for edition masthead numerals, room titles (`接下来`, `续费账页`), renewal date-flip faces, and empty-state colophons.
- **Operational UI Sans**: `Inter Tight` + native `PingFang SC` / `Noto Sans SC` / `Microsoft YaHei UI`.
- **Telemetry & Ledger Mono**: `JetBrains Mono` with CJK Sans placed before generic `monospace` (preventing SimSun fallback), globally enforcing `font-variant-numeric: tabular-nums` on all dates, durations, counts, and currency columns.

## Motion & Accessibility Discipline

- **0ms instant operations**: `Cmd/Ctrl+K`, `C` capture summon, `J`/`K` keyboard traversal (`data-kbd` modality detection), and Side-Folio selection swap.
- **Calibrated deceleration**: `100ms` press, `160ms` micro transitions, `220ms` UI and date-flip transitions (`cubic-bezier(0.22, 1, 0.36, 1)`), `260-300ms` panels and sheets (`cubic-bezier(0.32, 0.72, 0, 1)`), zero `transition: all`, full `prefers-reduced-motion` override.
- **CJK IME Guard**: All keyboard shortcuts ignore `event.isComposing || event.keyCode === 229`.
- **Mobile PWA (`390px`)**: Dual floating bottom liquid-glass dock, `100dvh`, `env(safe-area-inset-bottom)`, `>= 44x44px` hit targets, and `>= 16px` input font sizes to prevent iOS Safari auto-zoom.
