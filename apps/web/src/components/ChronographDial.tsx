import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Check, Play, RotateCcw, SkipForward, Square, Volume2, VolumeX } from 'lucide-react';
import { isSoundMuted, playChronoFinishChime, setSoundMuted } from '../lib/sound';
import { displayListName } from '../lib/format';
import type { FolioItem, ListBucket } from '../lib/types';
import { GlassOptics } from './LiquidSurface';

interface ChronographDialProps {
  item: FolioItem;
  index: number;
  total: number;
  listsMap: Map<string, ListBucket>;
  onComplete: () => void;
  onNext: () => void;
  onOpenDetail: () => void;
  onExit?: () => void;
  onTimerFinished: () => void;
}

const PRESETS = [5, 15, 25, 45] as const;

// Precision 268x268 architectural SVG dial geometry
const DIAL_SIZE = 268;
const CX = DIAL_SIZE / 2;
const CY = DIAL_SIZE / 2;
const R_OUTER = 122;
const R_ARC = 98;
const R_NUM = 80;
const R_INNER = 66;
const CIRC = 2 * Math.PI * R_ARC;
const FULL_BEZEL_MS = 60 * 60 * 1000;

const TICKS = Array.from({ length: 60 }, (_, i) => {
  const theta = (i / 60) * Math.PI * 2 - Math.PI / 2;
  const kind = i % 15 === 0 ? 'cardinal' : i % 5 === 0 ? 'five' : 'minute';
  const rInner = kind === 'cardinal' ? 108 : kind === 'five' ? 113 : 117;
  return {
    index: i,
    x1: +(CX + rInner * Math.cos(theta)).toFixed(2),
    y1: +(CY + rInner * Math.sin(theta)).toFixed(2),
    x2: +(CX + R_OUTER * Math.cos(theta)).toFixed(2),
    y2: +(CY + R_OUTER * Math.sin(theta)).toFixed(2),
    kind,
  };
});

const CARDINALS = [
  { min: 60, x: CX, y: CY - R_NUM },
  { min: 15, x: CX + R_NUM, y: CY },
  { min: 30, x: CX, y: CY + R_NUM },
  { min: 45, x: CX - R_NUM, y: CY },
] as const;

// Opal-style sliding Vernier tape geometry (10px per minute)
const VERNIER_STEP_PX = 10;
const VERNIER_TICKS = Array.from({ length: 60 }, (_, idx) => idx + 1);

export function ChronographDial({
  item,
  index,
  total,
  listsMap,
  onComplete,
  onNext,
  onOpenDetail,
  onExit,
  onTimerFinished,
}: ChronographDialProps) {
  const initialMin = item.effortMin && item.effortMin <= 60 ? item.effortMin : 25;
  const [presetMin, setPresetMin] = useState<number>(initialMin);
  const [remainingMs, setRemainingMs] = useState<number>(initialMin * 60_000);
  const [running, setRunning] = useState(false);
  const [dragging, setDragging] = useState(false);
  const [vernierDragging, setVernierDragging] = useState(false);
  const [muted, setMuted] = useState(() => isSoundMuted());
  const [clockNow, setClockNow] = useState(() => Date.now());

  const svgRef = useRef<SVGSVGElement | null>(null);
  const arcRef = useRef<SVGCircleElement | null>(null);
  const handRef = useRef<SVGGElement | null>(null);
  const vernierDragOriginRef = useRef<{ x: number; startMin: number } | null>(null);
  const endAtRef = useRef<number>(0);
  const remainingRef = useRef<number>(remainingMs);
  const onTimerFinishedRef = useRef(onTimerFinished);
  onTimerFinishedRef.current = onTimerFinished;

  // Reset duration cleanly when switching task
  useEffect(() => {
    const nextMin = item.effortMin && item.effortMin <= 60 ? item.effortMin : 25;
    setRunning(false);
    setPresetMin(nextMin);
    const ms = nextMin * 60_000;
    remainingRef.current = ms;
    setRemainingMs(ms);
  }, [item.id, item.effortMin]);

  const applySvgFrame = useCallback((ms: number) => {
    const frac = Math.min(1, Math.max(0, ms / FULL_BEZEL_MS));
    if (arcRef.current) arcRef.current.style.strokeDashoffset = (CIRC * (1 - frac)).toFixed(3);
    if (handRef.current) handRef.current.style.transform = `rotate(${(frac * 360).toFixed(3)}deg)`;
  }, []);

  useEffect(() => {
    remainingRef.current = remainingMs;
    if (!running) applySvgFrame(remainingMs);
  }, [remainingMs, running, applySvgFrame]);

  useEffect(() => {
    if (running) return;
    const id = setInterval(() => setClockNow(Date.now()), 20_000);
    return () => clearInterval(id);
  }, [running]);

  useEffect(() => {
    if (!running) return;
    endAtRef.current = Date.now() + remainingRef.current;
    let rafId = 0;
    let lastSec = Math.ceil(remainingRef.current / 1000);
    let finished = false;

    const finish = () => {
      if (finished) return;
      finished = true;
      setRunning(false);
      setRemainingMs(0);
      remainingRef.current = 0;
      applySvgFrame(0);
      playChronoFinishChime();
      onTimerFinishedRef.current();
    };

    const step = () => {
      const rem = Math.max(0, endAtRef.current - Date.now());
      remainingRef.current = rem;
      applySvgFrame(rem);
      const sec = Math.ceil(rem / 1000);
      if (sec !== lastSec) {
        lastSec = sec;
        setRemainingMs(rem);
        setClockNow(Date.now());
      }
      if (rem <= 0) {
        finish();
        return;
      }
      rafId = requestAnimationFrame(step);
    };

    rafId = requestAnimationFrame(step);
    const bgGuard = setInterval(() => {
      if (endAtRef.current - Date.now() <= 0) finish();
    }, 1000);

    return () => {
      cancelAnimationFrame(rafId);
      clearInterval(bgGuard);
    };
  }, [running, applySvgFrame]);

  const setDurationMin = useCallback((mins: number) => {
    const clamped = Math.min(60, Math.max(1, Math.round(mins)));
    setRunning(false);
    setPresetMin(clamped);
    const ms = clamped * 60_000;
    remainingRef.current = ms;
    setRemainingMs(ms);
    setClockNow(Date.now());
  }, []);

  const toggleRun = useCallback(() => {
    setRunning((prev) => {
      if (!prev && remainingRef.current <= 0) {
        const ms = presetMin * 60_000;
        remainingRef.current = ms;
        setRemainingMs(ms);
      }
      return !prev;
    });
  }, [presetMin]);

  const scrubBezel = useCallback(
    (e: React.PointerEvent<SVGSVGElement>, isStart: boolean) => {
      const svg = svgRef.current;
      if (!svg) return;
      const rect = svg.getBoundingClientRect();
      const dx = ((e.clientX - rect.left) / rect.width) * DIAL_SIZE - CX;
      const dy = ((e.clientY - rect.top) / rect.height) * DIAL_SIZE - CY;
      const dist = Math.hypot(dx, dy);
      if (isStart && (dist < 52 || dist > 132)) return;
      if (isStart) {
        e.currentTarget.setPointerCapture(e.pointerId);
        setDragging(true);
        setRunning(false);
      }
      let rad = Math.atan2(dy, dx) + Math.PI / 2;
      if (rad < 0) rad += Math.PI * 2;
      const rawMin = (rad / (Math.PI * 2)) * 60;
      const step = e.shiftKey ? 5 : 1;
      const snapped = Math.min(60, Math.max(1, Math.round(rawMin / step) * step || step));
      setDurationMin(snapped);
    },
    [setDurationMin]
  );

  const handleVernierDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      e.currentTarget.setPointerCapture(e.pointerId);
      setVernierDragging(true);
      setRunning(false);
      const currentMin = Math.max(1, Math.min(60, Math.round(remainingRef.current / 60_000) || presetMin));
      vernierDragOriginRef.current = { x: e.clientX, startMin: currentMin };
    },
    [presetMin]
  );

  const handleVernierMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!vernierDragging || !vernierDragOriginRef.current) return;
      const { x, startMin } = vernierDragOriginRef.current;
      const deltaMin = -(e.clientX - x) / VERNIER_STEP_PX;
      const step = e.shiftKey ? 5 : 1;
      const target = startMin + deltaMin;
      const snapped = Math.min(60, Math.max(1, Math.round(target / step) * step || 1));
      setDurationMin(snapped);
    },
    [vernierDragging, setDurationMin]
  );

  const handleVernierUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const origin = vernierDragOriginRef.current;
      if (origin && Math.abs(e.clientX - origin.x) < 3) {
        const rect = e.currentTarget.getBoundingClientRect();
        const centerX = rect.left + rect.width / 2;
        const deltaMin = (e.clientX - centerX) / VERNIER_STEP_PX;
        if (Math.abs(deltaMin) >= 0.5) {
          setDurationMin(origin.startMin + deltaMin);
        }
      }
      setVernierDragging(false);
      vernierDragOriginRef.current = null;
    },
    [setDurationMin]
  );

  const displaySec = Math.ceil(remainingMs / 1000);
  const mm = String(Math.floor(displaySec / 60)).padStart(2, '0');
  const ss = String(displaySec % 60).padStart(2, '0');
  const activeTickLimit = remainingMs / 60_000;
  const ghostOffset = CIRC * (1 - Math.min(1, presetMin / 60));

  const finishClock = useMemo(() => {
    const target = running ? endAtRef.current : clockNow + remainingMs;
    const d = new Date(target);
    return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  }, [running, clockNow, remainingMs]);

  const currentVernierMin = Math.max(1, Math.min(60, activeTickLimit || presetMin));
  const tapeOffsetPx = (currentVernierMin - 1) * VERNIER_STEP_PX + 0.5;
  const snapClass = !running && !dragging && !vernierDragging;

  return (
    <section className="sanctuary-stage" aria-label="专注计时">
      {/* Quiet Top Meta Bar */}
      <div className="sanctuary-top">
        <span>{displayListName(item.listSlug, listsMap)}</span>
        <span aria-hidden="true">·</span>
        <span>
          {index + 1} / {total}
        </span>
        {total > 1 && (
          <>
            <span aria-hidden="true">·</span>
            <button type="button" className="bare-link" onClick={onNext}>
              <SkipForward size={12.5} strokeWidth={1.75} />
              <span>下一项</span>
            </button>
          </>
        )}
        <span aria-hidden="true">·</span>
        <button type="button" className="bare-link" onClick={onOpenDetail}>
          详情
        </button>
        {onExit && (
          <>
            <span aria-hidden="true">·</span>
            <button type="button" className="bare-link" onClick={onExit}>
              退出专注
            </button>
          </>
        )}
      </div>

      {/* Editorial Task Title */}
      <h1 className="sanctuary-headline">{item.title}</h1>

      {/* Quiet 2px-Left-Bordered Clickable First Step */}
      {item.firstStep && (
        <button
          type="button"
          className="sanctuary-first-step"
          onClick={() => {
            if (!running) toggleRun();
          }}
          title="点击直接开始计时"
        >
          <span className="chrono-step-badge">第一步</span>
          <span className="chrono-step-copy">{item.firstStep}</span>
        </button>
      )}

      {/* Large 268px Precision Etched Architectural SVG Chronograph Dial */}
      <div className="sanctuary-dial-wrap liquid-surface" data-variant="pill">
        <GlassOptics />
        <svg
          ref={svgRef}
          className="chrono-svg"
          data-running={running ? 'true' : undefined}
          width={DIAL_SIZE}
          height={DIAL_SIZE}
          viewBox={`0 0 ${DIAL_SIZE} ${DIAL_SIZE}`}
          role="img"
          aria-label={`剩余 ${mm} 分 ${ss} 秒，预计 ${finishClock} 结束`}
          onPointerDown={(e) => scrubBezel(e, true)}
          onPointerMove={(e) => {
            if (dragging) scrubBezel(e, false);
          }}
          onPointerUp={() => setDragging(false)}
          onPointerCancel={() => setDragging(false)}
        >
          <circle cx={CX} cy={CY} r={R_ARC} className="chrono-track" />

          <circle
            cx={CX}
            cy={CY}
            r={R_ARC}
            transform={`rotate(-90 ${CX} ${CY})`}
            strokeDasharray={CIRC}
            strokeDashoffset={ghostOffset}
            className={`chrono-arc-ghost${snapClass ? ' chrono-arc-snap' : ''}`}
          />
          <circle
            ref={arcRef}
            cx={CX}
            cy={CY}
            r={R_ARC}
            transform={`rotate(-90 ${CX} ${CY})`}
            strokeDasharray={CIRC}
            strokeDashoffset={CIRC * (1 - Math.min(1, remainingMs / FULL_BEZEL_MS))}
            className={`chrono-arc${snapClass ? ' chrono-arc-snap' : ''}`}
            data-running={running ? 'true' : undefined}
          />

          <g aria-hidden="true">
            {TICKS.map((t) => (
              <line
                key={t.index}
                x1={t.x1}
                y1={t.y1}
                x2={t.x2}
                y2={t.y2}
                className="chrono-tick"
                data-kind={t.kind}
                data-lit={
                  (t.index === 0 ? activeTickLimit > 0 : t.index <= Math.ceil(activeTickLimit))
                    ? 'true'
                    : undefined
                }
              />
            ))}
          </g>

          <g className="chrono-numerals" aria-hidden="true">
            {CARDINALS.map((c) => (
              <text key={c.min} x={c.x} y={c.y} textAnchor="middle" dominantBaseline="central">
                {c.min}
              </text>
            ))}
          </g>

          <circle cx={CX} cy={CY} r={R_INNER} className="chrono-inner-ring" aria-hidden="true" />

          <g
            ref={handRef}
            className={snapClass ? 'chrono-hand-snap' : undefined}
            style={{
              transformOrigin: `${CX}px ${CY}px`,
              transform: `rotate(${((remainingMs / FULL_BEZEL_MS) * 360).toFixed(3)}deg)`,
            }}
          >
            <line
              x1={CX}
              y1={CY - R_ARC + 12}
              x2={CX}
              y2={CY - R_ARC - 7}
              className="chrono-vernier"
            />
            <circle
              cx={CX}
              cy={CY - R_ARC}
              r={3.2}
              className="chrono-hand-tip"
              data-running={running ? 'true' : undefined}
            />
          </g>
        </svg>

        <div className="chrono-readout">
          <div className="chrono-digits">
            {mm}:{ss}
          </div>
          <div className="chrono-finish">结束 {finishClock}</div>
        </div>
      </div>

      {/* Opal-Inspired Interactive Horizontal Sliding-Tape Vernier Ruler */}
      <div className="vernier-wrap">
        <div
          className="vernier-track"
          role="slider"
          tabIndex={0}
          aria-label="左右拖动标尺调节专注时长（分钟）"
          aria-valuemin={1}
          aria-valuemax={60}
          aria-valuenow={Math.round(currentVernierMin)}
          aria-valuetext={`${Math.round(currentVernierMin)} 分钟`}
          onPointerDown={handleVernierDown}
          onPointerMove={handleVernierMove}
          onPointerUp={handleVernierUp}
          onPointerCancel={handleVernierUp}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight' || e.key === 'ArrowUp') {
              e.preventDefault();
              setDurationMin(presetMin + (e.shiftKey ? 5 : 1));
            } else if (e.key === 'ArrowLeft' || e.key === 'ArrowDown') {
              e.preventDefault();
              setDurationMin(presetMin - (e.shiftKey ? 5 : 1));
            } else if (e.key === 'Home') {
              e.preventDefault();
              setDurationMin(1);
            } else if (e.key === 'End') {
              e.preventDefault();
              setDurationMin(60);
            }
          }}
        >
          <div
            className="vernier-ticks"
            style={{
              paddingLeft: '50%',
              gap: `${VERNIER_STEP_PX - 1}px`,
              transform: `translate3d(${(-tapeOffsetPx).toFixed(2)}px, 0, 0)`,
              transition: snapClass ? 'transform 260ms var(--ease-spring)' : 'none',
            }}
            aria-hidden="true"
          >
            {VERNIER_TICKS.map((m) => {
              const isMajor = m % 5 === 0 || m === 1;
              return (
                <span key={m} className="vernier-slot" data-major={isMajor ? 'true' : undefined}>
                  {m % 5 === 0 && <span className="vernier-label">{m}</span>}
                  <span className="vernier-tick" data-major={isMajor ? 'true' : undefined} />
                </span>
              );
            })}
          </div>
          <div className="vernier-needle" aria-hidden="true" />
        </div>

        <div className="bare-mode-switcher" role="group" aria-label="快捷时长" style={{ marginTop: 8 }}>
          {PRESETS.map((m) => (
            <button
              key={m}
              type="button"
              className="bare-mode-btn"
              aria-pressed={presetMin === m}
              onClick={() => setDurationMin(m)}
            >
              <span className="bare-mode-dot" aria-hidden="true" />
              <span>{m} 分</span>
            </button>
          ))}
        </div>
      </div>

      {/* Carbon-Ink Primary CTA + Secondary + Reset & Mute */}
      <div className="sanctuary-actions">
        <button type="button" className="btn-ink" onClick={toggleRun}>
          {running ? <Square size={12} strokeWidth={2} /> : <Play size={12} strokeWidth={2} />}
          <span>{running ? '暂停' : remainingMs === 0 ? '重新开始' : '开始计时'}</span>
        </button>

        <button type="button" className="btn-secondary" onClick={onComplete}>
          <Check size={14} strokeWidth={2} />
          <span>完成</span>
        </button>

        <button
          type="button"
          className="sanctuary-icon-btn liquid-surface"
          onClick={() => setDurationMin(presetMin)}
          aria-label="重置计时"
          title="重置"
        >
          <GlassOptics />
          <RotateCcw size={13.5} strokeWidth={1.75} />
        </button>

        <button
          type="button"
          className="sanctuary-icon-btn liquid-surface"
          aria-pressed={!muted}
          data-sound-on={!muted ? 'true' : undefined}
          onClick={() => {
            const next = !muted;
            setMuted(next);
            setSoundMuted(next);
          }}
          aria-label={muted ? '开启提示音' : '静音'}
          title={muted ? '已静音' : '结束提示音已开启'}
        >
          <GlassOptics />
          {muted ? <VolumeX size={13.5} strokeWidth={1.75} /> : <Volume2 size={13.5} strokeWidth={1.75} />}
          {!muted && <span className="sound-active-dot" aria-hidden="true" />}
        </button>
      </div>

      <div className="sanctuary-hint">可拖动表盘外圈或水平标尺微调时长</div>
    </section>
  );
}
