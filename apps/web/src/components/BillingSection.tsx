import React, { useState } from 'react';
import { ChevronDown } from 'lucide-react';
import { formatMoney } from '../lib/format';
import type { FolioItem, ItemBilling } from '../lib/types';

const CURRENCIES = ['CNY', 'USD', 'HKD', 'EUR'];

function amountProblem(amount: string): string | null {
  if (/[,，]/.test(amount)) return '请用英文小数点输入金额，例如 199 或 9.99';
  if (!/^(?:0|[1-9]\d{0,9})(?:\.\d{1,4})?$/.test(amount) || !/[1-9]/.test(amount)) return '金额写成 199 或 9.99 这样';
  return null;
}

function aliasProblem(alias: string): string | null {
  if (!alias) return '给这张卡起个名字';
  if (alias.normalize('NFKC').replace(/\D/g, '').length >= 13) return '别填完整卡号，写「主用信用卡」或尾号就行';
  return null;
}

interface BillingSectionProps {
  /** Remount with a key when the item or its stored bill changes. */
  item: FolioItem;
  /** Names already used on other bills. */
  aliases: string[];
  /** Resolves to true once stored. */
  onSave: (billing: ItemBilling | null) => Promise<boolean>;
}

export function BillingSection({ item, aliases, onSave }: BillingSectionProps) {
  const stored = item.billing;
  const [open, setOpen] = useState(false);
  const [amount, setAmount] = useState(stored?.amount ?? '');
  const [currency, setCurrency] = useState(stored?.currency ?? 'CNY');
  const [alias, setAlias] = useState(stored?.paymentAlias ?? '');
  const [settle, setSettle] = useState<ItemBilling['settle']>(stored?.settle ?? 'auto');
  const [mode, setMode] = useState<ItemBilling['mode']>(stored?.mode ?? 'notify');
  const [tried, setTried] = useState(false);
  const [busy, setBusy] = useState(false);

  const next: ItemBilling = { amount: amount.trim(), currency, paymentAlias: alias.trim(), settle, mode };
  const problems = {
    amount: amountProblem(next.amount),
    currency: /^[A-Z]{3}$/.test(currency) ? null : '币种用三位字母，比如 USD',
    // A pasted card number is flagged at once, the rest waits for a save.
    alias: aliasProblem(next.paymentAlias),
  };
  const aliasShown = tried || next.paymentAlias ? problems.alias : null;
  const changed =
    !stored || (Object.keys(next) as Array<keyof ItemBilling>).some((field) => next[field] !== stored[field]);

  async function save(billing: ItemBilling | null) {
    setBusy(true);
    try {
      await onSave(billing);
    } finally {
      setBusy(false);
    }
  }

  const choice = <T extends string>(label: string, value: T, options: Array<[T, string]>, onPick: (v: T) => void) => (
    <div className="prop-quick-chips" role="radiogroup" aria-label={label}>
      {options.map(([id, text]) => (
        <button
          key={id}
          type="button"
          role="radio"
          className="prop-pill"
          aria-checked={value === id}
          aria-pressed={value === id}
          onClick={() => onPick(id)}
        >
          {text}
        </button>
      ))}
    </div>
  );

  return (
    <div className="folio-section">
      <button type="button" className="billing-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        <span>续费账单</span>
        <span className="billing-toggle-value">
          {stored ? `${formatMoney(stored.amount, stored.currency)} · ${stored.paymentAlias}` : '未设置'}
        </span>
        <ChevronDown size={13} strokeWidth={1.75} aria-hidden="true" />
      </button>

      {open && (
        <form
          className="billing-form"
          noValidate
          onSubmit={(e) => {
            e.preventDefault();
            setTried(true);
            if (!problems.amount && !problems.currency && !problems.alias) void save(next);
          }}
        >
          <div className="billing-money">
            <label className="meta-field">
              <span className="meta-label">金额</span>
              <input
                className="meta-input mono"
                inputMode="decimal"
                placeholder="9.99"
                maxLength={15}
                value={amount}
                aria-invalid={tried && problems.amount ? true : undefined}
                onChange={(e) => setAmount(e.target.value.replace('。', '.'))}
              />
            </label>
            <label className="meta-field">
              <span className="meta-label">币种</span>
              <input
                className="meta-input mono"
                maxLength={3}
                autoCapitalize="characters"
                spellCheck={false}
                value={currency}
                aria-invalid={tried && problems.currency ? true : undefined}
                onChange={(e) => setCurrency(e.target.value.toUpperCase().replace(/[^A-Z]/g, ''))}
              />
            </label>
            <div className="prop-quick-chips">
              {CURRENCIES.map((c) => (
                <button
                  key={c}
                  type="button"
                  className="prop-pill mono"
                  aria-pressed={currency === c}
                  onClick={() => setCurrency(c)}
                >
                  {c}
                </button>
              ))}
            </div>
          </div>

          <label className="meta-field">
            <span className="meta-label">用哪张卡</span>
            <input
              className="meta-input"
              placeholder="主用信用卡，或尾号 1234"
              maxLength={64}
              autoComplete="off"
              value={alias}
              aria-invalid={aliasShown ? true : undefined}
              onChange={(e) => setAlias(e.target.value)}
            />
          </label>
          {aliases.length > 0 && (
            <div className="prop-quick-chips">
              {aliases.slice(0, 5).map((a) => (
                <button key={a} type="button" className="prop-pill" aria-pressed={alias === a} onClick={() => setAlias(a)}>
                  {a}
                </button>
              ))}
            </div>
          )}

          {choice('扣款方式', settle, [['auto', '自动扣费'], ['manual', '手动续费']], setSettle)}
          {choice('提醒方式', mode, [['notify', '正常提醒'], ['forecast_only', '仅入账页']], setMode)}
          {mode === 'forecast_only' && <p className="rec-hint">不进今日，也不提醒，只在「续费账页」里出现。</p>}

          {(tried || aliasShown) && (
            <p className="billing-problem" role="alert">
              {(tried && (problems.amount ?? problems.currency)) || aliasShown}
            </p>
          )}

          <div className="billing-form-actions">
            {stored ? (
              <button type="button" className="ghost-btn" disabled={busy} onClick={() => void save(null)}>
                清除账单
              </button>
            ) : (
              <span />
            )}
            <button type="submit" className="btn-secondary btn-xs" disabled={busy || !changed}>
              {busy ? '保存中…' : '保存账单'}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}
