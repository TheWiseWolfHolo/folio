import React, { useEffect, useState } from 'react';
import { api, ApiError } from '../lib/api';
import { deadlineDay, shiftDays } from '../lib/dates';
import { formatDay, formatMoney, formatRecurrenceRule, formatUserError } from '../lib/format';
import type { BillingSummaryResponse, CurrencyTotals, FolioItem } from '../lib/types';
import { useWorkspace } from '../lib/workspace';

const WINDOWS = [30, 90] as const;

/** One amount per currency, printed exactly as the server added it up. */
function Totals({ totals }: { totals: CurrencyTotals }) {
  const rows = Object.entries(totals);
  if (rows.length === 0) return <span className="ledger-zero">无</span>;
  return (
    <>
      {rows.map(([currency, amount]) => (
        <span key={currency} className="ledger-sum">
          <span className="ledger-currency">{currency}</span>
          {amount}
        </span>
      ))}
    </>
  );
}

interface BillingLedgerProps {
  rev: number;
  /** Open bills whose day has passed. The summary only looks forward, so they are named separately. */
  unsettled: Array<{ item: FolioItem; day: string }>;
  onOpenItem: (itemId: string) => void;
  onRenew: (itemId: string) => void;
}

export function BillingLedger({ rev, unsettled, onOpenItem, onRenew }: BillingLedgerProps) {
  const { today, zone } = useWorkspace();
  const [days, setDays] = useState<(typeof WINDOWS)[number]>(30);
  const [summary, setSummary] = useState<BillingSummaryResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    api
      .getBillingSummary(days, controller.signal)
      .then((res) => {
        if (controller.signal.aborted) return;
        setSummary(res);
        setError(null);
      })
      .catch((err: unknown) => {
        if (controller.signal.aborted) return;
        if (err instanceof ApiError && (err.status === 401 || err.status === 403)) setSummary(null);
        setError(formatUserError(err));
      });
    return () => controller.abort();
  }, [days, rev, today, attempt]);

  if (!summary) {
    return error ? (
      <div className="quiet-state" role="alert">
        <span>{error}</span>
        <button type="button" className="bare-link" onClick={() => setAttempt((n) => n + 1)}>
          重新加载
        </button>
      </div>
    ) : (
      <div className="quiet-state">正在算账…</div>
    );
  }

  const { workspaceDate, byCard, overallTotals, silentReferences, unscheduledCount } = summary;
  const empty = byCard.length === 0 && silentReferences.length === 0 && unscheduledCount === 0 && unsettled.length === 0;

  return (
    <div className="billing">
      <div className="room-toolbar">
        <div className="room-meta">
          {formatDay(workspaceDate, workspaceDate)} 到 {formatDay(shiftDays(summary.windowEndDate, -1), workspaceDate)}
        </div>
        <div className="bare-mode-switcher" role="tablist" aria-label="账页范围">
          {WINDOWS.map((n) => (
            <button
              key={n}
              type="button"
              role="tab"
              className="bare-mode-btn"
              aria-selected={days === n}
              onClick={() => setDays(n)}
            >
              <span className="bare-mode-dot" aria-hidden="true" />
              <span>{n} 天</span>
            </button>
          ))}
        </div>
      </div>
      {error && (
        <p className="agenda-stale">
          没能刷新，这是上一次的内容。{error}{' '}
          <button type="button" className="bare-link" onClick={() => setAttempt((n) => n + 1)}>
            重试
          </button>
        </p>
      )}

      {empty ? (
        <div className="editorial-empty">
          <div className="editorial-empty-title">还没有续费账单</div>
          <div className="editorial-empty-sub">打开任意条目，在「续费账单」里填上金额和卡，就会出现在这里</div>
        </div>
      ) : (
        <>
          {unsettled.length > 0 && (
            <section className="bill-unsettled" aria-label="还没续的">
              {unsettled.map(({ item, day }) => (
                <div key={item.id} className="bill-silent-row">
                  <button type="button" className="bill-title" data-item-id={item.id} onClick={() => onOpenItem(item.id)}>
                    {item.title}
                  </button>
                  <span className="bill-silent-facts">
                    <span className="due-reason">原定 {formatDay(day, workspaceDate)}</span>，还没续，不在下面的合计里
                  </span>
                  <span className="bill-amount">
                    <span className="ledger-currency">{item.billing!.currency}</span>
                    {item.billing!.amount}
                  </span>
                  <span className="bill-action">
                    <button type="button" className="ghost-btn" onClick={() => onRenew(item.id)}>
                      已续费
                    </button>
                  </span>
                </div>
              ))}
            </section>
          )}
          {byCard.length === 0 && <p className="billing-none">这 {summary.windowDays} 天没有要扣的款。</p>}
          {byCard.map((card) => (
            <section key={card.paymentAlias} className="bill-card" aria-label={card.paymentAlias}>
              <h2 className="bill-card-name">{card.paymentAlias}</h2>
              <div role="list">
                {card.items.map((entry) => (
                  <div
                    key={`${entry.itemId}-${entry.date}`}
                    role="listitem"
                    className="bill-row"
                    data-preview={entry.projected ? 'true' : undefined}
                  >
                    <time className="bill-date" dateTime={entry.chargeDate}>
                      {entry.chargeDate.slice(5).replace('-', '.')}
                    </time>
                    <button
                      type="button"
                      className="bill-title"
                      data-item-id={entry.projected ? undefined : entry.itemId}
                      onClick={() => onOpenItem(entry.itemId)}
                    >
                      {entry.title}
                    </button>
                    <span className="bill-settle">
                      {entry.settle === 'auto' ? '自动扣' : '手动续'}
                      {entry.mode === 'forecast_only' && ' · 仅入账页'}
                    </span>
                    <span className="bill-amount">
                      <span className="ledger-currency">{entry.currency}</span>
                      {entry.amount}
                    </span>
                    <span className="bill-action">
                      {entry.projected ? (
                        <span className="bill-preview-tag">预告</span>
                      ) : (
                        <button type="button" className="ghost-btn" onClick={() => onRenew(entry.itemId)}>
                          已续费
                        </button>
                      )}
                    </span>
                  </div>
                ))}
              </div>
              <dl className="bill-foot">
                <div>
                  <dt>自动扣</dt>
                  <dd>
                    <Totals totals={card.autoTotals} />
                  </dd>
                </div>
                <div>
                  <dt>手动续</dt>
                  <dd>
                    <Totals totals={card.manualTotals} />
                  </dd>
                </div>
                <div className="bill-foot-sum">
                  <dt>合计</dt>
                  <dd>
                    <Totals totals={card.totals} />
                  </dd>
                </div>
              </dl>
            </section>
          ))}

          {byCard.length > 1 && (
            <div className="bill-overall">
              <span>全部卡合计</span>
              <span className="bill-overall-sums">
                <Totals totals={overallTotals} />
              </span>
            </div>
          )}

          {unscheduledCount > 0 && (
            <p className="billing-none">另有 {unscheduledCount} 笔账单没有日期，没算进来。给条目补上截止日期就会入账。</p>
          )}

          {silentReferences.length > 0 && (
            <details className="bill-silent">
              <summary>
                静默参考 <span className="section-note">{silentReferences.length} 项，不提醒，也不进今日</span>
              </summary>
              {silentReferences.map((ref) => (
                <div key={ref.itemId} className="bill-silent-row">
                  <button
                    type="button"
                    className="bill-title"
                    data-item-id={ref.itemId}
                    onClick={() => onOpenItem(ref.itemId)}
                  >
                    {ref.title}
                  </button>
                  <span className="bill-silent-facts">
                    {[
                      `${formatMoney(ref.amount, ref.currency)} · ${ref.paymentAlias}`,
                      formatRecurrenceRule(ref.recurrenceRule, true),
                      ref.hardDeadlineAt &&
                        deadlineDay(ref.hardDeadlineAt, zone) &&
                        formatDay(deadlineDay(ref.hardDeadlineAt, zone)!, workspaceDate),
                    ]
                      .filter(Boolean)
                      .join('，')}
                  </span>
                  <span className="bill-amount">
                    {ref.monthlyCost && (
                      <>
                        <span className="ledger-currency">月摊 {ref.currency}</span>
                        {ref.monthlyCost}
                      </>
                    )}
                  </span>
                  <span className="bill-action">
                    <button type="button" className="ghost-btn" onClick={() => onRenew(ref.itemId)}>
                      已续费
                    </button>
                  </span>
                </div>
              ))}
            </details>
          )}
        </>
      )}
    </div>
  );
}
