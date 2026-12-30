import React from 'react';
import { Lock } from 'lucide-react';
import type { FolioItem } from '../lib/types';
import { InkCheck } from './InkCheck';
import { ItemMeta } from './ItemMeta';

interface LedgerRowProps {
  item: FolioItem;
  selected: boolean;
  completing: boolean;
  hideList?: boolean;
  showKind?: boolean;
  /** Quiet button revealed on hover and focus. */
  action?: { label: string; onRun: () => void };
  onSelect: (item: FolioItem) => void;
  onComplete: (item: FolioItem) => void;
}

/** The one task row shared by Today and the library, so both carry the same facts. */
export function LedgerRow({
  item,
  selected,
  completing,
  hideList,
  showKind,
  action,
  onSelect,
  onComplete,
}: LedgerRowProps) {
  const checked = completing || item.status === 'done';
  const abandoned = item.status === 'wont_do' || item.status === 'archived';

  return (
    <div
      id={`ledger-row-${item.id}`}
      role="listitem"
      tabIndex={0}
      className="ledger-row"
      data-item-id={item.id}
      data-selected={selected ? 'true' : undefined}
      data-agent-unclaimed={item.authoredBy === 'agent' ? 'true' : undefined}
      data-completing={completing ? 'true' : undefined}
      onClick={() => onSelect(item)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.target !== e.currentTarget) return;
        if (e.key === 'Enter' || e.key.toLowerCase() === 'e') {
          e.preventDefault();
          onSelect(item);
        } else if (e.key === ' ' && !abandoned) {
          e.preventDefault();
          onComplete(item);
        }
      }}
    >
      {abandoned ? (
        <span className="ink-check-gap" aria-hidden="true" />
      ) : (
        <InkCheck
          checked={checked}
          horizon={item.horizon}
          label={`${checked ? '取消完成' : '勾选完成'} ${item.title}`}
          onToggle={(e) => {
            e.stopPropagation();
            onComplete(item);
          }}
        />
      )}

      <div className="row-body">
        <div className="row-title-line">
          <span
            className="row-title"
            data-authored={item.authoredBy}
            data-done={checked || abandoned ? 'true' : undefined}
            data-uncertain={item.confidence !== null && item.confidence < 0.85 ? 'true' : undefined}
          >
            <span className="row-title-text">{item.title}</span>
          </span>
          {item.visibility === 'private' && (
            <span className="private-icon" title="私密条目">
              <Lock size={11} strokeWidth={1.8} />
            </span>
          )}
          <div className="row-telemetry">
            {action && (
              <button
                type="button"
                className="row-action-btn"
                onClick={(e) => {
                  e.stopPropagation();
                  action.onRun();
                }}
              >
                {action.label}
              </button>
            )}
            {item.effortMin != null && <span className="telemetry-num">{item.effortMin} 分钟</span>}
            {item.dwellDays > 0 && (
              <span className="telemetry-num" title={`已放了 ${item.dwellDays} 天`}>
                {item.dwellDays} 天
              </span>
            )}
            {item.horizon === 'now' && !abandoned && <span className="now-pip" title="正在进行" />}
          </div>
        </div>

        <div className="row-sub-line">
          {item.firstStep && !checked && !abandoned && <span className="row-first-step">{item.firstStep}</span>}
          <ItemMeta item={item} hideList={hideList} showKind={showKind} />
        </div>
      </div>
    </div>
  );
}
