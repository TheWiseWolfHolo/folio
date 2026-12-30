import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import type React from 'react';

export interface SlidingIndicatorOptions {
  activeKey: string | null;
  axis?: 'x' | 'y';
  mode?: 'scale' | 'size';
  deps?: ReadonlyArray<unknown>;
}

interface RectMetrics {
  x: number;
  y: number;
  w: number;
  h: number;
  visible: boolean;
}

const EMPTY: RectMetrics = { x: 0, y: 0, w: 0, h: 0, visible: false };

export function useSlidingIndicator<T extends HTMLElement = HTMLDivElement>({
  activeKey,
  axis = 'x',
  mode = 'size',
  deps = [],
}: SlidingIndicatorOptions) {
  const containerRef = useRef<T | null>(null);
  const itemsRef = useRef<Map<string, HTMLElement>>(new Map());
  const [rect, setRect] = useState<RectMetrics>(EMPTY);
  const [ready, setReady] = useState(false);
  const hasMeasuredRef = useRef(false);

  const registerItem = useCallback(
    (key: string) => (node: HTMLElement | null) => {
      if (node) itemsRef.current.set(key, node);
      else itemsRef.current.delete(key);
    },
    []
  );

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container || activeKey == null) {
      setRect(EMPTY);
      return;
    }
    const el = itemsRef.current.get(activeKey);
    if (!el) {
      setRect(EMPTY);
      return;
    }

    let x: number;
    let y: number;
    if (el.offsetParent === container) {
      x = el.offsetLeft;
      y = el.offsetTop;
    } else {
      const cBox = container.getBoundingClientRect();
      const eBox = el.getBoundingClientRect();
      x = eBox.left - cBox.left - container.clientLeft + container.scrollLeft;
      y = eBox.top - cBox.top - container.clientTop + container.scrollTop;
    }
    const w = el.offsetWidth;
    const h = el.offsetHeight;

    setRect((prev) =>
      prev.visible &&
      Math.abs(prev.x - x) < 0.25 &&
      Math.abs(prev.y - y) < 0.25 &&
      Math.abs(prev.w - w) < 0.25 &&
      Math.abs(prev.h - h) < 0.25
        ? prev
        : { x, y, w, h, visible: w > 0 && h > 0 }
    );
  }, [activeKey]);

  useLayoutEffect(() => {
    measure();
    if (!hasMeasuredRef.current) {
      hasMeasuredRef.current = true;
      const raf = requestAnimationFrame(() => setReady(true));
      return () => cancelAnimationFrame(raf);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measure, ...deps]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(container);
    const activeEl = activeKey != null ? itemsRef.current.get(activeKey) : null;
    if (activeEl) ro.observe(activeEl);
    let cancelled = false;
    document.fonts?.ready.then(() => {
      if (!cancelled) measure();
    });
    return () => {
      cancelled = true;
      ro.disconnect();
    };
  }, [activeKey, measure]);

  const style: React.CSSProperties =
    mode === 'scale'
      ? axis === 'x'
        ? { opacity: rect.visible ? 1 : 0, transform: `translate3d(${rect.x}px, 0, 0) scaleX(${rect.w})` }
        : { opacity: rect.visible ? 1 : 0, transform: `translate3d(0, ${rect.y}px, 0) scaleY(${rect.h})` }
      : {
          opacity: rect.visible ? 1 : 0,
          transform: `translate3d(${rect.x}px, ${rect.y}px, 0)`,
          width: `${rect.w}px`,
          height: `${rect.h}px`,
        };

  return { containerRef, registerItem, style, ready, rect };
}
