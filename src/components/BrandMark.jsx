import React from 'react';

/**
 * Unified geometric RawStream cinema mark:
 * deep obsidian prism frame with dual light-beam bars and crisp forward play wedge.
 */
export default function BrandMark({ className = 'rs-brand-mark' }) {
  const gradId = React.useId();
  return (
    <svg className={className} viewBox="0 0 64 64" fill="none" aria-hidden="true">
      <defs>
        <linearGradient id={gradId} x1="8" y1="6" x2="56" y2="58" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#1E293B" />
          <stop offset="100%" stopColor="#090D16" />
        </linearGradient>
      </defs>
      <rect x="2" y="2" width="60" height="60" rx="16" fill={`url(#${gradId})`} />
      <rect x="2.75" y="2.75" width="58.5" height="58.5" rx="15.25" stroke="rgba(255,255,255,0.16)" strokeWidth="1.5" />
      {/* Dual streaming light-beam bars */}
      <rect x="16" y="21" width="4.5" height="22" rx="2.25" fill="#818CF8" />
      <rect x="24" y="16" width="4.5" height="32" rx="2.25" fill="#C7D2FE" />
      {/* Crisp forward cinema play prism */}
      <path
        d="M34 19.6c0-1.45 1.62-2.32 2.84-1.54l14.9 9.5c1.14.72 1.14 2.36 0 3.08l-14.9 9.5C35.62 40.92 34 40.05 34 38.6V19.6z"
        fill="#FFFFFF"
      />
    </svg>
  );
}
