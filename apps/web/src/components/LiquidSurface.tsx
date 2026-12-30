import React from 'react';
import { handleOpticalSheenLeave, handleOpticalSheenMove } from '../hooks/useOpticalSheen';

/**
 * The four optical layers of one piece of glass, painted behind the host's content.
 * They are siblings on purpose: the clear bevel must sample the page itself, which it cannot
 * do from inside an element that already owns a `backdrop-filter`.
 *
 * The host must not carry opacity, filter or a mask of its own. Any of those makes it a
 * backdrop root and the glass would sample an empty layer.
 */
export function GlassOptics() {
  return (
    <span className="glass-optics" aria-hidden="true">
      <i className="glass-core" />
      <i className="glass-bevel" />
      <i className="glass-tint" />
      <i className="glass-rim" />
    </span>
  );
}

export interface LiquidSurfaceProps extends React.HTMLAttributes<HTMLDivElement> {
  variant?: 'capsule' | 'sheet' | 'panel' | 'pill';
  children: React.ReactNode;
}

/** Glass container. The rim highlight follows a fine pointer through CSS variables only. */
export const LiquidSurface = React.forwardRef<HTMLDivElement, LiquidSurfaceProps>(function LiquidSurface(
  { variant = 'panel', className, onPointerMove, onPointerLeave, children, ...rest },
  ref
) {
  return (
    <div
      ref={ref}
      className={className ? `liquid-surface ${className}` : 'liquid-surface'}
      data-variant={variant}
      onPointerMove={(e) => {
        handleOpticalSheenMove(e);
        onPointerMove?.(e);
      }}
      onPointerLeave={(e) => {
        handleOpticalSheenLeave(e);
        onPointerLeave?.(e);
      }}
      {...rest}
    >
      <GlassOptics />
      {children}
    </div>
  );
});

/** Fades scrolled content out before it reaches the floating chrome. */
export function ScrollVeil({ position }: { position: 'top' | 'bottom' }) {
  return <div aria-hidden="true" className="scroll-veil" data-position={position} />;
}
