#!/usr/bin/env node
/**
 * Seeds a realistic, high-taste bilingual (CJK + EN) ADHD + Hoarder + Cloud Agent workspace
 * for local exploration & Playwright visual verification.
 */
import { join } from 'node:path';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import {
  authenticateBearerToken,
  createCapabilityToken,
  FolioEngine,
  OWNER_PRINCIPAL,
  randomHex,
  runMigrations,
} from '../packages/core/dist/index.js';
import { NodeSqliteAdapter } from '../packages/core/dist/db/node-sqlite.js';
import { LocalFsArchiveAdapter } from '../packages/core/dist/archive/local-fs.js';

const dataDir = process.env.FOLIO_DATA_DIR || join(process.cwd(), '.folio-data');
mkdirSync(dataDir, { recursive: true });

const keysPath = join(dataDir, '.local-keys.json');
let stored = {};
if (existsSync(keysPath)) {
  try {
    stored = JSON.parse(readFileSync(keysPath, 'utf8'));
  } catch {
    stored = {};
  }
}
const keys = {
  pepper: process.env.FOLIO_TOKEN_PEPPER || stored.pepper || randomHex(32),
  encryptionKey: process.env.FOLIO_ENCRYPTION_KEY || stored.encryptionKey || randomHex(32),
  sessionSecret: process.env.FOLIO_SESSION_SECRET || stored.sessionSecret || randomHex(32),
};
const needsWrite =
  (!process.env.FOLIO_TOKEN_PEPPER && !stored.pepper) ||
  (!process.env.FOLIO_ENCRYPTION_KEY && !stored.encryptionKey) ||
  (!process.env.FOLIO_SESSION_SECRET && !stored.sessionSecret);
if (needsWrite) {
  writeFileSync(
    keysPath,
    JSON.stringify(
      {
        pepper: stored.pepper || (process.env.FOLIO_TOKEN_PEPPER ? undefined : keys.pepper),
        encryptionKey: stored.encryptionKey || (process.env.FOLIO_ENCRYPTION_KEY ? undefined : keys.encryptionKey),
        sessionSecret: stored.sessionSecret || (process.env.FOLIO_SESSION_SECRET ? undefined : keys.sessionSecret),
      },
      null,
      2
    ),
    { mode: 0o600 }
  );
}

const db = new NodeSqliteAdapter(join(dataDir, 'folio.db'));
await runMigrations(db);
const archive = new LocalFsArchiveAdapter(join(dataDir, 'archive'));
const engine = new FolioEngine({ db, archive, encryptionKey: keys.encryptionKey });

try {
  // Check if already seeded
  const existing = await engine.listCaptures(OWNER_PRINCIPAL, { limit: 1 });
  if (existing.length > 0) {
    console.log(JSON.stringify({ ok: true, skipped: true, reason: 'Workspace already has captures' }));
    process.exit(0);
  }

  // 1. Issue realistic scoped tokens (one Cloud Secretary, one iOS Voice Blind Capture)
  const cloudSec = await createCapabilityToken(db, keys.pepper, {
    name: 'Cloud Secretary (AI Assistant)',
    kind: 'agt',
    scopes: [
      'capture:append',
      'capture:read',
      'inbox:read',
      'tasks:read',
      'tasks:create',
      'tasks:annotate',
      'tasks:organize',
      'proposals:create',
      'proposals:read',
      'runs:rollback',
    ],
    dailyWriteLimit: 300,
    minuteWriteLimit: 30,
    ttlDays: 90,
  });

  await createCapabilityToken(db, keys.pepper, {
    name: 'iPhone Action Button ASR',
    kind: 'cap',
    scopes: ['capture:append'],
    dailyWriteLimit: 200,
    minuteWriteLimit: 20,
    ttlDays: 180,
  });

  const agent = await authenticateBearerToken(db, keys.pepper, cloudSec.plaintextToken, { surface: 'mcp' });

  // 2. Owner drops a messy bilingual voice ASR brain-dump -> Cloud Agent triages with provenance
  const cap1 = await engine.appendCapture(OWNER_PRINCIPAL, {
    rawText:
      '刚洗完澡脑子里突然冒出来几件事，怕忘了赶紧语音说一下：第一是把 Cloudflare Access 给 todo 站点挂上，邮箱用 owner@example.com，但是 /mcp 和 /api/v1 要留 Bypass 或者走 Service Token；第二是微软 To Do 2027 年退场前得抽空把旧清单全量导出来；第三是顺便记一下我想找一把按键安静一点的客制化机械键盘，不急着买，先放灵感库就行。',
    kind: 'voice',
    sourceChannel: 'asr_polish',
    sourceContext: 'to-do architecture & deployment',
  });

  const triaged = await engine.triageCapture(agent, {
    captureId: cap1.capture.id,
    reason: '将晚间语音倾倒拆解为 2 条可执行任务与 1 条零压灵感，保留原话引用',
    items: [
      {
        kind: 'task',
        title: '配置 Cloudflare Access 保护 Folio Web 端并验证 /mcp 通道',
        horizon: 'now',
        listSlug: 'deploy',
        firstStep: '打开 Cloudflare Zero Trust 核对 Access 应用域名与 /mcp Bypass 策略',
        aiSummary: '涉及双层安全边界：浏览器走 CF Access 邮箱验证，云端 Agent 与 iOS 快捷指令走细粒度 Bearer 能力令牌。',
        energyLevel: 'medium',
        effortMin: 20,
        sourceQuote: '把 Cloudflare Access 给 todo 站点挂上，邮箱用 owner@example.com，但是 /mcp 和 /api/v1 要留 Bypass',
        aiTags: ['cloudflare', 'access', 'security'],
        steps: [
          { title: '创建 Cloudflare Access Self-Hosted 应用并绑定允许邮箱', isStarter: true, effortMin: 5 },
          { title: '为 /mcp 与 /api/v1/captures 配置独立令牌通行规则', effortMin: 10 },
          { title: '手机 Safari 实测登录态与 PWA 添加主屏', effortMin: 5 },
        ],
      },
      {
        kind: 'task',
        title: '执行微软 To Do 全量只读无损导出并核对清单归组',
        horizon: 'today',
        listSlug: 'inbox',
        firstStep: '在微软 To Do 中先给「我的一天」条目顺手加一个标记，再运行 migrate-mstodo.mjs export',
        aiSummary: 'Graph v1.0 不暴露 My Day 和侧栏分组，导出前做 30 秒标记可避免上下文流失。',
        energyLevel: 'low',
        effortMin: 15,
        sourceQuote: '微软 To Do 2027 年退场前得抽空把旧清单全量导出来',
        aiTags: ['migration', 'mstodo'],
      },
      {
        kind: 'idea',
        title: '挑一把声音低沉安静的客制化机械键盘',
        horizon: 'vault',
        listSlug: 'concepts',
        stance: 'tentative',
        confidence: 0.92,
        sourceQuote: '我想找一把按键安静一点的客制化机械键盘，不急着买，先放灵感库就行',
        aiTags: ['wishlist', 'hardware'],
      },
    ],
  });

  // 3. Owner creates a human-authored Today task + Evening task + Private AES-256-GCM encrypted item
  const humanTask = await engine.createItem(OWNER_PRINCIPAL, {
    kind: 'task',
    title: '给手机快捷指令配上盲投 Token，测试锁屏语音 2 秒录入',
    horizon: 'today',
    listSlug: 'ai',
    firstStep: '在 Security 页点「iOS 快捷指令盲投」签发一枚 cap 令牌',
    energyLevel: 'low',
    effortMin: 10,
    tags: ['ios', 'capture'],
  });

  await engine.createItem(OWNER_PRINCIPAL, {
    kind: 'task',
    title: '核对 Cloudflare R2 加密归档快照与离线解密校验',
    horizon: 'evening',
    listSlug: 'deploy',
    firstStep: '点击 Security 页「立即生成加密快照」并核对 SHA-256',
    energyLevel: 'medium',
    effortMin: 15,
    tags: ['r2', 'backup'],
  });

  await engine.createItem(OWNER_PRINCIPAL, {
    kind: 'reference',
    title: '个人体检复查提醒与医保报销单号备忘',
    bodyMd: '此条存放在 Private Vault 中，静态落盘为 AES-256-GCM 密文，所有 Agent Token 不可见、不可搜。',
    horizon: 'vault',
    listSlug: 'private',
    visibility: 'private',
    tags: ['health', 'private'],
  });

  await engine.createItem(OWNER_PRINCIPAL, {
    kind: 'reference',
    title: 'Awwwards 排版笔记：twks 上标计数、No Art 四角套准线与 Cipher 点阵档案室',
    bodyMd: '极简纸墨界面靠对齐、留白、1px 细线与 <5% 朱砂印泥点缀撑起层次，不用卡片墙和紫色 AI 星芒。',
    horizon: 'vault',
    listSlug: 'reading',
    tags: ['design', 'awwwards'],
  });

  // 4. Cloud Agent submits a Tier-2 Proposal (modifying a human-authored title!) -> automatically gated!
  await engine.updateItem(agent, humanTask.id, {
    title: '配置 iOS Action Button 快捷指令（盲投 Token + 2 秒离线容错）',
    ifMatchEtag: humanTask.etag,
    reason: '让标题更明确体现 Action Button 与盲投权限边界',
  });

  // 5. Leave 1 fresh unprocessed voice capture in Inbox so user sees the Staging Strip live
  await engine.appendCapture(OWNER_PRINCIPAL, {
    rawText: '对了，明天记得顺手查一下 WOFF2 字体子集化方案能不能也复用到这里，顺便看看下周牙医预约时间。',
    kind: 'voice',
    sourceChannel: 'ios_shortcut',
  });

  // 6. Export one encrypted backup snapshot so Security view shows real archive proof
  const backup = await engine.exportEncryptedBackup(OWNER_PRINCIPAL);

  console.log(
    JSON.stringify(
      {
        ok: true,
        seeded: true,
        triagedRunId: triaged.runId,
        backupKey: backup.archiveKey,
      },
      null,
      2
    )
  );
} finally {
  await db.close();
}
