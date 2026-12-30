export interface FolioGlyphProps {
  size?: number;
  className?: string;
  title?: string;
}

/**
 * Folio mark: one bound spine and two turning leaves, reading as an F.
 * Same construction as the app icon, redrawn on a 24px grid without light effects.
 */
export function FolioGlyph({ size = 24, className, title }: FolioGlyphProps) {
  return (
    <svg
      className={className ? `folio-glyph ${className}` : 'folio-glyph'}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      aria-hidden={title ? undefined : true}
      role={title ? 'img' : undefined}
      aria-label={title}
    >
      <path d="M8 9H14.6A1.4 1.4 0 0 1 16 10.4C16 14 13.6 16.4 10 16.4H8Z" fill="var(--signal)" />
      <path d="M8 2H18.4A1.6 1.6 0 0 1 20 3.6C20 7 17 9.4 12.6 9.4H8Z" fill="var(--glyph-leaf)" />
      <path d="M4 3.6A1.6 1.6 0 0 1 5.6 2H8V20.4A1.6 1.6 0 0 1 6.4 22H5.6A1.6 1.6 0 0 1 4 20.4Z" fill="currentColor" />
    </svg>
  );
}

export interface FolioBrandRouteProps {
  routeLabel: string;
  syncState: 'live' | 'paused' | 'offline';
  syncTitle: string;
  onHome: () => void;
}

export function FolioBrandRoute({
  routeLabel,
  syncState,
  syncTitle,
  onHome,
}: FolioBrandRouteProps) {
  return (
    <button
      type="button"
      className="brand-route"
      onClick={onHome}
      title={syncTitle}
      aria-label={`Folio · ${routeLabel} · ${syncTitle}`}
    >
      <FolioGlyph size={24} />
      <span className="brand-word">Folio</span>
      <span
        className="brand-sync-dot"
        data-state={syncState}
        title={syncTitle}
        aria-hidden="true"
      />
    </button>
  );
}
