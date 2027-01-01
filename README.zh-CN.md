<p align="center">
  <img src="apps/web/public/icon-512.png" width="76" height="76" alt="Folio 图标" />
</p>

<h1 align="center">Folio.</h1>

<p align="center">
  零丢失原文保险库、ADHD 友好低焦虑专注账本、受控 AI Agent 协作工作区。<br />
  一套 TypeScript 核心同时运行在本地 Node 24 与 Cloudflare Workers，配套原生 Windows、iOS 26、CLI、MCP 与 Telegram 终端。
</p>

<p align="center">
  <a href="./README.md">English</a> | <strong>简体中文</strong>
</p>

<p align="center">
  <a href="./LICENSE"><img src="https://img.shields.io/badge/license-GPL--3.0--only-191816.svg" alt="License: GPL-3.0-only" /></a>
  <img src="https://img.shields.io/badge/runtime-Node%2024%20%7C%20Cloudflare%20Workers-2B5E4B.svg" alt="Runtime: Node 24 | Cloudflare Workers" />
  <img src="https://img.shields.io/badge/MCP-15%20scoped%20tools-B83B28.svg" alt="MCP: 15 scoped tools" />
</p>

---

![Folio 桌面端浅色（档案纸）](./docs/images/folio-desktop-light.png)

<details>
<summary>深色暗房主题（Studio Graphite）与移动端 PWA</summary>

![Folio 桌面端深色（石墨暗房）](./docs/images/folio-desktop-dark.png)

<p align="center">
  <img src="./docs/images/folio-mobile-light.png" width="340" alt="Folio 移动端 PWA 浅色" />
</p>

</details>

## 设计理念

大多数待办工具把两件互相冲突的事硬塞进同一张列表：既要毫无心理负担地接住所有零碎念头，又要让眼前的执行清单足够安静。Folio 把这两层物理隔离，并为 AI Agent 划出清晰的权限与回滚边界。

- **零丢失原文保险库**：所有原始语音转写与随手记录写入 `raw_captures`，由 SQLite `BEFORE UPDATE` / `BEFORE DELETE` 触发器物理锁死正文、时间戳、哈希和可见性，只允许推进分拣状态与归档键。每条记录分配递增回执号 `#001`、SHA-256 摘要，并原子写入一次性的归档凭证（`captures/YYYY/MM/<id>.json`）。挪动条目视野时保留原始 `created_at`，真实记录停留天数。
- **ADHD 友好低焦虑专注账本与自动浮现日期**：没有红色逾期羞辱、没有连胜火焰、没有惩罚音效。软视野（`此刻 Now`、`今日 Today`、`今晚 Evening`、`近期 Soon`、`以后 Someday`、`资料库 Vault`）与外部截止日和提醒（`hardDeadlineAt` / `remindAt`）严格分离，到日期自动按工作区自然日浮现。支持「接下来」时间轴日程、逐条加密的精确小数「续费账页」与一键续期、一层目录分组（`List Groups`），以及 `标准 Standard`、`低耗保底 Floor`、`救急单任务 Rescue` 三种视图。
- **四层提醒与作息简报**：单条提醒支持关闭、`静默`（仅进通知中心）、`提醒` 与 `闹钟`（iOS 26 原生 `AlarmKit` 与 Telegram 跟进），支持自定义工作区开盘/晚间时间与可选的早晚简报。
- **Granola 墨色主权**：用户亲手写下的文字始终以 100% 主墨色呈现；Agent 起草的摘要、建议步骤与旁注使用 58% 次级墨色并带 `2px` 页边标记。只要用户修改其中任意一个字，立刻接管为 100% 主墨色。
- **可审计、可回滚的 Agent 治理**：Agent 仅持有细粒度前缀能力令牌（支持 `read_only`、`propose_only`、`direct_safe` 以及面向个人受信任管家的可选 `direct_full` 全权直写），所有写操作受 `If-Match` / `ETag` 乐观并发保护，所有批次支持无冲突 `rollback_run` 一键回滚，私密分区（`ai_hidden`）与独立账单权限始终严格隔离，并配有全局写入急停开关。

视觉规范见 [DESIGN.md](./DESIGN.md)，安全模型与威胁分析见 [ARCHITECTURE.md](./ARCHITECTURE.md)。

## 七端覆盖，同一套核心

| 端与形态 | 目录 | 实现与能力 |
|---|---|---|
| **Web 与移动端 PWA** | `apps/web` | React 19 + Vite，零外部 CDN 请求（自托管 `@fontsource/*` WOFF2 字体），严格 CSP，本地离线收件箱，SSE/WebSocket 实时同步，中文输入法安全快捷键，移动端双浮动胶囊栏。 |
| **本地 Node 24 服务** | `apps/api` (`entry-node.ts`) | 内置 `node:sqlite`（WAL）与本地文件归档（可选 S3/R2 SigV4 异地同步），单进程同时提供 REST `/api/v1/*`、无状态 `/mcp`、SSE `/api/v1/events` 与 Web/PWA 静态页面。 |
| **Cloudflare Workers 边缘部署** | `apps/api` (`entry-cf.ts`) | 与 Node 端 100% 共用领域核心，接入 D1 SQLite、R2（`ARCHIVE` 归档与 `RELEASES` 发布桶）、可休眠 WebSocket Durable Object（`WorkspaceSyncDO`，负责实时推送与到期提醒闹钟）以及每日定时加密备份。 |
| **原生 iOS 26 客户端** | `apps/ios` | SwiftUI Liquid Glass 界面，支持扫码配对、Face ID 私密保险库解锁、iOS 26 原生 `AlarmKit` 系统闹钟（10 分钟贪睡与灵动岛倒计时）、无倒计时「钉上灵动岛」与专注实时活动、桌面与控制中心小组件（`FolioWidget`）、系统分享扩展（`FolioShare`）、分级本地通知与早晚简报、离线队列以及断点续传更新器。零第三方 Swift 依赖。 |
| **原生 Windows 11 桌面端** | `apps/desktop` | Rust + Tauri v2 系统托盘常驻伴侣，支持置顶可折叠「今日浮窗」（`/?mini=1`）、全局快速捕获热键（默认 `Alt+Space`）、离线捕获队列、Windows 凭据管理器存放设备令牌、DWM Mica/Acrylic 背景以及本地鉴权 WebView2 桥接。 |
| **命令行工具（`td` / `folio`）** | `apps/cli` | 支持 stdin 管道接入语音 ASR 文本、管道模式下自动输出 JSON（`--json` / `--md`）、中文双字优先模糊召回、语义退出码（`0..6`）、令牌与加密备份管理以及 `td mcp` stdio 启动入口。 |
| **Telegram Bot** | `apps/api/src/telegram.ts` | 支持 Webhook 双向收件（文本、图片、语音、文件，单附件上限 15 MiB）与内联分拣按钮，承担分级提醒/闹钟跟进与幂等早晚简报（含一键顺延明日）；私密与 `ai_hidden` 条目强制脱敏，绝不泄漏标题或条目 ID。 |

## AI Agent 接入（15 个 MCP 工具 + 2 项资源 + Skill）

`@folio/mcp` 同时提供无状态 **Streamable HTTP**（`POST /mcp`）与本地 **stdio**（`pnpm mcp` / `td mcp`）两种传输方式。每次请求按令牌权限动态过滤 `tools/list`，条目正文/标题/备注/步骤与原文捕获的 `rawText`/`sourceContext` 均隔离在 `untrusted_text` 字段并附带 `_notice` 提示注入警示（分组名称/描述、`tags`、`aiTags`、`knownTags`、捕获 `sourceChannel`/`sourceUri`、`list_proposals` 返回的 `operations`/`agentReason`/`serverDiffSummary` 以及 `organize_tasks`/`propose_changes` 返回的 `serverDiffSummary` 等结构与辅助字段直接返回，Agent 仍应按不可信数据处理）；`/mcp` 拒绝浏览器 `Origin` 头、拒绝人类 PAT，且不暴露任何外发网络工具。

| 序号 | 工具名 | 所需权限 | 用途 |
|---|---|---|---|
| 1 | `whoami_and_limits` | 任意有效令牌 | 查看当前身份、权限列表、`writeMode`、`allowedLists`、读写配额及全局急停开关状态。 |
| 2 | `capture_append` | `capture:append` | 向不可变 `raw_captures` 追加原文或语音捕获记录并写入归档凭证。 |
| 3 | `get_context_snapshot` | `tasks:read` 或 `inbox:read` | 获取活跃分组、已有标签、`todayCapacityLimit`、今日/今晚列表、未分拣原文及待审提案数量（`pendingProposalsCount`）。 |
| 4 | `query_items` | `tasks:read`、`vault:read` 或 `capture:read` | 按视野/分组/状态筛选条目，或执行中文双字优先 + 模糊时间召回搜索。 |
| 5 | `query_agenda` | `tasks:read` 或 `vault:read` | 按工作区自然日查询未来到期、逾期及周期预告日程。 |
| 6 | `get_billing_summary` | `billing:read` | 按付款方式与币种输出精确小数续费汇总（支持 30/90 天窗口）。 |
| 7 | `get_item_detail` | `tasks:read`、`inbox:read` 或 `vault:read` | 获取条目完整详情、当前 `etag`、子步骤、旁注、附件元数据及来源原文回执。 |
| 8 | `triage_capture` | `capture:read`, `tasks:create` | 将一条原始捕获无损拆分为 `task`、`idea`、`reference` 或 `waiting_for`，并附带原话 `sourceQuote`。 |
| 9 | `annotate_items` | `tasks:annotate` | 非破坏性补充 `firstStep`、`aiSummary`、`energyLevel`、`effortMin`、`aiTags`、备注或建议步骤。 |
| 10 | `organize_tasks` | `tasks:organize`（或 `tasks:complete`） | 单条或批量调整视野/分组/标签/提醒并共享同一 `runId`（受 ETag 保护，非 `direct_full` 时改动受保护字段自动转提案）。 |
| 11 | `manage_lists` | `lists:manage` | 管理清单与一层分组（新建、重命名、排序、解散、归档、恢复或合并），保护 `inbox` 与 `private`。 |
| 12 | `archive_items` | `tasks:archive` | 软归档或标记为无愧疚放弃 `wont_do` 并记录原因（绝不硬删除）。 |
| 13 | `propose_changes` | `proposals:create` 或 `tasks:organize` | 提交涉及人类原文或硬截止时间的二级变更提案，由服务端生成确定性差异供确认。 |
| 14 | `list_proposals` | `proposals:read` | 查看待审、已批准、已拒绝或冲突的变更提案。 |
| 15 | `rollback_run` | `runs:rollback` | 按 `runId` 执行冲突安全回滚，逐字段校验避免覆盖更新的人类修改。 |

**MCP 资源与 Agent Skill**

- `skill://folio-triage/SKILL.md`：随仓提供 [`skills/folio-triage/SKILL.md`](./skills/folio-triage/SKILL.md)，配套 [`adhd-triage-rules.md`](./skills/folio-triage/references/adhd-triage-rules.md) 与 [`safety-invariants.md`](./skills/folio-triage/references/safety-invariants.md)。
- `folio://views/today`：实时今日与今晚专注视图（需 `tasks:read` 或 `inbox:read`）。

**接入步骤**

1. 在网页 **安全** 页或运行 `pnpm cli -- tokens create "云端助手" --kind agt` 签发受控令牌（`td_agt_live_...`）。
2. **远程 Streamable HTTP**：
   - 地址：`https://<你的域名>/mcp`（本地为 `http://127.0.0.1:8787/mcp`）
   - 请求头：`Authorization: Bearer <td_agt_live_...>`
3. **本地 stdio**：
   ```bash
   FOLIO_AGENT_TOKEN=<td_agt_live_...> pnpm mcp
   # 或通过文件注入（避免命令行参数暴露令牌）：
   FOLIO_AGENT_TOKEN_FILE=/path/to/token pnpm mcp
   ```

## 安全与加密模型

- **逐条 AES-256-GCM 静态加密**：凡标记为 `visibility = 'private'` 或位于 `ai_hidden` 分组（如 `private`）的条目、原文捕获和二进制附件，均以 `AES-256-GCM` + `HKDF-SHA256` + 逐条随机 96 位 IV + AAD 绑定（`entity:id`）落盘；私密二进制附件使用 `FLB1` 密文信封封装，且不进入明文 FTS5 索引。
- **结构化加密快照备份**：`POST /api/v1/backups/export` 与 Workers 每日定时任务将工作区结构化记录（条目、分组、原文捕获、子步骤、提案、运行记录以及附件元数据/摘要/`storageKey` 引用）打包为 AES-256-GCM + SHA-256 的 `EncryptedBackupEnvelope`。附件原始二进制仍存于本地归档目录或 R2 存储桶，如需完整恢复附件原件请同步备份归档存储。
- **Cloudflare Zero Trust Access 密码学校验**：浏览器会话通过 `https://<team-domain>/cdn-cgi/access/certs` 校验 `Cf-Access-Jwt-Assertion` 的 RS256 签名，同时校验 `aud`、`iss`、`nbf`、`exp` 与允许邮箱；伪造 `Cf-Access-Authenticated-User-Email` 请求头直接拒绝（`401`）。
- **前缀能力令牌**：格式为 `td_<kind>_live_<keyId>_<secret><crc32>`（`pat` 个人设备、`agt` 助手、`cap` 盲投只写、`ro` 只读），数据库仅存 `HMAC-SHA256(pepper, token)`，常量时间比对，支持每分钟/每日写配额、`allowedLists` 白名单、独立 `writeMode` 与一键吊销。

## 自托管部署指南

### 方式一：本地 Node 24 快速启动

环境要求：**Node.js 24+**（使用内置 `node:sqlite`）与 **pnpm 10+**。

```bash
pnpm install
pnpm run build
pnpm test
pnpm run verify:security

# 启动统一 API + Remote MCP (/mcp) + SSE + Web/PWA（默认 http://127.0.0.1:8787）
pnpm start
```

如需在独立目录体验双语演示数据（不改动真实 `.folio-data/`）：

```bash
FOLIO_DATA_DIR=./.folio-demo pnpm run seed:demo
FOLIO_DATA_DIR=./.folio-demo pnpm start
```

复制 `.env.example` 为 `.env` 可配置登录口令（`FOLIO_OWNER_PASSPHRASE`）、公网地址（`FOLIO_PUBLIC_URL`）、R2 同步或 Telegram Bot 参数。监听非本机回环地址时必须设置登录口令或 Cloudflare Access，否则默认 fail-closed 拒绝未鉴权请求（`401`）。

### 方式二：Cloudflare Workers + D1 + R2 + Durable Objects

1. 复制配置模板（真实 `wrangler.toml` 已加入 `.gitignore`）：
   ```bash
   cp wrangler.toml.example wrangler.toml
   ```
2. 创建 Cloudflare 资源：
   ```bash
   npx wrangler d1 create folio-db
   npx wrangler r2 bucket create folio-archive
   npx wrangler r2 bucket create folio-releases
   ```
3. 编辑 `wrangler.toml`：
   - 修改 `routes` 自定义域名与 `FOLIO_PUBLIC_URL`。
   - 填入上一步生成的 D1 `database_id`。
   - 填入你的 Cloudflare Zero Trust Access 配置：`FOLIO_CF_ACCESS_EMAILS`、`FOLIO_CF_ACCESS_TEAM_DOMAIN` 与 `FOLIO_CF_ACCESS_AUD`。
4. 写入生产密钥（切勿提交进仓库）：
   ```bash
   npx wrangler secret put FOLIO_TOKEN_PEPPER      # 32 字节十六进制随机串
   npx wrangler secret put FOLIO_ENCRYPTION_KEY    # 32 字节十六进制主密钥
   npx wrangler secret put FOLIO_SESSION_SECRET    # 32 字节十六进制会话密钥
   # 可选：
   npx wrangler secret put FOLIO_OWNER_PASSPHRASE
   npx wrangler secret put TELEGRAM_BOT_TOKEN
   npx wrangler secret put TELEGRAM_CHAT_ID
   npx wrangler secret put TELEGRAM_WEBHOOK_SECRET
   ```
5. 构建前端并部署：
   ```bash
   pnpm run build
   npx wrangler deploy
   ```
6. **Cloudflare Zero Trust Access 建议策略**：
   - 为 `https://folio.example.com` 主应用配置本人邮箱的 **Allow** 策略保护网页端。
   - 为 `/mcp` 与 `/api/v1/*` 配置 **Bypass**（或叠一层 Cloudflare Access Service Token），让原生 iOS/Windows 客户端、MCP Agent、iOS 快捷指令和 Telegram Webhook 通过 Folio 自身的能力令牌与 Webhook 密钥鉴权（任何无有效凭据的请求均会 fail-closed）。

### 可选：原生客户端构建与私有更新通道

- **Windows 桌面端**：先执行 `pnpm --filter @folio/web build`，再在 `apps/desktop` 中运行 `cargo tauri build`，或直接从 GitHub Releases 下载 NSIS 安装包。若自建 R2 私有自更新通道，可在编译时设置 `FOLIO_DEFAULT_SERVER`、`FOLIO_BUNDLE_ID` 与 `FOLIO_UPDATE_PUBKEY`（Base64 Ed25519 SPKI 公钥），并配合 `scripts/Publish-FolioRelease.ps1` 发布双签清单。
- **iOS 26 客户端**：在 macOS 安装 Xcode 与 XcodeGen 后运行 `bash apps/ios/scripts/build-ipa.sh` 构建未签名 IPA，或从 GitHub Releases 下载后用自选签名工具（AltStore、SideStore、TrollStore 或 Xcode）安装。如需自建私有更新源，可在 `apps/ios/project.yml` 构建参数中传入 `FOLIO_UPDATE_PUBKEY`。

## CLI（`td`）常用示例

```bash
# 通过 stdin 管道将语音转写文本写入不可变 raw_captures
echo "明早核对 Cloudflare R2 备份脚本，顺便找一把安静的机械键盘" | pnpm cli -- capture --voice --stdin

# 获取完整工作区快照（管道下自动输出 JSON，--md 输出 Markdown）
pnpm cli -- snapshot --md

# 中文双字优先 + 模糊时间召回
pnpm cli -- query --q "上个月 机械键盘"

# 为 iOS 快捷指令签发只写不读的盲投令牌
pnpm cli -- tokens create "iPhone Action Button" --kind cap --scopes capture:append

# 生成全量 AES-256-GCM 加密备份快照
pnpm cli -- backup --encrypt
```

## 从 Microsoft To Do 迁移

Microsoft To Do 计划于 2027 年 6 月 30 日退场。`scripts/migrate-mstodo.mjs` 基于 Microsoft Graph v1.0（仅需只读 `Tasks.Read` 权限）导出并导入 Folio，保留原始 `createdDateTime`（停留天数不失真）、子步骤（结构化条目内最多 30 条）、关联链接与完整原始 JSON 归档（未映射的自定义清单默认导入 `inbox`，原清单信息保存在原始 JSON 归档中；若 Graph 对单条任务的 `checklistItems` 或 `linkedResources` 子请求失败，脚本会降级为空数组继续导出，停用旧账号前请先核对导出的 JSON）：

```bash
# 第一步：通过 Microsoft Graph v1.0 只读导出
MS_GRAPH_TOKEN=<token> node scripts/migrate-mstodo.mjs export --out ./mstodo-export.json

# 第二步：导入 Folio（同步加载 .env，确保与 pnpm start 使用同一工作区和密钥）
node --env-file-if-exists=.env scripts/migrate-mstodo.mjs import --in ./mstodo-export.json
```

提示：Microsoft Graph v1.0 不提供「我的一天」与侧栏清单文件夹元数据；导出前可先为「我的一天」条目顺手加一个标记，导入后即可快速归入「今日」。

## 许可证与分发说明

本项目采用 **GNU General Public License v3.0 only（`GPL-3.0-only`）** 开源，详见 [`LICENSE`](./LICENSE) 与 [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md)（包含内置字体的 SIL OFL-1.1 声明）。

- **未签名安装包说明**：GitHub Releases 发布的 Windows NSIS 安装包不含 Authenticode 商业代码签名（Windows SmartScreen 可能提示未知发布者，请先核对 `SHA256SUMS.txt`）；iOS `.ipa` 刻意保持未签名状态，供用户使用自有签名工具侧载安装。
