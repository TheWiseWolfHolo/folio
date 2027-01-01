import React, { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import { cycleNextDay, periodDay, renewedDay, ruleMonths, shiftDays, weekdayOf } from '../lib/dates';
import { formatMoney } from '../lib/format';
import type { FolioItem, RenewChoice, RenewPreset } from '../lib/types';
import { useWorkspace } from '../lib/workspace';
import { LiquidSurface } from './LiquidSurface';

type OptionId = RenewPreset | 'cycle' | 'custom' | 'stop';

const PRESETS: ReadonlyArray<{ id: RenewPreset; months: number; label: string }> = [
  { id: '1m', months: 1, label: '下个月' },
  { id: '3m', months: 3, label: '下一季' },
  { id: '1y', months: 12, label: '再一年' },
];

function CalendarLeaf({ caption, date }: { caption: string; date: string | null }) {
  return (
    <div className="leaf">
      <div className="leaf-caption">{caption}</div>
      {/* Remounting on a new date replays the page turn. */}
      <div key={date ?? 'end'} className="leaf-page">
        {date ? (
          <>
            <span className="leaf-month">
              {Number(date.slice(0, 4))}年{Number(date.slice(5, 7))}月
            </span>
            <span className="leaf-day">{Number(date.slice(8, 10))}</span>
            <span className="leaf-weekday">{weekdayOf(date)}</span>
          </>
        ) : (
          <span className="leaf-end">到此为止</span>
        )}
      </div>
    </div>
  );
}

interface RenewSheetProps {
  item: FolioItem;
  onClose: () => void;
  /** Resolves once the server answered. The parent decides whether the sheet stays open. */
  onRenew: (choice: RenewChoice) => Promise<void>;
}

export function RenewSheet({ item, onClose, onRenew }: RenewSheetProps) {
  const { today, zone } = useWorkspace();
  const cycle = ruleMonths(item.recurrenceRule);
  const matching = PRESETS.find((p) => p.months === cycle);
  const [option, setOption] = useState<OptionId>(matching?.id ?? (cycle ? 'cycle' : '1m'));
  const [customDate, setCustomDate] = useState('');
  const [busy, setBusy] = useState(false);
  const panelRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    panelRef.current?.querySelector<HTMLElement>('[aria-checked="true"]')?.focus();
    return () => opener?.focus?.();
  }, []);

  const current = periodDay(item, today, zone);
  const options: Array<{ id: OptionId; label: string }> = [
    ...(cycle && !matching ? [{ id: 'cycle' as const, label: `按周期，${cycle} 个月后` }] : []),
    ...PRESETS,
    { id: 'custom', label: '自选日期' },
    { id: 'stop', label: '不再续' },
  ];
  // Re-validate selection if a 412 refresh removed or changed the item's recurrence rule.
  const effectiveOption: OptionId = options.some((o) => o.id === option) ? option : (matching?.id ?? (cycle ? 'cycle' : '1m'));
  useEffect(() => {
    if (effectiveOption !== option) setOption(effectiveOption);
  }, [effectiveOption, option]);

  const preset = PRESETS.find((p) => p.id === effectiveOption);
  const next = preset
    ? renewedDay(item, preset.months, today, zone)
    : effectiveOption === 'cycle' && cycle
      ? (cycleNextDay(item, today, zone) ?? renewedDay(item, cycle, today, zone))
      : effectiveOption === 'custom'
        ? customDate || null
        : null;
  const tomorrow = shiftDays(today, 1);
  const invalidCustom = effectiveOption === 'custom' && (!customDate || customDate < tomorrow || customDate > '2998-12-31');

  async function confirm() {
    if (busy || invalidCustom) return;
    if (effectiveOption === 'cycle' && !cycle) return;
    setBusy(true);
    try {
      await onRenew(
        effectiveOption === 'stop'
          ? { stopRenewing: true }
          : effectiveOption === 'cycle'
            ? { followCycle: true }
            : preset
              ? { preset: preset.id }
              : { nextDeadline: next! }
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="renew-overlay" onClick={onClose}>
      <div className="glass-scrim" aria-hidden="true" />
      <LiquidSurface
        ref={panelRef}
        variant="sheet"
        className="renew-sheet"
        role="dialog"
        aria-modal="true"
        aria-label={`已续费 ${item.title}`}
        onClick={(e) => e.stopPropagation()}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          } else if (e.key === 'Tab') {
            const stops = [
              ...panelRef.current!.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]), input'),
            ];
            const edge = e.shiftKey ? stops[0] : stops.at(-1);
            if (document.activeElement === edge) {
              e.preventDefault();
              (e.shiftKey ? stops.at(-1) : stops[0])?.focus();
            }
          }
        }}
      >
        <div className="renew-body">
          <div className="renew-head">
            <div className="renew-copy">
              <div className="renew-title">{item.title}</div>
              {item.billing && (
                <div className="renew-sub">
                  {formatMoney(item.billing.amount, item.billing.currency)} · {item.billing.paymentAlias}
                </div>
              )}
            </div>
            <button type="button" className="icon-btn" aria-label="关闭" onClick={onClose}>
              <X size={14} strokeWidth={1.8} />
            </button>
          </div>

          <div className="leaf-pair" aria-live="polite">
            <CalendarLeaf caption="这一期" date={current} />
            <span className="leaf-arrow" aria-hidden="true" />
            {effectiveOption === 'custom' && !customDate ? (
              <div className="leaf">
                <div className="leaf-caption">下一期</div>
                <div className="leaf-page">
                  <span className="leaf-end">选个日子</span>
                </div>
              </div>
            ) : (
              <CalendarLeaf caption="下一期" date={next} />
            )}
          </div>

          <div
            className="renew-options"
            role="radiogroup"
            aria-label="续到什么时候"
            onKeyDown={(e) => {
              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
              const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
              if (!step) return;
              e.preventDefault();
              const at = options.findIndex((o) => o.id === effectiveOption);
              const target = (at + step + options.length) % options.length;
              setOption(options[target]!.id);
              e.currentTarget.querySelectorAll<HTMLElement>('[role="radio"]')[target]?.focus();
            }}
          >
            {options.map((o) => (
              <button
                key={o.id}
                type="button"
                role="radio"
                aria-checked={effectiveOption === o.id}
                tabIndex={effectiveOption === o.id ? 0 : -1}
                className="renew-option"
                onClick={() => setOption(o.id)}
              >
                {o.label}
              </button>
            ))}
          </div>

          {effectiveOption === 'custom' && (
            <label className="meta-field">
              <span className="meta-label">下一期日期</span>
              <input
                type="date"
                className="meta-input mono"
                min={tomorrow}
                max="2998-12-31"
                value={customDate}
                onChange={(e) => setCustomDate(e.target.value)}
              />
            </label>
          )}
          {next && next <= today && effectiveOption !== 'custom' && (
            <p className="renew-note">这个日子已经过了，下一期会直接出现在「到日子了」。</p>
          )}

          <button
            type="button"
            className="btn-ink renew-confirm"
            disabled={busy || invalidCustom}
            onClick={() => void confirm()}
          >
            {busy ? '正在保存…' : effectiveOption === 'stop' ? '完成，不再续' : '已续费，翻到下一期'}
          </button>
        </div>
      </LiquidSurface>
    </div>
  );
}
