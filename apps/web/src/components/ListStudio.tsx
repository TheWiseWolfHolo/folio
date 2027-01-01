import React, { useState } from 'react';
import { Archive, ChevronDown, Pin } from 'lucide-react';
import { api } from '../lib/api';
import { displayListName } from '../lib/format';
import type { ListBucket, ListGroup, ListIcon, ListKind, ListTone } from '../lib/types';
import { LIST_ICON_OPTIONS, LIST_KIND_OPTIONS, LIST_TONE_OPTIONS, ListGlyph } from './ListGlyph';

interface ListStudioProps {
  /** Null creates a new list. Remount with a key when the target changes. */
  target: ListBucket | null;
  lists: ListBucket[];
  groups: ListGroup[];
  onClose: () => void;
  onSaved: (list: ListBucket) => Promise<void>;
  onHide: (list: ListBucket) => Promise<void>;
  onMerge: (source: ListBucket, target: ListBucket) => Promise<boolean>;
  onNotify: (label: string, sub?: string, tone?: 'sage' | 'signal' | 'danger') => void;
  onError: (err: unknown) => void;
}

export function ListStudio({
  target,
  lists,
  groups,
  onClose,
  onSaved,
  onHide,
  onMerge,
  onNotify,
  onError,
}: ListStudioProps) {
  const isSystem = target !== null && (target.kind === 'system' || target.slug === 'inbox' || target.slug === 'private');
  // Freeze the version the editor loaded with so background refreshes cannot silently overwrite another client's edits.
  const [initialVersion] = useState<number | undefined>(() => target?.version);
  const [name, setName] = useState(target ? displayListName(target) : '');
  const [icon, setIcon] = useState<ListIcon>(target?.icon ?? 'folder');
  const [tone, setTone] = useState<ListTone>(target?.tone ?? 'ink');
  const [kind, setKind] = useState<Exclude<ListKind, 'system'>>(
    target && target.kind !== 'system' ? target.kind : 'project'
  );
  const [groupId, setGroupId] = useState(target?.groupId ?? '');
  const [description, setDescription] = useState(target?.description ?? '');
  const [pinned, setPinned] = useState(target?.pinned ?? false);
  const [mergeInto, setMergeInto] = useState('');
  const [busy, setBusy] = useState(false);

  const mergeTargets = lists.filter((l) => !l.archivedAt && l.slug !== target?.slug && l.slug !== 'private');
  const mergeTarget = mergeTargets.find((l) => l.slug === mergeInto);

  async function submit(e: React.FormEvent) {
    e.preventDefault();
    const cleanName = name.trim();
    if (!cleanName) {
      onNotify('清单名称不能为空', undefined, 'signal');
      return;
    }
    setBusy(true);
    try {
      const shared = { icon, tone, description: description.trim(), pinned };
      let saved: ListBucket;
      if (target) {
        const renamed = cleanName !== displayListName(target);
        saved = (
          await api.updateList(target.slug, {
            ...shared,
            ...(isSystem ? {} : { ...(renamed ? { name: cleanName } : {}), kind, groupId: groupId || null }),
            ifMatchVersion: initialVersion,
          })
        ).list;
      } else {
        saved = (await api.createList({ ...shared, name: cleanName, kind })).list;
        // Creation has no group field, so the placement is a second step.
        if (groupId) saved = (await api.updateList(saved.slug, { groupId, ifMatchVersion: saved.version })).list;
      }
      onNotify(target ? `已更新「${displayListName(saved)}」` : `已建好「${displayListName(saved)}」`);
      await onSaved(saved);
    } catch (err) {
      onError(err);
    } finally {
      setBusy(false);
    }
  }

  async function guarded(task: () => Promise<unknown>) {
    setBusy(true);
    try {
      await task();
    } finally {
      setBusy(false);
    }
  }

  return (
    <form className="group-studio" onSubmit={(e) => void submit(e)}>
      <div className="group-studio-head">
        <div className="group-studio-title">
          <ListGlyph icon={icon} tone={tone} size={15} />
          <span>{target ? `编辑「${displayListName(target)}」` : '新建清单'}</span>
        </div>
        <button type="button" className="ghost-btn" onClick={onClose}>
          取消
        </button>
      </div>

      <div className="group-studio-fields">
        <label className="meta-field">
          <span className="meta-label">名称</span>
          <input
            type="text"
            className="meta-input"
            value={name}
            maxLength={80}
            disabled={isSystem}
            autoFocus={!isSystem}
            onChange={(e) => setName(e.target.value)}
          />
        </label>
        {!isSystem && (
          <label className="meta-field">
            <span className="meta-label">所在分组</span>
            <span className="folio-select-wrap">
              <select className="meta-input" value={groupId} onChange={(e) => setGroupId(e.target.value)}>
                <option value="">根目录</option>
                {groups.map((g) => (
                  <option key={g.id} value={g.id}>
                    {g.name}
                  </option>
                ))}
              </select>
              <ChevronDown size={13} className="folio-select-chevron" aria-hidden="true" />
            </span>
          </label>
        )}
      </div>

      <label className="meta-field" style={{ marginTop: 14 }}>
        <span className="meta-label">说明，Agent 也按这句话归类</span>
        <input
          type="text"
          className="meta-input"
          value={description}
          maxLength={240}
          onChange={(e) => setDescription(e.target.value)}
        />
      </label>

      {!isSystem && (
        <div className="meta-field" style={{ marginTop: 14 }}>
          <span className="meta-label">定位</span>
          <div className="bare-mode-switcher" role="radiogroup" aria-label="清单定位">
            {LIST_KIND_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={kind === opt.id}
                className="bare-mode-btn"
                title={opt.hint}
                onClick={() => setKind(opt.id)}
              >
                <span className="bare-mode-dot" aria-hidden="true" />
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        </div>
      )}

      <div className="group-studio-visuals">
        <div className="meta-field">
          <span className="meta-label">图标</span>
          <div className="icon-picker-grid" role="radiogroup" aria-label="选择图标">
            {LIST_ICON_OPTIONS.map((opt) => (
              <button
                key={opt.id}
                type="button"
                role="radio"
                aria-checked={icon === opt.id}
                aria-label={opt.label}
                title={opt.label}
                className="icon-pick-btn"
                onClick={() => setIcon(opt.id)}
              >
                <ListGlyph icon={opt.id} tone={icon === opt.id ? tone : 'ink'} size={14} />
              </button>
            ))}
          </div>
        </div>

        <div className="meta-field">
          <span className="meta-label">墨色</span>
          <div className="tone-dot-row" role="radiogroup" aria-label="选择颜色">
            {LIST_TONE_OPTIONS.map((t) => (
              <button
                key={t.id}
                type="button"
                role="radio"
                aria-checked={tone === t.id}
                className="tone-pick-btn"
                onClick={() => setTone(t.id)}
              >
                <span className="tone-swatch" data-tone={t.id} aria-hidden="true" />
                <span>{t.label}</span>
              </button>
            ))}
          </div>
          {!isSystem && (
            <label className="group-pin-toggle">
              <input type="checkbox" className="custom-check" checked={pinned} onChange={(e) => setPinned(e.target.checked)} />
              <Pin size={12} strokeWidth={1.8} aria-hidden="true" />
              <span>置顶</span>
            </label>
          )}
        </div>
      </div>

      <div className="group-studio-foot">
        {target && !isSystem ? (
          <div className="studio-merge">
            <span className="folio-select-wrap">
              <select
                className="meta-input"
                aria-label="归并到哪个清单"
                value={mergeInto}
                onChange={(e) => setMergeInto(e.target.value)}
              >
                <option value="">归并到…</option>
                {mergeTargets.map((l) => (
                  <option key={l.slug} value={l.slug}>
                    {displayListName(l)}
                  </option>
                ))}
              </select>
              <ChevronDown size={13} className="folio-select-chevron" aria-hidden="true" />
            </span>
            {mergeTarget ? (
              <button
                type="button"
                className="btn-secondary btn-xs"
                disabled={busy}
                onClick={() => void guarded(() => onMerge(target, mergeTarget))}
              >
                并入「{displayListName(mergeTarget)}」并隐藏本清单
              </button>
            ) : (
              <button type="button" className="ghost-btn" disabled={busy} onClick={() => void guarded(() => onHide(target))}>
                <Archive size={12} strokeWidth={1.8} aria-hidden="true" />
                <span>隐藏清单</span>
              </button>
            )}
          </div>
        ) : (
          <span />
        )}
        <button type="submit" className="btn-ink btn-xs" disabled={busy}>
          {busy ? '保存中…' : target ? '保存修改' : '建清单'}
        </button>
      </div>
    </form>
  );
}
