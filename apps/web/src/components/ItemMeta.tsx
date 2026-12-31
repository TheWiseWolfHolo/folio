import React from 'react';
import { AlarmClock, Bell, BellOff, CalendarDays, Paperclip, Repeat } from 'lucide-react';
import { deadlineDay } from '../lib/dates';
import {
  displayListName,
  ENERGY_LABELS,
  formatDay,
  formatMoney,
  formatRecurrenceRule,
  formatRemindBadge,
  isPastInstant,
  KIND_LABELS,
} from '../lib/format';
import type { FolioItem, ItemBilling } from '../lib/types';
import { CLOSED_STATUSES, useWorkspace } from '../lib/workspace';
import { ListGlyph } from './ListGlyph';

export function BillingChip({ billing }: { billing: ItemBilling }) {
  return (
    <span className="billing-chip" title={billing.settle === 'auto' ? '自动扣费' : '手动续费'}>
      {formatMoney(billing.amount, billing.currency)} · {billing.paymentAlias}
      {billing.mode === 'forecast_only' && ' · 仅入账页'}
    </span>
  );
}

interface ItemMetaProps {
  item: FolioItem;
  /** The due band already spells out the date in its own words. */
  hideDates?: boolean;
  /** Redundant while one list is open. */
  hideList?: boolean;
  showKind?: boolean;
}

/** One line of facts under a title. Every chip stays whole and the line wraps between chips. */
export function ItemMeta({ item, hideDates = false, hideList = false, showKind = false }: ItemMetaProps) {
  const { today, zone, listsMap, attachmentCounts } = useWorkspace();
  const closed = CLOSED_STATUSES.has(item.status);
  const steps = (item.steps ?? []).filter((s) => s.acceptanceState !== 'dismissed');
  const remind = closed || hideDates ? null : formatRemindBadge(item.remindAt, zone, today);
  const reached = isPastInstant(item.remindAt);
  const deadline = hideDates ? null : deadlineDay(item.hardDeadlineAt, zone);
  const recurrence = formatRecurrenceRule(item.recurrenceRule, true);
  const files = attachmentCounts.get(item.id) ?? 0;

  const chips: React.ReactNode[] = [];
  if (showKind && item.kind !== 'task') chips.push(<span key="kind">{KIND_LABELS[item.kind]}</span>);
  if (steps.length > 0) {
    chips.push(
      <span key="steps">
        {steps.filter((s) => s.isDone).length}/{steps.length} 步
      </span>
    );
  }
  if (remind) {
    const tier = item.remindTier ?? 'standard';
    const Icon = tier === 'alarm' ? AlarmClock : tier === 'passive' ? BellOff : Bell;
    chips.push(
      <span
        key="remind"
        className="meta-date"
        data-reached={reached ? 'true' : undefined}
        data-tier={tier !== 'standard' ? tier : undefined}
        title={tier === 'alarm' ? '闹钟提醒' : tier === 'passive' ? '静默提醒' : undefined}
      >
        <Icon size={11} strokeWidth={1.85} aria-hidden="true" />
        {reached ? `已到点 ${remind}` : remind}
      </span>
    );
  }
  if (deadline) {
    chips.push(
      <span key="deadline" className="meta-date" data-reached={!closed && deadline <= today ? 'true' : undefined}>
        <CalendarDays size={11} strokeWidth={1.85} aria-hidden="true" />
        {deadline === today ? '今天截止' : `${!closed && deadline < today ? '原定' : '截止'} ${formatDay(deadline, today)}`}
      </span>
    );
  }
  if (recurrence) {
    chips.push(
      <span key="recurrence">
        <Repeat size={11} strokeWidth={1.85} aria-hidden="true" />
        {recurrence}
      </span>
    );
  }
  if (item.billing) chips.push(<BillingChip key="billing" billing={item.billing} />);
  if (item.energyLevel) chips.push(<span key="energy">{ENERGY_LABELS[item.energyLevel]}精力</span>);
  if (files > 0) {
    chips.push(
      <span key="files" aria-label={`${files} 个附件`}>
        <Paperclip size={11} strokeWidth={1.85} aria-hidden="true" />
        {files}
      </span>
    );
  }
  for (const tag of item.tags.slice(0, 2)) chips.push(<span key={`tag-${tag}`}>#{tag}</span>);
  if (!hideList && item.listSlug !== 'inbox') {
    chips.push(
      <span key="list">
        <ListGlyph list={listsMap.get(item.listSlug)} size={11.5} />
        {displayListName(item.listSlug, listsMap)}
      </span>
    );
  }
  if (closed && item.wontDoReason) chips.push(<span key="reason">原因：{item.wontDoReason}</span>);

  return chips.length > 0 ? <div className="row-submeta">{chips}</div> : null;
}
