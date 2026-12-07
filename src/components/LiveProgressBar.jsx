import React from 'react';

const clampPct = (n) => Math.max(0, Math.min(100, Number.isFinite(n) ? n : 0));

/**
 * LiveProgressBar — a live, colorful progress bar.
 *
 * progress: 0..1 (or 0..100 if `percent` is set true)
 * live data: speed, peers, seeds are optional and shown when present
 */
export default function LiveProgressBar({
  progress = 0,
  percent = false,
  label = 'Progress',
  valueText,
  color,
  showValue = true,
  size = 'md',
  speed,
  peers,
  seeds,
  pieceMap,           // optional downsampled per-cell fill 0..1
  piecesDownloaded,   // optional int
  pieceCount,         // optional int
  className = ''
}) {
  const pct = clampPct(percent ? Number(progress) : Number(progress) * 100);
  const cells = Array.isArray(pieceMap) ? pieceMap : null;
  const clamp01 = (n) => Math.max(0, Math.min(1, Number.isFinite(Number(n)) ? Number(n) : 0));
  const display = valueText ?? `${pct.toFixed(1)}%`;
  const style = color ? { '--lp-fill': color } : undefined;

  return (
    <div
      className={`live-progress-bar lp-${size} ${className}`.trim()}
      style={style}
      role="progressbar"
      aria-label={label}
      aria-valuemin={0}
      aria-valuemax={100}
      aria-valuenow={Math.round(pct)}
      aria-valuetext={display}
    >
      <div className="lp-head">
        <span className="lp-label">{label}</span>
        {showValue && <span className="lp-value">{display}</span>}
      </div>
      {cells && cells.length > 0 ? (
        <div
          className="lp-pieces"
          role="img"
          aria-label={pieceCount ? `${piecesDownloaded ?? 0} of ${pieceCount} pieces cached` : `${pct.toFixed(1)}% cached`}
          title={pieceCount ? `${piecesDownloaded ?? 0} of ${pieceCount} pieces cached` : `${pct.toFixed(1)}%`}
        >
          {cells.map((fill, i) => <span key={i} style={{ '--fill': clamp01(fill) }} />)}
        </div>
      ) : (
        <div className="lp-track">
          <div className="lp-fill" style={{ width: `${pct}%` }}>
            <span className="lp-shine" />
          </div>
        </div>
      )}
      {(speed !== undefined || peers !== undefined || seeds !== undefined) && (
        <div className="lp-meta">
          {seeds !== undefined && <span className="lp-chip">Seeds {seeds}</span>}
          {peers !== undefined && <span className="lp-chip">Peers {peers}</span>}
          {speed !== undefined && <span className="lp-chip">{speed}</span>}
        </div>
      )}
    </div>
  );
}
