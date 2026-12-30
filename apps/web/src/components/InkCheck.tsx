import React from 'react';
import type { Horizon } from '../lib/types';

interface InkCheckProps {
  checked: boolean;
  horizon?: Horizon;
  size?: 'md' | 'sm';
  label: string;
  onToggle: (e: React.MouseEvent<HTMLButtonElement>) => void;
}

export function InkCheck({ checked, horizon, size = 'md', label, onToggle }: InkCheckProps) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      data-horizon={horizon}
      data-size={size}
      className="ink-check"
      onClick={onToggle}
    >
      <span className="ink-seal-ring" aria-hidden="true" />
      <svg className="ink-check-svg" viewBox="0 0 18 18" fill="none" aria-hidden="true">
        <path
          pathLength={100}
          d="M3.6 9.4 C5.2 11.1, 6.4 12.6, 7.3 13.7 C9.6 10.3, 12.2 7.0, 14.8 4.4"
          className="ink-check-path"
        />
      </svg>
    </button>
  );
}
