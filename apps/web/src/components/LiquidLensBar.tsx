import React, { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { handleOpticalSheenLeave, handleOpticalSheenMove } from '../hooks/useOpticalSheen';
import { GlassOptics } from './LiquidSurface';

export interface LiquidLensItem {
  id: string;
  label: string;
  icon?: React.ReactNode;
  badge?: number;
  badgeTone?: 'default' | 'signal';
  ariaLabel?: string;
}

export interface LiquidLensBarProps {
  items: ReadonlyArray<LiquidLensItem>;
  activeId: string | null;
  onSelect: (id: string) => void;
  layout?: 'horizontal' | 'dock';
  ariaLabel: string;
}

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Button box (where the droplet rests) and content box (what it refracts), in bar coordinates. */
interface Slot {
  id: string;
  box: Rect;
  content: Rect;
}

interface Spring {
  x: number;
  v: number;
}

/** Closed-form damped spring: frame-rate independent, returns false once settled. */
function stepSpring(s: Spring, target: number, stiffness: number, damping: number, dt: number, eps: number): boolean {
  const omega = Math.sqrt(stiffness);
  const zeta = Math.min(0.999, damping / (2 * omega));
  const wd = omega * Math.sqrt(1 - zeta * zeta);
  const d = s.x - target;
  const b = (s.v + zeta * omega * d) / wd;
  const e = Math.exp(-zeta * omega * dt);
  const cos = Math.cos(wd * dt);
  const sin = Math.sin(wd * dt);
  const x = (d * cos + b * sin) * e;
  s.x = target + x;
  s.v = e * wd * (b * cos - d * sin) - zeta * omega * x;
  if (Math.abs(s.x - target) <= eps && Math.abs(s.v) <= eps * 12) {
    s.x = target;
    s.v = 0;
    return false;
  }
  return true;
}

function roundRectPath(x: number, y: number, w: number, h: number): string {
  const r = Math.max(0, Math.min(w, h) / 2);
  const n = (v: number) => v.toFixed(2);
  return (
    `M${n(x + r)} ${n(y)}H${n(x + w - r)}A${n(r)} ${n(r)} 0 0 1 ${n(x + w - r)} ${n(y + h)}` +
    `H${n(x + r)}A${n(r)} ${n(r)} 0 0 1 ${n(x + r)} ${n(y)}Z`
  );
}

function sameSlots(a: ReadonlyArray<Slot>, b: ReadonlyArray<Slot>): boolean {
  return (
    a.length === b.length &&
    a.every((s, i) => {
      const t = b[i]!;
      return (
        s.id === t.id &&
        (['box', 'content'] as const).every((k) =>
          (['x', 'y', 'w', 'h'] as const).every((axis) => Math.abs(s[k][axis] - t[k][axis]) < 0.05)
        )
      );
    })
  );
}

function ItemFace({ item }: { item: LiquidLensItem }) {
  return (
    <>
      {item.icon ? <span className="liquid-lens-icon">{item.icon}</span> : null}
      <span className="liquid-lens-label">{item.label}</span>
      {item.badge ? (
        <span className="liquid-lens-badge" data-tone={item.badgeTone ?? 'default'}>
          {item.badge > 99 ? '99+' : item.badge}
        </span>
      ) : null}
    </>
  );
}

/**
 * Glass navigation bar with a travelling droplet.
 *
 * Every glyph stays live DOM text. The droplet cuts a hole in the resting labels and shows an
 * inked copy through itself, magnified while it is lifted, so text is never rasterised, covered or
 * doubled. At rest the magnification is exactly 1, the label sits on its original pixels and
 * requestAnimationFrame is stopped.
 */
export function LiquidLensBar({ items, activeId, onSelect, layout = 'horizontal', ariaLabel }: LiquidLensBarProps) {
  const navRef = useRef<HTMLElement | null>(null);
  const dropletRef = useRef<HTMLSpanElement | null>(null);
  const lensRef = useRef<HTMLSpanElement | null>(null);
  const buttonsRef = useRef(new Map<string, HTMLButtonElement>());
  const facesRef = useRef(new Map<string, HTMLSpanElement>());

  const [slots, setSlots] = useState<ReadonlyArray<Slot>>([]);
  const slotsRef = useRef<ReadonlyArray<Slot>>(slots);
  const activeIdRef = useRef(activeId);
  activeIdRef.current = activeId;
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;

  const springs = useRef({
    cx: { x: 0, v: 0 } as Spring,
    cy: { x: 0, v: 0 } as Spring,
    w: { x: 0, v: 0 } as Spring,
    h: { x: 0, v: 0 } as Spring,
    lift: { x: 0, v: 0 } as Spring,
  }).current;
  const placedRef = useRef(false);
  const rafRef = useRef(0);
  const lastTimeRef = useRef(0);
  const dragRef = useRef<{ pointerId: number; startX: number; startY: number; x: number; active: boolean } | null>(null);
  const dragCleanupRef = useRef<(() => void) | null>(null);
  const suppressClickRef = useRef(false);

  const paint = useCallback(() => {
    const droplet = dropletRef.current;
    const lens = lensRef.current;
    if (!droplet || !lens) return;

    const visible = placedRef.current && activeIdRef.current !== null;
    droplet.style.opacity = visible ? '1' : '0';
    lens.style.visibility = visible ? 'visible' : 'hidden';
    if (!visible) {
      for (const face of facesRef.current.values()) face.style.clipPath = 'none';
      return;
    }

    const lift = Math.max(0, Math.min(1, springs.lift.x));
    // Volume-preserving stretch along the direction of travel.
    const stretch = 1 + Math.min(0.2, Math.abs(springs.cx.v) / 5200);
    const w = (springs.w.x + lift * 8) * stretch;
    const h = (springs.h.x + lift * 8) / Math.sqrt(stretch);
    const x = springs.cx.x - w / 2;
    const y = springs.cy.x - h / 2;
    const origin = `${springs.cx.x.toFixed(2)}px ${springs.cy.x.toFixed(2)}px`;

    droplet.style.width = `${w.toFixed(2)}px`;
    droplet.style.height = `${h.toFixed(2)}px`;
    droplet.style.transform = `translate3d(${x.toFixed(2)}px, ${y.toFixed(2)}px, 0)`;
    droplet.style.setProperty('--lift', lift.toFixed(3));

    lens.style.clipPath = `path("${roundRectPath(x, y, w, h)}")`;
    const inked = lens.firstElementChild as HTMLElement;
    inked.style.transformOrigin = origin;
    inked.style.transform = lift > 0.01 ? `scale(${(1 + lift * 0.12).toFixed(4)})` : 'none';

    for (const slot of slotsRef.current) {
      const face = facesRef.current.get(slot.id);
      if (!face) continue;
      const c = slot.content;
      const overlaps = x < c.x + c.w + 2 && x + w > c.x - 2;
      face.style.clipPath = overlaps
        ? `path(evenodd, "M-40 -40H${(c.w + 40).toFixed(1)}V${(c.h + 40).toFixed(1)}H-40Z${roundRectPath(x - c.x, y - c.y, w, h)}")`
        : 'none';
    }
  }, [springs]);

  const tickRef = useRef<(now: number) => void>(() => {});
  tickRef.current = (now) => {
    rafRef.current = 0;
    const dt = lastTimeRef.current ? Math.min((now - lastTimeRef.current) / 1000, 1 / 30) : 1 / 60;
    lastTimeRef.current = now;

    const list = slotsRef.current;
    const drag = dragRef.current?.active ? dragRef.current : null;
    let target = list.find((s) => s.id === activeIdRef.current);
    let cx = target ? target.box.x + target.box.w / 2 : 0;
    if (drag && list.length > 0) {
      const centre = (s: Slot) => s.box.x + s.box.w / 2;
      cx = Math.max(centre(list[0]!), Math.min(centre(list[list.length - 1]!), drag.x));
      target = list.reduce((best, s) => (Math.abs(centre(s) - cx) < Math.abs(centre(best) - cx) ? s : best), list[0]!);
    }
    if (!target) {
      placedRef.current = false;
      lastTimeRef.current = 0;
      paint();
      return;
    }

    const { box } = target;
    const cy = box.y + box.h / 2;
    let moving = false;
    if (!placedRef.current || window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      placedRef.current = true;
      Object.assign(springs.cx, { x: cx, v: 0 });
      Object.assign(springs.cy, { x: cy, v: 0 });
      Object.assign(springs.w, { x: box.w, v: 0 });
      Object.assign(springs.h, { x: box.h, v: 0 });
      Object.assign(springs.lift, { x: 0, v: 0 });
    } else {
      moving = stepSpring(springs.cx, cx, drag ? 900 : 340, drag ? 54 : 29, dt, 0.03) || moving;
      moving = stepSpring(springs.cy, cy, 340, 34, dt, 0.03) || moving;
      moving = stepSpring(springs.w, box.w, 300, 30, dt, 0.03) || moving;
      moving = stepSpring(springs.h, box.h, 300, 30, dt, 0.03) || moving;
      const distance = Math.abs(springs.cx.x - cx);
      const lift = drag ? 1 : Math.min(1, distance / 26);
      moving = stepSpring(springs.lift, lift, 260, 27, dt, 0.003) || moving;
    }
    paint();

    if (moving) rafRef.current = requestAnimationFrame((t) => tickRef.current(t));
    else lastTimeRef.current = 0;
  };

  const wake = useCallback(() => {
    if (!rafRef.current) rafRef.current = requestAnimationFrame((t) => tickRef.current(t));
  }, []);

  const measure = useCallback(() => {
    const nav = navRef.current;
    if (!nav) return;
    const origin = nav.getBoundingClientRect();
    if (origin.width === 0) return;
    const toLocal = (el: HTMLElement): Rect => {
      const r = el.getBoundingClientRect();
      return { x: r.left - origin.left, y: r.top - origin.top, w: r.width, h: r.height };
    };
    const next: Slot[] = [];
    for (const [id, btn] of buttonsRef.current) {
      const face = facesRef.current.get(id);
      if (face) next.push({ id, box: toLocal(btn), content: toLocal(face) });
    }
    next.sort((a, b) => a.box.x - b.box.x);
    if (!sameSlots(slotsRef.current, next)) {
      slotsRef.current = next;
      setSlots(next);
    }
  }, []);

  // First placement is synchronous so the droplet never flashes in a wrong position.
  useLayoutEffect(() => {
    measure();
    if (placedRef.current) wake();
    else tickRef.current(performance.now());
  }, [items, activeId, layout, measure, wake]);

  useEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    let cancelled = false;
    const reflow = () => {
      if (cancelled) return;
      measure();
      wake();
    };
    const ro = new ResizeObserver(reflow);
    ro.observe(nav);
    for (const btn of buttonsRef.current.values()) ro.observe(btn);
    void document.fonts?.ready.then(reflow);
    return () => {
      cancelled = true;
      ro.disconnect();
    };
  }, [items, measure, wake]);

  useEffect(
    () => () => {
      dragCleanupRef.current?.();
      if (rafRef.current) cancelAnimationFrame(rafRef.current);
      rafRef.current = 0;
    },
    []
  );

  // Press and slide along the bar: the droplet follows and commits the nearest item on release.
  const handlePointerDown = (e: React.PointerEvent<HTMLElement>) => {
    if ((e.pointerType === 'mouse' && e.button !== 0) || dragRef.current) return;
    const nav = navRef.current;
    if (!nav) return;
    measure();
    const localX = (ev: { clientX: number }) => ev.clientX - nav.getBoundingClientRect().left;
    const drag = { pointerId: e.pointerId, startX: e.clientX, startY: e.clientY, x: localX(e), active: false };
    dragRef.current = drag;

    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== drag.pointerId) return;
      if (!drag.active) {
        const dx = Math.abs(ev.clientX - drag.startX);
        // Clear horizontal intent only, so vertical scrolling is never hijacked.
        if (dx < 6 || dx < Math.abs(ev.clientY - drag.startY)) return;
        drag.active = true;
      }
      drag.x = localX(ev);
      wake();
    };
    const detach = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      window.removeEventListener('pointercancel', onCancel);
      dragCleanupRef.current = null;
      dragRef.current = null;
    };
    const finish = (ev: PointerEvent, commit: boolean) => {
      if (ev.pointerId !== drag.pointerId) return;
      detach();
      if (!drag.active) return;
      suppressClickRef.current = true;
      window.setTimeout(() => {
        suppressClickRef.current = false;
      }, 80);
      const list = slotsRef.current;
      if (commit && list.length > 0) {
        const dist = (s: Slot) => Math.abs(s.box.x + s.box.w / 2 - drag.x);
        const nearest = list.reduce((best, s) => (dist(s) < dist(best) ? s : best), list[0]!);
        if (nearest.id !== activeIdRef.current) onSelectRef.current(nearest.id);
      }
      wake();
    };
    const onUp = (ev: PointerEvent) => finish(ev, true);
    const onCancel = (ev: PointerEvent) => finish(ev, false);
    dragCleanupRef.current = detach;
    window.addEventListener('pointermove', onMove, { passive: true });
    window.addEventListener('pointerup', onUp, { passive: true });
    window.addEventListener('pointercancel', onCancel, { passive: true });
  };

  return (
    <nav
      ref={navRef}
      aria-label={ariaLabel}
      data-layout={layout}
      className="liquid-lens-bar"
      onPointerMove={handleOpticalSheenMove}
      onPointerLeave={handleOpticalSheenLeave}
      onPointerDown={handlePointerDown}
    >
      <GlassOptics />
      <span ref={dropletRef} className="liquid-droplet" aria-hidden="true" />

      {items.map((item) => (
        <button
          key={item.id}
          ref={(node) => {
            if (node) buttonsRef.current.set(item.id, node);
            else buttonsRef.current.delete(item.id);
          }}
          type="button"
          className="liquid-lens-item"
          aria-current={item.id === activeId ? 'page' : undefined}
          aria-label={item.ariaLabel}
          onClick={() => {
            if (suppressClickRef.current) {
              suppressClickRef.current = false;
              return;
            }
            onSelect(item.id);
          }}
        >
          <span
            ref={(node) => {
              if (node) facesRef.current.set(item.id, node);
              else facesRef.current.delete(item.id);
            }}
            className="liquid-lens-face"
          >
            <ItemFace item={item} />
          </span>
        </button>
      ))}

      <span ref={lensRef} className="liquid-lens-copy" aria-hidden="true">
        <span>
          {items.map((item) => {
            const c = slots.find((s) => s.id === item.id)?.content;
            return c ? (
              <span
                key={item.id}
                className="liquid-lens-face"
                style={{ position: 'absolute', left: c.x, top: c.y, width: c.w, height: c.h }}
              >
                <ItemFace item={item} />
              </span>
            ) : null;
          })}
        </span>
      </span>
    </nav>
  );
}
