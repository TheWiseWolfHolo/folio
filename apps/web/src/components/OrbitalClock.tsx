import React, { useEffect, useMemo, useState } from 'react';

function getTimePhase(hour: number): string {
  if (hour < 5) return '深夜';
  if (hour < 8) return '清晨';
  if (hour < 12) return '上午';
  if (hour < 14) return '正午';
  if (hour < 18) return '午后';
  if (hour < 21) return '傍晚';
  return '夜晚';
}

function useSyncedClockMs(): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    let tid: ReturnType<typeof setTimeout>;
    const tick = () => {
      const ms = Date.now();
      setNowMs(ms);
      tid = setTimeout(tick, 15_000 - (ms % 15_000) + 20);
    };
    tid = setTimeout(tick, 15_000 - (Date.now() % 15_000) + 20);
    return () => clearTimeout(tid);
  }, []);

  return nowMs;
}

/**
 * Compact Brandon-Yasin-inspired 24-hour orbital clock for top-right chrome.
 * Always displays real 24h celestial position at ANY hour (00:00 at bottom, 12:00 at top).
 */
export function OrbitalClock() {
  const nowMs = useSyncedClockMs();

  const state = useMemo(() => {
    const d = new Date(nowMs);
    const hr = d.getHours();
    const min = d.getMinutes();
    const totalMin = hr * 60 + min + d.getSeconds() / 60;
    const hh = String(hr).padStart(2, '0');
    const mm = String(min).padStart(2, '0');
    const phase = getTimePhase(hr + min / 60);

    // 00:00 bottom (+PI/2), 06:00 left (PI), 12:00 top (3PI/2), 18:00 right (2PI)
    const angle = (totalMin / 1440) * Math.PI * 2 + Math.PI / 2;
    const cx = 11;
    const cy = 11;
    const r = 8.4;
    const dotX = +(cx + r * Math.cos(angle)).toFixed(2);
    const dotY = +(cy + r * Math.sin(angle)).toFixed(2);

    return { hh, mm, phase, dotX, dotY };
  }, [nowMs]);

  return (
    <div
      className="orbital-clock"
      role="status"
      title={`${state.hh}:${state.mm} · ${state.phase}`}
      aria-label={`当前时间 ${state.hh}:${state.mm} ${state.phase}`}
    >
      <span className="orbital-digits orbital-clock-time">
        {state.hh}:{state.mm}
      </span>
      <svg
        className="orbital-clock-svg"
        width={22}
        height={22}
        viewBox="0 0 22 22"
        fill="none"
        aria-hidden="true"
      >
        <line x1={2.6} y1={11} x2={19.4} y2={11} stroke="var(--tick-soft)" strokeWidth={0.85} />
        <circle cx={11} cy={11} r={8.4} stroke="color-mix(in srgb, var(--ink) 30%, transparent)" strokeWidth={1} />
        <circle cx={state.dotX} cy={state.dotY} r={2.2} fill="var(--signal)" />
      </svg>
    </div>
  );
}

export interface MeridianHairlineProps {
  queuedEffortMin: number;
  todayCount: number;
  capacityLimit: number;
}

const MAJOR_HOURS_24 = new Set([0, 6, 12, 18, 24]);
const TICKS_24 = Array.from({ length: 13 }, (_, i) => i * 2); // 00, 02, 04, ..., 24

/**
 * Ultra-slim architectural 24-hour continuous timeline hairline (00 06 12 18 24).
 * Never hides the live vermilion needle at midnight–06:00.
 */
export function MeridianHairline({ queuedEffortMin, todayCount, capacityLimit }: MeridianHairlineProps) {
  const nowMs = useSyncedClockMs();

  const m = useMemo(() => {
    const d = new Date(nowMs);
    const hr = d.getHours();
    const min = d.getMinutes();
    const totalMin = hr * 60 + min + d.getSeconds() / 60;
    const pct = Math.max(0, Math.min(100, (totalMin / 1440) * 100));
    const clock = `${String(hr).padStart(2, '0')}:${String(min).padStart(2, '0')}`;
    const phase = getTimePhase(hr + min / 60);

    const effortSpanPct =
      queuedEffortMin > 0 ? Math.min(100 - pct, (queuedEffortMin / 1440) * 100) : 0;
    const finishDate = new Date(nowMs + queuedEffortMin * 60_000);
    const finishClock = `${String(finishDate.getHours()).padStart(2, '0')}:${String(
      finishDate.getMinutes()
    ).padStart(2, '0')}`;
    const overflows = totalMin + queuedEffortMin > 1440;

    return {
      pct,
      clock,
      phase,
      effortSpanPct,
      finishClock,
      overflows,
    };
  }, [nowMs, queuedEffortMin]);

  const slots = Math.max(3, Math.min(7, capacityLimit));

  return (
    <div className="orbital-strip">
      <div
        className="meridian-hairline"
        role="status"
        aria-label={`24小时时间轴，当前 ${m.clock} ${m.phase}，今日 ${todayCount} / ${capacityLimit} 项`}
      >
        <div className="meridian-rail" aria-hidden="true">
          <div
            className="meridian-elapsed"
            style={{ transform: `scaleX(${(m.pct / 100).toFixed(4)})` }}
          />

          {m.effortSpanPct > 0.25 && (
            <div
              className="meridian-effort-ribbon"
              data-overflow={m.overflows ? 'true' : undefined}
              style={{
                left: `${m.pct.toFixed(3)}%`,
                width: `${m.effortSpanPct.toFixed(3)}%`,
              }}
            />
          )}

          {TICKS_24.map((hr) => {
            const leftPct = (hr / 24) * 100;
            const isMajor = MAJOR_HOURS_24.has(hr);
            return (
              <span
                key={hr}
                className="meridian-tick"
                data-major={isMajor ? 'true' : undefined}
                data-edge={hr === 0 ? 'start' : hr === 24 ? 'end' : undefined}
                style={{ left: `${leftPct.toFixed(3)}%` }}
              >
                {isMajor && (
                  <span className="meridian-tick-label">{String(hr).padStart(2, '0')}</span>
                )}
              </span>
            );
          })}

          <div className="meridian-needle" style={{ left: `${m.pct.toFixed(3)}%` }}>
            <span className="meridian-needle-dot" />
          </div>
        </div>

        <div className="meridian-meta-row">
          <span
            style={{
              color: m.overflows && queuedEffortMin > 0 ? 'var(--danger)' : undefined,
            }}
          >
            {queuedEffortMin > 0
              ? `${m.overflows ? `次日 ${m.finishClock}` : `预计 ${m.finishClock}`} · ${queuedEffortMin} 分钟`
              : `${m.phase} · ${m.clock}`}
          </span>

          <div
            style={{ display: 'inline-flex', alignItems: 'center', gap: 8 }}
            title={`今日 ${todayCount} / ${capacityLimit} 项`}
            aria-label={`今日 ${todayCount} 项，上限 ${capacityLimit} 项`}
          >
            <span style={{ display: 'inline-flex', alignItems: 'center', gap: 3 }} aria-hidden="true">
              {Array.from({ length: slots }, (_, idx) => {
                const filled = idx < todayCount;
                const over = todayCount > capacityLimit && idx === slots - 1;
                return (
                  <span
                    key={idx}
                    style={{
                      width: 8,
                      height: 2,
                      borderRadius: 1,
                      background: over
                        ? 'var(--signal)'
                        : filled
                          ? 'var(--ink)'
                          : 'var(--line-strong)',
                    }}
                  />
                );
              })}
            </span>
            <span>
              {todayCount} / {capacityLimit}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
