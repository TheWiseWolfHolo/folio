import React, { useEffect, useMemo, useState } from 'react';
import { ArrowUpRight, ChevronDown, ChevronRight } from 'lucide-react';
import { api } from '../lib/api';
import { daysBetween, deadlineDay, isRenewable, shiftDays, tryDateInZone, weekdayOf } from '../lib/dates';
import { displayListName, formatClock, formatDay, formatRecurrenceRule, formatUserError } from '../lib/format';
import type { AgendaEntry, AgendaResponse, FolioItem } from '../lib/types';
import { useWorkspace } from '../lib/workspace';
import { InkCheck } from './InkCheck';
import { BillingChip } from './ItemMeta';

const WINDOW_DAYS = 90;
const NEAR_DAYS = 7;

// A daily habit would print ninety identical lines. It is named once above the timeline instead.
const isDailyRhythm = (rule: string | null | undefined) =>
  rule === 'daily' || rule === 'weekdays' || rule === 'after_done:1';

interface AgendaViewProps {
  rev: number;
  itemsById: Map<string, FolioItem>;
  completingIds: Record<string, boolean>;
  onOpenItem: (itemId: string) => void;
  onComplete: (item: FolioItem) => void;
  onRenew: (itemId: string) => void;
  onGoToday: () => void;
}

interface DayBlock {
  date: string;
  /** Empty days since the previous date on the rail. */
  gap: number;
  entries: AgendaEntry[];
}

function Gap({ days }: { days: number }) {
  if (days < 1) return null;
  return (
    <div className="gutter-row gutter-gap" style={{ minHeight: Math.min(64, 18 + days * 5) }}>
      <span className="gutter-gap-label">空 {days} 天</span>
    </div>
  );
}

export function AgendaView({
  rev,
  itemsById,
  completingIds,
  onOpenItem,
  onComplete,
  onRenew,
  onGoToday,
}: AgendaViewProps) {
  const { today, zone, listsMap } = useWorkspace();
  const [agenda, setAgenda] = useState<AgendaResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [openMonths, setOpenMonths] = useState<ReadonlySet<string>>(() => new Set());

  useEffect(() => {
    const controller = new AbortController();
    api
      .getAgenda(WINDOW_DAYS, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setAgenda(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (!controller.signal.aborted) setError(formatUserError(err));
      });
    return () => controller.abort();
  }, [rev, today, attempt]);

  const { near, months, routines } = useMemo(() => {
    const byDate = new Map<string, AgendaEntry[]>();
    const daily = new Map<string, string>();
    for (const entry of agenda?.upcoming ?? []) {
      if (isDailyRhythm(itemsById.get(entry.itemId)?.recurrenceRule)) {
        daily.set(entry.itemId, entry.title);
        continue;
      }
      byDate.set(entry.date, [...(byDate.get(entry.date) ?? []), entry]);
    }
    let previous = agenda?.workspaceDate ?? today;
    const nearEnd = shiftDays(previous, NEAR_DAYS);
    const nearBlocks: DayBlock[] = [];
    const later = new Map<string, DayBlock[]>();
    for (const date of [...byDate.keys()].sort()) {
      const block = { date, gap: daysBetween(previous, date) - 1, entries: byDate.get(date)! };
      previous = date;
      if (date <= nearEnd) nearBlocks.push(block);
      else later.set(date.slice(0, 7), [...(later.get(date.slice(0, 7)) ?? []), block]);
    }
    return { near: nearBlocks, months: [...later], routines: [...daily] };
  }, [agenda, itemsById, today]);

  if (!agenda) {
    return error ? (
      <div className="quiet-state" role="alert">
        <span>{error}</span>
        <button type="button" className="bare-link" onClick={() => setAttempt((n) => n + 1)}>
          重新加载
        </button>
      </div>
    ) : (
      <div className="quiet-state">正在翻日历…</div>
    );
  }

  const renderEntry = (entry: AgendaEntry) => {
    const item = itemsById.get(entry.itemId);
    const remindsHere = tryDateInZone(entry.remindAt, zone) === entry.date;
    const facts: React.ReactNode[] = [];
    if (remindsHere) facts.push(<span key="r">{formatClock(entry.remindAt!, zone)} 提醒</span>);
    if (entry.hardDeadlineAt) {
      const due = deadlineDay(entry.hardDeadlineAt, zone);
      if (due && due !== entry.date) facts.push(<span key="d">{formatDay(due, today)} 截止</span>);
      else if (due && !item?.billing) facts.push(<span key="d">截止</span>);
    }
    if (item?.recurrenceRule) facts.push(<span key="c">{formatRecurrenceRule(item.recurrenceRule, true)}</span>);
    if (item?.billing) facts.push(<BillingChip key="b" billing={item.billing} />);
    if (entry.listSlug !== 'inbox') facts.push(<span key="l">{displayListName(entry.listSlug, listsMap)}</span>);

    if (entry.projected) {
      return (
        <button
          key={`${entry.itemId}-${entry.date}`}
          type="button"
          className="agenda-entry agenda-preview"
          title="还没到的一期，点开查看原条目"
          onClick={() => onOpenItem(entry.itemId)}
        >
          <span className="agenda-preview-mark" aria-hidden="true" />
          <span className="agenda-copy">
            <span className="agenda-title">{entry.title}</span>
            <span className="row-submeta">
              <span>预告</span>
              {facts}
            </span>
          </span>
          <ArrowUpRight size={13} strokeWidth={1.7} className="agenda-jump" aria-hidden="true" />
        </button>
      );
    }

    return (
      <div key={entry.itemId} className="agenda-entry" data-completing={completingIds[entry.itemId] ? 'true' : undefined}>
        {item ? (
          <InkCheck
            checked={Boolean(completingIds[entry.itemId])}
            horizon={item.horizon}
            label={`勾选完成 ${entry.title}`}
            onToggle={() => onComplete(item)}
          />
        ) : (
          <span className="ink-check-gap" aria-hidden="true" />
        )}
        <button type="button" className="agenda-copy" data-item-id={entry.itemId} onClick={() => onOpenItem(entry.itemId)}>
          <span className="agenda-title">{entry.title}</span>
          {facts.length > 0 && <span className="row-submeta">{facts}</span>}
        </button>
        {item && isRenewable(item) && (
          <button type="button" className="ghost-btn" onClick={() => onRenew(item.id)}>
            已续费
          </button>
        )}
      </div>
    );
  };

  const renderDay = (block: DayBlock) => {
    const tomorrow = daysBetween(agenda.workspaceDate, block.date) === 1;
    return (
      <div key={block.date} className="gutter-row">
        <time className="gutter-date" dateTime={block.date}>
          <span className="gutter-day">{block.date.slice(5).replace('-', '.')}</span>
          <span className="gutter-weekday">{tomorrow ? '明天' : weekdayOf(block.date)}</span>
        </time>
        <div className="gutter-body">{block.entries.map(renderEntry)}</div>
      </div>
    );
  };

  const planned = agenda.todayItems.length;

  return (
    <div className="agenda">
      {error && <p className="agenda-stale">没能刷新，这是上一次的内容。{error}</p>}
      {routines.length > 0 && (
        <p className="agenda-routines">
          每天重复的不逐日列出：
          {routines.map(([id, title], i) => (
            <React.Fragment key={id}>
              {i > 0 && '、'}
              <button type="button" className="bare-link" onClick={() => onOpenItem(id)}>
                {title}
              </button>
            </React.Fragment>
          ))}
        </p>
      )}

      <div className="gutter">
        <div className="gutter-row" data-today="true">
          <time className="gutter-date" dateTime={agenda.workspaceDate}>
            <span className="gutter-day">{agenda.workspaceDate.slice(5).replace('-', '.')}</span>
            <span className="gutter-weekday">今天</span>
          </time>
          <div className="gutter-body">
            {agenda.dueTodayItems.map((item) =>
              renderEntry({
                itemId: item.id,
                title: item.title,
                listSlug: item.listSlug,
                recurrenceSeriesId: item.recurrenceSeriesId ?? null,
                hardDeadlineAt: item.hardDeadlineAt,
                remindAt: item.remindAt,
                date: agenda.workspaceDate,
                projected: false,
              })
            )}
            <button type="button" className="agenda-today-link" onClick={onGoToday}>
              {planned > 0 ? `今日清单还有 ${planned} 项` : '今日清单是空的'}
              <ArrowUpRight size={13} strokeWidth={1.7} aria-hidden="true" />
            </button>
          </div>
        </div>

        {near.map((block) => (
          <React.Fragment key={block.date}>
            <Gap days={block.gap} />
            {renderDay(block)}
          </React.Fragment>
        ))}

        {months.map(([month, blocks], i) => {
          const open = openMonths.has(month);
          const entries = blocks.flatMap((b) => b.entries);
          const previews = entries.filter((e) => e.projected).length;
          // The rail names a year once, where it starts.
          const before = months[i - 1]?.[0] ?? near.at(-1)?.date ?? agenda.workspaceDate;
          const newYear = month.slice(0, 4) !== before.slice(0, 4);
          const continued = i === 0 && before.slice(0, 7) === month;
          return (
            <React.Fragment key={month}>
              <Gap days={blocks[0]!.gap} />
              <div className="gutter-row gutter-month">
                <span className="gutter-date">{newYear ? month.slice(0, 4) : ''}</span>
                <button
                  type="button"
                  className="gutter-month-btn"
                  aria-expanded={open}
                  onClick={() =>
                    setOpenMonths((prev) => {
                      const next = new Set(prev);
                      if (!next.delete(month)) next.add(month);
                      return next;
                    })
                  }
                >
                  {open ? <ChevronDown size={14} aria-hidden="true" /> : <ChevronRight size={14} aria-hidden="true" />}
                  <span className="gutter-month-name">{Number(month.slice(5))}月{continued && '余下'}</span>
                  <span className="gutter-month-count">
                    {entries.length} 项{previews > 0 && `，${previews} 项是预告`}
                  </span>
                </button>
              </div>
              {open &&
                blocks.map((block, at) => (
                  <React.Fragment key={block.date}>
                    {at > 0 && <Gap days={block.gap} />}
                    {renderDay(block)}
                  </React.Fragment>
                ))}
            </React.Fragment>
          );
        })}

        <div className="gutter-row gutter-end">
          <span className="gutter-date" />
          <span>
            {near.length + months.length === 0 && `接下来 ${WINDOW_DAYS} 天没有带日期的事。`}
            时间轴列到 {formatDay(shiftDays(agenda.windowEndDate, -1), agenda.workspaceDate)}
          </span>
        </div>
      </div>
    </div>
  );
}
