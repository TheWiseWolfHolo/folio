import React, { useEffect, useRef, useState } from 'react';
import { CornerDownLeft, Search } from 'lucide-react';
import { api, ApiError } from '../lib/api';
import { HORIZON_LABELS } from '../lib/format';
import type { FocusMode, FolioItem, Horizon, RawCapture, ViewTab } from '../lib/types';
import { LiquidSurface } from './LiquidSurface';

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onNavigate: (tab: ViewTab) => void;
  onSetFocusMode: (mode: FocusMode) => void;
  onToggleTheme: () => void;
  onSelectItem: (item: FolioItem) => void;
  onSelectCapture: (captureId: string) => void;
  onFocusCapture: () => void;
  onQuickCreate: (text: string, horizon?: Horizon) => Promise<void>;
}

interface PaletteEntry {
  id: string;
  group: string;
  label: string;
  meta: string;
  onRun: () => void;
}

export function CommandPalette({
  open,
  onClose,
  onNavigate,
  onSetFocusMode,
  onToggleTheme,
  onSelectItem,
  onSelectCapture,
  onFocusCapture,
  onQuickCreate,
}: CommandPaletteProps) {
  const [query, setQuery] = useState('');
  const [activeIdx, setActiveIdx] = useState(0);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [results, setResults] = useState<{ items: FolioItem[]; captures: RawCapture[]; softTimeHint: string | null }>({
    items: [],
    captures: [],
    softTimeHint: null,
  });
  const inputRef = useRef<HTMLInputElement | null>(null);
  const prevFocusRef = useRef<HTMLElement | null>(null);
  const reqSeqRef = useRef(0);

  useEffect(() => {
    if (open) {
      prevFocusRef.current = document.activeElement as HTMLElement | null;
      setQuery('');
      setActiveIdx(0);
      setSearchError(null);
      setResults({ items: [], captures: [], softTimeHint: null });
      inputRef.current?.focus();
    } else if (prevFocusRef.current) {
      prevFocusRef.current.focus?.();
      prevFocusRef.current = null;
    }
  }, [open]);

  useEffect(() => {
    if (!open || !query.trim()) {
      setSearchError(null);
      setResults({ items: [], captures: [], softTimeHint: null });
      return;
    }
    const controller = new AbortController();
    const seq = ++reqSeqRef.current;
    const timer = setTimeout(() => {
      api
        .search(query.trim(), controller.signal)
        .then((res) => {
          if (seq !== reqSeqRef.current) return;
          setSearchError(null);
          setResults({ items: res.items, captures: res.captures, softTimeHint: res.softTimeHint });
        })
        .catch((err) => {
          if (controller.signal.aborted || seq !== reqSeqRef.current) return;
          if (err instanceof ApiError && err.status === 401) {
            setSearchError('登录已失效，请重新验证');
          } else {
            setSearchError('当前离线，仅显示本地命令');
          }
        });
    }, 120);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [open, query]);

  useEffect(() => {
    if (!open) return;
    document.getElementById(`folio-cmd-opt-${activeIdx}`)?.scrollIntoView({ block: 'nearest' });
  }, [open, activeIdx]);

  if (!open) return null;

  const baseCommands: PaletteEntry[] = [
    { id: 'cmd-cap', group: '快捷操作', label: '新建记录', meta: 'C', onRun: () => { onClose(); onFocusCapture(); } },
    { id: 'cmd-focus', group: '快捷操作', label: '前往今日', meta: 'G F', onRun: () => { onNavigate('focus'); onClose(); } },
    { id: 'cmd-inbox', group: '快捷操作', label: '前往收件箱', meta: 'G I', onRun: () => { onNavigate('inbox'); onClose(); } },
    { id: 'cmd-vault', group: '快捷操作', label: '前往资料库', meta: 'G V', onRun: () => { onNavigate('vault'); onClose(); } },
    { id: 'cmd-agent', group: '快捷操作', label: '前往 Agent', meta: 'G A', onRun: () => { onNavigate('agent'); onClose(); } },
    { id: 'cmd-sec', group: '快捷操作', label: '前往安全设置', meta: 'G S', onRun: () => { onNavigate('security'); onClose(); } },
    { id: 'cmd-m1', group: '视图模式', label: '切换视图：标准', meta: '1', onRun: () => { onSetFocusMode('standard'); onClose(); } },
    { id: 'cmd-m2', group: '视图模式', label: '切换视图：精简', meta: '2', onRun: () => { onSetFocusMode('floor'); onClose(); } },
    { id: 'cmd-m3', group: '视图模式', label: '切换视图：专注', meta: '3', onRun: () => { onSetFocusMode('rescue'); onClose(); } },
    { id: 'cmd-theme', group: '视图模式', label: '切换浅色 / 深色主题', meta: 'T', onRun: () => { onToggleTheme(); onClose(); } },
  ];

  const trimmed = query.trim();
  const entries: PaletteEntry[] = trimmed
    ? [
        ...results.items.map((it) => ({
          id: `itm-${it.id}`,
          group: '任务与资料',
          label: it.title,
          meta: `${HORIZON_LABELS[it.horizon]} · ${it.dwellDays} 天`,
          onRun: () => {
            onSelectItem(it);
            onClose();
          },
        })),
        ...results.captures.map((c) => ({
          id: `cap-${c.id}`,
          group: '收件箱',
          label: `#${String(c.receiptNo).padStart(3, '0')} ${c.rawText.slice(0, 64)}`,
          meta: '原始记录',
          onRun: () => {
            onSelectCapture(c.id);
            onClose();
          },
        })),
        ...baseCommands.filter((c) => c.label.toLowerCase().includes(trimmed.toLowerCase())),
        {
          id: 'quick-create-inbox',
          group: '直接创建',
          label: `存入收件箱：「${trimmed.slice(0, 36)}」`,
          meta: '收件箱',
          onRun: () => {
            onClose();
            void onQuickCreate(trimmed);
          },
        },
        {
          id: 'quick-create-today',
          group: '直接创建',
          label: `加入今日待办：「${trimmed.slice(0, 36)}」`,
          meta: '今日',
          onRun: () => {
            onClose();
            void onQuickCreate(trimmed, 'today');
          },
        },
      ]
    : baseCommands;

  const clampedIdx = Math.min(activeIdx, Math.max(0, entries.length - 1));
  let lastGroup = '';

  return (
    <div className="cmd-backdrop" onClick={onClose} role="dialog" aria-modal="true" aria-label="搜索与命令">
      <div className="glass-scrim" aria-hidden="true" />
      <LiquidSurface
        variant="sheet"
        className="cmd-panel"
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.key === 'Tab') {
            e.preventDefault();
            inputRef.current?.focus();
          }
        }}
      >
        <div className="cmd-input-row">
          <Search size={15} strokeWidth={1.75} style={{ color: 'var(--muted)' }} />
          <input
            ref={inputRef}
            className="cmd-input"
            role="combobox"
            aria-expanded="true"
            aria-controls="folio-cmd-list"
            aria-activedescendant={entries[clampedIdx] ? `folio-cmd-opt-${clampedIdx}` : undefined}
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIdx(0);
            }}
            placeholder="搜索任务、记录或输入命令…"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              if (e.key === 'Escape') {
                e.preventDefault();
                onClose();
              } else if (e.key === 'ArrowDown') {
                e.preventDefault();
                setActiveIdx((i) => Math.min(entries.length - 1, i + 1));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setActiveIdx((i) => Math.max(0, i - 1));
              } else if (e.key === 'Enter' && entries[clampedIdx]) {
                e.preventDefault();
                entries[clampedIdx].onRun();
              }
            }}
          />
          {results.softTimeHint && <span className="hint-pill">时间：{results.softTimeHint}</span>}
          <span className="kbd-cap">ESC</span>
        </div>

        {searchError && (
          <div style={{ padding: '8px 16px', fontSize: 12, color: 'var(--signal-text)', borderBottom: '1px solid var(--line)' }}>
            {searchError}
          </div>
        )}

        <div id="folio-cmd-list" className="cmd-list" role="listbox">
          {entries.map((entry, idx) => {
            const showGroup = entry.group !== lastGroup;
            lastGroup = entry.group;
            return (
              <React.Fragment key={entry.id}>
                {showGroup && <div className="cmd-group-label">{entry.group}</div>}
                <button
                  id={`folio-cmd-opt-${idx}`}
                  type="button"
                  role="option"
                  aria-selected={idx === clampedIdx}
                  data-active={idx === clampedIdx ? 'true' : undefined}
                  className="cmd-option"
                  onMouseEnter={() => setActiveIdx(idx)}
                  onClick={entry.onRun}
                >
                  <span style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', display: 'inline-flex', alignItems: 'center', gap: 6 }}>
                    {entry.group === '直接创建' && <CornerDownLeft size={12} strokeWidth={1.8} style={{ color: 'var(--accent)', flexShrink: 0 }} />}
                    <span>{entry.label}</span>
                  </span>
                  <span className="mono" style={{ fontSize: 11, color: 'var(--muted)', flexShrink: 0 }}>
                    {entry.meta}
                  </span>
                </button>
              </React.Fragment>
            );
          })}
        </div>
      </LiquidSurface>
    </div>
  );
}
