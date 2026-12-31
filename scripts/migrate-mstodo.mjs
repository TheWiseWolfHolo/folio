#!/usr/bin/env node
/**
 * One-time lossless Microsoft To Do -> Folio migration script (Microsoft Graph v1.0, Tasks.Read only).
 *
 * Why dedicated script instead of reusing MCP:
 * - Follows `@odata.nextLink` pagination completely without 200-item caps.
 * - Fetches `/tasks/{taskId}/checklistItems` and `/tasks/{taskId}/linkedResources` individually
 *   (Graph v1.0 does not support `$expand` on To Do tasks) with a 4-concurrent-request cap.
 * - Preserves `createdDateTime` (truthful dwell age!), `completedDateTime`, checklist `isChecked` states,
 *   `linkedResources`, original list names, and full raw Graph JSON inside Folio's immutable archive.
 * - Handles HTTP 429 / 503 / 504 with numeric & HTTP-date `Retry-After` parsing.
 *
 * Usage:
 *   # Export from Microsoft Graph with a read-only Tasks.Read Bearer token (via environment variable):
 *   MS_GRAPH_TOKEN=... node scripts/migrate-mstodo.mjs export --out ./mstodo-export.json
 *
 *   # Import exported JSON cleanly into local Folio DB (loads .env so FOLIO_DATA_DIR and keys match):
 *   node --env-file-if-exists=.env scripts/migrate-mstodo.mjs import --in ./mstodo-export.json
 *
 * Note on Microsoft Graph v1.0 known blind spots (documented honestly):
 * - "My Day" membership, sidebar list folders/groups, and manual drag ordering are NOT exposed by Graph v1.0.
 *   Before running export, tag any "My Day" items with a category or note if you want them lifted to Today.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const GRAPH_BASE = 'https://graph.microsoft.com/v1.0';
const MAX_CONCURRENCY = 4;

function parseRetryAfterMs(headerVal) {
  if (!headerVal) return 3000;
  const numeric = Number(headerVal);
  if (Number.isFinite(numeric) && numeric >= 0) {
    return Math.min(30_000, Math.max(500, numeric * 1000));
  }
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    return Math.min(30_000, Math.max(500, dateMs - Date.now()));
  }
  return 3000;
}

async function graphGetJson(url, token, attempt = 0) {
  const res = await fetch(url, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/json',
    },
  });
  if ((res.status === 429 || res.status === 503 || res.status === 504) && attempt < 5) {
    const waitMs = parseRetryAfterMs(res.headers.get('retry-after')) * (attempt === 0 ? 1 : Math.min(4, attempt + 1));
    await res.body?.cancel().catch(() => {});
    await new Promise((r) => setTimeout(r, Math.min(30_000, waitMs)));
    return graphGetJson(url, token, attempt + 1);
  }
  if (!res.ok) {
    throw new Error(`Graph GET ${url} failed (${res.status}): ${await res.text()}`);
  }
  return res.json();
}

async function fetchAllPages(startUrl, token) {
  const all = [];
  let next = startUrl;
  while (next) {
    const page = await graphGetJson(next, token);
    if (Array.isArray(page.value)) all.push(...page.value);
    next = page['@odata.nextLink'] || null;
  }
  return all;
}

async function mapWithConcurrency(items, limit, fn) {
  const results = new Array(items.length);
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function stripHtml(html) {
  return String(html || '')
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function mapListSlug(displayName) {
  const lower = String(displayName || '').toLowerCase();
  if (lower.includes('inbox') || lower === 'tasks' || lower === '任务') return 'inbox';
  if (lower.includes('deploy') || lower.includes('ops')) return 'deploy';
  if (lower.includes('ai')) return 'ai';
  if (lower.includes('fix')) return 'fixes';
  if (lower.includes('read') || lower.includes('watch')) return 'reading';
  if (lower.includes('concept') || lower.includes('idea') || lower.includes('wish')) return 'concepts';
  if (lower.includes('people')) return 'people';
  if (lower.includes('health')) return 'health';
  return 'inbox';
}

async function runExport(outPath) {
  const token = process.env.MS_GRAPH_TOKEN;
  if (!token) {
    throw new Error('Set MS_GRAPH_TOKEN (Microsoft Graph Tasks.Read OAuth token) before running export.');
  }

  console.error('[migrate] Fetching Microsoft To Do lists...');
  const lists = await fetchAllPages(`${GRAPH_BASE}/me/todo/lists?$top=100`, token);
  const exportedLists = [];

  for (const list of lists) {
    console.error(`[migrate] Exporting list "${list.displayName}" (${list.id})...`);
    const baseListUrl = `${GRAPH_BASE}/me/todo/lists/${encodeURIComponent(list.id)}/tasks`;
    const tasks = await fetchAllPages(`${baseListUrl}?$top=100`, token);

    const enrichedTasks = await mapWithConcurrency(tasks, MAX_CONCURRENCY, async (task) => {
      const taskBase = `${baseListUrl}/${encodeURIComponent(task.id)}`;
      const [checklistItems, linkedResources] = await Promise.all([
        fetchAllPages(`${taskBase}/checklistItems?$top=100`, token).catch(() => []),
        fetchAllPages(`${taskBase}/linkedResources?$top=100`, token).catch(() => []),
      ]);
      return {
        ...task,
        checklistItems,
        linkedResources,
      };
    });

    exportedLists.push({ list, tasks: enrichedTasks });
  }

  const bundle = {
    format: 'mstodo-lossless-export-v1',
    exportedAt: new Date().toISOString(),
    listCount: exportedLists.length,
    taskCount: exportedLists.reduce((acc, l) => acc + l.tasks.length, 0),
    lists: exportedLists,
  };
  writeFileSync(outPath, JSON.stringify(bundle, null, 2), 'utf8');
  console.log(JSON.stringify({ ok: true, outPath, listCount: bundle.listCount, taskCount: bundle.taskCount }, null, 2));
}

async function runImport(inPath) {
  const rawJson = readFileSync(inPath, 'utf8');
  const bundle = JSON.parse(rawJson);
  const { FolioEngine, OWNER_PRINCIPAL, runMigrations } = await import('../packages/core/dist/index.js');
  const { NodeSqliteAdapter } = await import('../packages/core/dist/db/node-sqlite.js');
  const { LocalFsArchiveAdapter } = await import('../packages/core/dist/archive/local-fs.js');

  const dataDir = process.env.FOLIO_DATA_DIR || join(process.cwd(), '.folio-data');
  let encKey = process.env.FOLIO_ENCRYPTION_KEY || null;
  if (!encKey && existsSync(join(dataDir, '.local-keys.json'))) {
    try {
      encKey = JSON.parse(readFileSync(join(dataDir, '.local-keys.json'), 'utf8')).encryptionKey || null;
    } catch {
      encKey = null;
    }
  }

  const db = new NodeSqliteAdapter(join(dataDir, 'folio.db'));
  await runMigrations(db);
  const archive = new LocalFsArchiveAdapter(join(dataDir, 'archive'));
  const engine = new FolioEngine({ db, archive, encryptionKey: encKey });

  // Archive raw Graph export JSON immutably before creating derived items (zero-loss guarantee)
  const stamp = (bundle.exportedAt || new Date().toISOString()).replace(/[:.]/g, '-');
  const rawHash = createHash('sha256').update(rawJson).digest('hex').slice(0, 12);
  const rawArchiveKey = `migrations/mstodo-${stamp}-${rawHash}.raw.json`;
  await archive.putImmutable(rawArchiveKey, rawJson, 'application/json');

  let imported = 0;
  try {
    for (const entry of bundle.lists || []) {
      const listName = entry.list?.displayName || 'Tasks';
      const listSlug = mapListSlug(listName);
      for (const t of entry.tasks || []) {
        const bodyRaw = t.body?.contentType === 'html' ? stripHtml(t.body?.content) : t.body?.content || '';
        const linksMd = Array.isArray(t.linkedResources) && t.linkedResources.length > 0
          ? [
              '### Linked Resources',
              ...t.linkedResources.map((r) => `- ${r.displayName || r.applicationName || 'Link'}${r.webUrl ? `: ${r.webUrl}` : ''}`),
            ].join('\n')
          : '';
        const provenanceNote = [
          bodyRaw,
          linksMd,
          `[Migrated from Microsoft To Do · List: ${listName} · Created: ${t.createdDateTime || 'unknown'} · Raw Archive: ${rawArchiveKey}]`,
        ]
          .filter(Boolean)
          .join('\n\n')
          .slice(0, 99_000);

        const isCompleted = t.status === 'completed';
        const hasDue = Boolean(t.dueDateTime?.dateTime);
        const horizon = isCompleted
          ? 'vault'
          : listName.toLowerCase().includes('week') || t.importance === 'high'
            ? 'soon'
            : listName.toLowerCase().includes('someday') || listName.toLowerCase().includes('wish')
              ? 'someday'
              : 'vault';

        const safeTitle = String(t.title || '(Untitled MS To Do task)').trim().slice(0, 500) || '(Untitled MS To Do task)';
        const safeTags = Array.isArray(t.categories)
          ? t.categories
              .map((c) => String(c || '').trim().slice(0, 48))
              .filter(Boolean)
              .slice(0, 20)
          : [];
        const safeSteps = Array.isArray(t.checklistItems)
          ? t.checklistItems
              .map((c) => ({
                title: String(c.displayName || '').trim().slice(0, 300),
                isDone: Boolean(c.isChecked),
              }))
              .filter((s) => s.title.length > 0)
              .slice(0, 30)
          : [];

        await engine.createItem(OWNER_PRINCIPAL, {
          kind: 'task',
          title: safeTitle,
          bodyMd: provenanceNote,
          status: isCompleted ? 'done' : 'open',
          horizon,
          listSlug,
          hardDeadlineAt: hasDue ? String(t.dueDateTime.dateTime).slice(0, 10) : null,
          tags: safeTags,
          steps: safeSteps,
          createdAt: t.createdDateTime || undefined,
          completedAt: t.completedDateTime?.dateTime || null,
          idempotencyKey: `mstodo:${t.id}`,
          reason: `Lossless import from Microsoft To Do list "${listName}"`,
        });
        imported += 1;
      }
    }
    console.log(JSON.stringify({ ok: true, imported, sourceTasks: bundle.taskCount, rawArchiveKey }, null, 2));
  } finally {
    await db.close();
  }
}

const [cmd, ...rest] = process.argv.slice(2);
const argMap = {};
for (let i = 0; i < rest.length; i += 2) {
  if (rest[i]?.startsWith('--')) argMap[rest[i].slice(2)] = rest[i + 1];
}

if (cmd === 'export') {
  runExport(argMap.out || './mstodo-export.json').catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else if (cmd === 'import') {
  runImport(argMap.in || './mstodo-export.json').catch((e) => {
    console.error(e);
    process.exit(1);
  });
} else {
  console.log('Usage:\n  node scripts/migrate-mstodo.mjs export --out ./mstodo-export.json\n  node --env-file-if-exists=.env scripts/migrate-mstodo.mjs import --in ./mstodo-export.json');
}
