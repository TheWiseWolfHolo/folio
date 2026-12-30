import React, { useState } from 'react';
import { ChevronDown, ChevronUp } from 'lucide-react';
import { deadlineDay, isRenewable, tryDateInZone } from '../lib/dates';
import { formatClock, formatDay, formatRemindBadge } from '../lib/format';
import type { FolioItem, TodayReason } from '../lib/types';
import { useWorkspace } from '../lib/workspace';
import { InkCheck } from './InkCheck';
import { ItemMeta } from './ItemMeta';

export type SnoozePreset = '1h' | 'tonight' | 'tomorrow_9am';

const SNOOZE_OPTIONS: ReadonlyArray<{ preset: SnoozePreset; label: string }> = [
  { preset: '1h', label: '1 小时后' },
  { preset: 'tonight', label: '今晚' },
  { preset: 'tomorrow_9am', label: '明早' },
];

function dueReason(item: FolioItem, reasons: TodayReason[], today: string, zone: string): string {
  const deadline = deadlineDay(item.hardDeadlineAt, zone);
  if (reasons.includes('due_today')) {
    if (item.billing) return item.billing.settle === 'auto' ? '今天自动扣费' : '今天续费';
    return '今天截止';
  }
  if (deadline && deadline < today) return `原定 ${formatDay(deadline, today)}`;
  const day = tryDateInZone(item.remindAt, zone);
  if (!day) return '今天';
  if (day < today) return `${formatDay(day, today)} 提醒过`;
  return Date.parse(item.remindAt!) <= Date.now()
    ? `${formatClock(item.remindAt!, zone)} 已到点`
    : `${formatClock(item.remindAt!, zone)} 提醒`;
}

interface DueBandProps {
  items: FolioItem[];
  reasonsById: Record<string, TodayReason[]>;
  /** Rows shown before the reader asks for more. */
  limit: number;
  selectedItemId: string | null;
  completingIds: Record<string, boolean>;
  onSelect: (item: FolioItem) => void;
  onComplete: (item: FolioItem) => void;
  onFocusItem: (item: FolioItem) => void;
  onRenew: (item: FolioItem) => void;
  onSnooze: (itemId: string, preset: SnoozePreset) => Promise<unknown>;
}

/** Dates that arrived on their own. Present in every energy mode, so a bill cannot slip past. */
export function DueBand({
  items,
  reasonsById,
  limit,
  selectedItemId,
  completingIds,
  onSelect,
  onComplete,
  onFocusItem,
  onRenew,
  onSnooze,
}: DueBandProps) {
  const { today, zone } = useWorkspace();
  const [expanded, setExpanded] = useState(false);
  const [snoozingId, setSnoozingId] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  if (items.length === 0) return null;

  // The server keeps a postponed deadline in this band. It steps behind the rows still waiting for an answer.
  const isPostponed = (item: FolioItem) => {
    const remindDay = tryDateInZone(item.remindAt, zone);
    return remindDay !== null && remindDay > today;
  };
  const ordered = [...items.filter((i) => !isPostponed(i)), ...items.filter(isPostponed)];
  const shown = expanded ? ordered : ordered.slice(0, limit);
  const rest = ordered.length - limit;

  return (
    <section className="due-band" aria-label="到日子了">
      <div className="due-band-head">
        <h2 className="due-band-title">到日子了</h2>
        <span className="section-note">{items.length} 项</span>
      </div>
      <div role="list">
        {shown.map((item) => {
          const completing = Boolean(completingIds[item.id]);
          const postponed = isPostponed(item);
          return (
            <div
              key={item.id}
              id={`ledger-row-${item.id}`}
              role="listitem"
              tabIndex={0}
              className="due-row"
              data-item-id={item.id}
              data-selected={selectedItemId === item.id ? 'true' : undefined}
              data-completing={completing ? 'true' : undefined}
              data-postponed={postponed ? 'true' : undefined}
              onClick={() => onSelect(item)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if (e.target !== e.currentTarget) return;
                if (e.key === 'Enter') {
                  e.preventDefault();
                  onSelect(item);
                } else if (e.key === ' ') {
                  e.preventDefault();
                  onComplete(item);
                }
              }}
            >
              <InkCheck
                checked={completing}
                label={`勾选完成 ${item.title}`}
                onToggle={(e) => {
                  e.stopPropagation();
                  onComplete(item);
                }}
              />
              <div className="due-copy">
                <div className="row-title" data-authored={item.authoredBy}>
                  {item.title}
                </div>
                <div className="due-facts">
                  <span className="due-reason">{dueReason(item, reasonsById[item.id] ?? [], today, zone)}</span>
                  {postponed && <span className="due-later">{formatRemindBadge(item.remindAt, zone, today)} 再提醒</span>}
                  <ItemMeta item={item} hideDates />
                </div>
              </div>
              <div className="due-actions" onClick={(e) => e.stopPropagation()}>
                {snoozingId === item.id ? (
                  <>
                    {SNOOZE_OPTIONS.map((o) => (
                      <button
                        key={o.preset}
                        type="button"
                        className="ghost-btn"
                        disabled={busy}
                        onClick={async () => {
                          setBusy(true);
                          try {
                            await onSnooze(item.id, o.preset);
                          } finally {
                            setBusy(false);
                            setSnoozingId(null);
                          }
                        }}
                      >
                        {o.label}
                      </button>
                    ))}
                    <button type="button" className="ghost-btn due-cancel" onClick={() => setSnoozingId(null)}>
                      算了
                    </button>
                  </>
                ) : (
                  <>
                    <button type="button" className="ghost-btn" onClick={() => onFocusItem(item)}>
                      专注
                    </button>
                    <button
                      type="button"
                      className="ghost-btn"
                      aria-expanded={false}
                      onClick={() => setSnoozingId(item.id)}
                    >
                      推迟
                    </button>
                    {isRenewable(item) && (
                      <button type="button" className="btn-secondary btn-xs" onClick={() => onRenew(item)}>
                        已续费
                      </button>
                    )}
                  </>
                )}
              </div>
            </div>
          );
        })}
      </div>
      {rest > 0 && (
        <button type="button" className="due-more" aria-expanded={expanded} onClick={() => setExpanded((v) => !v)}>
          {expanded ? <ChevronUp size={13} aria-hidden="true" /> : <ChevronDown size={13} aria-hidden="true" />}
          {expanded ? '收起' : `展开其余 ${rest} 项`}
        </button>
      )}
    </section>
  );
}
