import type React from 'react';

/**
 * Fine-pointer-only GPU-composited optical sheen & directional Fresnel rim tracking.
 * Updates CSS custom properties directly on the host element with zero React re-renders:
 *  - `--mx`, `--my`: cursor position in CSS px relative to element top-left
 *  - `--lx`, `--ly`: cursor position normalized to [-1, 1] from element center
 * Also toggles `data-sheen-active="true"` so CSS specular rims can fade smoothly on leave.
 */
export function handleOpticalSheenMove(e: React.PointerEvent<HTMLElement>): void {
  if (e.pointerType !== 'mouse') return;
  const el = e.currentTarget;
  const rect = el.getBoundingClientRect();
  if (rect.width <= 0 || rect.height <= 0) return;

  const mx = e.clientX - rect.left;
  const my = e.clientY - rect.top;
  const lx = Math.max(-1, Math.min(1, (mx / rect.width - 0.5) * 2));
  const ly = Math.max(-1, Math.min(1, (my / rect.height - 0.5) * 2));

  const style = el.style;
  style.setProperty('--mx', `${mx.toFixed(1)}px`);
  style.setProperty('--my', `${my.toFixed(1)}px`);
  style.setProperty('--lx', lx.toFixed(3));
  style.setProperty('--ly', ly.toFixed(3));

  if (el.dataset.sheenActive !== 'true') {
    el.dataset.sheenActive = 'true';
  }
}

/**
 * Clears active hover sheen state smoothly on pointer leave without resetting
 * `--mx`/`--my`/`--lx`/`--ly`, preventing specular highlights from snapping while fading out.
 */
export function handleOpticalSheenLeave(e: React.PointerEvent<HTMLElement>): void {
  const el = e.currentTarget;
  if (el.dataset.sheenActive !== undefined) {
    delete el.dataset.sheenActive;
  }
}
